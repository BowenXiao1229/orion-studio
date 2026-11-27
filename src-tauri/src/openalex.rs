use std::collections::{HashMap, HashSet};
use std::time::Duration;

use anyhow::{anyhow, Context, Result};
use reqwest::Client;
use serde_json::Value;

use crate::core_models::OpenAlexAuthorCandidate;

#[derive(Debug, Clone)]
pub struct OpenAlexAuthorMetrics {
    pub h_index: i64,
    pub works_count: i64,
    pub citations_count: i64,
    pub affiliation: Option<String>,
    pub orcid: Option<String>,
}

#[derive(Debug, Clone)]
pub struct OpenAlexWorkRecord {
    pub external_id: String,
    pub title: String,
    pub authors: Vec<String>,
    pub venue: String,
    pub year: Option<i64>,
    pub published_date: String,
    pub doi: String,
    pub url: String,
    pub pdf_url: String,
    pub abstract_text: String,
}

/// Extended OpenAlex author search result carrying medical-domain metadata & name alternatives
/// (useful when bridging Chinese-script scholars to their English PubMed/OpenAlex profiles).
#[derive(Debug, Clone)]
pub struct OpenAlexAuthorEnriched {
    pub candidate: OpenAlexAuthorCandidate,
    pub all_affiliations: Vec<String>,
    pub name_alternatives: Vec<String>,
    pub is_biomedical: bool,
}

fn build_client(timeout_secs: u64, mailto: Option<&str>) -> Result<Client> {
    let ua = match mailto.map(str::trim).filter(|s| !s.is_empty()) {
        Some(email) => format!("OrionStudio/{} (mailto:{email})", env!("CARGO_PKG_VERSION")),
        None => format!("OrionStudio/{}", env!("CARGO_PKG_VERSION")),
    };
    Client::builder()
        .user_agent(ua)
        .timeout(Duration::from_secs(timeout_secs))
        .build()
        .context("Failed to construct reqwest HTTP client")
}

fn append_mailto(url: &str, mailto: Option<&str>) -> String {
    match mailto.map(str::trim).filter(|s| !s.is_empty()) {
        Some(email) => {
            let sep = if url.contains('?') { '&' } else { '?' };
            format!("{url}{sep}mailto={}", urlencoding::encode(email))
        }
        None => url.to_string(),
    }
}

pub fn short_openalex_id(raw: &str) -> String {
    let trimmed = raw.trim().trim_end_matches('/');
    if let Some(idx) = trimmed.rfind('/') {
        let tail = &trimmed[idx + 1..];
        if tail.starts_with('A')
            || tail.starts_with('W')
            || tail.starts_with('S')
            || tail.starts_with('I')
        {
            return tail.to_string();
        }
    }
    trimmed.to_string()
}

pub fn short_orcid(raw: &str) -> String {
    let trimmed = raw.trim().trim_end_matches('/');
    let stripped = [
        "https://orcid.org/",
        "http://orcid.org/",
        "orcid.org/",
    ]
    .iter()
    .find_map(|prefix| trimmed.strip_prefix(prefix))
    .unwrap_or(trimmed);
    // Reject placeholder ORCID (e.g., 0000-0000-0000-0000)
    if stripped == "0000-0000-0000-0000" {
        return String::new();
    }
    stripped.to_string()
}

pub fn strip_doi_prefix(raw: &str) -> String {
    let trimmed = raw.trim();
    for prefix in [
        "https://doi.org/",
        "http://doi.org/",
        "https://dx.doi.org/",
        "http://dx.doi.org/",
        "doi:",
        "DOI:",
    ] {
        if let Some(rest) = trimmed.strip_prefix(prefix) {
            return rest.trim().to_string();
        }
    }
    trimmed.to_string()
}

fn contains_cjk(s: &str) -> bool {
    s.chars()
        .any(|c| ('\u{4E00}'..='\u{9FFF}').contains(&c) || ('\u{3400}'..='\u{4DBF}').contains(&c))
}

fn extract_orcid_like(input: &str) -> Option<String> {
    let clean = short_orcid(input);
    let b = clean.as_bytes();
    if b.len() == 19
        && b[4] == b'-'
        && b[9] == b'-'
        && b[14] == b'-'
        && b[0..4].iter().all(|c| c.is_ascii_digit())
        && b[5..9].iter().all(|c| c.is_ascii_digit())
        && b[10..14].iter().all(|c| c.is_ascii_digit())
        && b[15..18].iter().all(|c| c.is_ascii_digit())
        && (b[18].is_ascii_digit() || b[18] == b'X' || b[18] == b'x')
    {
        return Some(clean.to_ascii_uppercase());
    }
    None
}

fn is_middle_initial(tok: &str) -> bool {
    let has_dot = tok.ends_with('.');
    let clean = tok.trim_matches(|c: char| c == '.' || c == '-');
    if clean.is_empty() || !clean.chars().all(|c| c.is_ascii_alphabetic()) {
        return false;
    }
    clean.len() == 1
        || (clean.len() == 2 && (has_dot || clean.chars().all(|c| c.is_ascii_uppercase())))
}

