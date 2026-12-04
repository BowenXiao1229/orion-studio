use std::collections::{HashMap, HashSet};
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use anyhow::{anyhow, Context, Result};
use chrono::{Datelike, Duration as ChronoDuration, Utc};
use reqwest::Client;
use serde_json::Value;
use tokio::sync::Mutex as AsyncMutex;

use crate::db;
use crate::openalex;
use crate::pubmed;
use crate::state::AppState;
use crate::zotero_models::{
    AcademicPaperHit, AcademicSearchInput, AcademicSearchResponse, AcademicSourceError,
    ConvertedArticleId, MeshTermEntry, PaperLookupResult,
};

const DEFAULT_SOURCES: &[&str] = &["pubmed", "europepmc", "openalex", "crossref", "arxiv"];
const RELEVANCE_FLOOR: f64 = 0.30;

const TITLE_STOPWORDS: &[&str] = &[
    "a", "an", "and", "are", "as", "at", "be", "by", "for", "from", "in", "into", "is", "it",
    "of", "on", "or", "that", "the", "this", "to", "via", "with", "using", "study", "analysis",
];

// ============================================================
// Per-Source Rate-Limit / Outage Latch Guard
// ============================================================

struct SourceRateGuard {
    last_call: HashMap<String, Instant>,
    blocked_until: HashMap<String, Instant>,
}

static SOURCE_RATE_GUARD: OnceLock<AsyncMutex<SourceRateGuard>> = OnceLock::new();

fn rate_guard() -> &'static AsyncMutex<SourceRateGuard> {
    SOURCE_RATE_GUARD.get_or_init(|| {
        AsyncMutex::new(SourceRateGuard {
            last_call: HashMap::new(),
            blocked_until: HashMap::new(),
        })
    })
}

async fn check_and_pace_source(source: &str, min_gap: Duration) -> Result<()> {
    let wait_duration = {
        let mut guard = rate_guard().lock().await;
        let now = Instant::now();
        if let Some(&until) = guard.blocked_until.get(source) {
            if now < until {
                let remain = until.saturating_duration_since(now).as_secs().max(1);
                return Err(anyhow!(
                    "{source} 当前处于限流冷却期（剩余约 {remain}s），已自动快速跳过"
                ));
            }
            guard.blocked_until.remove(source);
        }
        let wait = guard
            .last_call
            .get(source)
            .and_then(|last| min_gap.checked_sub(now.saturating_duration_since(*last)));
        guard
            .last_call
            .insert(source.to_string(), now + wait.unwrap_or_default());
        wait
    };
    if let Some(d) = wait_duration {
        tokio::time::sleep(d).await;
    }
    Ok(())
}

async fn mark_source_rate_limited(source: &str, cooldown_secs: u64) {
    let mut guard = rate_guard().lock().await;
    guard.blocked_until.insert(
        source.to_string(),
        Instant::now() + Duration::from_secs(cooldown_secs),
    );
}

// ============================================================
// Credentials & HTTP Client
// ============================================================

#[derive(Debug, Clone, Default)]
pub struct SearchApiCredentials {
    pub mailto: Option<String>,
    pub ncbi_api_key: Option<String>,
    pub semantic_scholar_api_key: Option<String>,
    pub openalex_api_key: Option<String>,
}

impl SearchApiCredentials {
    pub fn load(state: &AppState) -> Result<Self> {
        let conn = state.lock_db()?;
        let mailto = db::get_setting(&conn, "openalex_email")?
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let ncbi_api_key = db::get_secret_setting(&conn, "ncbi_api_key")?;
        let semantic_scholar_api_key = db::get_secret_setting(&conn, "semantic_scholar_api_key")?;
        let openalex_api_key = db::get_secret_setting(&conn, "openalex_api_key")?;
        Ok(Self {
            mailto,
            ncbi_api_key,
            semantic_scholar_api_key,
            openalex_api_key,
        })
    }
}

fn build_search_client(timeout_secs: u64, mailto: Option<&str>) -> Result<Client> {
    let ua = match mailto.map(str::trim).filter(|s| !s.is_empty()) {
        Some(email) => format!("OrionStudio/{} (mailto:{email})", env!("CARGO_PKG_VERSION")),
        None => format!("OrionStudio/{}", env!("CARGO_PKG_VERSION")),
    };
    Client::builder()
        .user_agent(ua)
        .timeout(Duration::from_secs(timeout_secs))
        .build()
        .context("Failed to construct academic search HTTP client")
}

// ============================================================
// XML / Text Cleaning Utilities
// ============================================================

pub fn decode_xml_entities(input: &str) -> String {
    let mut s = input
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&#39;", "'")
        .replace("&#x27;", "'")
        .replace("&nbsp;", " ");

    let mut out = String::with_capacity(s.len());
    let mut rest = s.as_str();
    while let Some(amp) = rest.find("&#") {
        out.push_str(&rest[..amp]);
        let after = &rest[amp + 2..];
        if let Some(semi) = after.find(';') {
            let code_str = &after[..semi];
            let parsed = if let Some(hex) = code_str
                .strip_prefix('x')
                .or_else(|| code_str.strip_prefix('X'))
            {
                u32::from_str_radix(hex, 16).ok()
            } else {
                code_str.parse::<u32>().ok()
            };
            if let Some(ch) = parsed.and_then(char::from_u32) {
                out.push(ch);
                rest = &after[semi + 1..];
                continue;
            }
        }
        out.push_str("&#");
        rest = after;
    }
    out.push_str(rest);
    s = out;
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

pub fn strip_xml_tags(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut in_tag = false;
    for ch in input.chars() {
        match ch {
            '<' => in_tag = true,
            '>' => {
                in_tag = false;
                out.push(' ');
            }
            _ if !in_tag => out.push(ch),
            _ => {}
        }
    }
    decode_xml_entities(&out)
}

fn extract_tag_inner<'a>(xml: &'a str, tag: &str) -> Option<&'a str> {
    let open_exact = format!("<{tag}>");
    let open_attr = format!("<{tag} ");
    let close = format!("</{tag}>");

    let start_idx = if let Some(pos) = xml.find(&open_exact) {
        pos + open_exact.len()
    } else if let Some(pos) = xml.find(&open_attr) {
        let after = &xml[pos + open_attr.len()..];
        let gt = after.find('>')?;
        pos + open_attr.len() + gt + 1
    } else {
        return None;
    };

    let end_rel = xml[start_idx..].find(&close)?;
    Some(&xml[start_idx..start_idx + end_rel])
}

fn extract_all_tag_inners<'a>(xml: &'a str, tag: &str) -> Vec<&'a str> {
    let mut out = Vec::new();
    let close = format!("</{tag}>");
    let open_exact = format!("<{tag}>");
    let open_attr = format!("<{tag} ");
    let mut cursor = xml;

    loop {
        let next_exact = cursor.find(&open_exact);
        let next_attr = cursor.find(&open_attr);
        let (pos, is_attr) = match (next_exact, next_attr) {
            (Some(a), Some(b)) => {
                if a < b {
                    (a, false)
                } else {
                    (b, true)
                }
            }
            (Some(a), None) => (a, false),
            (None, Some(b)) => (b, true),
            (None, None) => break,
        };

        let content_start = if is_attr {
            let after = &cursor[pos + open_attr.len()..];
            let Some(gt) = after.find('>') else {
                break;
            };
            pos + open_attr.len() + gt + 1
        } else {
            pos + open_exact.len()
        };

        let Some(end_rel) = cursor[content_start..].find(&close) else {
            break;
        };
        out.push(&cursor[content_start..content_start + end_rel]);
        cursor = &cursor[content_start + end_rel + close.len()..];
    }
    out
}

fn month_name_to_num(raw: &str) -> Option<u32> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "jan" | "january" | "01" | "1" => Some(1),
        "feb" | "february" | "02" | "2" => Some(2),
        "mar" | "march" | "03" | "3" => Some(3),
        "apr" | "april" | "04" | "4" => Some(4),
        "may" | "05" | "5" => Some(5),
        "jun" | "june" | "06" | "6" => Some(6),
        "jul" | "july" | "07" | "7" => Some(7),
        "aug" | "august" | "08" | "8" => Some(8),
        "sep" | "sept" | "september" | "09" | "9" => Some(9),
        "oct" | "october" | "10" => Some(10),
        "nov" | "november" | "11" => Some(11),
        "dec" | "december" | "12" => Some(12),
        _ => None,
    }
}

fn format_published_date_parts(year: Option<i64>, month: Option<u32>, day: Option<u32>) -> String {
    match (
        year,
        month.filter(|m| (1..=12).contains(m)),
        day.filter(|d| (1..=31).contains(d)),
    ) {
        (Some(y), Some(m), Some(d)) => format!("{y:04}-{m:02}-{d:02}"),
        (Some(y), Some(m), None) => format!("{y:04}-{m:02}"),
        (Some(y), None, _) => format!("{y:04}"),
        (None, _, _) => String::new(),
    }
}

fn detect_preprint_venue(source: &str, venue: &str, doi: &str) -> bool {
    if matches!(source, "arxiv" | "biorxiv" | "medrxiv") {
        return true;
    }
    let v_lc = venue.to_ascii_lowercase();
    let d_lc = doi.to_ascii_lowercase();
    v_lc.contains("biorxiv")
        || v_lc.contains("medrxiv")
        || v_lc == "arxiv"
        || v_lc.contains("arxiv")
        || v_lc.contains("preprint")
        || v_lc.contains("research square")
        || v_lc.contains("ssrn")
        || d_lc.starts_with("10.1101/")
        || d_lc.starts_with("10.48550/arxiv")
}

// ============================================================
// Source 1: PubMed (NCBI E-utilities — Free, Optional API Key)
// ============================================================

pub fn parse_pubmed_efetch_xml(xml: &str) -> Vec<AcademicPaperHit> {
    let mut hits = Vec::new();
    for article_block in extract_all_tag_inners(xml, "PubmedArticle") {
        let pmid = extract_tag_inner(article_block, "PMID")
            .map(strip_xml_tags)
            .unwrap_or_default();
        let title = extract_tag_inner(article_block, "ArticleTitle")
            .map(strip_xml_tags)
            .unwrap_or_default();
        if title.is_empty() {
            continue;
        }

        let venue = extract_tag_inner(article_block, "Journal")
            .and_then(|j| {
                extract_tag_inner(j, "ISOAbbreviation")
                    .or_else(|| extract_tag_inner(j, "Title"))
            })
            .map(strip_xml_tags)
            .unwrap_or_default();

        let is_retracted = extract_all_tag_inners(article_block, "PublicationType")
            .into_iter()
            .any(|pt| {
                let lc = strip_xml_tags(pt).to_ascii_lowercase();
                lc.contains("retracted publication") || lc.contains("retraction of publication")
            })
            || title.to_ascii_lowercase().starts_with("retracted:");

        let mut authors = Vec::new();
        for author_xml in extract_all_tag_inners(article_block, "Author") {
            if let Some(last) = extract_tag_inner(author_xml, "LastName").map(strip_xml_tags) {
                let fore = extract_tag_inner(author_xml, "ForeName")
                    .or_else(|| extract_tag_inner(author_xml, "Initials"))
                    .map(strip_xml_tags)
                    .unwrap_or_default();
                let full = if fore.is_empty() {
                    last
                } else {
                    format!("{fore} {last}")
                };
                if !full.is_empty() {
                    authors.push(full);
                }
            } else if let Some(coll) =
                extract_tag_inner(author_xml, "CollectiveName").map(strip_xml_tags)
            {
                if !coll.is_empty() {
                    authors.push(coll);
                }
            }
            if authors.len() >= 15 {
                break;
            }
        }

        let pub_date_xml = extract_tag_inner(article_block, "PubDate").unwrap_or("");
        let year_str = extract_tag_inner(pub_date_xml, "Year")
            .map(strip_xml_tags)
            .or_else(|| {
                extract_tag_inner(pub_date_xml, "MedlineDate")
                    .map(strip_xml_tags)
                    .map(|m| m.chars().take(4).collect())
            })
            .unwrap_or_default();
        let year = year_str.parse::<i64>().ok();
        let month_num = extract_tag_inner(pub_date_xml, "Month")
            .and_then(|m| month_name_to_num(&strip_xml_tags(m)));
        let day_num = month_num.and_then(|_| {
            extract_tag_inner(pub_date_xml, "Day")
                .map(strip_xml_tags)
                .and_then(|d| d.parse::<u32>().ok())
                .filter(|d| (1..=31).contains(d))
        });
        let published_date = format_published_date_parts(year, month_num, day_num);

        let abstract_parts: Vec<String> = extract_all_tag_inners(article_block, "AbstractText")
            .into_iter()
            .map(strip_xml_tags)
            .filter(|s| !s.is_empty())
            .collect();
        let abstract_text = abstract_parts.join(" ");

        let mut doi = String::new();
        let mut pmcid = String::new();
        for id_xml in extract_all_tag_inners(article_block, "ArticleId") {
            let val = strip_xml_tags(id_xml);
            if val.starts_with("10.") && doi.is_empty() {
                doi = openalex::strip_doi_prefix(&val);
            } else if val.starts_with("PMC") && pmcid.is_empty() {
                pmcid = val;
            }
        }

        let external_id = if !pmid.is_empty() {
            format!("pmid:{pmid}")
        } else if !doi.is_empty() {
            format!("doi:{}", doi.to_ascii_lowercase())
        } else {
            format!("pubmed:{}", normalize_title_key(&title))
        };

        let url = if !pmid.is_empty() {
            format!("https://pubmed.ncbi.nlm.nih.gov/{pmid}/")
        } else if !doi.is_empty() {
            format!("https://doi.org/{doi}")
        } else {
            String::new()
        };

        let pdf_url = if !pmcid.is_empty() {
            format!("https://pmc.ncbi.nlm.nih.gov/articles/{pmcid}/pdf/")
        } else {
            String::new()
        };

        let is_preprint = detect_preprint_venue("pubmed", &venue, &doi);
        hits.push(AcademicPaperHit {
            external_id,
            title,
            authors,
            venue,
            year,
            published_date,
            doi,
            pmid,
            pmcid,
            arxiv_id: String::new(),
            url,
            pdf_url,
            abstract_text,
            citation_count: None,
            source: "pubmed".to_string(),
            is_retracted,
            is_preprint,
            relevance_score: None,
        });
    }
    hits
}

async fn search_pubmed(
    query: &str,
    limit: u32,
    from_date: Option<&str>,
    creds: &SearchApiCredentials,
) -> Result<Vec<AcademicPaperHit>> {
    let min_gap = if creds.ncbi_api_key.is_some() {
        Duration::from_millis(120)
    } else {
        Duration::from_millis(360)
    };
    check_and_pace_source("pubmed", min_gap).await?;

    let client = build_search_client(12, creds.mailto.as_deref())?;
    let mut esearch_url = format!(
        "https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi?db=pubmed&retmode=json&sort=relevance&retmax={}&tool=orion-studio&term={}",
        limit.clamp(1, 25),
        urlencoding::encode(query)
    );
    if let Some(fd) = from_date.map(str::trim).filter(|s| s.len() >= 4) {
        let ncbi_date = fd.replace('-', "/");
        esearch_url.push_str(&format!(
            "&datetype=pdat&mindate={}&maxdate=2099/12/31",
            urlencoding::encode(&ncbi_date)
        ));
    }
    if let Some(ref key) = creds.ncbi_api_key {
        esearch_url.push_str(&format!("&api_key={}", urlencoding::encode(key)));
    }
    if let Some(ref email) = creds.mailto {
        esearch_url.push_str(&format!("&email={}", urlencoding::encode(email)));
    }

    let resp = client.get(&esearch_url).send().await?;
    if resp.status().as_u16() == 429 {
        mark_source_rate_limited("pubmed", 15).await;
        return Err(anyhow!("PubMed 限流 (HTTP 429)，建议在设置中填写免费 NCBI API Key"));
    }
    if !resp.status().is_success() {
        return Err(anyhow!("PubMed esearch HTTP {}", resp.status().as_u16()));
    }
    let val: Value = resp.json().await?;
    let pmids: Vec<String> = val
        .pointer("/esearchresult/idlist")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(String::from)
                .collect()
        })
        .unwrap_or_default();

    if pmids.is_empty() {
        return Ok(Vec::new());
    }

    check_and_pace_source("pubmed", min_gap).await?;
    let mut efetch_url = format!(
        "https://eutils.ncbi.nlm.nih.gov/entrez/eutils/efetch.fcgi?db=pubmed&retmode=xml&tool=orion-studio&id={}",
        pmids.join(",")
    );
    if let Some(ref key) = creds.ncbi_api_key {
        efetch_url.push_str(&format!("&api_key={}", urlencoding::encode(key)));
    }
    if let Some(ref email) = creds.mailto {
        efetch_url.push_str(&format!("&email={}", urlencoding::encode(email)));
    }

    let xml_resp = client.get(&efetch_url).send().await?;
    if !xml_resp.status().is_success() {
        return Err(anyhow!("PubMed efetch HTTP {}", xml_resp.status().as_u16()));
    }
    let xml = xml_resp.text().await?;
    Ok(parse_pubmed_efetch_xml(&xml))
}

// ============================================================
// Source 2: Europe PMC REST API (Free, Includes OA PDF + Citations)
// ============================================================

pub fn parse_europepmc_json(val: &Value) -> Vec<AcademicPaperHit> {
    let results = val
        .pointer("/resultList/result")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();

    let mut hits = Vec::with_capacity(results.len());
    for item in results {
        let title = item
            .get("title")
            .and_then(Value::as_str)
            .map(strip_xml_tags)
            .unwrap_or_default();
        if title.is_empty() {
            continue;
        }
        let pmid = item
            .get("pmid")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();
        let pmcid = item
            .get("pmcid")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();
        let doi = item
            .get("doi")
            .and_then(Value::as_str)
            .map(openalex::strip_doi_prefix)
            .unwrap_or_default();

        let authors: Vec<String> = item
            .pointer("/authorList/author")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(|a| {
                        a.get("fullName")
                            .or_else(|| a.get("collectiveName"))
                            .and_then(Value::as_str)
                    })
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
                    .take(15)
                    .collect()
            })
            .or_else(|| {
                item.get("authorString").and_then(Value::as_str).map(|s| {
                    s.split(',')
                        .map(|p| p.trim().trim_end_matches('.').to_string())
                        .filter(|p| !p.is_empty())
                        .take(15)
                        .collect()
                })
            })
            .unwrap_or_default();

        let venue = item
            .pointer("/journalInfo/journal/title")
            .or_else(|| item.get("journalTitle"))
            .or_else(|| item.get("bookOrReportDetails").and_then(|b| b.get("publisher")))
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();

        let year = item.get("pubYear").and_then(|v| {
            v.as_i64()
                .or_else(|| v.as_str().and_then(|s| s.parse::<i64>().ok()))
        });
        let published_date = item
            .get("firstPublicationDate")
            .and_then(Value::as_str)
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .or_else(|| year.map(|y| format!("{y:04}")))
            .unwrap_or_default();

        let abstract_text = item
            .get("abstractText")
            .and_then(Value::as_str)
            .map(strip_xml_tags)
            .unwrap_or_default();

        let citation_count = item.get("citedByCount").and_then(Value::as_i64);

        let is_retracted = item
            .get("isRetracted")
            .and_then(Value::as_str)
            .is_some_and(|s| s.eq_ignore_ascii_case("Y") || s.eq_ignore_ascii_case("true"))
            || item
                .pointer("/pubTypeList/pubType")
                .and_then(Value::as_array)
                .is_some_and(|arr| {
                    arr.iter().any(|t| {
                        t.as_str()
                            .is_some_and(|s| s.to_ascii_lowercase().contains("retracted"))
                    })
                });
        let is_ppr = item
            .get("source")
            .and_then(Value::as_str)
            .is_some_and(|s| s.eq_ignore_ascii_case("PPR"));

        let mut pdf_url = item
            .pointer("/fullTextUrlList/fullTextUrl")
            .and_then(Value::as_array)
            .and_then(|arr| {
                arr.iter()
                    .find(|u| {
                        u.get("documentStyle")
                            .and_then(Value::as_str)
                            .is_some_and(|s| s.eq_ignore_ascii_case("pdf"))
                            && u.get("availabilityCode")
                                .and_then(Value::as_str)
                                .is_some_and(|c| c == "OA" || c == "F")
                    })
                    .or_else(|| {
                        arr.iter().find(|u| {
                            u.get("documentStyle")
                                .and_then(Value::as_str)
                                .is_some_and(|s| s.eq_ignore_ascii_case("pdf"))
                        })
                    })
                    .and_then(|u| u.get("url").and_then(Value::as_str))
            })
            .unwrap_or("")
            .trim()
            .to_string();

        if pdf_url.is_empty() && !pmcid.is_empty() {
            pdf_url = format!("https://europepmc.org/articles/{pmcid}?pdf=render");
        }

        let url = if !pmid.is_empty() {
            format!("https://pubmed.ncbi.nlm.nih.gov/{pmid}/")
        } else if !doi.is_empty() {
            format!("https://doi.org/{doi}")
        } else if !pmcid.is_empty() {
            format!("https://europepmc.org/article/PMC/{pmcid}")
        } else {
            String::new()
        };

        let external_id = if !pmid.is_empty() {
            format!("pmid:{pmid}")
        } else if !doi.is_empty() {
            format!("doi:{}", doi.to_ascii_lowercase())
        } else {
            format!("epmc:{}", normalize_title_key(&title))
        };

        let is_preprint = is_ppr || detect_preprint_venue("europepmc", &venue, &doi);
        hits.push(AcademicPaperHit {
            external_id,
            title,
            authors,
            venue,
            year,
            published_date,
            doi,
            pmid,
            pmcid,
            arxiv_id: String::new(),
            url,
            pdf_url,
            abstract_text,
            citation_count,
            source: "europepmc".to_string(),
            is_retracted,
            is_preprint,
            relevance_score: None,
        });
    }
    hits
}

async fn search_europepmc(
    query: &str,
    limit: u32,
    from_date: Option<&str>,
    creds: &SearchApiCredentials,
) -> Result<Vec<AcademicPaperHit>> {
    let client = build_search_client(12, creds.mailto.as_deref())?;
    let mut full_query = query.trim().to_string();
    if let Some(fd) = from_date.map(str::trim).filter(|s| s.len() >= 4) {
        full_query = format!("({full_query}) AND FIRST_PDATE:[{fd} TO 2099-12-31]");
    }
    let url = format!(
        "https://www.ebi.ac.uk/europepmc/webservices/rest/search?query={}&resultType=core&format=json&pageSize={}",
        urlencoding::encode(&full_query),
        limit.clamp(1, 25)
    );
    let resp = client.get(&url).send().await?;
    if !resp.status().is_success() {
        return Err(anyhow!("Europe PMC HTTP {}", resp.status().as_u16()));
    }
    let val: Value = resp.json().await?;
    Ok(parse_europepmc_json(&val))
}

// ============================================================
// Source 3: OpenAlex Works API (Free, Optional Email / API Key)
// ============================================================