/// Splits a free-text query such as `"David Hunter Sydney"` or `"Chuanju Liu, Yale"`
/// into `(author_name, optional_context_hint)`.
pub fn split_name_and_context(query: &str) -> (String, Option<String>) {
    let trimmed = query.trim();
    for sep in [',', '，', '|', '/', ';', '；'] {
        if let Some((left, right)) = trimmed.split_once(sep) {
            let l = left.trim();
            let r = right.trim();
            if !l.is_empty() && !r.is_empty() {
                return (l.to_string(), Some(r.to_string()));
            }
        }
    }

    let tokens: Vec<&str> = trimmed.split_whitespace().collect();
    if tokens.len() >= 3 {
        if tokens.len() == 3 && is_middle_initial(tokens[1]) {
            return (trimmed.to_string(), None);
        }
        let split_at = if tokens.len() >= 4 && is_middle_initial(tokens[1]) {
            3
        } else {
            2
        };
        return (
            tokens[..split_at].join(" "),
            Some(tokens[split_at..].join(" ")),
        );
    }
    (trimmed.to_string(), None)
}

/// Filters out obvious institutional-name pollution in OpenAlex Chinese searches
/// (e.g. institutional entity names returned as authors).
fn looks_like_cjk_institution_noise(display_name: &str) -> bool {
    let trimmed = display_name.trim();
    if !contains_cjk(trimmed) {
        return false;
    }
    let cjk_count = trimmed
        .chars()
        .filter(|c| ('\u{4E00}'..='\u{9FFF}').contains(c))
        .count();
    if cjk_count >= 6 {
        return true;
    }
    for noise in ["大学", "学院", "医院", "研究", "中心", "局", "部", "委", "协会", "公司"] {
        if trimmed.contains(noise) {
            return true;
        }
    }
    false
}

/// Reconstructs plaintext abstract from OpenAlex's `abstract_inverted_index` JSON object.
pub fn reconstruct_abstract(inverted_index: &Value) -> String {
    let Some(map) = inverted_index.as_object() else {
        return String::new();
    };
    if map.is_empty() {
        return String::new();
    }

    let mut tokens: Vec<(usize, &str)> = Vec::new();
    for (word, positions) in map {
        if let Some(arr) = positions.as_array() {
            for pos in arr {
                if let Some(idx) = pos.as_u64() {
                    tokens.push((idx as usize, word.as_str()));
                }
            }
        }
    }
    tokens.sort_unstable_by_key(|(idx, _)| *idx);
    tokens
        .into_iter()
        .map(|(_, w)| w)
        .collect::<Vec<_>>()
        .join(" ")
}

/// Computes local relevance score (0..=100), matched topic names, and best-matching topic ID.
pub fn score_relevance(
    title: &str,
    abstract_text: &str,
    topics: &[(String, String, Vec<String>)],
    global_keywords: &[String],
) -> (i64, Vec<String>, Option<String>) {
    let title_lc = title.to_lowercase();
    let abstract_lc = abstract_text.to_lowercase();

    let mut score: i64 = 20;
    let mut matched_topics: Vec<String> = Vec::new();
    let mut seen_topics: HashSet<String> = HashSet::new();
    let mut best_topic_id: Option<String> = None;
    let mut best_topic_hits: i64 = 0;
    let mut matched_keywords: HashSet<String> = HashSet::new();

    for (topic_id, topic_name, keywords) in topics {
        let mut topic_points = 0i64;
        for kw in keywords {
            let kw_lc = kw.trim().to_lowercase();
            if kw_lc.is_empty() {
                continue;
            }
            let in_title = title_lc.contains(&kw_lc);
            let in_abs = abstract_lc.contains(&kw_lc);
            if in_title || in_abs {
                if in_title {
                    topic_points += 24;
                } else {
                    topic_points += 12;
                }
                if matched_keywords.insert(kw_lc) {
                    score += if in_title { 22 } else { 11 };
                }
            }
        }
        // Also check topic name itself (useful for Chinese or concise English topic names)
        let name_lc = topic_name.trim().to_lowercase();
        if !name_lc.is_empty() && (title_lc.contains(&name_lc) || abstract_lc.contains(&name_lc)) {
            topic_points += 18;
            if matched_keywords.insert(name_lc) {
                score += 18;
            }
        }
        if topic_points > 0 {
            if seen_topics.insert(topic_name.clone()) {
                matched_topics.push(topic_name.clone());
            }
            if topic_points > best_topic_hits {
                best_topic_hits = topic_points;
                best_topic_id = Some(topic_id.clone());
            }
        }
    }

    for kw in global_keywords {
        let kw_lc = kw.trim().to_lowercase();
        if kw_lc.is_empty() || matched_keywords.contains(&kw_lc) {
            continue;
        }
        if title_lc.contains(&kw_lc) {
            matched_keywords.insert(kw_lc);
            score += 18;
        } else if abstract_lc.contains(&kw_lc) {
            matched_keywords.insert(kw_lc);
            score += 9;
        }
    }

    (score.clamp(0, 100), matched_topics, best_topic_id)
}

fn parse_work_value(w: &Value) -> Option<OpenAlexWorkRecord> {
    let raw_id = w.get("id").and_then(Value::as_str).unwrap_or_default();
    let title = w
        .get("display_name")
        .or_else(|| w.get("title"))
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim()
        .to_string();
    if title.is_empty() {
        return None;
    }

    let doi = w
        .get("doi")
        .and_then(Value::as_str)
        .map(strip_doi_prefix)
        .unwrap_or_default();

    let external_id = if !raw_id.is_empty() {
        short_openalex_id(raw_id)
    } else if !doi.is_empty() {
        format!("doi:{}", doi.to_lowercase())
    } else {
        return None;
    };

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
        .or_else(|| w.pointer("/host_venue/display_name"))
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim()
        .to_string();

    let year = w.get("publication_year").and_then(Value::as_i64);
    let published_date = w
        .get("publication_date")
        .and_then(Value::as_str)
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .or_else(|| year.map(|y| format!("{y}-01-01")))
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
        .pointer("/open_access/oa_url")
        .or_else(|| w.pointer("/best_oa_location/pdf_url"))
        .or_else(|| w.pointer("/primary_location/pdf_url"))
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim()
        .to_string();

    let abstract_text = w
        .get("abstract_inverted_index")
        .map(reconstruct_abstract)
        .unwrap_or_default();

    Some(OpenAlexWorkRecord {
        external_id,
        title,
        authors,
        venue,
        year,
        published_date,
        doi,
        url,
        pdf_url,
        abstract_text,
    })
}

fn parse_author_enriched(
    item: &Value,
    affiliation_hint: Option<&str>,
) -> Option<OpenAlexAuthorEnriched> {
    let openalex_id = item
        .get("id")
        .and_then(Value::as_str)
        .map(short_openalex_id)
        .unwrap_or_default();
    if openalex_id.is_empty() {
        return None;
    }

    let display_name = item
        .get("display_name")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim()
        .to_string();
    if display_name.is_empty() || looks_like_cjk_institution_noise(&display_name) {
        return None;
    }

    let mut all_affiliations: Vec<String> = Vec::new();
    let mut seen_affs: HashSet<String> = HashSet::new();
    if let Some(arr) = item.get("last_known_institutions").and_then(Value::as_array) {
        for inst in arr {
            if let Some(name) = inst.get("display_name").and_then(Value::as_str) {
                let clean = name.trim().to_string();
                if !clean.is_empty() && seen_affs.insert(clean.to_ascii_lowercase()) {
                    all_affiliations.push(clean);
                }
            }
        }
    }
    if let Some(arr) = item.get("affiliations").and_then(Value::as_array) {
        for aff in arr {
            if let Some(name) = aff.pointer("/institution/display_name").and_then(Value::as_str) {
                let clean = name.trim().to_string();
                if !clean.is_empty() && seen_affs.insert(clean.to_ascii_lowercase()) {
                    all_affiliations.push(clean);
                }
            }
        }
    }

    // Prefer an affiliation matching the user's affiliation hint (fixes OpenAlex showing visiting/secondary inst)
    let affiliation = affiliation_hint
        .map(|h| h.trim().to_ascii_lowercase())
        .filter(|h| !h.is_empty())
        .and_then(|hint_lc| {
            all_affiliations
                .iter()
                .find(|a| a.to_ascii_lowercase().contains(&hint_lc))
                .cloned()
        })
        .or_else(|| all_affiliations.first().cloned())
        .unwrap_or_default();

    let orcid = item
        .get("orcid")
        .and_then(Value::as_str)
        .map(short_orcid)
        .unwrap_or_default();
    let h_index = item
        .pointer("/summary_stats/h_index")
        .and_then(Value::as_i64)
        .unwrap_or(0);
    let works_count = item
        .get("works_count")
        .and_then(Value::as_i64)
        .unwrap_or(0);
    let citations_count = item
        .get("cited_by_count")
        .and_then(Value::as_i64)
        .unwrap_or(0);

    let mut is_biomedical = false;
    let mut topics: Vec<String> = Vec::new();
    if let Some(arr) = item.get("topics").and_then(Value::as_array) {
        for t in arr.iter().take(6) {
            if let Some(domain) = t.pointer("/domain/display_name").and_then(Value::as_str) {
                let d_lc = domain.to_ascii_lowercase();
                if d_lc.contains("health") || d_lc.contains("life") {
                    is_biomedical = true;
                }
            }
            if let Some(field) = t.pointer("/field/display_name").and_then(Value::as_str) {
                let f_lc = field.to_ascii_lowercase();
                if f_lc.contains("medicine")
                    || f_lc.contains("immunology")
                    || f_lc.contains("biochem")
                    || f_lc.contains("neuroscience")
                    || f_lc.contains("pharmacology")
                    || f_lc.contains("health")
                {
                    is_biomedical = true;
                }
            }
            if let Some(name) = t.get("display_name").and_then(Value::as_str) {
                if topics.len() < 5 {
                    topics.push(name.to_string());
                }
            }
        }
    }
    if topics.is_empty() {
        topics = item
            .get("x_concepts")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(|t| t.get("display_name").and_then(Value::as_str))
                    .map(String::from)
                    .take(5)
                    .collect()
            })
            .unwrap_or_default();
    }

    let name_alternatives: Vec<String> = item
        .get("display_name_alternatives")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .take(10)
                .collect()
        })
        .unwrap_or_default();

    Some(OpenAlexAuthorEnriched {
        candidate: OpenAlexAuthorCandidate {
            openalex_id,
            display_name,
            affiliation,
            orcid,
            h_index,
            works_count,
            citations_count,
            topics,
        },
        all_affiliations,
        name_alternatives,
        is_biomedical,
    })
}