fn parse_openalex_work_hit(w: &Value) -> Option<AcademicPaperHit> {
    let title = w
        .get("display_name")
        .or_else(|| w.get("title"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    if title.is_empty() {
        return None;
    }
    let raw_id = w.get("id").and_then(Value::as_str).unwrap_or("");
    let doi = w
        .get("doi")
        .and_then(Value::as_str)
        .map(openalex::strip_doi_prefix)
        .unwrap_or_default();
    let pmid = w
        .pointer("/ids/pmid")
        .and_then(Value::as_str)
        .map(|s| s.trim_end_matches('/').rsplit('/').next().unwrap_or("").to_string())
        .filter(|s| !s.is_empty() && s.chars().all(|c| c.is_ascii_digit()))
        .unwrap_or_default();
    let pmcid = w
        .pointer("/ids/pmcid")
        .and_then(Value::as_str)
        .and_then(pubmed::extract_pmcid)
        .unwrap_or_default();

    let authors: Vec<String> = w
        .get("authorships")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|a| a.pointer("/author/display_name").and_then(Value::as_str))
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .take(15)
                .collect()
        })
        .unwrap_or_default();

    let venue = w
        .pointer("/primary_location/source/display_name")
        .or_else(|| w.pointer("/best_oa_location/source/display_name"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    let year = w.get("publication_year").and_then(Value::as_i64);
    let published_date = w
        .get("publication_date")
        .and_then(Value::as_str)
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .or_else(|| year.map(|y| format!("{y:04}")))
        .unwrap_or_default();

    let url = w
        .pointer("/primary_location/landing_page_url")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .map(|s| s.trim().to_string())
        .or_else(|| {
            if !doi.is_empty() {
                Some(format!("https://doi.org/{doi}"))
            } else if !raw_id.is_empty() {
                Some(raw_id.to_string())
            } else {
                None
            }
        })
        .unwrap_or_default();

    let pdf_url = w
        .pointer("/best_oa_location/pdf_url")
        .or_else(|| w.pointer("/open_access/oa_url"))
        .or_else(|| w.pointer("/primary_location/pdf_url"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();

    let abstract_text = w
        .get("abstract_inverted_index")
        .map(openalex::reconstruct_abstract)
        .unwrap_or_default();
    let citation_count = w.get("cited_by_count").and_then(Value::as_i64);
    let is_retracted = w
        .get("is_retracted")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let work_type = w.get("type").and_then(Value::as_str).unwrap_or("");
    let is_preprint = work_type.eq_ignore_ascii_case("preprint")
        || detect_preprint_venue("openalex", &venue, &doi);

    let external_id = if !raw_id.is_empty() {
        openalex::short_openalex_id(raw_id)
    } else if !doi.is_empty() {
        format!("doi:{}", doi.to_ascii_lowercase())
    } else {
        format!("oa:{}", normalize_title_key(&title))
    };

    Some(AcademicPaperHit {
        external_id,
        title,
        authors,
        venue,
        year,
        published_date,
        doi,
        pmid,
        pmcid,
        arxiv_id: String::new(),
        url,
        pdf_url,
        abstract_text,
        citation_count,
        source: "openalex".to_string(),
        is_retracted,
        is_preprint,
        relevance_score: None,
    })
}

pub fn parse_openalex_json(body: &Value) -> Vec<AcademicPaperHit> {
    body.get("results")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter(|w| !openalex::is_excluded_non_paper_work(w))
                .filter_map(parse_openalex_work_hit)
                .collect()
        })
        .unwrap_or_default()
}

async fn search_openalex(
    query: &str,
    limit: u32,
    from_date: Option<&str>,
    creds: &SearchApiCredentials,
) -> Result<Vec<AcademicPaperHit>> {
    check_and_pace_source("openalex", Duration::from_millis(120)).await?;
    let client = build_search_client(12, creds.mailto.as_deref())?;
    let mut filters = vec![
        "is_paratext:false".to_string(),
        "type:article|review|preprint|book-chapter|book|letter".to_string(),
    ];
    if let Some(fd) = from_date.map(str::trim).filter(|s| s.len() >= 4) {
        filters.push(format!("from_publication_date:{}", urlencoding::encode(fd)));
    }
    let mut url = format!(
        "https://api.openalex.org/works?search={}&per-page={}&sort=relevance_score:desc&filter={}",
        urlencoding::encode(query.trim()),
        limit.clamp(1, 25),
        filters.join(",")
    );
    if let Some(ref email) = creds.mailto {
        url.push_str(&format!("&mailto={}", urlencoding::encode(email)));
    }
    if let Some(ref api_key) = creds.openalex_api_key {
        url.push_str(&format!("&api_key={}", urlencoding::encode(api_key)));
    }

    let resp = client.get(&url).send().await?;
    if resp
        .headers()
        .get("x-ratelimit-remaining")
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.trim() == "0")
    {
        mark_source_rate_limited("openalex", 60).await;
    }
    if resp.status().as_u16() == 429 {
        mark_source_rate_limited("openalex", 60).await;
        return Err(anyhow!(
            "OpenAlex 配额限流 (HTTP 429)，建议在设置中填写 OpenAlex 邮箱或免费 API Key"
        ));
    }
    if !resp.status().is_success() {
        return Err(anyhow!("OpenAlex HTTP {}", resp.status().as_u16()));
    }
    let body: Value = resp.json().await?;
    Ok(parse_openalex_json(&body))
}

// ============================================================
// Source 4: CrossRef REST API (Free)
// ============================================================

fn parse_crossref_item(item: &Value) -> Option<AcademicPaperHit> {
    let title = item
        .pointer("/title/0")
        .and_then(Value::as_str)
        .map(strip_xml_tags)
        .unwrap_or_default();
    if title.is_empty() {
        return None;
    }
    let doi = item
        .get("DOI")
        .and_then(Value::as_str)
        .map(openalex::strip_doi_prefix)
        .unwrap_or_default();

    let authors: Vec<String> = item
        .get("author")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|a| {
                    let given = a.get("given").and_then(Value::as_str).unwrap_or("").trim();
                    let family = a.get("family").and_then(Value::as_str).unwrap_or("").trim();
                    let name = format!("{given} {family}").trim().to_string();
                    if name.is_empty() {
                        a.get("name").and_then(Value::as_str).map(String::from)
                    } else {
                        Some(name)
                    }
                })
                .take(15)
                .collect()
        })
        .unwrap_or_default();

    let venue = item
        .pointer("/container-title/0")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();

    let date_parts = item
        .pointer("/published/date-parts/0")
        .or_else(|| item.pointer("/issued/date-parts/0"))
        .or_else(|| item.pointer("/created/date-parts/0"))
        .and_then(Value::as_array);
    let year = date_parts
        .and_then(|dp| dp.first())
        .and_then(Value::as_i64);
    let month = date_parts
        .and_then(|dp| dp.get(1))
        .and_then(Value::as_i64)
        .and_then(|m| u32::try_from(m).ok())
        .filter(|m| (1..=12).contains(m));
    let day = month.and_then(|_| {
        date_parts
            .and_then(|dp| dp.get(2))
            .and_then(Value::as_i64)
            .and_then(|d| u32::try_from(d).ok())
            .filter(|d| (1..=31).contains(d))
    });
    let published_date = format_published_date_parts(year, month, day);

    let url = item
        .get("URL")
        .and_then(Value::as_str)
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .or_else(|| {
            if !doi.is_empty() {
                Some(format!("https://doi.org/{doi}"))
            } else {
                None
            }
        })
        .unwrap_or_default();

    let pdf_url = item
        .get("link")
        .and_then(Value::as_array)
        .and_then(|arr| {
            arr.iter()
                .find(|l| {
                    l.get("content-type")
                        .and_then(Value::as_str)
                        .is_some_and(|ct| ct.contains("pdf"))
                })
                .and_then(|l| l.get("URL").and_then(Value::as_str))
        })
        .unwrap_or("")
        .trim()
        .to_string();

    let abstract_text = item
        .get("abstract")
        .and_then(Value::as_str)
        .map(strip_xml_tags)
        .unwrap_or_default();
    let citation_count = item.get("is-referenced-by-count").and_then(Value::as_i64);

    let is_retracted = item
        .get("update-to")
        .and_then(Value::as_array)
        .is_some_and(|arr| {
            arr.iter().any(|u| {
                u.get("type")
                    .and_then(Value::as_str)
                    .is_some_and(|t| t.to_ascii_lowercase().contains("retract"))
            })
        })
        || item
            .get("relation")
            .and_then(|r| r.get("is-retracted-by"))
            .is_some();

    let item_type = item.get("type").and_then(Value::as_str).unwrap_or("");
    let is_preprint = item_type.eq_ignore_ascii_case("posted-content")
        || detect_preprint_venue("crossref", &venue, &doi);

    let external_id = if !doi.is_empty() {
        format!("doi:{}", doi.to_ascii_lowercase())
    } else {
        format!("crossref:{}", normalize_title_key(&title))
    };

    Some(AcademicPaperHit {
        external_id,
        title,
        authors,
        venue,
        year,
        published_date,
        doi,
        pmid: String::new(),
        pmcid: String::new(),
        arxiv_id: String::new(),
        url,
        pdf_url,
        abstract_text,
        citation_count,
        source: "crossref".to_string(),
        is_retracted,
        is_preprint,
        relevance_score: None,
    })
}

pub fn parse_crossref_json(val: &Value) -> Vec<AcademicPaperHit> {
    let items = val
        .pointer("/message/items")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();

    items
        .iter()
        .filter(|item| {
            let cr_type = item
                .get("type")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_ascii_lowercase();
            !matches!(
                cr_type.as_str(),
                "dataset" | "software" | "component" | "peer-review" | "grant" | "standard" | "other"
            )
        })
        .filter_map(parse_crossref_item)
        .filter(|hit| !openalex::is_excluded_data_or_code_repository(&hit.venue, &hit.doi, &hit.url))
        .collect()
}

async fn search_crossref(
    query: &str,
    limit: u32,
    from_date: Option<&str>,
    creds: &SearchApiCredentials,
) -> Result<Vec<AcademicPaperHit>> {
    let client = build_search_client(12, creds.mailto.as_deref())?;
    let mut url = format!(
        "https://api.crossref.org/works?query={}&rows={}&select=DOI,title,author,container-title,published,issued,URL,abstract,is-referenced-by-count,link,type,update-to",
        urlencoding::encode(query.trim()),
        limit.clamp(1, 25)
    );
    if let Some(fd) = from_date.map(str::trim).filter(|s| s.len() >= 4) {
        url.push_str(&format!("&filter=from-pub-date:{}", urlencoding::encode(fd)));
    }
    if let Some(ref email) = creds.mailto {
        url.push_str(&format!("&mailto={}", urlencoding::encode(email)));
    }

    let resp = client.get(&url).send().await?;
    if !resp.status().is_success() {
        return Err(anyhow!("CrossRef HTTP {}", resp.status().as_u16()));
    }
    let val: Value = resp.json().await?;
    Ok(parse_crossref_json(&val))
}

// ============================================================
// Source 5: arXiv Atom API (Free + Direct OA PDF)
// ============================================================

pub fn parse_arxiv_atom_xml(xml: &str, from_date: Option<&str>) -> Vec<AcademicPaperHit> {
    let mut hits = Vec::new();
    for entry in extract_all_tag_inners(xml, "entry") {
        let title = extract_tag_inner(entry, "title")
            .map(strip_xml_tags)
            .unwrap_or_default();
        if title.is_empty() {
            continue;
        }
        let raw_id_url = extract_tag_inner(entry, "id")
            .map(strip_xml_tags)
            .unwrap_or_default();
        let arxiv_id = openalex::extract_arxiv_id(&raw_id_url).unwrap_or_else(|| {
            raw_id_url
                .rsplit('/')
                .next()
                .unwrap_or("")
                .trim()
                .to_string()
        });

        let published_raw = extract_tag_inner(entry, "published")
            .map(strip_xml_tags)
            .unwrap_or_default();
        let published_date: String = published_raw.chars().take(10).collect();

        if let Some(fd) = from_date.map(str::trim).filter(|s| s.len() >= 4) {
            if !published_date.is_empty() && published_date.as_str() < fd {
                continue;
            }
        }

        let year = published_date.get(0..4).and_then(|s| s.parse::<i64>().ok());
        let abstract_text = extract_tag_inner(entry, "summary")
            .map(strip_xml_tags)
            .unwrap_or_default();
        let doi = extract_tag_inner(entry, "arxiv:doi")
            .map(strip_xml_tags)
            .map(|d| openalex::strip_doi_prefix(&d))
            .unwrap_or_else(|| {
                if !arxiv_id.is_empty() {
                    let base = arxiv_id.split('v').next().unwrap_or(&arxiv_id);
                    format!("10.48550/arXiv.{base}")
                } else {
                    String::new()
                }
            });

        let authors: Vec<String> = extract_all_tag_inners(entry, "name")
            .into_iter()
            .map(strip_xml_tags)
            .filter(|s| !s.is_empty())
            .take(15)
            .collect();

        let url = if !arxiv_id.is_empty() {
            format!("https://arxiv.org/abs/{arxiv_id}")
        } else {
            raw_id_url
        };
        let pdf_url = if !arxiv_id.is_empty() {
            format!("https://arxiv.org/pdf/{arxiv_id}.pdf")
        } else {
            String::new()
        };
        let external_id = if !arxiv_id.is_empty() {
            format!("arxiv:{}", arxiv_id.to_ascii_lowercase())
        } else {
            format!("arxiv:{}", normalize_title_key(&title))
        };

        hits.push(AcademicPaperHit {
            external_id,
            title,
            authors,
            venue: "arXiv".to_string(),
            year,
            published_date,
            doi,
            pmid: String::new(),
            pmcid: String::new(),
            arxiv_id,
            url,
            pdf_url,
            abstract_text,
            citation_count: None,
            source: "arxiv".to_string(),
            is_retracted: false,
            is_preprint: true,
            relevance_score: None,
        });
    }
    hits
}

async fn search_arxiv(
    query: &str,
    limit: u32,
    from_date: Option<&str>,
    creds: &SearchApiCredentials,
) -> Result<Vec<AcademicPaperHit>> {
    check_and_pace_source("arxiv", Duration::from_secs(3)).await?;
    let client = build_search_client(12, creds.mailto.as_deref())?;
    let url = format!(
        "https://export.arxiv.org/api/query?search_query=all:{}&start=0&max_results={}&sortBy=relevance&sortOrder=descending",
        urlencoding::encode(query.trim()),
        limit.clamp(1, 20)
    );
    let resp = client.get(&url).send().await?;
    if resp.status().as_u16() == 429 {
        mark_source_rate_limited("arxiv", 30).await;
        return Err(anyhow!("arXiv 限流 (HTTP 429)"));
    }
    if !resp.status().is_success() {
        return Err(anyhow!("arXiv HTTP {}", resp.status().as_u16()));
    }
    let xml = resp.text().await?;
    Ok(parse_arxiv_atom_xml(&xml, from_date))
}

// ============================================================
// Source 6: bioRxiv / medRxiv Public API (Preprints, Login-Free)
// ============================================================

pub fn parse_biorxiv_json(val: &Value, server: &str, query_filter: Option<&str>) -> Vec<AcademicPaperHit> {
    let collection = val
        .get("collection")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();

    let query_tokens: Vec<String> = query_filter
        .unwrap_or("")
        .split_whitespace()
        .map(|t| {
            t.chars()
                .filter(|c| c.is_alphanumeric())
                .collect::<String>()
                .to_ascii_lowercase()
        })
        .filter(|t| t.len() >= 3 && !TITLE_STOPWORDS.contains(&t.as_str()))
        .collect();

    let venue_name = if server.eq_ignore_ascii_case("medrxiv") {
        "medRxiv"
    } else {
        "bioRxiv"
    };
    let source_key = venue_name.to_ascii_lowercase();

    let mut hits = Vec::new();
    for item in collection {
        let title = item
            .get("title")
            .and_then(Value::as_str)
            .map(strip_xml_tags)
            .unwrap_or_default();
        if title.is_empty() {
            continue;
        }
        let abstract_text = item
            .get("abstract")
            .and_then(Value::as_str)
            .map(strip_xml_tags)
            .unwrap_or_default();
        let category = item
            .get("category")
            .and_then(Value::as_str)
            .unwrap_or("");

        if !query_tokens.is_empty() {
            let hay = format!("{title} {abstract_text} {category}").to_ascii_lowercase();
            let matched = query_tokens.iter().filter(|t| hay.contains(t.as_str())).count();
            let required = if query_tokens.len() <= 2 { 1 } else { 2 };
            if matched < required {
                continue;
            }
        }

        let doi = item
            .get("doi")
            .and_then(Value::as_str)
            .map(openalex::strip_doi_prefix)
            .unwrap_or_default();
        let version = item
            .get("version")
            .and_then(|v| {
                v.as_str()
                    .map(String::from)
                    .or_else(|| v.as_i64().map(|n| n.to_string()))
            })
            .unwrap_or_else(|| "1".to_string());
        let published_date = item
            .get("date")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();
        let year = published_date.get(0..4).and_then(|s| s.parse::<i64>().ok());

        let authors: Vec<String> = item
            .get("authors")
            .and_then(Value::as_str)
            .map(|raw| {
                raw.split(';')
                    .map(|a| a.trim().to_string())
                    .filter(|a| !a.is_empty())
                    .take(15)
                    .collect()
            })
            .unwrap_or_default();

        let url = if !doi.is_empty() {
            format!("https://www.{source_key}.org/content/{doi}v{version}")
        } else {
            String::new()
        };
        let pdf_url = if !doi.is_empty() {
            format!("https://www.{source_key}.org/content/{doi}v{version}.full.pdf")
        } else {
            String::new()
        };
        let external_id = if !doi.is_empty() {
            format!("doi:{}", doi.to_ascii_lowercase())
        } else {
            format!("{source_key}:{}", normalize_title_key(&title))
        };

        hits.push(AcademicPaperHit {
            external_id,
            title,
            authors,
            venue: venue_name.to_string(),
            year,
            published_date,
            doi,
            pmid: String::new(),
            pmcid: String::new(),
            arxiv_id: String::new(),
            url,
            pdf_url,
            abstract_text,
            citation_count: None,
            source: source_key.clone(),
            is_retracted: false,
            is_preprint: true,
            relevance_score: None,
        });
    }
    hits
}

async fn search_biorxiv_server(
    server: &str,
    query: &str,
    limit: u32,
    from_date: Option<&str>,
    creds: &SearchApiCredentials,
) -> Result<Vec<AcademicPaperHit>> {
    let client = build_search_client(12, creds.mailto.as_deref())?;
    let today = Utc::now().format("%Y-%m-%d").to_string();
    let default_from = (Utc::now() - ChronoDuration::days(45))
        .format("%Y-%m-%d")
        .to_string();
    let start_date = from_date
        .map(str::trim)
        .filter(|s| s.len() >= 10)
        .unwrap_or(&default_from);

    // 1. Direct bioRxiv/medRxiv public details API over the date window
    let details_url = format!(
        "https://api.biorxiv.org/details/{server}/{start_date}/{today}/0"
    );
    let mut hits = Vec::new();
    if let Ok(resp) = client.get(&details_url).send().await {
        if resp.status().is_success() {
            if let Ok(val) = resp.json::<Value>().await {
                hits = parse_biorxiv_json(&val, server, Some(query));
            }
        }
    }

    // 2. High-recall fallback via Europe PMC indexed bioRxiv/medRxiv preprints (login-free)
    if hits.len() < (limit as usize).min(4) {
        let publisher_label = if server.eq_ignore_ascii_case("medrxiv") {
            "medRxiv"
        } else {
            "bioRxiv"
        };
        let mut epmc_q = format!("SRC:PPR AND ({}) AND \"{}\"", query.trim(), publisher_label);
        if let Some(fd) = from_date.map(str::trim).filter(|s| s.len() >= 4) {
            epmc_q.push_str(&format!(" AND FIRST_PDATE:[{fd} TO 2099-12-31]"));
        }
        let epmc_url = format!(
            "https://www.ebi.ac.uk/europepmc/webservices/rest/search?query={}&resultType=core&format=json&pageSize={}",
            urlencoding::encode(&epmc_q),
            limit.clamp(1, 15)
        );
        if let Ok(resp) = client.get(&epmc_url).send().await {
            if resp.status().is_success() {
                if let Ok(val) = resp.json::<Value>().await {
                    for mut h in parse_europepmc_json(&val) {
                        h.source = server.to_ascii_lowercase();
                        h.is_preprint = true;
                        if h.venue.is_empty() {
                            h.venue = publisher_label.to_string();
                        }
                        hits.push(h);
                    }
                }
            }
        }
    }

    hits.truncate(limit.clamp(1, 25) as usize);
    Ok(hits)
}

// ============================================================
// Source 7: Semantic Scholar Graph API (Optional Key, 429 Backoff)
// ============================================================

async fn search_semantic_scholar(
    query: &str,
    limit: u32,
    from_date: Option<&str>,
    creds: &SearchApiCredentials,
) -> Result<Vec<AcademicPaperHit>> {
    let min_gap = if creds.semantic_scholar_api_key.is_some() {
        Duration::from_millis(350)
    } else {
        Duration::from_millis(1050)
    };
    check_and_pace_source("semantic_scholar", min_gap).await?;

    let client = build_search_client(12, creds.mailto.as_deref())?;
    let mut url = format!(
        "https://api.semanticscholar.org/graph/v1/paper/search?query={}&limit={}&fields=title,authors,venue,year,publicationDate,externalIds,url,openAccessPdf,abstract,citationCount",
        urlencoding::encode(query.trim()),
        limit.clamp(1, 20)
    );
    if let Some(year_str) = from_date
        .map(str::trim)
        .and_then(|d| d.get(0..4))
        .filter(|y| y.chars().all(|c| c.is_ascii_digit()))
    {
        url.push_str(&format!("&year={year_str}-"));
    }

    let send_once = || {
        let mut req = client.get(&url);
        if let Some(ref key) = creds.semantic_scholar_api_key {
            req = req.header("x-api-key", key);
        }
        req.send()
    };

    let mut resp = send_once().await?;
    if resp.status().as_u16() == 429 {
        // One brief polite backoff retry, then trip session outage latch
        let retry_after = resp
            .headers()
            .get(reqwest::header::RETRY_AFTER)
            .and_then(|v| v.to_str().ok())
            .and_then(|s| s.parse::<u64>().ok())
            .unwrap_or(2)
            .clamp(1, 3);
        tokio::time::sleep(Duration::from_secs(retry_after)).await;
        resp = send_once().await?;
        if resp.status().as_u16() == 429 {
            mark_source_rate_limited("semantic_scholar", 60).await;
            return Err(anyhow!(
                "Semantic Scholar 免费限流 (HTTP 429)，已自动冷却跳过（可在设置中填入免费 API Key）"
            ));
        }
    }
    if !resp.status().is_success() {
        return Err(anyhow!(
            "Semantic Scholar HTTP {}",
            resp.status().as_u16()
        ));
    }

    let val: Value = resp.json().await?;
    let data = val
        .get("data")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();

    let mut hits = Vec::with_capacity(data.len());
    for item in data {
        let title = item
            .get("title")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();
        if title.is_empty() {
            continue;
        }
        let doi = item
            .pointer("/externalIds/DOI")
            .and_then(Value::as_str)
            .map(openalex::strip_doi_prefix)
            .unwrap_or_default();
        let pmid = item
            .pointer("/externalIds/PubMed")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();
        let pmcid = item
            .pointer("/externalIds/PubMedCentral")
            .and_then(Value::as_str)
            .map(|s| {
                let t = s.trim();
                if t.starts_with("PMC") {
                    t.to_string()
                } else if !t.is_empty() {
                    format!("PMC{t}")
                } else {
                    String::new()
                }
            })
            .unwrap_or_default();
        let arxiv_id = item
            .pointer("/externalIds/ArXiv")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();
        let paper_id = item
            .get("paperId")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim();

        let authors: Vec<String> = item
            .get("authors")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(|a| a.get("name").and_then(Value::as_str))
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
                    .take(15)
                    .collect()
            })
            .unwrap_or_default();

        let venue = item
            .get("venue")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();
        let year = item.get("year").and_then(Value::as_i64);
        let published_date = item
            .get("publicationDate")
            .and_then(Value::as_str)
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .or_else(|| year.map(|y| format!("{y:04}")))
            .unwrap_or_default();
        let url = item
            .get("url")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();
        let pdf_url = item
            .pointer("/openAccessPdf/url")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();
        let abstract_text = item
            .get("abstract")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();
        let citation_count = item.get("citationCount").and_then(Value::as_i64);

        let external_id = if !doi.is_empty() {
            format!("doi:{}", doi.to_ascii_lowercase())
        } else if !pmid.is_empty() {
            format!("pmid:{pmid}")
        } else if !paper_id.is_empty() {
            format!("s2:{paper_id}")
        } else {
            format!("s2:{}", normalize_title_key(&title))
        };

        let is_preprint = detect_preprint_venue("semantic_scholar", &venue, &doi);
        hits.push(AcademicPaperHit {
            external_id,
            title,
            authors,
            venue,
            year,
            published_date,
            doi,
            pmid,
            pmcid,
            arxiv_id,
            url,
            pdf_url,
            abstract_text,
            citation_count,
            source: "semantic_scholar".to_string(),
            is_retracted: false,
            is_preprint,
            relevance_score: None,
        });
    }
    Ok(hits)
}