async fn fetch_openalex_json(client: &Client, url: &str) -> Result<Value> {
    let resp = client
        .get(url)
        .send()
        .await
        .context("Failed to reach OpenAlex API")?;
    let status = resp.status();
    if !status.is_success() {
        let body = resp.text().await.unwrap_or_default();
        if status.as_u16() == 429 {
            return Err(anyhow!(
                "OpenAlex 今日匿名配额受限 (HTTP 429)，建议在设置中填写 OpenAlex 邮箱或切换 PubMed 医学检索"
            ));
        }
        let snippet: String = body.chars().take(180).collect();
        return Err(anyhow!("OpenAlex API failed with HTTP {status}: {snippet}"));
    }
    resp.json()
        .await
        .context("Failed to parse OpenAlex JSON response")
}

async fn lookup_institution_ids(
    client: &Client,
    institution_query: &str,
    mailto: Option<&str>,
) -> Vec<String> {
    let trimmed = institution_query.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }
    let base = format!(
        "https://api.openalex.org/institutions?search={}&per-page=3",
        urlencoding::encode(trimmed)
    );
    let url = append_mailto(&base, mailto);
    let Ok(body) = fetch_openalex_json(client, &url).await else {
        return Vec::new();
    };
    body.get("results")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|i| i.get("id").and_then(Value::as_str))
                .map(short_openalex_id)
                .filter(|id| id.starts_with('I'))
                .collect()
        })
        .unwrap_or_default()
}

/// Discovers author IDs via `/works?search=...` when `/authors?search=` returns 0 results
/// (e.g. `"Jane Smith genomics"` or `"Wei Chen robotics"`).
async fn discover_authors_via_works(
    client: &Client,
    full_query: &str,
    name_hint: &str,
    mailto: Option<&str>,
) -> Vec<OpenAlexAuthorEnriched> {
    let base = format!(
        "https://api.openalex.org/works?search={}&sort=cited_by_count:desc&per-page=10",
        urlencoding::encode(full_query)
    );
    let url = append_mailto(&base, mailto);
    let Ok(body) = fetch_openalex_json(client, &url).await else {
        return Vec::new();
    };
    let name_tokens: Vec<String> = name_hint
        .split_whitespace()
        .map(|s| s.to_ascii_lowercase())
        .filter(|s| s.len() >= 2)
        .collect();
    if name_tokens.is_empty() {
        return Vec::new();
    }

    let mut author_ids: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    if let Some(works) = body.get("results").and_then(Value::as_array) {
        for w in works {
            if let Some(authorships) = w.get("authorships").and_then(Value::as_array) {
                for a in authorships {
                    let aname = a
                        .pointer("/author/display_name")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_ascii_lowercase();
                    let matches = name_tokens.iter().any(|t| aname.contains(t))
                        && (name_tokens.len() == 1
                            || name_tokens.iter().filter(|t| aname.contains(t.as_str())).count() >= 1);
                    if matches {
                        if let Some(raw_id) = a.pointer("/author/id").and_then(Value::as_str) {
                            let short = short_openalex_id(raw_id);
                            if short.starts_with('A') && seen.insert(short.clone()) {
                                author_ids.push(short);
                                if author_ids.len() >= 8 {
                                    break;
                                }
                            }
                        }
                    }
                }
            }
            if author_ids.len() >= 8 {
                break;
            }
        }
    }

    if author_ids.is_empty() {
        return Vec::new();
    }
    let filter_ids = author_ids.join("|");
    let fetch_url = append_mailto(
        &format!(
            "https://api.openalex.org/authors?filter=openalex_id:{}&per-page=10",
            urlencoding::encode(&filter_ids)
        ),
        mailto,
    );
    let Ok(authors_body) = fetch_openalex_json(client, &fetch_url).await else {
        return Vec::new();
    };
    authors_body
        .get("results")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|item| parse_author_enriched(item, None))
                .collect()
        })
        .unwrap_or_default()
}

fn insert_enriched_authors(
    map: &mut HashMap<String, OpenAlexAuthorEnriched>,
    items: Vec<OpenAlexAuthorEnriched>,
) {
    for item in items {
        map.entry(item.candidate.openalex_id.clone())
            .or_insert(item);
    }
}