// ============================================================
// Upgraded Deduplication, Domain Routing & Ranking
// ============================================================

pub fn normalize_title_key(title: &str) -> String {
    title
        .to_ascii_lowercase()
        .chars()
        .filter(|c| c.is_alphanumeric())
        .take(96)
        .collect()
}

pub fn title_content_tokens(title: &str) -> HashSet<String> {
    title
        .split(|c: char| !c.is_alphanumeric())
        .map(|w| w.to_ascii_lowercase())
        .filter(|w| w.len() >= 2 && !TITLE_STOPWORDS.contains(&w.as_str()))
        .collect()
}

/// Computes stopword-stripped title Jaccard similarity (`0.0..=1.0`).
pub fn title_jaccard_similarity(a: &str, b: &str) -> f64 {
    let ta = title_content_tokens(a);
    let tb = title_content_tokens(b);
    if ta.is_empty() || tb.is_empty() {
        return 0.0;
    }
    let inter = ta.intersection(&tb).count() as f64;
    let union = ta.union(&tb).count() as f64;
    if union == 0.0 {
        0.0
    } else {
        inter / union
    }
}

pub fn extract_first_author_surname(authors: &[String]) -> Option<String> {
    let first = authors.first().map(|s| s.trim()).filter(|s| !s.is_empty())?;
    let raw = if let Some((last, _)) = first.split_once(',') {
        last.trim()
    } else {
        first.split_whitespace().last().unwrap_or(first)
    };
    let clean: String = raw
        .chars()
        .filter(|c| c.is_alphanumeric())
        .collect::<String>()
        .to_ascii_lowercase();
    if clean.len() >= 2 {
        Some(clean)
    } else {
        None
    }
}

fn canonical_dedup_keys(hit: &AcademicPaperHit) -> Vec<String> {
    let mut keys = Vec::with_capacity(4);
    let doi = openalex::strip_doi_prefix(&hit.doi).to_ascii_lowercase();
    if !doi.is_empty() {
        keys.push(format!("doi:{doi}"));
    }
    let pmid = hit.pmid.trim();
    if !pmid.is_empty() {
        keys.push(format!("pmid:{pmid}"));
    }
    let arxiv = hit.arxiv_id.trim().to_ascii_lowercase();
    if !arxiv.is_empty() {
        let base = arxiv.split('v').next().unwrap_or(&arxiv);
        keys.push(format!("arxiv:{base}"));
    }
    let title_key = normalize_title_key(&hit.title);
    if !title_key.is_empty() {
        keys.push(format!("title:{title_key}"));
    }
    keys
}

/// Merges `incoming` into `target`, preferring published peer-reviewed metadata over preprint
/// while retaining arXiv/OA PDF fallbacks, richer abstracts, more complete authors, and max citations.
fn enrich_hit(target: &mut AcademicPaperHit, incoming: AcademicPaperHit) {
    let promote_publisher = target.is_preprint && !incoming.is_preprint;

    if promote_publisher {
        // Preserve preprint arXiv ID and OA PDF as fallback before promoting published fields
        let prev_arxiv = target.arxiv_id.clone();
        let prev_pdf = target.pdf_url.clone();
        let prev_abs = target.abstract_text.clone();
        let prev_authors = target.authors.clone();
        let prev_cites = target.citation_count;
        let prev_retracted = target.is_retracted;

        if !incoming.external_id.is_empty() {
            target.external_id = incoming.external_id;
        }
        if !incoming.venue.is_empty() {
            target.venue = incoming.venue;
        }
        if !incoming.doi.is_empty() {
            target.doi = incoming.doi;
        }
        if !incoming.pmid.is_empty() {
            target.pmid = incoming.pmid;
        }
        if !incoming.pmcid.is_empty() {
            target.pmcid = incoming.pmcid;
        }
        if incoming.year.is_some() {
            target.year = incoming.year;
        }
        if !incoming.published_date.is_empty() {
            target.published_date = incoming.published_date;
        }
        if !incoming.url.is_empty() {
            target.url = incoming.url;
        }
        target.source = incoming.source;
        target.is_preprint = false;
        target.is_retracted = prev_retracted || incoming.is_retracted;

        if !incoming.pdf_url.is_empty() {
            target.pdf_url = incoming.pdf_url;
        } else if target.pdf_url.is_empty() {
            target.pdf_url = prev_pdf;
        }
        if target.arxiv_id.is_empty() {
            target.arxiv_id = if !incoming.arxiv_id.is_empty() {
                incoming.arxiv_id
            } else {
                prev_arxiv
            };
        }
        if incoming.abstract_text.len() > prev_abs.len() {
            target.abstract_text = incoming.abstract_text;
        }
        if incoming.authors.len() > prev_authors.len() {
            target.authors = incoming.authors;
        }
        match (prev_cites, incoming.citation_count) {
            (None, Some(c)) => target.citation_count = Some(c),
            (Some(a), Some(b)) if b > a => target.citation_count = Some(b),
            _ => {}
        }
        return;
    }

    if target.doi.is_empty() && !incoming.doi.is_empty() {
        target.doi = incoming.doi;
    }
    if target.pmid.is_empty() && !incoming.pmid.is_empty() {
        target.pmid = incoming.pmid;
    }
    if target.pmcid.is_empty() && !incoming.pmcid.is_empty() {
        target.pmcid = incoming.pmcid;
    }
    if target.arxiv_id.is_empty() && !incoming.arxiv_id.is_empty() {
        target.arxiv_id = incoming.arxiv_id;
    }
    if target.authors.len() < incoming.authors.len() {
        target.authors = incoming.authors;
    }
    if target.venue.is_empty() && !incoming.venue.is_empty() {
        target.venue = incoming.venue;
    }
    if target.year.is_none() && incoming.year.is_some() {
        target.year = incoming.year;
    }
    if target.published_date.len() < incoming.published_date.len() {
        target.published_date = incoming.published_date;
    }
    if target.url.is_empty() && !incoming.url.is_empty() {
        target.url = incoming.url;
    }
    if target.pdf_url.is_empty() && !incoming.pdf_url.is_empty() {
        target.pdf_url = incoming.pdf_url;
    }
    if target.abstract_text.len() < incoming.abstract_text.len() {
        target.abstract_text = incoming.abstract_text;
    }
    target.is_retracted = target.is_retracted || incoming.is_retracted;
    match (target.citation_count, incoming.citation_count) {
        (None, Some(c)) => target.citation_count = Some(c),
        (Some(a), Some(b)) if b > a => target.citation_count = Some(b),
        _ => {}
    }
}

/// Deduplicates paper hits using:
/// 1. Canonical keys (`doi`, `pmid`, `arxiv` base ID, normalized title),
/// 2. Fallback fuzzy match: **first-author surname exact match AND stopword-stripped title Jaccard >= 0.90**,
/// merging publisher metadata over preprints.
pub fn deduplicate_paper_hits(raw_hits: Vec<AcademicPaperHit>) -> Vec<AcademicPaperHit> {
    let mut merged: Vec<AcademicPaperHit> = Vec::new();
    let mut key_to_idx: HashMap<String, usize> = HashMap::new();

    for mut hit in raw_hits {
        if hit.title.trim().is_empty() {
            continue;
        }
        if hit.pdf_url.is_empty() && !hit.arxiv_id.is_empty() {
            hit.pdf_url = format!("https://arxiv.org/pdf/{}.pdf", hit.arxiv_id);
        }

        let keys = canonical_dedup_keys(&hit);
        let mut existing_idx = keys.iter().find_map(|k| key_to_idx.get(k).copied());

        // Fallback fuzzy dedup: exact first-author surname + stopword-stripped title Jaccard >= 0.90
        if existing_idx.is_none() {
            if let Some(in_surname) = extract_first_author_surname(&hit.authors) {
                for (idx, prev) in merged.iter().enumerate() {
                    if let Some(prev_surname) = extract_first_author_surname(&prev.authors) {
                        if prev_surname == in_surname
                            && title_jaccard_similarity(&prev.title, &hit.title) >= 0.90
                        {
                            existing_idx = Some(idx);
                            break;
                        }
                    }
                }
            }
        }

        if let Some(idx) = existing_idx {
            enrich_hit(&mut merged[idx], hit);
            for k in canonical_dedup_keys(&merged[idx]) {
                key_to_idx.entry(k).or_insert(idx);
            }
        } else {
            let idx = merged.len();
            for k in keys {
                key_to_idx.insert(k, idx);
            }
            merged.push(hit);
        }
    }

    merged
}

pub fn resolve_sources_for_domain(
    explicit_sources: Option<Vec<String>>,
    domain: Option<&str>,
) -> Vec<String> {
    if let Some(list) = explicit_sources {
        let mut clean = Vec::new();
        for s in list {
            let norm = s.trim().to_ascii_lowercase();
            if matches!(
                norm.as_str(),
                "pubmed"
                    | "europepmc"
                    | "openalex"
                    | "crossref"
                    | "arxiv"
                    | "biorxiv"
                    | "medrxiv"
                    | "semantic_scholar"
            ) && !clean.contains(&norm)
            {
                clean.push(norm);
            }
        }
        if !clean.is_empty() {
            return clean;
        }
    }

    let routed: &[&str] = match domain.map(str::trim).unwrap_or("").to_ascii_lowercase().as_str() {
        "biomedical" => &["pubmed", "europepmc", "openalex", "biorxiv", "crossref"],
        "cs_physics" => &["arxiv", "openalex", "semantic_scholar", "crossref"],
        "preprints" => &["arxiv", "biorxiv", "medrxiv", "europepmc"],
        "cross_disciplinary" => &["openalex", "crossref", "europepmc", "arxiv", "semantic_scholar"],
        "exhaustive" => &[
            "pubmed",
            "europepmc",
            "openalex",
            "crossref",
            "arxiv",
            "biorxiv",
            "medrxiv",
            "semantic_scholar",
        ],
        _ => DEFAULT_SOURCES,
    };
    routed.iter().map(|s| s.to_string()).collect()
}