/// Enhanced OpenAlex author search supporting cross-disciplinary scholar disambiguation:
/// 1. Direct ORCID lookup (`0000-0002-...`).
/// 2. Explicit or inline `Name + Institution / Specialty` queries (`"Jane Smith Stanford"`,
///    `"Wei Chen robotics"`) via OpenAlex institution ID resolution and `/works` author discovery.
/// 3. Expanded `per-page=15`, multi-affiliation matching, and CJK institutional-noise filtering + Romanized alternative lookup.
pub async fn search_authors_enhanced(
    query: &str,
    affiliation: Option<&str>,
    mailto: Option<&str>,
) -> Result<Vec<OpenAlexAuthorEnriched>> {
    let trimmed = query.trim();
    if trimmed.is_empty() {
        return Ok(Vec::new());
    }
    let client = build_client(20, mailto)?;

    // 1. Direct ORCID lookup
    if let Some(orcid) = extract_orcid_like(trimmed) {
        let url = append_mailto(
            &format!(
                "https://api.openalex.org/authors?filter=orcid:{}&per-page=5",
                urlencoding::encode(&orcid)
            ),
            mailto,
        );
        let body = fetch_openalex_json(&client, &url).await?;
        let out = body
            .get("results")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(|item| parse_author_enriched(item, affiliation))
                    .collect()
            })
            .unwrap_or_default();
        return Ok(out);
    }

    let explicit_aff = affiliation.map(str::trim).filter(|s| !s.is_empty());
    let (name_part, inline_context) = if explicit_aff.is_some() {
        (trimmed.to_string(), None)
    } else {
        split_name_and_context(trimmed)
    };
    let effective_context = explicit_aff
        .map(String::from)
        .or(inline_context);

    let mut collected: HashMap<String, OpenAlexAuthorEnriched> = HashMap::new();

    // 2. If we have an institution/context hint (explicit OR inline like "David Hunter Sydney"),
    // resolve institution IDs first and query `search=name&filter=affiliations.institution.id:...`
    if let Some(ref ctx) = effective_context {
        let inst_ids = lookup_institution_ids(&client, ctx, mailto).await;
        if !inst_ids.is_empty() {
            let filter_inst = inst_ids.join("|");
            let base = format!(
                "https://api.openalex.org/authors?search={}&filter=affiliations.institution.id:{}&sort=cited_by_count:desc&per-page=12",
                urlencoding::encode(&name_part),
                urlencoding::encode(&filter_inst)
            );
            let url = append_mailto(&base, mailto);
            if let Ok(body) = fetch_openalex_json(&client, &url).await {
                let parsed: Vec<OpenAlexAuthorEnriched> = body
                    .get("results")
                    .and_then(Value::as_array)
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|it| parse_author_enriched(it, Some(ctx)))
                            .collect()
                    })
                    .unwrap_or_default();
                insert_enriched_authors(&mut collected, parsed);
            }
        }

        // Also run works-based author discovery for specialty/institution queries (e.g. "Wei Chen robotics")
        if collected.len() < 4 {
            let via_works = discover_authors_via_works(
                &client,
                &format!("{name_part} {ctx}"),
                &name_part,
                mailto,
            )
            .await;
            insert_enriched_authors(&mut collected, via_works);
        }
    }

    // 3. Standard author name search (using `name_part` instead of raw `Name + Institution`!)
    if collected.len() < 6 {
        let base = format!(
            "https://api.openalex.org/authors?search={}&per-page=15",
            urlencoding::encode(&name_part)
        );
        let url = append_mailto(&base, mailto);
        match fetch_openalex_json(&client, &url).await {
            Ok(body) => {
                let parsed: Vec<OpenAlexAuthorEnriched> = body
                    .get("results")
                    .and_then(Value::as_array)
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|it| parse_author_enriched(it, effective_context.as_deref()))
                            .collect()
                    })
                    .unwrap_or_default();
                insert_enriched_authors(&mut collected, parsed);
            }
            Err(e) if collected.is_empty() => return Err(e),
            Err(_) => {}
        }
    }

    // 4. Chinese scholar bridge: if query contains CJK and OpenAlex returned Chinese profiles with
    // Latin `display_name_alternatives` or ORCIDs, look up the Latin profile so SCI papers & citations appear!
    if contains_cjk(&name_part) {
        let latin_alts: Vec<String> = collected
            .values()
            .flat_map(|e| e.name_alternatives.iter())
            .filter(|alt| {
                !contains_cjk(alt)
                    && alt.split_whitespace().count() >= 2
                    && alt.chars().all(|c| c.is_ascii_alphabetic() || c == ' ' || c == '-' || c == '.')
            })
            .take(2)
            .cloned()
            .collect();
        for alt in latin_alts {
            let url = append_mailto(
                &format!(
                    "https://api.openalex.org/authors?search={}&sort=cited_by_count:desc&per-page=5",
                    urlencoding::encode(&alt)
                ),
                mailto,
            );
            if let Ok(body) = fetch_openalex_json(&client, &url).await {
                let parsed: Vec<OpenAlexAuthorEnriched> = body
                    .get("results")
                    .and_then(Value::as_array)
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|it| parse_author_enriched(it, effective_context.as_deref()))
                            .collect()
                    })
                    .unwrap_or_default();
                insert_enriched_authors(&mut collected, parsed);
            }
        }
    }

    // Filter out completely unrelated fuzzy name hits when the query is a Latin person name
    // (e.g. OpenAlex returning "Jie Yang" when searching "Wei Wang" + "Peking Union").
    let name_tokens_lc: Vec<String> = if !contains_cjk(&name_part) {
        name_part
            .split_whitespace()
            .map(|t| t.trim_matches(|c: char| !c.is_alphanumeric()).to_ascii_lowercase())
            .filter(|t| t.len() >= 2)
            .collect()
    } else {
        Vec::new()
    };

    // Rank candidates: affiliation/topic context match > biomedical relevance > citations & works
    let ctx_lc = effective_context.as_deref().map(|s| s.to_ascii_lowercase());
    let mut ranked: Vec<(i64, OpenAlexAuthorEnriched)> = collected
        .into_values()
        .filter(|entry| {
            if name_tokens_lc.is_empty() {
                return true;
            }
            let hay = format!(
                "{} {}",
                entry.candidate.display_name,
                entry.name_alternatives.join(" ")
            )
            .to_ascii_lowercase();
            // Require at least the surname (last token) or first token (Chinese order) to match
            name_tokens_lc.iter().any(|tok| hay.contains(tok))
        })
        .map(|entry| {
            let mut score = (entry.candidate.citations_count.min(200_000) / 100)
                + (entry.candidate.works_count.min(2_000) * 2)
                + (entry.candidate.h_index * 5);

            if let Some(ref ctx) = ctx_lc {
                let aff_hit = entry
                    .all_affiliations
                    .iter()
                    .any(|a| a.to_ascii_lowercase().contains(ctx));
                let topic_hit = entry
                    .candidate
                    .topics
                    .iter()
                    .any(|t| t.to_ascii_lowercase().contains(ctx));
                if aff_hit {
                    score += 10_000;
                }
                if topic_hit {
                    score += 6_000;
                }
            }
            if entry.is_biomedical {
                score += 200;
            }
            if !entry.candidate.orcid.is_empty() {
                score += 150;
            }
            (score, entry)
        })
        .collect();

    ranked.sort_by(|a, b| b.0.cmp(&a.0));
    Ok(ranked.into_iter().take(12).map(|(_, e)| e).collect())
}