fn compute_local_relevance(query: &str, hit: &AcademicPaperHit) -> f64 {
    let q_tokens = title_content_tokens(query);
    if q_tokens.is_empty() {
        return 0.5;
    }
    let title_lc = hit.title.to_ascii_lowercase();
    let abs_lc = hit.abstract_text.to_ascii_lowercase();

    let mut weighted_hits = 0.0;
    for tok in &q_tokens {
        if title_lc.contains(tok.as_str()) {
            weighted_hits += 1.0;
        } else if abs_lc.contains(tok.as_str()) {
            weighted_hits += 0.55;
        }
    }
    let phrase_bonus = if query.trim().len() >= 6 && title_lc.contains(&query.trim().to_ascii_lowercase()) {
        0.2
    } else {
        0.0
    };
    ((weighted_hits / q_tokens.len() as f64) + phrase_bonus).clamp(0.0, 1.0)
}

fn compute_recency_score(hit: &AcademicPaperHit, current_year: i64) -> f64 {
    let yr = hit
        .year
        .or_else(|| hit.published_date.get(0..4).and_then(|s| s.parse::<i64>().ok()));
    match yr {
        Some(y) => {
            let age = (current_year - y).max(0) as f64;
            (1.0 / (1.0 + age * 0.35)).clamp(0.0, 1.0)
        }
        None => 0.25,
    }
}

fn compute_citation_score(cites: Option<i64>) -> f64 {
    let c = cites.unwrap_or(0).max(0) as f64;
    ((1.0 + c).ln() / 9.0).clamp(0.0, 1.0)
}

/// Ranks deduplicated hits according to `sort` (`"relevance"` | `"date"` | `"citations"` | `"combined"`),
/// applying `RELEVANCE_FLOOR = 0.30` pool protection when sorting by `date` or `citations`.
pub fn rank_paper_hits(mut hits: Vec<AcademicPaperHit>, query: &str, sort: Option<&str>) -> Vec<AcademicPaperHit> {
    let current_year = Utc::now().year() as i64;
    let sort_mode = match sort.map(str::trim).unwrap_or("combined").to_ascii_lowercase().as_str() {
        "relevance" => "relevance",
        "date" => "date",
        "citations" => "citations",
        _ => "combined",
    };

    for h in &mut hits {
        h.relevance_score = Some(compute_local_relevance(query, h));
    }

    let has_relevant_pool = !query.trim().is_empty()
        && hits
            .iter()
            .any(|h| h.relevance_score.unwrap_or(0.0) >= RELEVANCE_FLOOR);

    hits.sort_by(|a, b| {
        let ra = a.relevance_score.unwrap_or(0.0);
        let rb = b.relevance_score.unwrap_or(0.0);

        match sort_mode {
            "relevance" => rb
                .partial_cmp(&ra)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| b.published_date.cmp(&a.published_date)),
            "date" => {
                let tier_a = !has_relevant_pool || ra >= RELEVANCE_FLOOR;
                let tier_b = !has_relevant_pool || rb >= RELEVANCE_FLOOR;
                tier_b
                    .cmp(&tier_a)
                    .then_with(|| b.published_date.cmp(&a.published_date))
                    .then_with(|| b.citation_count.unwrap_or(0).cmp(&a.citation_count.unwrap_or(0)))
            }
            "citations" => {
                let tier_a = !has_relevant_pool || ra >= RELEVANCE_FLOOR;
                let tier_b = !has_relevant_pool || rb >= RELEVANCE_FLOOR;
                tier_b
                    .cmp(&tier_a)
                    .then_with(|| b.citation_count.unwrap_or(0).cmp(&a.citation_count.unwrap_or(0)))
                    .then_with(|| b.published_date.cmp(&a.published_date))
            }
            _ => {
                // Combined: 0.5*relevance + 0.3*recency + 0.2*citations
                let sa = 0.5 * ra
                    + 0.3 * compute_recency_score(a, current_year)
                    + 0.2 * compute_citation_score(a.citation_count);
                let sb = 0.5 * rb
                    + 0.3 * compute_recency_score(b, current_year)
                    + 0.2 * compute_citation_score(b.citation_count);
                sb.partial_cmp(&sa)
                    .unwrap_or(std::cmp::Ordering::Equal)
                    .then_with(|| b.published_date.cmp(&a.published_date))
            }
        }
    });

    hits
}

pub async fn search_academic_papers(
    payload: AcademicSearchInput,
    creds: &SearchApiCredentials,
) -> AcademicSearchResponse {
    let query = payload.query.trim().to_string();
    let limit = payload.limit_per_source.unwrap_or(8).clamp(1, 25);
    let from_date = payload
        .from_date
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);

    let sources = resolve_sources_for_domain(payload.sources, payload.domain.as_deref());

    if query.is_empty() {
        return AcademicSearchResponse {
            query,
            sources_queried: sources,
            results: Vec::new(),
            errors: Vec::new(),
        };
    }

    let mut handles = Vec::with_capacity(sources.len());
    for src in &sources {
        let src_name = src.clone();
        let q = query.clone();
        let fd = from_date.clone();
        let c = creds.clone();
        handles.push(tokio::spawn(async move {
            let res = match src_name.as_str() {
                "pubmed" => search_pubmed(&q, limit, fd.as_deref(), &c).await,
                "europepmc" => search_europepmc(&q, limit, fd.as_deref(), &c).await,
                "openalex" => search_openalex(&q, limit, fd.as_deref(), &c).await,
                "crossref" => search_crossref(&q, limit, fd.as_deref(), &c).await,
                "arxiv" => search_arxiv(&q, limit, fd.as_deref(), &c).await,
                "biorxiv" => search_biorxiv_server("biorxiv", &q, limit, fd.as_deref(), &c).await,
                "medrxiv" => search_biorxiv_server("medrxiv", &q, limit, fd.as_deref(), &c).await,
                "semantic_scholar" => search_semantic_scholar(&q, limit, fd.as_deref(), &c).await,
                _ => Ok(Vec::new()),
            };
            (src_name, res)
        }));
    }

    let mut all_hits = Vec::new();
    let mut errors = Vec::new();
    for h in handles {
        match h.await {
            Ok((_src, Ok(hits))) => all_hits.extend(hits),
            Ok((src, Err(e))) => errors.push(AcademicSourceError {
                source: src,
                message: e.to_string(),
            }),
            Err(join_err) => errors.push(AcademicSourceError {
                source: "runtime".to_string(),
                message: join_err.to_string(),
            }),
        }
    }

    let deduped = deduplicate_paper_hits(all_hits);
    let results = rank_paper_hits(deduped, &query, payload.sort.as_deref());

    AcademicSearchResponse {
        query,
        sources_queried: sources,
        results,
        errors,
    }
}

// ============================================================
// Native Login-Free Helpers: MeSH Lookup, Paper-by-ID & ID Converter
// ============================================================

/// Queries PubMed MeSH controlled vocabulary (`db=mesh`) for biomedical query expansion.
pub async fn lookup_mesh_terms(
    term: &str,
    limit: Option<u32>,
    creds: &SearchApiCredentials,
) -> Result<Vec<MeshTermEntry>> {
    let trimmed = term.trim();
    if trimmed.is_empty() {
        return Ok(Vec::new());
    }
    let max_n = limit.unwrap_or(8).clamp(1, 20);
    let client = build_search_client(12, creds.mailto.as_deref())?;

    let mut esearch_url = format!(
        "https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi?db=mesh&retmode=json&retmax={max_n}&tool=orion-studio&term={}",
        urlencoding::encode(trimmed)
    );
    if let Some(ref key) = creds.ncbi_api_key {
        esearch_url.push_str(&format!("&api_key={}", urlencoding::encode(key)));
    }
    if let Some(ref email) = creds.mailto {
        esearch_url.push_str(&format!("&email={}", urlencoding::encode(email)));
    }

    let resp = client.get(&esearch_url).send().await?;
    if !resp.status().is_success() {
        return Err(anyhow!("MeSH esearch HTTP {}", resp.status().as_u16()));
    }
    let val: Value = resp.json().await?;
    let ids: Vec<String> = val
        .pointer("/esearchresult/idlist")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(String::from)
                .collect()
        })
        .unwrap_or_default();
    if ids.is_empty() {
        return Ok(Vec::new());
    }

    let mut esummary_url = format!(
        "https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esummary.fcgi?db=mesh&retmode=json&tool=orion-studio&id={}",
        ids.join(",")
    );
    if let Some(ref key) = creds.ncbi_api_key {
        esummary_url.push_str(&format!("&api_key={}", urlencoding::encode(key)));
    }
    let sum_resp = client.get(&esummary_url).send().await?;
    if !sum_resp.status().is_success() {
        return Err(anyhow!("MeSH esummary HTTP {}", sum_resp.status().as_u16()));
    }
    let sum_val: Value = sum_resp.json().await?;

    let mut out = Vec::new();
    for id in ids {
        let Some(rec) = sum_val.pointer(&format!("/result/{id}")) else {
            continue;
        };
        let ui = rec
            .get("ds_meshui")
            .and_then(Value::as_str)
            .unwrap_or(&id)
            .trim()
            .to_string();
        let terms: Vec<String> = rec
            .get("ds_meshterms")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(Value::as_str)
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
                    .collect()
            })
            .unwrap_or_default();
        let name = terms.first().cloned().unwrap_or_else(|| ui.clone());
        let entry_terms = if terms.len() > 1 {
            terms[1..].to_vec()
        } else {
            Vec::new()
        };
        let scope_note = rec
            .get("ds_scopenote")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();
        let tree_numbers: Vec<String> = rec
            .get("ds_idxlinks")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(|x| x.get("treenum").and_then(Value::as_str))
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
                    .collect()
            })
            .unwrap_or_default();

        out.push(MeshTermEntry {
            ui,
            name,
            scope_note,
            entry_terms,
            tree_numbers,
        });
    }
    Ok(out)
}

/// Evaluates title cross-check similarity for citation verification (flags `title_mismatch` if `< 0.70`).
pub fn evaluate_paper_title_check(
    paper_title: &str,
    expected_title: Option<&str>,
) -> (Option<f64>, bool) {
    let Some(exp) = expected_title.map(str::trim).filter(|s| !s.is_empty()) else {
        return (None, false);
    };
    let sim = title_jaccard_similarity(paper_title, exp);
    (Some(sim), sim < 0.70)
}