/// Backward-compatible OpenAlex author search (upgraded with Name+Affiliation splitting,
/// ORCID lookup, CJK noise filtering, and expanded pagination).
pub async fn search_authors(
    query: &str,
    mailto: Option<&str>,
) -> Result<Vec<OpenAlexAuthorCandidate>> {
    let enriched = search_authors_enhanced(query, None, mailto).await?;
    Ok(enriched.into_iter().map(|e| e.candidate).collect())
}

/// Fetches OpenAlex author records matching an explicit affiliation filter.
pub async fn search_authors_with_affiliation(
    query: &str,
    affiliation: Option<&str>,
    mailto: Option<&str>,
) -> Result<Vec<OpenAlexAuthorCandidate>> {
    let enriched = search_authors_enhanced(query, affiliation, mailto).await?;
    Ok(enriched.into_iter().map(|e| e.candidate).collect())
}

/// Looks up a single OpenAlex author profile by ORCID (useful for enriching PubMed candidates
/// with exact h-index and global citation metrics).
pub async fn fetch_author_by_orcid(
    orcid: &str,
    mailto: Option<&str>,
) -> Result<Option<OpenAlexAuthorCandidate>> {
    let clean = short_orcid(orcid);
    if clean.is_empty() {
        return Ok(None);
    }
    let client = build_client(15, mailto)?;
    let url = append_mailto(
        &format!(
            "https://api.openalex.org/authors?filter=orcid:{}&per-page=1",
            urlencoding::encode(&clean)
        ),
        mailto,
    );
    let body = fetch_openalex_json(&client, &url).await?;
    Ok(body
        .get("results")
        .and_then(Value::as_array)
        .and_then(|arr| arr.first())
        .and_then(|item| parse_author_enriched(item, None))
        .map(|e| e.candidate))
}

pub async fn fetch_author_metrics(
    openalex_id: &str,
    mailto: Option<&str>,
) -> Result<OpenAlexAuthorMetrics> {
    let short_id = short_openalex_id(openalex_id);
    let client = build_client(20, mailto)?;
    let url = append_mailto(
        &format!(
            "https://api.openalex.org/authors/{}",
            urlencoding::encode(&short_id)
        ),
        mailto,
    );
    let body = fetch_openalex_json(&client, &url).await?;
    Ok(OpenAlexAuthorMetrics {
        h_index: body
            .pointer("/summary_stats/h_index")
            .and_then(Value::as_i64)
            .unwrap_or(0),
        works_count: body.get("works_count").and_then(Value::as_i64).unwrap_or(0),
        citations_count: body
            .get("cited_by_count")
            .and_then(Value::as_i64)
            .unwrap_or(0),
        affiliation: body
            .pointer("/last_known_institutions/0/display_name")
            .or_else(|| body.pointer("/affiliations/0/institution/display_name"))
            .and_then(Value::as_str)
            .map(|s| s.to_string()),
        orcid: body
            .get("orcid")
            .and_then(Value::as_str)
            .map(short_orcid)
            .filter(|s| !s.is_empty()),
    })
}

pub async fn fetch_author_works(
    openalex_id: &str,
    from_date: &str,
    mailto: Option<&str>,
) -> Result<Vec<OpenAlexWorkRecord>> {
    let short_id = short_openalex_id(openalex_id);
    let client = build_client(22, mailto)?;
    let base = format!(
        "https://api.openalex.org/works?filter=author.id:{},from_publication_date:{}&sort=publication_date:desc&per-page=15",
        urlencoding::encode(&short_id),
        urlencoding::encode(from_date)
    );
    let url = append_mailto(&base, mailto);

    let body = fetch_openalex_json(&client, &url).await?;
    let results = body
        .get("results")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();

    Ok(results.iter().filter_map(parse_work_value).collect())
}

/// Detects a DOI in arbitrary text/URL (e.g. `10.1038/s41586-024-00001-x`).
pub fn extract_doi(input: &str) -> Option<String> {
    let trimmed = input.trim();
    if let Some(pos) = trimmed.find("10.") {
        let rest = &trimmed[pos..];
        let candidate: String = rest
            .chars()
            .take_while(|c| !c.is_whitespace() && !matches!(c, '"' | '\'' | '<' | '>' | ')'))
            .collect();
        let cleaned = candidate.trim_end_matches(|c| matches!(c, '.' | ',' | ';' | ':'));
        if let Some(slash) = cleaned.find('/') {
            let prefix_digits = &cleaned[3..slash];
            if prefix_digits.len() >= 4
                && prefix_digits.chars().all(|c| c.is_ascii_digit())
                && slash + 1 < cleaned.len()
            {
                return Some(cleaned.to_string());
            }
        }
    }
    None
}

/// Detects an arXiv identifier in a URL or string (e.g. `2405.12345` or `2405.12345v2`).
pub fn extract_arxiv_id(input: &str) -> Option<String> {
    let lower = input.to_lowercase();
    for marker in ["arxiv.org/abs/", "arxiv.org/pdf/", "arxiv:"] {
        if let Some(pos) = lower.find(marker) {
            let start = pos + marker.len();
            let rest = &input[start..];
            let token: String = rest
                .chars()
                .take_while(|c| !c.is_whitespace() && !matches!(c, '?' | '#' | '"' | '\''))
                .collect();
            let cleaned = token
                .trim_end_matches(".pdf")
                .trim_end_matches('/')
                .to_string();
            if cleaned.len() >= 7 && cleaned.chars().next().is_some_and(|c| c.is_ascii_digit()) {
                return Some(cleaned);
            }
        }
    }
    None
}

/// Fast (6s timeout) lookup for quick paper capture by DOI, arXiv ID, or OpenAlex Work URL.
/// Gracefully returns `None` if offline, unmatched, or input is a plain title.
/// (PubMed URL / PMID / PMCID resolution is handled by `crate::pubmed::lookup_paper_by_input`.)
pub async fn lookup_paper_by_input(
    url_or_title: &str,
    mailto: Option<&str>,
) -> Option<OpenAlexWorkRecord> {
    let client = build_client(6, mailto).ok()?;

    // 1. DOI lookup via OpenAlex
    if let Some(doi) = extract_doi(url_or_title) {
        let endpoint = append_mailto(
            &format!(
                "https://api.openalex.org/works/https://doi.org/{}",
                urlencoding::encode(&doi)
            ),
            mailto,
        );
        if let Ok(resp) = client.get(&endpoint).send().await {
            if resp.status().is_success() {
                if let Ok(val) = resp.json::<Value>().await {
                    if let Some(rec) = parse_work_value(&val) {
                        return Some(rec);
                    }
                }
            }
        }
    }

    // 2. arXiv lookup (via DataCite arXiv DOI on OpenAlex, then arXiv Atom XML fallback)
    if let Some(arxiv_id) = extract_arxiv_id(url_or_title) {
        let base_id = arxiv_id
            .split('v')
            .next()
            .unwrap_or(&arxiv_id)
            .to_string();
        let doi_url = format!("10.48550/arXiv.{base_id}");
        let endpoint = append_mailto(
            &format!(
                "https://api.openalex.org/works/https://doi.org/{}",
                urlencoding::encode(&doi_url)
            ),
            mailto,
        );
        if let Ok(resp) = client.get(&endpoint).send().await {
            if resp.status().is_success() {
                if let Ok(val) = resp.json::<Value>().await {
                    if let Some(mut rec) = parse_work_value(&val) {
                        if rec.url.is_empty() {
                            rec.url = format!("https://arxiv.org/abs/{arxiv_id}");
                        }
                        if rec.pdf_url.is_empty() {
                            rec.pdf_url = format!("https://arxiv.org/pdf/{arxiv_id}.pdf");
                        }
                        return Some(rec);
                    }
                }
            }
        }
        if let Some(rec) = fetch_arxiv_atom(&client, &arxiv_id).await {
            return Some(rec);
        }
    }

    // 3. Direct OpenAlex work URL (e.g., https://openalex.org/W2741809807)
    if url_or_title.to_lowercase().contains("openalex.org/w") {
        let short_id = short_openalex_id(url_or_title);
        if short_id.starts_with('W') {
            let endpoint = append_mailto(
                &format!(
                    "https://api.openalex.org/works/{}",
                    urlencoding::encode(&short_id)
                ),
                mailto,
            );
            if let Ok(resp) = client.get(&endpoint).send().await {
                if resp.status().is_success() {
                    if let Ok(val) = resp.json::<Value>().await {
                        return parse_work_value(&val);
                    }
                }
            }
        }
    }

    None
}