/// Resolves a single paper by DOI, PMID, PMCID, arXiv ID, OpenAlex ID, or URL,
/// optionally cross-checking against `expected_title` to catch `DOI_MISMATCH`.
pub async fn get_paper_by_id(
    identifier: &str,
    expected_title: Option<&str>,
    creds: &SearchApiCredentials,
) -> Result<PaperLookupResult> {
    let raw = identifier.trim();
    if raw.is_empty() {
        return Err(anyhow!("文献标识符不能为空"));
    }
    let client = build_search_client(12, creds.mailto.as_deref())?;
    let mut found_hit: Option<AcademicPaperHit> = None;

    // 1. DOI-first lookup (OpenAlex -> CrossRef)
    if let Some(doi) = openalex::extract_doi(raw) {
        let mut oa_url = format!(
            "https://api.openalex.org/works/https://doi.org/{}",
            urlencoding::encode(&doi)
        );
        if let Some(ref email) = creds.mailto {
            oa_url.push_str(&format!("?mailto={}", urlencoding::encode(email)));
        }
        if let Ok(resp) = client.get(&oa_url).send().await {
            if resp.status().is_success() {
                if let Ok(val) = resp.json::<Value>().await {
                    found_hit = parse_openalex_work_hit(&val);
                }
            }
        }
        if found_hit.is_none() {
            let mut cr_url = format!(
                "https://api.crossref.org/works/{}",
                urlencoding::encode(&doi)
            );
            if let Some(ref email) = creds.mailto {
                cr_url.push_str(&format!("?mailto={}", urlencoding::encode(email)));
            }
            if let Ok(resp) = client.get(&cr_url).send().await {
                if resp.status().is_success() {
                    if let Ok(val) = resp.json::<Value>().await {
                        if let Some(msg) = val.get("message") {
                            found_hit = parse_crossref_item(msg);
                        }
                    }
                }
            }
        }
    }

    // 2. PMID lookup
    if found_hit.is_none() {
        if let Some(pmid) = pubmed::extract_pmid(raw) {
            let mut url = format!(
                "https://eutils.ncbi.nlm.nih.gov/entrez/eutils/efetch.fcgi?db=pubmed&retmode=xml&tool=orion-studio&id={pmid}"
            );
            if let Some(ref key) = creds.ncbi_api_key {
                url.push_str(&format!("&api_key={}", urlencoding::encode(key)));
            }
            if let Ok(resp) = client.get(&url).send().await {
                if resp.status().is_success() {
                    if let Ok(xml) = resp.text().await {
                        found_hit = parse_pubmed_efetch_xml(&xml).into_iter().next();
                    }
                }
            }
        }
    }

    // 3. PMCID lookup via Europe PMC
    if found_hit.is_none() {
        if let Some(pmcid) = pubmed::extract_pmcid(raw) {
            let url = format!(
                "https://www.ebi.ac.uk/europepmc/webservices/rest/search?query=PMCID:{pmcid}&resultType=core&format=json&pageSize=1"
            );
            if let Ok(resp) = client.get(&url).send().await {
                if resp.status().is_success() {
                    if let Ok(val) = resp.json::<Value>().await {
                        found_hit = parse_europepmc_json(&val).into_iter().next();
                    }
                }
            }
        }
    }

    // 4. arXiv ID lookup
    if found_hit.is_none() {
        if let Some(aid) = openalex::extract_arxiv_id(raw) {
            let url = format!(
                "https://export.arxiv.org/api/query?id_list={}",
                urlencoding::encode(&aid)
            );
            if let Ok(resp) = client.get(&url).send().await {
                if resp.status().is_success() {
                    if let Ok(xml) = resp.text().await {
                        found_hit = parse_arxiv_atom_xml(&xml, None).into_iter().next();
                    }
                }
            }
        }
    }

    // 5. OpenAlex Work ID (`W...`)
    if found_hit.is_none() {
        let short = openalex::short_openalex_id(raw);
        if short.starts_with('W') && short[1..].chars().all(|c| c.is_ascii_digit()) {
            let mut url = format!("https://api.openalex.org/works/{short}");
            if let Some(ref email) = creds.mailto {
                url.push_str(&format!("?mailto={}", urlencoding::encode(email)));
            }
            if let Ok(resp) = client.get(&url).send().await {
                if resp.status().is_success() {
                    if let Ok(val) = resp.json::<Value>().await {
                        found_hit = parse_openalex_work_hit(&val);
                    }
                }
            }
        }
    }

    if let Some(paper) = found_hit {
        let (title_similarity, title_mismatch) =
            evaluate_paper_title_check(&paper.title, expected_title);
        let message = if title_mismatch {
            format!(
                "DOI/ID 对应标题与预期不符（Jaccard 相似度 {:.2} < 0.70），请核验是否存在引用错配",
                title_similarity.unwrap_or(0.0)
            )
        } else {
            "已核验并拉取文献元数据".to_string()
        };
        Ok(PaperLookupResult {
            found: true,
            identifier: raw.to_string(),
            paper: Some(paper),
            title_similarity,
            title_mismatch,
            message,
        })
    } else {
        Ok(PaperLookupResult {
            found: false,
            identifier: raw.to_string(),
            paper: None,
            title_similarity: None,
            title_mismatch: false,
            message: "未在 OpenAlex / CrossRef / PubMed / Europe PMC / arXiv 中找到匹配文献"
                .to_string(),
        })
    }
}

/// Converts between PMID, PMCID, and DOI using the free NCBI PMC ID Converter API.
pub async fn convert_article_ids(
    ids: Vec<String>,
    creds: &SearchApiCredentials,
) -> Result<Vec<ConvertedArticleId>> {
    let cleaned: Vec<String> = ids
        .into_iter()
        .map(|s| openalex::strip_doi_prefix(s.trim()))
        .filter(|s| !s.is_empty())
        .take(50)
        .collect();
    if cleaned.is_empty() {
        return Ok(Vec::new());
    }

    let client = build_search_client(12, creds.mailto.as_deref())?;
    let email = creds
        .mailto
        .as_deref()
        .unwrap_or("orion-studio@users.noreply.github.com");
    let url = format!(
        "https://pmc.ncbi.nlm.nih.gov/tools/idconv/api/v1/articles/?ids={}&format=json&tool=orion-studio&email={}",
        urlencoding::encode(&cleaned.join(",")),
        urlencoding::encode(email)
    );

    let resp = client.get(&url).send().await?;
    if !resp.status().is_success() {
        return Err(anyhow!("PMC ID Converter HTTP {}", resp.status().as_u16()));
    }
    let val: Value = resp.json().await?;
    let records = val
        .get("records")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();

    let mut out = Vec::with_capacity(records.len());
    for rec in records {
        let input_id = rec
            .get("requested-id")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let status = rec
            .get("status")
            .and_then(Value::as_str)
            .unwrap_or("ok")
            .to_string();
        let message = rec
            .get("errmsg")
            .and_then(Value::as_str)
            .map(String::from);
        let pmid = rec
            .get("pmid")
            .and_then(|v| {
                v.as_str()
                    .map(String::from)
                    .or_else(|| v.as_i64().map(|n| n.to_string()))
            })
            .filter(|s| !s.trim().is_empty());
        let pmcid = rec
            .get("pmcid")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .map(String::from);
        let doi = rec
            .get("doi")
            .and_then(Value::as_str)
            .map(openalex::strip_doi_prefix)
            .filter(|s| !s.is_empty());

        out.push(ConvertedArticleId {
            input_id,
            pmid,
            pmcid,
            doi,
            status,
            message,
        });
    }
    Ok(out)
}