async fn fetch_arxiv_atom(client: &Client, arxiv_id: &str) -> Option<OpenAlexWorkRecord> {
    let url = format!(
        "https://export.arxiv.org/api/query?id_list={}",
        urlencoding::encode(arxiv_id)
    );
    let text = client.get(&url).send().await.ok()?.text().await.ok()?;
    let entry_start = text.find("<entry>")?;
    let entry_end = text[entry_start..].find("</entry>")? + entry_start;
    let entry = &text[entry_start..entry_end];

    let title = extract_xml_tag(entry, "title")?
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    if title.is_empty() {
        return None;
    }

    let summary = extract_xml_tag(entry, "summary")
        .unwrap_or_default()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let published_raw = extract_xml_tag(entry, "published").unwrap_or_default();
    let published_date = published_raw.chars().take(10).collect::<String>();
    let year = published_date.get(0..4).and_then(|s| s.parse::<i64>().ok());

    let mut authors = Vec::new();
    let mut cursor = entry;
    while let Some(pos) = cursor.find("<name>") {
        let after = &cursor[pos + 6..];
        if let Some(end) = after.find("</name>") {
            let name = after[..end].trim();
            if !name.is_empty() {
                authors.push(name.to_string());
            }
            cursor = &after[end + 7..];
        } else {
            break;
        }
    }

    Some(OpenAlexWorkRecord {
        external_id: format!("arxiv:{}", arxiv_id.to_lowercase()),
        title,
        authors,
        venue: "arXiv".to_string(),
        year,
        published_date,
        doi: format!(
            "10.48550/arXiv.{}",
            arxiv_id.split('v').next().unwrap_or(arxiv_id)
        ),
        url: format!("https://arxiv.org/abs/{arxiv_id}"),
        pdf_url: format!("https://arxiv.org/pdf/{arxiv_id}.pdf"),
        abstract_text: summary,
    })
}

fn extract_xml_tag(xml: &str, tag: &str) -> Option<String> {
    let open = format!("<{tag}>");
    let close = format!("</{tag}>");
    let start = xml.find(&open)? + open.len();
    let end = xml[start..].find(&close)? + start;
    Some(xml[start..end].trim().to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn test_reconstruct_abstract() {
        let idx = json!({
            "Sparse": [0],
            "attention": [1],
            "accelerates": [2],
            "long": [3, 6],
            "context": [4],
            "and": [5],
            "sequences.": [7]
        });
        assert_eq!(
            reconstruct_abstract(&idx),
            "Sparse attention accelerates long context and long sequences."
        );
        assert_eq!(reconstruct_abstract(&Value::Null), "");
    }

    #[test]
    fn test_extract_doi_and_arxiv() {
        assert_eq!(
            extract_doi("https://doi.org/10.1038/s41586-024-07123-4"),
            Some("10.1038/s41586-024-07123-4".to_string())
        );
        assert_eq!(
            extract_doi("Check paper 10.1126/science.abc1234."),
            Some("10.1126/science.abc1234".to_string())
        );
        assert_eq!(
            extract_arxiv_id("https://arxiv.org/abs/2405.12345v2"),
            Some("2405.12345v2".to_string())
        );
        assert_eq!(
            extract_arxiv_id("https://arxiv.org/pdf/2501.00123.pdf"),
            Some("2501.00123".to_string())
        );
        assert_eq!(extract_doi("Just a normal paper title"), None);
        assert_eq!(short_orcid("https://orcid.org/0000-0000-0000-0000"), "");
    }

    #[test]
    fn test_split_name_and_context_and_noise() {
        assert_eq!(
            split_name_and_context("Alice Smith Stanford"),
            ("Alice Smith".to_string(), Some("Stanford".to_string()))
        );
        assert_eq!(
            split_name_and_context("Mary B. Johnson"),
            ("Mary B. Johnson".to_string(), None)
        );
        assert_eq!(
            split_name_and_context("Wei Chen, Yale University"),
            ("Wei Chen".to_string(), Some("Yale University".to_string()))
        );
        assert_eq!(
            split_name_and_context("Wei Li MIT"),
            ("Wei Li".to_string(), Some("MIT".to_string()))
        );
        assert!(looks_like_cjk_institution_noise(
            "某研究院重点实验室中心"
        ));
        assert!(!looks_like_cjk_institution_noise("李明"));
        assert!(!looks_like_cjk_institution_noise("欧阳明"));
    }

    #[test]
    fn test_score_relevance() {
        let topics = vec![
            (
                "t1".to_string(),
                "高效基础模型".to_string(),
                vec![
                    "foundation model".to_string(),
                    "sparse attention".to_string(),
                ],
            ),
            (
                "t2".to_string(),
                "单细胞组学".to_string(),
                vec!["single-cell RNA-seq".to_string()],
            ),
        ];
        let (score, matched, best_id) = score_relevance(
            "Single-cell RNA-seq foundation model with sparse attention",
            "We benchmark multimodal representation learning at scale.",
            &topics,
            &["multimodal".to_string()],
        );
        assert!(score >= 80, "expected high score, got {score}");
        assert_eq!(matched.len(), 2);
        assert_eq!(best_id.as_deref(), Some("t1"));
    }
}