/// Formats verified academic hits into a concise prompt grounding block for LLM synthesis.
pub fn format_hits_for_ai_context(hits: &[AcademicPaperHit], max_hits: usize) -> String {
    let mut out = String::new();
    for (idx, h) in hits.iter().take(max_hits).enumerate() {
        let authors_str = if h.authors.len() > 5 {
            format!("{} et al.", h.authors[..5].join(", "))
        } else {
            h.authors.join(", ")
        };
        let abs_compact: String = h.abstract_text.chars().take(460).collect();
        let mut flags = Vec::new();
        if h.is_preprint {
            flags.push("[PREPRINT]");
        }
        if h.is_retracted {
            flags.push("[RETRACTED]");
        }
        let flag_prefix = if flags.is_empty() {
            String::new()
        } else {
            format!("{} ", flags.join(" "))
        };
        out.push_str(&format!(
            "[{}] {}{} ({}; {})\n",
            idx + 1,
            flag_prefix,
            h.title,
            if h.venue.is_empty() { &h.source } else { &h.venue },
            if h.published_date.is_empty() {
                h.year.map(|y| y.to_string()).unwrap_or_default()
            } else {
                h.published_date.clone()
            }
        ));
        if !authors_str.is_empty() {
            out.push_str(&format!("  Authors: {authors_str}\n"));
        }
        let mut ids = Vec::new();
        if !h.doi.is_empty() {
            ids.push(format!("DOI: {}", h.doi));
        }
        if !h.pmid.is_empty() {
            ids.push(format!("PMID: {}", h.pmid));
        }
        if !h.pmcid.is_empty() {
            ids.push(format!("PMCID: {}", h.pmcid));
        }
        if !h.arxiv_id.is_empty() {
            ids.push(format!("arXiv: {}", h.arxiv_id));
        }
        if !ids.is_empty() {
            out.push_str(&format!("  IDs: {} | URL: {}\n", ids.join(", "), h.url));
        } else if !h.url.is_empty() {
            out.push_str(&format!("  URL: {}\n", h.url));
        }
        if !h.pdf_url.is_empty() {
            out.push_str(&format!("  OA PDF: {}\n", h.pdf_url));
        }
        if !abs_compact.is_empty() {
            out.push_str(&format!("  Abstract: {abs_compact}\n"));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn test_parse_pubmed_efetch_xml_and_retraction_flag() {
        let xml = r#"
        <PubmedArticleSet>
          <PubmedArticle>
            <MedlineCitation>
              <PMID Version="1">38999999</PMID>
              <Article>
                <Journal>
                  <Title>Nature Medicine</Title>
                  <ISOAbbreviation>Nat Med</ISOAbbreviation>
                  <JournalIssue>
                    <PubDate><Year>2025</Year><Month>Mar</Month><Day>14</Day></PubDate>
                  </JournalIssue>
                </Journal>
                <ArticleTitle>Foundation <i>models</i> &amp; clinical genomics.</ArticleTitle>
                <Abstract>
                  <AbstractText Label="BACKGROUND">Genomic foundation models scale across tissues.</AbstractText>
                  <AbstractText Label="RESULTS">Zero-shot variant effect prediction improved.</AbstractText>
                </Abstract>
                <AuthorList>
                  <Author><LastName>Zhang</LastName><ForeName>Wei</ForeName></Author>
                  <Author><LastName>Smith</LastName><ForeName>Jane</ForeName></Author>
                </AuthorList>
                <PublicationTypeList>
                  <PublicationType>Journal Article</PublicationType>
                </PublicationTypeList>
              </Article>
            </MedlineCitation>
            <PubmedData>
              <ArticleIdList>
                <ArticleId IdType="pubmed">38999999</ArticleId>
                <ArticleId IdType="doi">10.1038/s41591-025-00001-x</ArticleId>
                <ArticleId IdType="pmc">PMC11223344</ArticleId>
              </ArticleIdList>
            </PubmedData>
          </PubmedArticle>
        </PubmedArticleSet>
        "#;

        let hits = parse_pubmed_efetch_xml(xml);
        assert_eq!(hits.len(), 1);
        let h = &hits[0];
        assert_eq!(h.pmid, "38999999");
        assert_eq!(h.pmcid, "PMC11223344");
        assert_eq!(h.doi, "10.1038/s41591-025-00001-x");
        assert!(!h.is_retracted);
        assert!(!h.is_preprint);
    }

    #[test]
    fn test_jaccard_dedup_and_publisher_over_preprint_merge() {
        let preprint = AcademicPaperHit {
            external_id: "arxiv:2502.12345v1".into(),
            title: "Scalable Sparse Attention for Long-Context Scientific Reasoning".into(),
            authors: vec!["Alice Chen".into(), "Bob Lee".into()],
            venue: "arXiv".into(),
            year: Some(2025),
            published_date: "2025-02-01".into(),
            doi: "10.48550/arXiv.2502.12345".into(),
            pmid: String::new(),
            pmcid: String::new(),
            arxiv_id: "2502.12345v1".into(),
            url: "https://arxiv.org/abs/2502.12345v1".into(),
            pdf_url: "https://arxiv.org/pdf/2502.12345v1.pdf".into(),
            abstract_text: "Short preprint abstract.".into(),
            citation_count: Some(3),
            source: "arxiv".into(),
            is_retracted: false,
            is_preprint: true,
            relevance_score: None,
        };

        // Published version with different DOI and slightly punctuated title (Jaccard >= 0.90) + same first-author surname ("Chen")
        let published = AcademicPaperHit {
            external_id: "doi:10.1038/s41586-025-09999-z".into(),
            title: "Scalable sparse attention for long context scientific reasoning.".into(),
            authors: vec!["A. Chen".into(), "B. Lee".into(), "C. Wang".into()],
            venue: "Nature".into(),
            year: Some(2025),
            published_date: "2025-09-10".into(),
            doi: "10.1038/s41586-025-09999-z".into(),
            pmid: "40001234".into(),
            pmcid: String::new(),
            arxiv_id: String::new(),
            url: "https://doi.org/10.1038/s41586-025-09999-z".into(),
            pdf_url: String::new(), // Publisher paywalled; should keep arXiv OA PDF!
            abstract_text: "Full peer-reviewed abstract with comprehensive ablation benchmarks.".into(),
            citation_count: Some(47),
            source: "crossref".into(),
            is_retracted: false,
            is_preprint: false,
            relevance_score: None,
        };

        let merged = deduplicate_paper_hits(vec![preprint, published]);
        assert_eq!(merged.len(), 1, "Preprint and published version must merge into 1");
        let m = &merged[0];
        assert!(!m.is_preprint, "Publisher metadata must take precedence over preprint");
        assert_eq!(m.venue, "Nature");
        assert_eq!(m.doi, "10.1038/s41586-025-09999-z");
        assert_eq!(m.pmid, "40001234");
        assert_eq!(m.arxiv_id, "2502.12345v1");
        assert_eq!(m.pdf_url, "https://arxiv.org/pdf/2502.12345v1.pdf");
        assert_eq!(m.citation_count, Some(47));
        assert_eq!(m.authors.len(), 3);
    }

    #[test]
    fn test_domain_routing_biorxiv_parser_and_title_mismatch() {
        let bio_sources = resolve_sources_for_domain(None, Some("biomedical"));
        assert!(bio_sources.contains(&"pubmed".to_string()));
        assert!(bio_sources.contains(&"biorxiv".to_string()));

        let cs_sources = resolve_sources_for_domain(None, Some("cs_physics"));
        assert!(cs_sources.contains(&"arxiv".to_string()));
        assert!(!cs_sources.contains(&"pubmed".to_string()));

        let biorxiv_payload = json!({
            "collection": [{
                "doi": "10.1101/2025.02.15.638111",
                "title": "Single-cell transformer atlas across human organs",
                "authors": "Lin, M.; Zhang, W.",
                "date": "2025-02-16",
                "version": "2",
                "category": "bioinformatics",
                "abstract": "A multimodal foundation model trained on 20 million single cells."
            }]
        });
        let parsed = parse_biorxiv_json(&biorxiv_payload, "biorxiv", Some("single cell transformer"));
        assert_eq!(parsed.len(), 1);
        assert!(parsed[0].is_preprint);
        assert!(parsed[0].pdf_url.contains("biorxiv.org/content/10.1101/2025.02.15.638111v2.full.pdf"));

        // DOI mismatch detection
        let (sim_ok, mis_ok) = evaluate_paper_title_check(
            "Attention Is All You Need",
            Some("Attention is all you need."),
        );
        assert!(!mis_ok);
        assert!(sim_ok.unwrap() >= 0.99);

        let (sim_bad, mis_bad) = evaluate_paper_title_check(
            "Quantum Error Correction in Superconducting Qubits",
            Some("Attention Is All You Need"),
        );
        assert!(mis_bad);
        assert!(sim_bad.unwrap() < 0.70);
    }

    #[test]
    fn test_rank_paper_hits_relevance_floor_protects_citation_sort() {
        let relevant = AcademicPaperHit {
            external_id: "doi:10.1/rel".into(),
            title: "Sparse Attention Transformer for Long Context".into(),
            authors: vec!["Alice Chen".into()],
            venue: "ICML".into(),
            year: Some(2025),
            published_date: "2025-05-01".into(),
            doi: "10.1/rel".into(),
            pmid: String::new(),
            pmcid: String::new(),
            arxiv_id: String::new(),
            url: String::new(),
            pdf_url: String::new(),
            abstract_text: "Sparse attention improves long context scaling.".into(),
            citation_count: Some(15),
            source: "openalex".into(),
            is_retracted: false,
            is_preprint: false,
            relevance_score: None,
        };
        let off_topic_highly_cited = AcademicPaperHit {
            external_id: "doi:10.1/off".into(),
            title: "Unrelated Agricultural Yield Survey".into(),
            authors: vec!["Bob Roe".into()],
            venue: "Agronomy".into(),
            year: Some(2025),
            published_date: "2025-06-01".into(),
            doi: "10.1/off".into(),
            pmid: String::new(),
            pmcid: String::new(),
            arxiv_id: String::new(),
            url: String::new(),
            pdf_url: String::new(),
            abstract_text: "Soil moisture and fertilizer analysis.".into(),
            citation_count: Some(5000),
            source: "openalex".into(),
            is_retracted: false,
            is_preprint: false,
            relevance_score: None,
        };

        let ranked = rank_paper_hits(
            vec![off_topic_highly_cited, relevant],
            "sparse attention transformer",
            Some("citations"),
        );
        assert_eq!(ranked[0].external_id, "doi:10.1/rel");
    }

    #[test]
    fn test_parse_openalex_and_crossref_filter_figshare_and_datasets() {
        let oa_body = json!({
            "results": [
                {
                    "id": "https://openalex.org/W7200000001",
                    "display_name": "Codes of PV-Refined framework",
                    "type": "software",
                    "doi": "https://doi.org/10.6084/m9.figshare.32681988",
                    "primary_location": { "source": { "display_name": "Figshare", "type": "repository" } },
                    "authorships": [{ "author": { "display_name": "Xinyi Chen" } }]
                },
                {
                    "id": "https://openalex.org/W7000001",
                    "display_name": "Foundation models for single-cell biology",
                    "type": "article",
                    "publication_year": 2026,
                    "doi": "https://doi.org/10.1038/s41592-026-00001-1",
                    "primary_location": { "source": { "display_name": "Nature Methods" } },
                    "authorships": [{ "author": { "display_name": "Xin Chen" } }]
                }
            ]
        });
        let oa_hits = parse_openalex_json(&oa_body);
        assert_eq!(oa_hits.len(), 1);
        assert_eq!(oa_hits[0].external_id, "W7000001");

        let cr_body = json!({
            "message": {
                "items": [
                    {
                        "type": "dataset",
                        "DOI": "10.5281/zenodo.999999",
                        "title": ["Raw sequencing count matrix"],
                        "container-title": ["Zenodo"]
                    },
                    {
                        "type": "journal-article",
                        "DOI": "10.6084/m9.figshare.123456",
                        "title": ["Supplementary code package"],
                        "container-title": ["Figshare"]
                    },
                    {
                        "type": "journal-article",
                        "DOI": "10.1038/s41586-026-00002-2",
                        "title": ["Spatial proteomics across human tissues"],
                        "container-title": ["Nature"],
                        "author": [{ "given": "Xin", "family": "Chen" }]
                    }
                ]
            }
        });
        let cr_hits = parse_crossref_json(&cr_body);
        assert_eq!(cr_hits.len(), 1);
        assert_eq!(cr_hits[0].doi, "10.1038/s41586-026-00002-2");
    }

    #[test]
    fn test_academic_search_preserves_partial_date_precision_without_padding() {
        // PubMed: month-only and year-only PubDate
        let pm_xml = r#"
        <PubmedArticleSet>
          <PubmedArticle>
            <MedlineCitation>
              <PMID Version="1">60000001</PMID>
              <Article>
                <Journal><JournalIssue><PubDate><Year>2026</Year><Month>Nov</Month></PubDate></JournalIssue></Journal>
                <ArticleTitle>PubMed month precision paper</ArticleTitle>
              </Article>
            </MedlineCitation>
          </PubmedArticle>
          <PubmedArticle>
            <MedlineCitation>
              <PMID Version="1">60000002</PMID>
              <Article>
                <Journal><JournalIssue><PubDate><Year>2024</Year></PubDate></JournalIssue></Journal>
                <ArticleTitle>PubMed year precision paper</ArticleTitle>
              </Article>
            </MedlineCitation>
          </PubmedArticle>
        </PubmedArticleSet>
        "#;
        let pm_hits = parse_pubmed_efetch_xml(pm_xml);
        assert_eq!(pm_hits.len(), 2);
        assert_eq!(pm_hits[0].published_date, "2026-11");
        assert_eq!(pm_hits[1].published_date, "2024");

        // OpenAlex: year-only when publication_date missing
        let oa_body = json!({
            "results": [{
                "id": "https://openalex.org/W8000001",
                "display_name": "OpenAlex year only paper",
                "type": "article",
                "publication_year": 2025,
                "doi": "https://doi.org/10.1038/s41592-025-80001-1",
                "primary_location": { "source": { "display_name": "Nature Methods" } }
            }]
        });
        let oa_hits = parse_openalex_json(&oa_body);
        assert_eq!(oa_hits.len(), 1);
        assert_eq!(oa_hits[0].published_date, "2025");

        // CrossRef: [year, month] and [year] date-parts without -01/-01-01 padding, plus dedup upgrade
        let cr_body = json!({
            "message": {
                "items": [
                    {
                        "type": "journal-article",
                        "DOI": "10.1038/s41586-026-80002-1",
                        "title": ["CrossRef month precision paper"],
                        "container-title": ["Nature"],
                        "published": { "date-parts": [[2026, 11]] },
                        "author": [{ "given": "Xin", "family": "Chen" }]
                    },
                    {
                        "type": "journal-article",
                        "DOI": "10.1038/s41586-024-80003-1",
                        "title": ["CrossRef year precision paper"],
                        "container-title": ["Nature"],
                        "published": { "date-parts": [[2024]] },
                        "author": [{ "given": "Xin", "family": "Chen" }]
                    }
                ]
            }
        });
        let cr_hits = parse_crossref_json(&cr_body);
        assert_eq!(cr_hits.len(), 2);
        assert_eq!(cr_hits[0].published_date, "2026-11");
        assert_eq!(cr_hits[1].published_date, "2024");

        // Deduplicating a year-only OpenAlex hit with a full-date CrossRef hit upgrades published_date
        let oa_year_only = AcademicPaperHit {
            external_id: "W8000002".into(),
            title: "Precision Date Merge Check".into(),
            authors: vec!["Xin Chen".into()],
            venue: "Nature".into(),
            year: Some(2026),
            published_date: "2026".into(),
            doi: "10.1038/s41586-026-80004-1".into(),
            pmid: String::new(),
            pmcid: String::new(),
            arxiv_id: String::new(),
            url: String::new(),
            pdf_url: String::new(),
            abstract_text: String::new(),
            citation_count: None,
            source: "openalex".into(),
            is_retracted: false,
            is_preprint: false,
            relevance_score: None,
        };
        let cr_full = AcademicPaperHit {
            external_id: "doi:10.1038/s41586-026-80004-1".into(),
            title: "Precision Date Merge Check".into(),
            authors: vec!["Xin Chen".into()],
            venue: "Nature".into(),
            year: Some(2026),
            published_date: "2026-11-19".into(),
            doi: "10.1038/s41586-026-80004-1".into(),
            pmid: String::new(),
            pmcid: String::new(),
            arxiv_id: String::new(),
            url: String::new(),
            pdf_url: String::new(),
            abstract_text: String::new(),
            citation_count: None,
            source: "crossref".into(),
            is_retracted: false,
            is_preprint: false,
            relevance_score: None,
        };
        let merged = deduplicate_paper_hits(vec![oa_year_only, cr_full]);
        assert_eq!(merged.len(), 1);
        assert_eq!(merged[0].published_date, "2026-11-19");
    }
}
