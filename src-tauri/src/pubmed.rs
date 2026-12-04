use std::collections::{HashMap, HashSet};
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use anyhow::{anyhow, Context, Result};
use reqwest::Client;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::sync::Mutex;

use crate::core_models::ScholarSearchCandidate;
use crate::openalex::{self, OpenAlexAuthorEnriched, OpenAlexWorkRecord};

const PUBMED_EUTILS_BASE: &str = "https://eutils.ncbi.nlm.nih.gov/entrez/eutils";
const EUROPE_PMC_SEARCH_URL: &str = "https://www.ebi.ac.uk/europepmc/webservices/rest/search";
const TOOL_NAME: &str = "orion-studio";

/// Generic PubMed MeSH check-tags that carry little research-topic signal.
const GENERIC_MESH_TERMS: &[&str] = &[
    "humans",
    "animals",
    "male",
    "female",
    "mice",
    "rats",
    "adult",
    "middle aged",
    "aged",
    "aged, 80 and over",
    "young adult",
    "adolescent",
    "child",
    "child, preschool",
    "infant",
    "infant, newborn",
    "pregnancy",
    "retrospective studies",
    "prospective studies",
    "cross-sectional studies",
    "cohort studies",
    "case-control studies",
    "follow-up studies",
    "time factors",
    "treatment outcome",
    "risk factors",
    "prognosis",
    "age factors",
    "sex factors",
    "mice, inbred c57bl",
    "mice, knockout",
    "cells, cultured",
    "cell line",
    "cell line, tumor",
    "models, animal",
    "disease models, animal",
    "china",
    "united states",
];

static NCBI_RATE_LIMITER: OnceLock<Mutex<Instant>> = OnceLock::new();

#[derive(Debug, Clone, Default)]
pub struct PubMedOptions {
    pub api_key: Option<String>,
    pub email: Option<String>,
}

impl PubMedOptions {
    pub fn new(api_key: Option<String>, email: Option<String>) -> Self {
        Self {
            api_key: api_key
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty()),
            email: email
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty()),
        }
    }

    fn min_interval(&self) -> Duration {
        // NCBI allows 3 req/s without API key and 10 req/s with API key.
        if self.api_key.is_some() {
            Duration::from_millis(115)
        } else {
            Duration::from_millis(360)
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PubMedAuthorDetail {
    pub full_name: String,
    pub last_name: String,
    pub fore_name: String,
    pub initials: String,
    pub orcid: String,
    pub affiliation: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PubMedSamplePaper {
    pub pmid: String,
    pub title: String,
    pub journal: String,
    pub year: Option<i64>,
    pub doi: String,
    pub url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PubMedWorkRecord {
    pub external_id: String,
    pub pmid: String,
    pub pmcid: String,
    pub title: String,
    pub authors: Vec<String>,
    pub author_details: Vec<PubMedAuthorDetail>,
    pub venue: String,
    pub year: Option<i64>,
    pub published_date: String,
    pub doi: String,
    pub url: String,
    pub pdf_url: String,
    pub abstract_text: String,
    pub mesh_terms: Vec<String>,
    pub keywords: Vec<String>,
    pub citation_count: Option<i64>,
    pub source: String,
}

impl PubMedWorkRecord {
    /// Converts into `OpenAlexWorkRecord` so existing Scholar Patrol / Quick Capture storage can
    /// persist PubMed & Europe PMC papers uniformly.
    pub fn into_work_record(self) -> OpenAlexWorkRecord {
        OpenAlexWorkRecord {
            external_id: self.external_id,
            title: self.title,
            authors: self.authors,
            venue: self.venue,
            year: self.year,
            published_date: self.published_date,
            doi: self.doi,
            url: self.url,
            pdf_url: self.pdf_url,
            abstract_text: self.abstract_text,
        }
    }
}

/// Biomedical scholar search candidate structured to align 1:1 with `ScholarSearchCandidate`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PubMedScholarCandidate {
    pub source: String,
    pub openalex_id: String,
    pub pubmed_query: String,
    pub display_name: String,
    pub affiliation: String,
    pub orcid: String,
    pub h_index: i64,
    pub works_count: i64,
    pub citations_count: i64,
    pub topics: Vec<String>,
    pub recent_journals: Vec<String>,
    pub sample_papers: Vec<PubMedSamplePaper>,
}

impl PubMedScholarCandidate {
    /// Formats `sample_papers` into concise human-readable citations and converts into the
    /// shared `ScholarSearchCandidate` IPC contract (`core_models.rs`).
    pub fn into_scholar_search_candidate(self) -> ScholarSearchCandidate {
        let formatted_samples = self
            .sample_papers
            .into_iter()
            .map(|p| {
                let yr = p
                    .year
                    .map(|y| format!("[{y}] "))
                    .unwrap_or_default();
                let mut meta = Vec::new();
                if !p.journal.is_empty() {
                    meta.push(p.journal);
                }
                if !p.pmid.is_empty() {
                    meta.push(format!("PMID:{}", p.pmid));
                }
                if meta.is_empty() {
                    format!("{yr}{}", p.title)
                } else {
                    format!("{yr}{} ({})", p.title, meta.join(" · "))
                }
            })
            .collect();

        ScholarSearchCandidate {
            source: self.source,
            openalex_id: self.openalex_id,
            pubmed_query: self.pubmed_query,
            display_name: self.display_name,
            affiliation: self.affiliation,
            orcid: self.orcid,
            h_index: self.h_index,
            works_count: self.works_count,
            citations_count: self.citations_count,
            topics: self.topics,
            recent_journals: self.recent_journals,
            sample_papers: formatted_samples,
            avatar_url: String::new(),
            match_reason: String::new(),
            chinese_name: String::new(),
        }
    }
}

async fn throttle_ncbi(opts: &PubMedOptions) {
    let lock = NCBI_RATE_LIMITER.get_or_init(|| Mutex::new(Instant::now() - Duration::from_secs(1)));
    let mut last = lock.lock().await;
    let min_gap = opts.min_interval();
    let elapsed = last.elapsed();
    if elapsed < min_gap {
        tokio::time::sleep(min_gap - elapsed).await;
    }
    *last = Instant::now();
}

fn build_client(timeout_secs: u64, email: Option<&str>) -> Result<Client> {
    let ua = match email.map(str::trim).filter(|s| !s.is_empty()) {
        Some(mail) => format!("OrionStudio/{} (mailto:{mail})", env!("CARGO_PKG_VERSION")),
        None => format!(
            "OrionStudio/{} (academic-research-workbench)",
            env!("CARGO_PKG_VERSION")
        ),
    };
    Client::builder()
        .user_agent(ua)
        .timeout(Duration::from_secs(timeout_secs))
        .build()
        .context("Failed to construct PubMed HTTP client")
}

fn append_ncbi_params(url: &str, opts: &PubMedOptions) -> String {
    let mut out = format!("{url}&tool={TOOL_NAME}");
    if let Some(ref email) = opts.email {
        out.push_str("&email=");
        out.push_str(&urlencoding::encode(email));
    }
    if let Some(ref key) = opts.api_key {
        out.push_str("&api_key=");
        out.push_str(&urlencoding::encode(key));
    }
    out
}

// ============================================================
// Identifier Extraction (PMID, PMCID, ORCID)
// ============================================================

/// Extracts a PubMed ID (PMID) from PubMed/Europe PMC URLs or `PMID: 12345678` strings.
pub fn extract_pmid(input: &str) -> Option<String> {
    let trimmed = input.trim();
    let lower = trimmed.to_ascii_lowercase();

    for marker in [
        "pubmed.ncbi.nlm.nih.gov/",
        "ncbi.nlm.nih.gov/pubmed/",
        "europepmc.org/article/med/",
        "europepmc.org/abstract/med/",
        "pmid:",
        "pmid ",
    ] {
        if let Some(pos) = lower.find(marker) {
            let rest = &trimmed[pos + marker.len()..];
            let digits: String = rest
                .trim_start()
                .chars()
                .take_while(|c| c.is_ascii_digit())
                .collect();
            if (5..=10).contains(&digits.len()) {
                return Some(digits);
            }
        }
    }

    // Bare 7..=9 digit numeric string (typical modern PMID)
    if (7..=9).contains(&trimmed.len()) && trimmed.chars().all(|c| c.is_ascii_digit()) {
        return Some(trimmed.to_string());
    }
    None
}

/// Extracts a PubMed Central ID (e.g. `PMC11234567`) from text or URLs.
/// Scans all occurrences of `"PMC"` so hostnames like `pmc.ncbi.nlm.nih.gov` do not shadow the ID.
pub fn extract_pmcid(input: &str) -> Option<String> {
    let upper = input.to_ascii_uppercase();
    let mut search_from = 0usize;
    while let Some(rel) = upper[search_from..].find("PMC") {
        let start = search_from + rel + 3;
        let rest = &upper[start..];
        let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
        if (5..=10).contains(&digits.len()) {
            return Some(format!("PMC{digits}"));
        }
        search_from = start;
    }
    None
}

/// Extracts an ORCID (`0000-0002-7181-8032` or `0000-0002-7181-803X`) from text or URL.
pub fn extract_orcid(input: &str) -> Option<String> {
    let bytes = input.as_bytes();
    if bytes.len() < 19 {
        return None;
    }
    for start in 0..=bytes.len() - 19 {
        let b = &bytes[start..start + 19];
        if b[4] == b'-'
            && b[9] == b'-'
            && b[14] == b'-'
            && b[0..4].iter().all(|c| c.is_ascii_digit())
            && b[5..9].iter().all(|c| c.is_ascii_digit())
            && b[10..14].iter().all(|c| c.is_ascii_digit())
            && b[15..18].iter().all(|c| c.is_ascii_digit())
            && (b[18].is_ascii_digit() || b[18] == b'X' || b[18] == b'x')
        {
            if let Ok(slice) = std::str::from_utf8(b) {
                let upper = slice.to_ascii_uppercase();
                if upper != "0000-0000-0000-0000" {
                    return Some(upper);
                }
            }
        }
    }
    None
}

pub fn contains_cjk(s: &str) -> bool {
    s.chars()
        .any(|c| ('\u{4E00}'..='\u{9FFF}').contains(&c) || ('\u{3400}'..='\u{4DBF}').contains(&c))
}

// ============================================================
// Query Decomposition & PubMed / Europe PMC Syntax Builders
// ============================================================

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedScholarQuery {
    pub raw: String,
    pub orcid: Option<String>,
    pub is_raw_pubmed_syntax: bool,
    pub author_name: String,
    pub affiliation_hint: Option<String>,
    pub topic_hint: Option<String>,
}

const TOPIC_HINT_WORDS: &[&str] = &[
    "osteoarthritis",
    "orthopedic",
    "orthopedics",
    "orthopaedic",
    "orthopaedics",
    "immunology",
    "oncology",
    "cardiology",
    "neurology",
    "rheumatology",
    "dermatology",
    "hepatology",
    "nephrology",
    "endocrinology",
    "hematology",
    "gastroenterology",
    "pulmonology",
    "respiratory",
    "cancer",
    "tumor",
    "tumour",
    "arthritis",
    "cartilage",
    "synovial",
    "spine",
    "trauma",
    "diabetes",
    "alzheimer",
    "parkinson",
    "stroke",
    "sepsis",
    "covid",
    "vaccine",
    "stem",
    "genomics",
    "proteomics",
    "metabolomics",
    "transcriptomics",
    "microbiome",
    "immunotherapy",
    "crispr",
];

fn looks_like_raw_pubmed_syntax(q: &str) -> bool {
    let lower = q.to_ascii_lowercase();
    lower.contains("[author]")
        || lower.contains("[au]")
        || lower.contains("[auid]")
        || lower.contains("[fau]")
        || lower.contains("[affiliation]")
        || lower.contains("[ad]")
        || lower.contains("[mesh]")
        || lower.contains("[tiab]")
        || lower.contains("[all]")
}

fn is_middle_initial_token(tok: &str) -> bool {
    let has_dot = tok.ends_with('.');
    let clean = tok.trim_matches(|c: char| c == '.' || c == '-');
    if clean.is_empty() || !clean.chars().all(|c| c.is_ascii_alphabetic()) {
        return false;
    }
    // Single-letter middle initial ("B", "B.") or all-caps 2-letter initials ("DJ", "C.J.").
    // Must NOT match 2-letter title-case Chinese surnames like "Li", "Wu", "Xu", "Ma", "He", "Yu", "Hu"!
    clean.len() == 1
        || (clean.len() == 2 && (has_dot || clean.chars().all(|c| c.is_ascii_uppercase())))
}

/// Parses a user's free-text scholar search box into structured author name + optional
/// affiliation/topic hints, supporting ORCID, raw PubMed syntax, `"Name, Affiliation"`,
/// `"First M. Last"`, and `"Name Institution"` inputs.
pub fn parse_scholar_query(query: &str, explicit_affiliation: Option<&str>) -> ParsedScholarQuery {
    let raw = query.trim().to_string();
    let explicit_aff = explicit_affiliation
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);

    if let Some(orcid) = extract_orcid(&raw) {
        return ParsedScholarQuery {
            raw,
            orcid: Some(orcid),
            is_raw_pubmed_syntax: false,
            author_name: String::new(),
            affiliation_hint: explicit_aff,
            topic_hint: None,
        };
    }

    if looks_like_raw_pubmed_syntax(&raw) {
        return ParsedScholarQuery {
            raw: raw.clone(),
            orcid: None,
            is_raw_pubmed_syntax: true,
            author_name: extract_author_from_raw_pubmed(&raw),
            affiliation_hint: explicit_aff,
            topic_hint: None,
        };
    }

    // Explicit delimiter split: "Chuanju Liu, Yale" or "David Hunter | Sydney"
    for sep in [',', '，', '|', '/', ';', '；'] {
        if let Some((left, right)) = raw.split_once(sep) {
            let l = left.trim().to_string();
            let r = right.trim().to_string();
            if !l.is_empty() && !r.is_empty() {
                let is_topic = TOPIC_HINT_WORDS
                    .iter()
                    .any(|w| r.to_ascii_lowercase().contains(w));
                return ParsedScholarQuery {
                    raw,
                    orcid: None,
                    is_raw_pubmed_syntax: false,
                    author_name: l,
                    affiliation_hint: explicit_aff.or_else(|| if !is_topic { Some(r.clone()) } else { None }),
                    topic_hint: if is_topic { Some(r) } else { None },
                };
            }
        }
    }

    if explicit_aff.is_some() {
        return ParsedScholarQuery {
            raw: raw.clone(),
            orcid: None,
            is_raw_pubmed_syntax: false,
            author_name: raw,
            affiliation_hint: explicit_aff,
            topic_hint: None,
        };
    }

    let tokens: Vec<&str> = raw.split_whitespace().collect();
    if tokens.len() >= 3 {
        // Distinguish "Mary B. Goldring" / "Fabian J. Theis" / "David J Hunter" from "David Hunter Sydney"
        if tokens.len() == 3 && is_middle_initial_token(tokens[1]) {
            return ParsedScholarQuery {
                raw: raw.clone(),
                orcid: None,
                is_raw_pubmed_syntax: false,
                author_name: raw,
                affiliation_hint: None,
                topic_hint: None,
            };
        }
        // Check if token[1] is a middle initial followed by affiliation: "David J. Hunter Sydney"
        let (name_end, rest_start) = if tokens.len() >= 4 && is_middle_initial_token(tokens[1]) {
            (3, 3)
        } else {
            (2, 2)
        };
        let author_name = tokens[..name_end].join(" ");
        let tail = tokens[rest_start..].join(" ");
        let tail_lc = tail.to_ascii_lowercase();
        let is_topic = tokens[rest_start..]
            .iter()
            .all(|t| TOPIC_HINT_WORDS.contains(&t.to_ascii_lowercase().as_str()))
            || TOPIC_HINT_WORDS.iter().any(|w| tail_lc == *w);
        return ParsedScholarQuery {
            raw,
            orcid: None,
            is_raw_pubmed_syntax: false,
            author_name,
            affiliation_hint: if !is_topic { Some(tail.clone()) } else { None },
            topic_hint: if is_topic { Some(tail) } else { None },
        };
    }

    ParsedScholarQuery {
        raw: raw.clone(),
        orcid: None,
        is_raw_pubmed_syntax: false,
        author_name: raw,
        affiliation_hint: None,
        topic_hint: None,
    }
}

fn extract_author_from_raw_pubmed(raw: &str) -> String {
    let lower = raw.to_ascii_lowercase();
    for tag in ["[author]", "[fau]", "[au]"] {
        if let Some(pos) = lower.find(tag) {
            let prefix = raw[..pos].trim_end();
            let segment = prefix
                .rsplit(['(', ')'])
                .next()
                .unwrap_or(prefix)
                .trim()
                .trim_matches('"');
            if !segment.is_empty() {
                return segment.to_string();
            }
        }
    }
    raw.trim().to_string()
}

fn sanitize_query_fragment(s: &str) -> String {
    s.replace('"', " ")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

/// Builds a PubMed E-utilities `term` query string that handles:
/// - ORCID (`0000-0002-...[auid]`)
/// - Raw PubMed syntax (`Berenbaum F[Author] AND ...`)
/// - `First Last` (Western & Pinyin), `Last First` (Chinese), `Last Initials` (`Berenbaum F`),
///   `First M. Last` (`Mary B. Goldring`), and hyphenated given names (`Chuan-Ju Liu` / `Chuanju Liu`).
/// - Optional affiliation & biomedical topic constraints.
pub fn build_pubmed_term(parsed: &ParsedScholarQuery) -> String {
    if let Some(ref orcid) = parsed.orcid {
        return format!("{orcid}[auid]");
    }
    if parsed.is_raw_pubmed_syntax {
        let mut q = parsed.raw.clone();
        if let Some(ref aff) = parsed.affiliation_hint {
            let clean_aff = sanitize_query_fragment(aff);
            if !clean_aff.is_empty() && !q.to_ascii_lowercase().contains("[affiliation]") {
                q = format!("({q}) AND \"{clean_aff}\"[Affiliation]");
            }
        }
        return q;
    }

    let clean_name = sanitize_query_fragment(&parsed.author_name);
    if clean_name.is_empty() {
        return String::new();
    }

    let tokens: Vec<&str> = clean_name.split_whitespace().collect();
    let author_clause = match tokens.as_slice() {
        [single] => format!("{single}[Author]"),
        [a, b] => {
            // If `b` is 1..=2 initials (e.g. "Berenbaum F" or "Hunter DJ"), use directly
            let b_clean = b.trim_end_matches('.');
            if b_clean.len() <= 2 && b_clean.chars().all(|c| c.is_ascii_alphabetic()) {
                format!("{a} {b_clean}[Author]")
            } else {
                // Support both "First Last" (Western / Pinyin) and "Last First" (Chinese order).
                // In PubMed, unquoted `Last First[Author]` auto-matches hyphenated forms (e.g. `Chuan-Ju`).
                format!("({b} {a}[Author] OR {a} {b}[Author])")
            }
        }
        [first, mid, last] if is_middle_initial_token(mid) => {
            let f_init = first.chars().next().unwrap_or_default();
            let m_clean = mid.trim_matches('.');
            let m_init = m_clean.chars().next().unwrap_or_default();
            format!(
                "({last} {first} {m_clean}[Author] OR {last} {first}[Author] OR {last} {f_init}{m_init}[Author])"
            )
        }
        _ => {
            let last = tokens.last().copied().unwrap_or_default();
            let first = tokens.first().copied().unwrap_or_default();
            format!("(\"{clean_name}\"[Author] OR {last} {first}[Author])")
        }
    };

    let mut clauses = vec![author_clause];
    if let Some(ref aff) = parsed.affiliation_hint {
        let clean_aff = sanitize_query_fragment(aff);
        if !clean_aff.is_empty() {
            // Match either Affiliation or Title/Abstract so ambiguous hints like "orthopedic" or "NYU" still hit
            let word_count = clean_aff.split_whitespace().count();
            if word_count <= 2 {
                clauses.push(format!(
                    "(\"{clean_aff}\"[Affiliation] OR \"{clean_aff}\"[Title/Abstract])"
                ));
            } else {
                clauses.push(format!("\"{clean_aff}\"[Affiliation]"));
            }
        }
    }
    if let Some(ref topic) = parsed.topic_hint {
        let clean_topic = sanitize_query_fragment(topic);
        if !clean_topic.is_empty() {
            clauses.push(format!(
                "(\"{clean_topic}\"[Title/Abstract] OR \"{clean_topic}\"[MeSH Terms] OR \"{clean_topic}\"[Affiliation])"
            ));
        }
    }

    clauses.join(" AND ")
}

/// Builds a Europe PMC REST `query` expression matching the same parsed scholar query.
pub fn build_europepmc_query(parsed: &ParsedScholarQuery) -> String {
    if let Some(ref orcid) = parsed.orcid {
        return format!("AUTHORID:\"{orcid}\"");
    }

    let clean_name = sanitize_query_fragment(&parsed.author_name);
    if clean_name.is_empty() {
        return String::new();
    }

    let tokens: Vec<&str> = clean_name.split_whitespace().collect();
    let author_clause = match tokens.as_slice() {
        [a, b] => {
            let b_clean = b.trim_end_matches('.');
            if b_clean.len() <= 2 && b_clean.chars().all(|c| c.is_ascii_alphabetic()) {
                format!("AUTH:\"{a} {b_clean}\"")
            } else {
                format!("(AUTH:\"{a} {b}\" OR AUTH:\"{b} {a}\")")
            }
        }
        [first, mid, last] if is_middle_initial_token(mid) => {
            format!("(AUTH:\"{first} {last}\" OR AUTH:\"{last} {first}\")")
        }
        _ => format!("AUTH:\"{clean_name}\""),
    };

    let mut clauses = vec![author_clause];
    if let Some(ref aff) = parsed.affiliation_hint {
        let clean_aff = sanitize_query_fragment(aff);
        if !clean_aff.is_empty() {
            clauses.push(format!("(AFF:\"{clean_aff}\" OR \"{clean_aff}\")"));
        }
    }
    if let Some(ref topic) = parsed.topic_hint {
        let clean_topic = sanitize_query_fragment(topic);
        if !clean_topic.is_empty() {
            clauses.push(format!("\"{clean_topic}\""));
        }
    }

    clauses.join(" AND ")
}

// ============================================================
// XML & Text Utilities (Zero extra XML crates required)
// ============================================================

pub fn decode_xml_entities(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut chars = input.char_indices().peekable();
    while let Some((idx, ch)) = chars.next() {
        if ch == '&' {
            let rest = &input[idx + 1..];
            if let Some(semi) = rest.find(';') {
                if semi <= 12 {
                    let entity = &rest[..semi];
                    let decoded = match entity {
                        "amp" => Some('&'),
                        "lt" => Some('<'),
                        "gt" => Some('>'),
                        "quot" => Some('"'),
                        "apos" => Some('\''),
                        "nbsp" => Some(' '),
                        s if s.starts_with("#x") || s.starts_with("#X") => {
                            u32::from_str_radix(&s[2..], 16)
                                .ok()
                                .and_then(char::from_u32)
                        }
                        s if s.starts_with('#') => s[1..]
                            .parse::<u32>()
                            .ok()
                            .and_then(char::from_u32),
                        _ => None,
                    };
                    if let Some(c) = decoded {
                        out.push(c);
                        let target_end = idx + 1 + semi + 1;
                        while let Some(&(next_i, _)) = chars.peek() {
                            if next_i < target_end {
                                chars.next();
                            } else {
                                break;
                            }
                        }
                        continue;
                    }
                }
            }
        }
        out.push(ch);
    }
    out
}

fn strip_inner_xml_tags(xml: &str) -> String {
    let mut out = String::with_capacity(xml.len());
    let mut in_tag = false;
    for ch in xml.chars() {
        match ch {
            '<' => in_tag = true,
            '>' => in_tag = false,
            _ if !in_tag => out.push(ch),
            _ => {}
        }
    }
    decode_xml_entities(&out)
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

/// Finds the inner content of the first `<tag ...>...</tag>` block (handling attributes on open tag).
fn find_xml_block<'a>(xml: &'a str, tag: &str) -> Option<(&'a str, &'a str)> {
    let mut search_from = 0usize;
    let open_prefix = format!("<{tag}");
    let close_tag = format!("</{tag}>");

    while let Some(rel_start) = xml[search_from..].find(&open_prefix) {
        let abs_start = search_from + rel_start;
        let after_name = abs_start + open_prefix.len();
        let next_byte = xml.as_bytes().get(after_name).copied();
        if !matches!(next_byte, Some(b'>' | b' ' | b'\t' | b'\n' | b'\r' | b'/')) {
            search_from = after_name;
            continue;
        }
        let tag_end_rel = xml[after_name..].find('>')?;
        let tag_end = after_name + tag_end_rel;
        // Self-closing tag `<tag .../>`
        if xml.as_bytes().get(tag_end.saturating_sub(1)) == Some(&b'/') {
            search_from = tag_end + 1;
            continue;
        }
        let attrs = &xml[after_name..tag_end];
        let body_start = tag_end + 1;
        let close_rel = xml[body_start..].find(&close_tag)?;
        let body_end = body_start + close_rel;
        return Some((attrs, &xml[body_start..body_end]));
    }
    None
}

/// Iterates over all non-overlapping `<tag ...>...</tag>` blocks, yielding `(attrs, inner)`.
fn find_all_xml_blocks<'a>(xml: &'a str, tag: &str) -> Vec<(&'a str, &'a str)> {
    let mut out = Vec::new();
    let mut cursor = xml;
    let open_prefix = format!("<{tag}");
    let close_tag = format!("</{tag}>");

    while let Some(rel_start) = cursor.find(&open_prefix) {
        let after_name = rel_start + open_prefix.len();
        let next_byte = cursor.as_bytes().get(after_name).copied();
        if !matches!(next_byte, Some(b'>' | b' ' | b'\t' | b'\n' | b'\r' | b'/')) {
            cursor = &cursor[after_name..];
            continue;
        }
        let Some(tag_end_rel) = cursor[after_name..].find('>') else {
            break;
        };
        let tag_end = after_name + tag_end_rel;
        if cursor.as_bytes().get(tag_end.saturating_sub(1)) == Some(&b'/') {
            cursor = &cursor[tag_end + 1..];
            continue;
        }
        let attrs = &cursor[after_name..tag_end];
        let body_start = tag_end + 1;
        let Some(close_rel) = cursor[body_start..].find(&close_tag) else {
            break;
        };
        let body_end = body_start + close_rel;
        out.push((attrs, &cursor[body_start..body_end]));
        cursor = &cursor[body_end + close_tag.len()..];
    }
    out
}

fn extract_xml_attr(attrs: &str, attr_name: &str) -> Option<String> {
    for quote in ['"', '\''] {
        let pat = format!("{attr_name}={quote}");
        if let Some(pos) = attrs.find(&pat) {
            let rest = &attrs[pos + pat.len()..];
            if let Some(end) = rest.find(quote) {
                return Some(decode_xml_entities(&rest[..end]));
            }
        }
    }
    None
}

fn parse_month_number(raw: &str) -> Option<u32> {
    let trimmed = raw.trim();
    if let Ok(n) = trimmed.parse::<u32>() {
        if (1..=12).contains(&n) {
            return Some(n);
        }
    }
    match trimmed.to_ascii_lowercase().get(0..3) {
        Some("jan") => Some(1),
        Some("feb") => Some(2),
        Some("mar") => Some(3),
        Some("apr") => Some(4),
        Some("may") => Some(5),
        Some("jun") => Some(6),
        Some("jul") => Some(7),
        Some("aug") => Some(8),
        Some("sep") => Some(9),
        Some("oct") => Some(10),
        Some("nov") => Some(11),
        Some("dec") => Some(12),
        _ => None,
    }
}

fn extract_pubmed_date_from_block(block: &str) -> Option<(i64, String)> {
    let y = find_xml_block(block, "Year")
        .and_then(|(_, y)| y.trim().parse::<i64>().ok())
        .or_else(|| {
            find_xml_block(block, "MedlineDate")
                .and_then(|(_, md)| md.trim().get(0..4).and_then(|s| s.parse::<i64>().ok()))
        })?;
    let month = find_xml_block(block, "Month").and_then(|(_, m)| parse_month_number(m));
    let day = month.and_then(|_| {
        find_xml_block(block, "Day")
            .and_then(|(_, d)| d.trim().parse::<u32>().ok())
            .filter(|d| (1..=31).contains(d))
    });
    let formatted = match (month, day) {
        (Some(m), Some(d)) => format!("{y:04}-{m:02}-{d:02}"),
        (Some(m), None) => format!("{y:04}-{m:02}"),
        (None, _) => format!("{y:04}"),
    };
    Some((y, formatted))
}

fn parse_pubmed_date(citation_xml: &str, pubmed_data_xml: &str) -> (Option<i64>, String) {
    // 1. Prefer JournalIssue/PubDate
    if let Some((_, pubdate)) = find_xml_block(citation_xml, "PubDate") {
        if let Some((y, formatted)) = extract_pubmed_date_from_block(pubdate) {
            return (Some(y), formatted);
        }
    }

    // 2. Fallback to ArticleDate (Electronic) or History/PubMedPubDate
    for (src, tag) in [(citation_xml, "ArticleDate"), (pubmed_data_xml, "PubMedPubDate")] {
        if let Some((_, dblock)) = find_xml_block(src, tag) {
            if let Some((y, formatted)) = extract_pubmed_date_from_block(dblock) {
                return (Some(y), formatted);
            }
        }
    }

    (None, String::new())
}

/// Parses an NCBI `efetch.fcgi?db=pubmed&retmode=xml` response into structured `PubMedWorkRecord`s.
pub fn parse_pubmed_efetch_xml(xml: &str) -> Vec<PubMedWorkRecord> {
    let mut records = Vec::new();

    for (_, article_xml) in find_all_xml_blocks(xml, "PubmedArticle") {
        let citation_xml = find_xml_block(article_xml, "MedlineCitation")
            .map(|(_, b)| b)
            .unwrap_or(article_xml);
        let pubmed_data_xml = find_xml_block(article_xml, "PubmedData")
            .map(|(_, b)| b)
            .unwrap_or("");

        // Strip `<ReferenceList>` from `<PubmedData>` so cited-reference DOIs/PMIDs are never mistaken
        // for the article's own identifiers!
        let own_pubmed_data = match pubmed_data_xml.find("<ReferenceList") {
            Some(pos) => &pubmed_data_xml[..pos],
            None => pubmed_data_xml,
        };

        let pmid = find_xml_block(citation_xml, "PMID")
            .map(|(_, inner)| strip_inner_xml_tags(inner))
            .unwrap_or_default();

        let title = find_xml_block(citation_xml, "ArticleTitle")
            .map(|(_, inner)| strip_inner_xml_tags(inner))
            .unwrap_or_default();
        if title.is_empty() {
            continue;
        }

        // Journal / Venue
        let venue = find_xml_block(citation_xml, "Journal")
            .and_then(|(_, j)| {
                find_xml_block(j, "Title")
                    .or_else(|| find_xml_block(j, "ISOAbbreviation"))
                    .map(|(_, t)| strip_inner_xml_tags(t))
            })
            .unwrap_or_default();

        // Date
        let (year, published_date) = parse_pubmed_date(citation_xml, own_pubmed_data);

        // Abstract (supports structured abstracts with Label="BACKGROUND" etc.)
        let abstract_text = find_xml_block(citation_xml, "Abstract")
            .map(|(_, abs_xml)| {
                let parts: Vec<String> = find_all_xml_blocks(abs_xml, "AbstractText")
                    .into_iter()
                    .filter_map(|(attrs, body)| {
                        let text = strip_inner_xml_tags(body);
                        if text.is_empty() {
                            return None;
                        }
                        if let Some(label) = extract_xml_attr(attrs, "Label") {
                            let clean_label = label.trim();
                            if !clean_label.is_empty()
                                && !clean_label.eq_ignore_ascii_case("UNASSIGNED")
                            {
                                return Some(format!("{clean_label}: {text}"));
                            }
                        }
                        Some(text)
                    })
                    .collect();
                parts.join(" ")
            })
            .unwrap_or_default();

        // Authors with ORCID & affiliations
        let mut authors = Vec::new();
        let mut author_details = Vec::new();
        if let Some((_, author_list_xml)) = find_xml_block(citation_xml, "AuthorList") {
            for (_, au_xml) in find_all_xml_blocks(author_list_xml, "Author") {
                let last_name = find_xml_block(au_xml, "LastName")
                    .map(|(_, s)| strip_inner_xml_tags(s))
                    .unwrap_or_default();
                let fore_name = find_xml_block(au_xml, "ForeName")
                    .map(|(_, s)| strip_inner_xml_tags(s))
                    .unwrap_or_default();
                let initials = find_xml_block(au_xml, "Initials")
                    .map(|(_, s)| strip_inner_xml_tags(s))
                    .unwrap_or_default();
                let collective = find_xml_block(au_xml, "CollectiveName")
                    .map(|(_, s)| strip_inner_xml_tags(s))
                    .unwrap_or_default();

                let full_name = if !fore_name.is_empty() && !last_name.is_empty() {
                    format!("{fore_name} {last_name}")
                } else if !last_name.is_empty() && !initials.is_empty() {
                    format!("{last_name} {initials}")
                } else if !last_name.is_empty() {
                    last_name.clone()
                } else {
                    collective
                };
                if full_name.is_empty() {
                    continue;
                }

                let mut orcid = String::new();
                for (attrs, val) in find_all_xml_blocks(au_xml, "Identifier") {
                    if extract_xml_attr(attrs, "Source")
                        .map(|s| s.eq_ignore_ascii_case("ORCID"))
                        .unwrap_or(false)
                    {
                        if let Some(clean) = extract_orcid(val) {
                            orcid = clean;
                            break;
                        }
                    }
                }

                let affiliation = find_xml_block(au_xml, "AffiliationInfo")
                    .and_then(|(_, info)| find_xml_block(info, "Affiliation"))
                    .or_else(|| find_xml_block(au_xml, "Affiliation"))
                    .map(|(_, aff)| strip_inner_xml_tags(aff))
                    .unwrap_or_default();

                if authors.len() < 20 {
                    authors.push(full_name.clone());
                }
                author_details.push(PubMedAuthorDetail {
                    full_name,
                    last_name,
                    fore_name,
                    initials,
                    orcid,
                    affiliation,
                });
            }
        }

        // Article IDs (DOI, PMCID) strictly from `<PubmedData><ArticleIdList>`
        let mut doi = String::new();
        let mut pmcid = String::new();
        if let Some((_, id_list_xml)) = find_xml_block(own_pubmed_data, "ArticleIdList") {
            for (attrs, val) in find_all_xml_blocks(id_list_xml, "ArticleId") {
                let id_type = extract_xml_attr(attrs, "IdType").unwrap_or_default();
                let cleaned = strip_inner_xml_tags(val);
                if id_type.eq_ignore_ascii_case("doi") && doi.is_empty() {
                    doi = openalex::strip_doi_prefix(&cleaned);
                } else if id_type.eq_ignore_ascii_case("pmc") && pmcid.is_empty() {
                    pmcid = cleaned;
                }
            }
        }
        // Fallback DOI from `<ELocationID EIdType="doi">` inside citation
        if doi.is_empty() {
            for (attrs, val) in find_all_xml_blocks(citation_xml, "ELocationID") {
                if extract_xml_attr(attrs, "EIdType")
                    .map(|s| s.eq_ignore_ascii_case("doi"))
                    .unwrap_or(false)
                {
                    doi = openalex::strip_doi_prefix(&strip_inner_xml_tags(val));
                    break;
                }
            }
        }

        // MeSH terms & Keywords
        let mut mesh_terms = Vec::new();
        if let Some((_, mesh_xml)) = find_xml_block(citation_xml, "MeshHeadingList") {
            for (_, desc) in find_all_xml_blocks(mesh_xml, "DescriptorName") {
                let term = strip_inner_xml_tags(desc);
                if !term.is_empty() {
                    mesh_terms.push(term);
                }
            }
        }
        let mut keywords = Vec::new();
        if let Some((_, kw_xml)) = find_xml_block(citation_xml, "KeywordList") {
            for (_, kw) in find_all_xml_blocks(kw_xml, "Keyword") {
                let term = strip_inner_xml_tags(kw);
                if !term.is_empty() {
                    keywords.push(term);
                }
            }
        }

        let external_id = if !pmid.is_empty() {
            format!("pmid:{pmid}")
        } else if !doi.is_empty() {
            format!("doi:{}", doi.to_ascii_lowercase())
        } else {
            continue;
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

        records.push(PubMedWorkRecord {
            external_id,
            pmid,
            pmcid,
            title,
            authors,
            author_details,
            venue,
            year,
            published_date,
            doi,
            url,
            pdf_url,
            abstract_text,
            mesh_terms,
            keywords,
            citation_count: None,
            source: "pubmed".to_string(),
        });
    }

    records
}

/// Parses Europe PMC REST JSON (`resultType=core`) into `PubMedWorkRecord`s + total `hitCount`.
pub fn parse_europepmc_response(body: &Value) -> (i64, Vec<PubMedWorkRecord>) {
    let hit_count = body.get("hitCount").and_then(Value::as_i64).unwrap_or(0);
    let results = body
        .pointer("/resultList/result")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();

    let mut out = Vec::with_capacity(results.len());
    for item in results {
        let title = item
            .get("title")
            .and_then(Value::as_str)
            .map(strip_inner_xml_tags)
            .unwrap_or_default();
        if title.is_empty() {
            continue;
        }

        let pmid = item
            .get("pmid")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .trim()
            .to_string();
        let pmcid = item
            .get("pmcid")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .trim()
            .to_string();
        let doi = item
            .get("doi")
            .and_then(Value::as_str)
            .map(openalex::strip_doi_prefix)
            .unwrap_or_default();
        let epmc_id = item
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .trim()
            .to_string();

        let external_id = if !pmid.is_empty() {
            format!("pmid:{pmid}")
        } else if !doi.is_empty() {
            format!("doi:{}", doi.to_ascii_lowercase())
        } else if !epmc_id.is_empty() {
            format!("epmc:{epmc_id}")
        } else {
            continue;
        };

        let venue = item
            .pointer("/journalInfo/journal/title")
            .or_else(|| item.get("journalTitle"))
            .or_else(|| item.get("bookTitle"))
            .and_then(Value::as_str)
            .unwrap_or_default()
            .trim()
            .to_string();

        let year = item
            .get("pubYear")
            .and_then(|v| {
                v.as_i64()
                    .or_else(|| v.as_str().and_then(|s| s.trim().parse::<i64>().ok()))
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
            .map(strip_inner_xml_tags)
            .unwrap_or_default();

        let citation_count = item.get("citedByCount").and_then(Value::as_i64);

        // Authors + ORCID + Affiliations
        let mut authors = Vec::new();
        let mut author_details = Vec::new();
        if let Some(arr) = item.pointer("/authorList/author").and_then(Value::as_array) {
            for au in arr {
                let last_name = au
                    .get("lastName")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .trim()
                    .to_string();
                let first_name = au
                    .get("firstName")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .trim()
                    .to_string();
                let initials = au
                    .get("initials")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .trim()
                    .to_string();
                let full_name = if !first_name.is_empty() && !last_name.is_empty() {
                    format!("{first_name} {last_name}")
                } else {
                    au.get("fullName")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .trim()
                        .to_string()
                };
                if full_name.is_empty() {
                    continue;
                }

                let orcid = au
                    .pointer("/authorId/value")
                    .and_then(Value::as_str)
                    .and_then(extract_orcid)
                    .unwrap_or_default();

                let affiliation = au
                    .pointer("/authorAffiliationDetailsList/authorAffiliation/0/affiliation")
                    .or_else(|| au.get("affiliation"))
                    .and_then(Value::as_str)
                    .map(strip_inner_xml_tags)
                    .unwrap_or_default();

                if authors.len() < 20 {
                    authors.push(full_name.clone());
                }
                author_details.push(PubMedAuthorDetail {
                    full_name,
                    last_name,
                    fore_name: first_name,
                    initials,
                    orcid,
                    affiliation,
                });
            }
        }

        let mesh_terms: Vec<String> = item
            .pointer("/meshHeadingList/meshHeading")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(|m| m.get("descriptorName").and_then(Value::as_str))
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
                    .collect()
            })
            .unwrap_or_default();

        let keywords: Vec<String> = item
            .pointer("/keywordList/keyword")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(Value::as_str)
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
                    .collect()
            })
            .unwrap_or_default();

        let url = if !pmid.is_empty() {
            format!("https://pubmed.ncbi.nlm.nih.gov/{pmid}/")
        } else if !doi.is_empty() {
            format!("https://doi.org/{doi}")
        } else if !epmc_id.is_empty() {
            format!("https://europepmc.org/article/MED/{epmc_id}")
        } else {
            String::new()
        };

        let mut pdf_url = String::new();
        if let Some(urls) = item
            .pointer("/fullTextUrlList/fullTextUrl")
            .and_then(Value::as_array)
        {
            for u in urls {
                let doc_style = u
                    .get("documentStyle")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                let avail = u
                    .get("availabilityCode")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                if doc_style.eq_ignore_ascii_case("pdf")
                    && (avail.eq_ignore_ascii_case("OA") || avail.eq_ignore_ascii_case("F"))
                {
                    if let Some(link) = u.get("url").and_then(Value::as_str) {
                        pdf_url = link.trim().to_string();
                        break;
                    }
                }
            }
        }
        if pdf_url.is_empty() && !pmcid.is_empty() {
            pdf_url = format!("https://pmc.ncbi.nlm.nih.gov/articles/{pmcid}/pdf/");
        }

        out.push(PubMedWorkRecord {
            external_id,
            pmid,
            pmcid,
            title,
            authors,
            author_details,
            venue,
            year,
            published_date,
            doi,
            url,
            pdf_url,
            abstract_text,
            mesh_terms,
            keywords,
            citation_count,
            source: "europepmc".to_string(),
        });
    }

    (hit_count, out)
}

// ============================================================
// Raw API Calls: PubMed E-utilities & Europe PMC
// ============================================================

/// Runs NCBI PubMed `esearch.fcgi` and returns `(total_count, pmids)`.
pub async fn pubmed_esearch(
    term: &str,
    from_date: Option<&str>,
    retmax: usize,
    opts: &PubMedOptions,
) -> Result<(i64, Vec<String>)> {
    let trimmed = term.trim();
    if trimmed.is_empty() {
        return Ok((0, Vec::new()));
    }
    let client = build_client(20, opts.email.as_deref())?;
    let mut base = format!(
        "{PUBMED_EUTILS_BASE}/esearch.fcgi?db=pubmed&term={}&retmax={}&sort=pub+date&retmode=json",
        urlencoding::encode(trimmed),
        retmax.clamp(1, 100)
    );
    if let Some(date) = from_date.map(str::trim).filter(|s| !s.is_empty()) {
        let slash_date = date.replace('-', "/");
        base.push_str(&format!(
            "&mindate={}&maxdate=3000/12/31&datetype=pdat",
            urlencoding::encode(&slash_date)
        ));
    }
    let url = append_ncbi_params(&base, opts);

    throttle_ncbi(opts).await;
    let resp = client
        .get(&url)
        .send()
        .await
        .context("Failed to reach PubMed E-utilities esearch endpoint")?;
    if !resp.status().is_success() {
        return Err(anyhow!("PubMed esearch failed with HTTP {}", resp.status()));
    }

    let body: Value = resp
        .json()
        .await
        .context("Failed to parse PubMed esearch JSON")?;
    let count = body
        .pointer("/esearchresult/count")
        .and_then(|v| {
            v.as_i64()
                .or_else(|| v.as_str().and_then(|s| s.parse::<i64>().ok()))
        })
        .unwrap_or(0);
    let ids: Vec<String> = body
        .pointer("/esearchresult/idlist")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(String::from)
                .collect()
        })
        .unwrap_or_default();

    Ok((count, ids))
}

/// Fetches full PubMed XML records via `efetch.fcgi` for a batch of PMIDs.
pub async fn pubmed_efetch_by_ids(
    pmids: &[String],
    opts: &PubMedOptions,
) -> Result<Vec<PubMedWorkRecord>> {
    if pmids.is_empty() {
        return Ok(Vec::new());
    }
    let client = build_client(25, opts.email.as_deref())?;
    let joined = pmids.join(",");
    let base = format!(
        "{PUBMED_EUTILS_BASE}/efetch.fcgi?db=pubmed&id={}&retmode=xml",
        urlencoding::encode(&joined)
    );
    let url = append_ncbi_params(&base, opts);

    throttle_ncbi(opts).await;
    let resp = client
        .get(&url)
        .send()
        .await
        .context("Failed to reach PubMed E-utilities efetch endpoint")?;
    if !resp.status().is_success() {
        return Err(anyhow!("PubMed efetch failed with HTTP {}", resp.status()));
    }
    let xml = resp
        .text()
        .await
        .context("Failed to read PubMed efetch XML body")?;
    Ok(parse_pubmed_efetch_xml(&xml))
}

/// Searches PubMed papers by arbitrary query string and returns `(total_count, records)`.
pub async fn search_pubmed_papers(
    term: &str,
    from_date: Option<&str>,
    limit: usize,
    opts: &PubMedOptions,
) -> Result<(i64, Vec<PubMedWorkRecord>)> {
    let (count, ids) = pubmed_esearch(term, from_date, limit, opts).await?;
    if ids.is_empty() {
        return Ok((count, Vec::new()));
    }
    let records = pubmed_efetch_by_ids(&ids, opts).await?;
    Ok((count, records))
}

/// Searches Europe PMC (`resultType=core`) and returns `(hit_count, records)`.
pub async fn search_europepmc_papers(
    query: &str,
    from_date: Option<&str>,
    limit: usize,
    sort: Option<&str>,
    opts: &PubMedOptions,
) -> Result<(i64, Vec<PubMedWorkRecord>)> {
    let trimmed = query.trim();
    if trimmed.is_empty() {
        return Ok((0, Vec::new()));
    }
    let full_query = match from_date.map(str::trim).filter(|s| !s.is_empty()) {
        Some(date) => format!("({trimmed}) AND FIRST_PDATE:[{date} TO 2099-12-31]"),
        None => trimmed.to_string(),
    };
    let mut url = format!(
        "{EUROPE_PMC_SEARCH_URL}?query={}&resultType=core&pageSize={}&format=json",
        urlencoding::encode(&full_query),
        limit.clamp(1, 50)
    );
    if let Some(s) = sort.map(str::trim).filter(|s| !s.is_empty()) {
        url.push_str("&sort=");
        url.push_str(&urlencoding::encode(s));
    }

    let client = build_client(18, opts.email.as_deref())?;
    let resp = client
        .get(&url)
        .send()
        .await
        .context("Failed to reach Europe PMC REST API")?;
    if !resp.status().is_success() {
        return Err(anyhow!("Europe PMC search failed with HTTP {}", resp.status()));
    }
    let body: Value = resp
        .json()
        .await
        .context("Failed to parse Europe PMC JSON")?;
    Ok(parse_europepmc_response(&body))
}

// ============================================================
// Quick Capture / Direct Paper Lookup by PMID / PMCID / PubMed URL
// ============================================================

pub async fn lookup_paper_by_pmid(
    pmid: &str,
    opts: &PubMedOptions,
) -> Result<Option<PubMedWorkRecord>> {
    let clean = pmid.trim();
    if clean.is_empty() {
        return Ok(None);
    }
    let records = pubmed_efetch_by_ids(&[clean.to_string()], opts).await?;
    Ok(records.into_iter().next())
}

/// Resolves a PubMed URL, `PMID: ...`, `PMCID`, or DOI via PubMed / Europe PMC.
pub async fn lookup_paper_by_input(
    input: &str,
    opts: &PubMedOptions,
) -> Option<PubMedWorkRecord> {
    if let Some(pmid) = extract_pmid(input) {
        if let Ok(Some(rec)) = lookup_paper_by_pmid(&pmid, opts).await {
            return Some(rec);
        }
        if let Ok((_, recs)) =
            search_europepmc_papers(&format!("EXT_ID:{pmid} AND SRC:MED"), None, 1, None, opts)
                .await
        {
            if let Some(rec) = recs.into_iter().next() {
                return Some(rec);
            }
        }
    }

    if let Some(pmcid) = extract_pmcid(input) {
        if let Ok((_, recs)) =
            search_europepmc_papers(&format!("PMCID:{pmcid}"), None, 1, None, opts).await
        {
            if let Some(rec) = recs.into_iter().next() {
                return Some(rec);
            }
        }
    }

    if let Some(doi) = openalex::extract_doi(input) {
        if let Ok((_, recs)) =
            search_europepmc_papers(&format!("DOI:\"{doi}\""), None, 1, None, opts).await
        {
            if let Some(rec) = recs.into_iter().next() {
                return Some(rec);
            }
        }
    }

    None
}

// ============================================================
// Biomedical Scholar Disambiguation & Clustering
// ============================================================

fn normalize_alpha(s: &str) -> String {
    s.chars()
        .filter(|c| c.is_alphanumeric())
        .flat_map(|c| c.to_lowercase())
        .collect()
}

fn strip_affiliation_email(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let lower = trimmed.to_ascii_lowercase();
    let cut_pos = [
        "electronic address:",
        "e-mail:",
        "email:",
        "; email",
        ". email",
    ]
    .iter()
    .filter_map(|m| lower.find(m))
    .min();
    let without_email = match cut_pos {
        Some(pos) => &trimmed[..pos],
        None => trimmed,
    };
    without_email
        .trim()
        .trim_end_matches(|c: char| matches!(c, '.' | ',' | ';' | ':'))
        .trim()
        .to_string()
}

fn clean_affiliation_display(raw: &str) -> String {
    let cleaned = strip_affiliation_email(raw);
    if cleaned.chars().count() > 140 {
        let mut s: String = cleaned.chars().take(137).collect();
        s.push_str("...");
        s
    } else {
        cleaned
    }
}

fn trim_anchor_noise(seg: &str) -> String {
    let mut s = seg.trim();
    for prefix in ["and ", "the ", "The ", "And "] {
        if let Some(rest) = s.strip_prefix(prefix) {
            s = rest.trim();
        }
    }
    // Strip trailing postal codes or ellipsis
    s = s.trim_end_matches("...").trim();
    if s.chars().count() > 64 {
        // Keep the first meaningful institution phrase without truncating mid-word with "..."
        if let Some((head, _)) = s.split_once(" Affiliated ") {
            if head.len() >= 10 {
                return head.trim().to_string();
            }
        }
        if let Some((head, _)) = s.split_once(" and ") {
            if head.len() >= 10 {
                return head.trim().to_string();
            }
        }
        let words: Vec<&str> = s.split_whitespace().take(6).collect();
        return words.join(" ");
    }
    s.to_string()
}

/// Extracts a concise institution anchor (e.g. `"Yale University"`, `"Shanghai Sixth People's Hospital"`)
/// for clustering & generating clean PubMed `[Affiliation]` tracking queries (never containing `...`).
pub fn extract_institution_anchor(raw_affiliation: &str) -> String {
    let full = strip_affiliation_email(raw_affiliation);
    if full.is_empty() {
        return String::new();
    }
    let segments: Vec<&str> = full
        .split([',', ';'])
        .map(str::trim)
        .filter(|s| s.len() >= 4 && !s.contains("..."))
        .collect();

    const INST_KEYWORDS: &[&str] = &[
        "hospital",
        "hopital",
        "hôpital",
        "university",
        "universite",
        "université",
        "college",
        "institute",
        "center",
        "centre",
        "medical",
        "clinic",
        "academy",
        "school of medicine",
        "inserm",
        "nih",
        "mayo",
        "harvard",
        "stanford",
        "yale",
        "oxford",
        "cambridge",
    ];

    // Prefer the most specific hospital / university segment (skip pure "Department of ...")
    for seg in &segments {
        let lc = seg.to_ascii_lowercase();
        if lc.starts_with("department of ")
            || lc.starts_with("dept. of ")
            || lc.starts_with("division of ")
            || lc.starts_with("service de ")
        {
            continue;
        }
        if INST_KEYWORDS.iter().any(|k| lc.contains(k)) {
            return trim_anchor_noise(seg);
        }
    }
    // Second pass: allow any segment containing an institution keyword
    for seg in &segments {
        let lc = seg.to_ascii_lowercase();
        if INST_KEYWORDS.iter().any(|k| lc.contains(k)) {
            return trim_anchor_noise(seg);
        }
    }
    segments
        .first()
        .map(|s| trim_anchor_noise(s))
        .unwrap_or_else(|| trim_anchor_noise(&full))
}

fn fold_ascii_diacritics(s: &str) -> String {
    s.chars()
        .map(|c| match c {
            'à' | 'á' | 'â' | 'ã' | 'ä' | 'å' | 'À' | 'Á' | 'Â' | 'Ã' | 'Ä' | 'Å' => 'a',
            'ç' | 'Ç' => 'c',
            'è' | 'é' | 'ê' | 'ë' | 'È' | 'É' | 'Ê' | 'Ë' => 'e',
            'ì' | 'í' | 'î' | 'ï' | 'Ì' | 'Í' | 'Î' | 'Ï' => 'i',
            'ñ' | 'Ñ' => 'n',
            'ò' | 'ó' | 'ô' | 'õ' | 'ö' | 'Ò' | 'Ó' | 'Ô' | 'Õ' | 'Ö' => 'o',
            'ù' | 'ú' | 'û' | 'ü' | 'Ù' | 'Ú' | 'Û' | 'Ü' => 'u',
            _ => c.to_ascii_lowercase(),
        })
        .collect()
}

fn institution_tokens(aff: &str) -> HashSet<String> {
    const STOP: &[&str] = &[
        "department",
        "dept",
        "division",
        "section",
        "service",
        "school",
        "faculty",
        "medicine",
        "medical",
        "science",
        "sciences",
        "research",
        "laboratory",
        "lab",
        "key",
        "state",
        "national",
        "china",
        "usa",
        "france",
        "australia",
        "united",
        "states",
        "of",
        "the",
        "and",
        "for",
        "in",
        "at",
        "to",
        "de",
        "du",
        "la",
        "le",
        "affiliated",
        "first",
        "second",
        "third",
        "people",
        "peoples",
        "hospital",
        "hopital",
        "university",
        "universite",
    ];
    fold_ascii_diacritics(aff)
        .split(|c: char| !c.is_alphanumeric())
        .map(|w| w.to_string())
        .filter(|w| w.len() >= 3 && !STOP.contains(&w.as_str()) && !w.chars().all(|c| c.is_ascii_digit()))
        .collect()
}

fn affiliation_similarity(a: &str, b: &str) -> f64 {
    let ta = institution_tokens(a);
    let tb = institution_tokens(b);
    if ta.is_empty() || tb.is_empty() {
        return 0.0;
    }
    let inter = ta.intersection(&tb).count() as f64;
    let min_len = ta.len().min(tb.len()) as f64;
    if min_len == 0.0 {
        0.0
    } else {
        inter / min_len
    }
}

/// Checks whether a paper author strictly matches the queried scholar name (handling Western
/// `First Last`, Chinese `Last First`, initials `Weber F` / `Miller DJ`, and hyphenation
/// `Wei-Ming` == `Weiming`) while rejecting prefix collisions such as `Xinyi Chen` or
/// `Shuchang Chen` for `Xin Chen`.
pub fn author_matches_query(au: &PubMedAuthorDetail, parsed: &ParsedScholarQuery) -> bool {
    if let Some(ref target_orcid) = parsed.orcid {
        if !au.orcid.is_empty() {
            return au.orcid.eq_ignore_ascii_case(target_orcid);
        }
        return false;
    }

    let q_name = parsed.author_name.trim();
    if q_name.is_empty() {
        return true;
    }

    let fore_trimmed = au.fore_name.trim();
    let last_trimmed = au.last_name.trim();
    let full_trimmed = au.full_name.trim();
    let init_trimmed = au.initials.trim();

    let fore_alpha_len = fore_trimmed.chars().filter(|c| c.is_alphabetic()).count();
    let has_full_fore =
        fore_alpha_len >= 3 || (fore_alpha_len == 2 && fore_trimmed.chars().any(|c| c.is_lowercase()));
    let query_is_full = openalex::is_full_latin_name(q_name);

    let mut candidates: Vec<String> = Vec::with_capacity(3);
    if !last_trimmed.is_empty() && !fore_trimmed.is_empty() {
        candidates.push(format!("{last_trimmed}, {fore_trimmed}"));
    }
    if !full_trimmed.is_empty() {
        candidates.push(full_trimmed.to_string());
    }
    if !last_trimmed.is_empty() && !init_trimmed.is_empty() && (!has_full_fore || !query_is_full) {
        candidates.push(format!("{last_trimmed}, {init_trimmed}"));
    }

    let mut best = openalex::AuthorNameMatch::None;
    for cand in &candidates {
        let m = openalex::match_author_names(q_name, cand);
        if m > best {
            best = m;
        }
    }

    if query_is_full && has_full_fore {
        best >= openalex::AuthorNameMatch::MiddleNameExpanded
    } else {
        best >= openalex::AuthorNameMatch::InitialOnly
    }
}

fn estimate_h_index(citations: &[i64]) -> i64 {
    let mut sorted: Vec<i64> = citations.iter().copied().filter(|&c| c > 0).collect();
    sorted.sort_unstable_by(|a, b| b.cmp(a));
    let mut h = 0i64;
    for (idx, c) in sorted.into_iter().enumerate() {
        let rank = (idx + 1) as i64;
        if c >= rank {
            h = rank;
        } else {
            break;
        }
    }
    h
}

fn dedupe_works(mut works: Vec<PubMedWorkRecord>) -> Vec<PubMedWorkRecord> {
    let mut by_key: HashMap<String, usize> = HashMap::new();
    let mut merged: Vec<PubMedWorkRecord> = Vec::new();

    for rec in works.drain(..) {
        let pmid_key = (!rec.pmid.is_empty()).then(|| format!("pmid:{}", rec.pmid));
        let doi_key = (!rec.doi.is_empty()).then(|| format!("doi:{}", rec.doi.to_ascii_lowercase()));
        let title_key = format!("title:{}", normalize_alpha(&rec.title));

        let existing_idx = pmid_key
            .as_ref()
            .and_then(|k| by_key.get(k).copied())
            .or_else(|| doi_key.as_ref().and_then(|k| by_key.get(k).copied()))
            .or_else(|| by_key.get(&title_key).copied());

        if let Some(idx) = existing_idx {
            let cur = &mut merged[idx];
            // Enrich missing fields from the second source (e.g. Europe PMC citations/ORCID + PubMed MeSH/abstract)
            if cur.pmid.is_empty() && !rec.pmid.is_empty() {
                cur.pmid = rec.pmid.clone();
            }
            if cur.pmcid.is_empty() && !rec.pmcid.is_empty() {
                cur.pmcid = rec.pmcid.clone();
            }
            if cur.doi.is_empty() && !rec.doi.is_empty() {
                cur.doi = rec.doi.clone();
            }
            if cur.pdf_url.is_empty() && !rec.pdf_url.is_empty() {
                cur.pdf_url = rec.pdf_url.clone();
            }
            if cur.abstract_text.len() < rec.abstract_text.len() {
                cur.abstract_text = rec.abstract_text.clone();
            }
            if cur.venue.is_empty() && !rec.venue.is_empty() {
                cur.venue = rec.venue.clone();
            }
            if cur.citation_count.is_none() || rec.citation_count > cur.citation_count {
                cur.citation_count = rec.citation_count;
            }
            if cur.mesh_terms.is_empty() && !rec.mesh_terms.is_empty() {
                cur.mesh_terms = rec.mesh_terms.clone();
            }
            if cur.keywords.is_empty() && !rec.keywords.is_empty() {
                cur.keywords = rec.keywords.clone();
            }
            // Merge ORCIDs and affiliations across author lists
            for new_au in &rec.author_details {
                let new_last = normalize_alpha(&new_au.last_name);
                if let Some(cur_au) = cur
                    .author_details
                    .iter_mut()
                    .find(|a| normalize_alpha(&a.last_name) == new_last && !new_last.is_empty())
                {
                    if cur_au.orcid.is_empty() && !new_au.orcid.is_empty() {
                        cur_au.orcid = new_au.orcid.clone();
                    }
                    if cur_au.affiliation.is_empty() && !new_au.affiliation.is_empty() {
                        cur_au.affiliation = new_au.affiliation.clone();
                    }
                    if cur_au.fore_name.len() < new_au.fore_name.len() {
                        cur_au.fore_name = new_au.fore_name.clone();
                        cur_au.full_name = new_au.full_name.clone();
                    }
                }
            }
        } else {
            let idx = merged.len();
            if let Some(k) = pmid_key {
                by_key.insert(k, idx);
            }
            if let Some(k) = doi_key {
                by_key.insert(k, idx);
            }
            by_key.insert(title_key, idx);
            merged.push(rec);
        }
    }

    merged.sort_by(|a, b| b.published_date.cmp(&a.published_date));
    merged
}

struct ScholarCluster {
    orcid: String,
    best_name: String,
    name_key: String,
    affiliations: HashMap<String, usize>,
    anchor_text: String,
    sources: HashSet<String>,
    papers: Vec<PubMedWorkRecord>,
    topic_counts: HashMap<String, usize>,
    journal_counts: HashMap<String, usize>,
    citations: Vec<i64>,
}

/// Groups merged PubMed + Europe PMC papers into deduplicated biomedical scholar candidates.
pub fn cluster_scholars_from_works(
    works: Vec<PubMedWorkRecord>,
    parsed: &ParsedScholarQuery,
    total_pubmed_count: i64,
    total_epmc_count: i64,
) -> Vec<PubMedScholarCandidate> {
    let mut clusters: Vec<ScholarCluster> = Vec::new();
    let aff_hint_lc = parsed
        .affiliation_hint
        .as_deref()
        .map(|s| s.to_ascii_lowercase());

    for work in works {
        // Find all authors in this paper matching the queried name
        let matched: Vec<PubMedAuthorDetail> = work
            .author_details
            .iter()
            .filter(|a| author_matches_query(a, parsed))
            .cloned()
            .collect();

        if matched.is_empty() {
            continue;
        }

        // If multiple co-authors share the surname/name, prefer the one matching affiliation hint or having ORCID
        let chosen = matched
            .into_iter()
            .max_by_key(|a| {
                let mut score = 0i32;
                if let Some(ref hint) = aff_hint_lc {
                    if a.affiliation.to_ascii_lowercase().contains(hint) {
                        score += 100;
                    }
                }
                if !a.orcid.is_empty() {
                    score += 30;
                }
                if !a.affiliation.is_empty() {
                    score += 10;
                }
                score += a.fore_name.len().min(20) as i32;
                score
            })
            .unwrap();

        let aff_full = strip_affiliation_email(&chosen.affiliation);
        let aff_display = clean_affiliation_display(&chosen.affiliation);
        let anchor = extract_institution_anchor(&chosen.affiliation);
        let name_key = normalize_alpha(&chosen.last_name);
        let chosen_canonical =
            if !chosen.last_name.trim().is_empty() && !chosen.fore_name.trim().is_empty() {
                format!("{}, {}", chosen.last_name.trim(), chosen.fore_name.trim())
            } else {
                chosen.full_name.clone()
            };

        let names_cluster_compatible = |cluster_name: &str| -> bool {
            let m = openalex::match_author_names(cluster_name, &chosen_canonical)
                .max(openalex::match_author_names(cluster_name, &chosen.full_name));
            if openalex::is_full_latin_name(cluster_name)
                && openalex::is_full_latin_name(&chosen_canonical)
            {
                m >= openalex::AuthorNameMatch::MiddleNameExpanded
            } else {
                m >= openalex::AuthorNameMatch::InitialOnly
            }
        };

        let aff_match_score = |cluster_anchor: &str, incoming_aff: &str| -> f64 {
            affiliation_similarity(cluster_anchor, incoming_aff)
                .max(openalex::affiliation_overlap_score(cluster_anchor, incoming_aff))
        };

        // Locate existing cluster to merge into (never merge distinct full given names at the same
        // institution, while still merging hospital/department wording variations cleanly)
        let target_idx = if !chosen.orcid.is_empty() {
            clusters.iter().position(|c| {
                c.orcid.eq_ignore_ascii_case(&chosen.orcid)
                    || (c.orcid.is_empty()
                        && c.name_key == name_key
                        && names_cluster_compatible(&c.best_name)
                        && !aff_full.is_empty()
                        && aff_match_score(&c.anchor_text, &aff_full) >= 0.45)
            })
        } else if !aff_full.is_empty() {
            clusters.iter().position(|c| {
                c.name_key == name_key
                    && names_cluster_compatible(&c.best_name)
                    && aff_match_score(&c.anchor_text, &aff_full) >= 0.45
            })
        } else {
            // Author entry without affiliation: attach to largest existing name-compatible cluster if any
            clusters
                .iter()
                .enumerate()
                .filter(|(_, c)| c.name_key == name_key && names_cluster_compatible(&c.best_name))
                .max_by_key(|(_, c)| c.papers.len())
                .map(|(i, _)| i)
        };

        let idx = if let Some(i) = target_idx {
            i
        } else {
            clusters.push(ScholarCluster {
                orcid: chosen.orcid.clone(),
                best_name: chosen.full_name.clone(),
                name_key: name_key.clone(),
                affiliations: HashMap::new(),
                anchor_text: if !aff_full.is_empty() { aff_full.clone() } else { anchor.clone() },
                sources: HashSet::new(),
                papers: Vec::new(),
                topic_counts: HashMap::new(),
                journal_counts: HashMap::new(),
                citations: Vec::new(),
            });
            clusters.len() - 1
        };

        let cl = &mut clusters[idx];
        if cl.orcid.is_empty() && !chosen.orcid.is_empty() {
            cl.orcid = chosen.orcid.clone();
        }
        if chosen.full_name.len() > cl.best_name.len()
            && chosen.fore_name.len() > 2
        {
            cl.best_name = chosen.full_name.clone();
        }
        if !aff_display.is_empty() {
            *cl.affiliations.entry(aff_display).or_insert(0) += 1;
        }
        if cl.anchor_text.is_empty() && !aff_full.is_empty() {
            cl.anchor_text = aff_full;
        }
        cl.sources.insert(work.source.clone());

        if !work.venue.is_empty() {
            *cl.journal_counts.entry(work.venue.clone()).or_insert(0) += 1;
        }
        if let Some(cites) = work.citation_count {
            cl.citations.push(cites);
        }
        for term in work.mesh_terms.iter().chain(work.keywords.iter()) {
            let lc = term.trim().to_ascii_lowercase();
            if lc.len() >= 3 && !GENERIC_MESH_TERMS.contains(&lc.as_str()) {
                *cl.topic_counts.entry(term.trim().to_string()).or_insert(0) += 1;
            }
        }
        cl.papers.push(work);
    }

    // Second pass: if query was ORCID or single dominant scholar, merge tiny affiliation-less orphans
    let total_clusters = clusters.len();
    let total_hit_est = total_pubmed_count.max(total_epmc_count);

    let mut candidates: Vec<(i64, PubMedScholarCandidate)> = Vec::with_capacity(clusters.len());
    for mut cl in clusters {
        let primary_aff = cl
            .affiliations
            .iter()
            .max_by_key(|(aff, cnt)| {
                let hint_bonus = aff_hint_lc
                    .as_deref()
                    .map(|h| if aff.to_ascii_lowercase().contains(h) { 50usize } else { 0 })
                    .unwrap_or(0);
                (**cnt + hint_bonus, aff.len())
            })
            .map(|(aff, _)| aff.clone())
            .unwrap_or_default();

        // Prefer the user's matched affiliation hint or the clean anchor of `primary_aff` (never truncated)
        let anchor_for_query = if let Some(ref hint) = parsed.affiliation_hint {
            if primary_aff.to_ascii_lowercase().contains(&hint.to_ascii_lowercase()) {
                sanitize_query_fragment(hint)
            } else {
                extract_institution_anchor(&primary_aff)
            }
        } else {
            extract_institution_anchor(&primary_aff)
        };

        // Construct a deterministic PubMed query for ongoing Scholar Patrol tracking
        let pubmed_query = if parsed.is_raw_pubmed_syntax && total_clusters <= 2 {
            parsed.raw.clone()
        } else if !anchor_for_query.is_empty() && (total_clusters > 1 || parsed.affiliation_hint.is_some()) {
            let safe_name = sanitize_query_fragment(&cl.best_name);
            let safe_anchor = sanitize_query_fragment(&anchor_for_query);
            format!("\"{safe_name}\"[Author] AND \"{safe_anchor}\"[Affiliation]")
        } else if !cl.orcid.is_empty() && total_hit_est == 0 {
            format!("{}[auid]", cl.orcid)
        } else {
            let safe_name = sanitize_query_fragment(&cl.best_name);
            format!("\"{safe_name}\"[Author]")
        };

        let mut top_topics: Vec<(String, usize)> = cl.topic_counts.into_iter().collect();
        top_topics.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
        let topics: Vec<String> = top_topics.into_iter().take(6).map(|(t, _)| t).collect();

        let mut top_journals: Vec<(String, usize)> = cl.journal_counts.into_iter().collect();
        top_journals.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
        let recent_journals: Vec<String> = top_journals.into_iter().take(4).map(|(j, _)| j).collect();

        cl.papers
            .sort_by(|a, b| b.published_date.cmp(&a.published_date));
        let sample_papers: Vec<PubMedSamplePaper> = cl
            .papers
            .iter()
            .take(4)
            .map(|p| PubMedSamplePaper {
                pmid: p.pmid.clone(),
                title: p.title.clone(),
                journal: p.venue.clone(),
                year: p.year,
                doi: p.doi.clone(),
                url: p.url.clone(),
            })
            .collect();

        let citations_count: i64 = cl.citations.iter().sum();
        let h_index = estimate_h_index(&cl.citations);

        // Estimate total works: if only 1 cluster (or overwhelmingly dominant >70% of sampled works),
        // reflect the exact PubMed/Europe PMC total hit count; otherwise use cluster paper count.
        let sampled_count = cl.papers.len() as i64;
        let works_count = if total_clusters == 1 || (parsed.orcid.is_some() && !cl.orcid.is_empty()) {
            total_hit_est.max(sampled_count)
        } else if parsed.affiliation_hint.is_some() && sampled_count >= 5 {
            // User already disambiguated by affiliation; dominant cluster gets total hit count
            total_hit_est.max(sampled_count)
        } else {
            sampled_count
        };

        let source = if cl.sources.contains("pubmed") && cl.sources.contains("europepmc") {
            "pubmed".to_string()
        } else if cl.sources.contains("pubmed") {
            "pubmed".to_string()
        } else {
            "europepmc".to_string()
        };

        // Ranking score
        let mut rank = sampled_count * 100 + citations_count.min(50_000) / 10;
        if !cl.orcid.is_empty() {
            rank += 250;
        }
        if let Some(ref hint) = aff_hint_lc {
            if primary_aff.to_ascii_lowercase().contains(hint) {
                rank += 500;
            }
        }
        if !primary_aff.is_empty() {
            rank += 50;
        }

        candidates.push((
            rank,
            PubMedScholarCandidate {
                source,
                openalex_id: String::new(),
                pubmed_query,
                display_name: cl.best_name,
                affiliation: primary_aff,
                orcid: cl.orcid,
                h_index,
                works_count,
                citations_count,
                topics,
                recent_journals,
                sample_papers,
            },
        ));
    }

    candidates.sort_by(|a, b| b.0.cmp(&a.0));
    candidates.into_iter().take(10).map(|(_, c)| c).collect()
}

// ============================================================
// High-Level Public APIs for Scholar Search & Scholar Patrol
// ============================================================

/// Searches PubMed (NCBI E-utilities) and Europe PMC in parallel for biomedical scholars,
/// returning deduplicated scholar candidates with ORCID, hospital/university affiliation,
/// MeSH research topics, recent journals, and sample publications.
pub async fn search_scholars(
    query: &str,
    affiliation: Option<&str>,
    opts: &PubMedOptions,
) -> Result<Vec<PubMedScholarCandidate>> {
    let trimmed = query.trim();
    if trimmed.is_empty() {
        return Ok(Vec::new());
    }
    // PubMed / Europe PMC index Latin/Romanized author names; pure CJK queries will return 0
    // (caller can enrich via OpenAlex CJK->English/ORCID bridge).
    if contains_cjk(trimmed) && extract_orcid(trimmed).is_none() {
        return Ok(Vec::new());
    }

    let parsed = parse_scholar_query(trimmed, affiliation);
    let pm_term = build_pubmed_term(&parsed);
    let epmc_query = build_europepmc_query(&parsed);

    // Run PubMed (latest ahead-of-print + MeSH + exact hit count) AND Europe PMC (citations + ORCID) concurrently!
    let (pm_res, epmc_res) = tokio::join!(
        search_pubmed_papers(&pm_term, None, 20, opts),
        search_europepmc_papers(&epmc_query, None, 20, Some("CITED desc"), opts),
    );

    let mut combined_works = Vec::new();
    let mut pm_count = 0i64;
    let mut epmc_count = 0i64;
    let mut pm_err: Option<anyhow::Error> = None;
    let mut epmc_err: Option<anyhow::Error> = None;

    match pm_res {
        Ok((cnt, works)) => {
            pm_count = cnt;
            combined_works.extend(works);
        }
        Err(e) => pm_err = Some(e),
    }
    match epmc_res {
        Ok((cnt, works)) => {
            epmc_count = cnt;
            combined_works.extend(works);
        }
        Err(e) => epmc_err = Some(e),
    }

    // Fallback: if strict affiliation/topic split yielded 0 results, retry:
    // (a) for 3-word inputs without explicit affiliation (e.g. "Chuan Ju Liu"), try as full 3-word author name;
    // (b) otherwise relax to author-only query on PubMed.
    if combined_works.is_empty()
        && (parsed.affiliation_hint.is_some() || parsed.topic_hint.is_some())
        && !parsed.author_name.is_empty()
    {
        let raw_tokens: Vec<&str> = trimmed.split_whitespace().collect();
        if affiliation.is_none() && raw_tokens.len() == 3 {
            let full_name_term = format!(
                "({} {}-{}[Author] OR \"{}\"[Author])",
                raw_tokens[2],
                raw_tokens[0],
                raw_tokens[1],
                sanitize_query_fragment(trimmed)
            );
            if let Ok((cnt, works)) = search_pubmed_papers(&full_name_term, None, 15, opts).await {
                if !works.is_empty() {
                    pm_count = cnt;
                    combined_works.extend(works);
                }
            }
        }
        if combined_works.is_empty() {
            let relaxed = ParsedScholarQuery {
                affiliation_hint: None,
                topic_hint: None,
                ..parsed.clone()
            };
            let relaxed_term = build_pubmed_term(&relaxed);
            if let Ok((cnt, works)) = search_pubmed_papers(&relaxed_term, None, 15, opts).await {
                pm_count = cnt;
                combined_works.extend(works);
            }
        }
    }

    if combined_works.is_empty() {
        if let (Some(e1), Some(e2)) = (pm_err, epmc_err) {
            return Err(anyhow!(
                "PubMed 与 Europe PMC 均请求失败: PubMed({e1}); EuropePMC({e2})"
            ));
        }
        return Ok(Vec::new());
    }

    let deduped = dedupe_works(combined_works);
    Ok(cluster_scholars_from_works(
        deduped, &parsed, pm_count, epmc_count,
    ))
}

/// Fetches recent biomedical publications for a tracked scholar from BOTH PubMed E-utilities
/// and Europe PMC (for Scholar Patrol), deduplicating by PMID / DOI / title.
pub async fn fetch_scholar_works(
    pubmed_query: Option<&str>,
    orcid: Option<&str>,
    scholar_name: Option<&str>,
    affiliation: Option<&str>,
    from_date: &str,
    max_results: usize,
    opts: &PubMedOptions,
) -> Result<Vec<PubMedWorkRecord>> {
    let clean_pm_query = pubmed_query
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);
    let clean_orcid = orcid
        .and_then(extract_orcid);
    let clean_name = scholar_name.and_then(openalex::extract_latin_name_from_scholar);
    let clean_aff = affiliation
        .map(str::trim)
        .filter(|s| !s.is_empty() && !contains_cjk(s))
        .map(|s| extract_institution_anchor(s))
        .filter(|s| !s.is_empty());

    // Build PubMed term & Europe PMC query
    let pm_term = if let Some(ref pq) = clean_pm_query {
        if looks_like_raw_pubmed_syntax(pq) {
            pq.clone()
        } else {
            let parsed = parse_scholar_query(pq, clean_aff.as_deref());
            build_pubmed_term(&parsed)
        }
    } else if let Some(ref name) = clean_name {
        let parsed = parse_scholar_query(name, clean_aff.as_deref());
        let name_term = build_pubmed_term(&parsed);
        if let Some(ref oid) = clean_orcid {
            format!("({oid}[auid] OR ({name_term}))")
        } else {
            name_term
        }
    } else if let Some(ref oid) = clean_orcid {
        format!("{oid}[auid]")
    } else {
        return Ok(Vec::new());
    };

    let epmc_query = if let Some(ref oid) = clean_orcid {
        format!("AUTHORID:\"{oid}\"")
    } else if let Some(ref name) = clean_name {
        let parsed = parse_scholar_query(name, clean_aff.as_deref());
        build_europepmc_query(&parsed)
    } else if let Some(ref pq) = clean_pm_query {
        let parsed = parse_scholar_query(pq, clean_aff.as_deref());
        build_europepmc_query(&parsed)
    } else {
        String::new()
    };

    let limit = max_results.clamp(1, 50);
    let (pm_res, epmc_res) = tokio::join!(
        Box::pin(search_pubmed_papers(&pm_term, Some(from_date), limit, opts)),
        Box::pin(async {
            if epmc_query.is_empty() {
                Ok((0, Vec::new()))
            } else {
                search_europepmc_papers(&epmc_query, Some(from_date), limit, Some("P_PDATE_D desc"), opts).await
            }
        })
    );

    let mut works = Vec::new();
    let mut pm_err: Option<anyhow::Error> = None;
    let mut epmc_err: Option<anyhow::Error> = None;

    match pm_res {
        Ok((_, w)) => works.extend(w),
        Err(e) => pm_err = Some(e),
    }
    match epmc_res {
        Ok((_, w)) => works.extend(w),
        Err(e) => epmc_err = Some(e),
    }

    if works.is_empty() {
        if let (Some(e1), Some(e2)) = (pm_err, epmc_err) {
            return Err(anyhow!(
                "PubMed/Europe PMC 论文抓取失败: PubMed({e1}); EuropePMC({e2})"
            ));
        }
    }

    let deduped = dedupe_works(works);
    let mut verified: Vec<PubMedWorkRecord> = deduped
        .into_iter()
        .filter(|w| {
            work_matches_pubmed_scholar(
                w,
                clean_name.as_deref(),
                clean_orcid.as_deref(),
                affiliation,
            )
        })
        .collect();
    verified.truncate(limit);
    Ok(verified)
}

/// Validates a PubMed / Europe PMC paper against a tracked scholar's name, ORCID, and affiliation.
/// Prevents both author-name collisions (`Xinyi Chen` / `Shuchang Chen` vs `Xin Chen`) and
/// multicenter affiliation cross-hits (where a homonym co-authored with someone at the tracked hospital).
pub fn work_matches_pubmed_scholar(
    work: &PubMedWorkRecord,
    scholar_name: Option<&str>,
    orcid: Option<&str>,
    affiliation: Option<&str>,
) -> bool {
    if openalex::is_excluded_data_or_code_repository(&work.venue, &work.doi, &work.url) {
        return false;
    }

    let target_orcid = orcid.and_then(extract_orcid);
    let target_name = scholar_name.and_then(openalex::extract_latin_name_from_scholar);
    let target_aff = affiliation.map(str::trim).filter(|s| !s.is_empty());

    if target_orcid.is_none() && target_name.is_none() {
        return true;
    }

    let target_aff_tokens = target_aff
        .map(openalex::distinctive_institution_tokens)
        .unwrap_or_default();

    if work.author_details.is_empty() {
        if let Some(ref name) = target_name {
            if work.authors.is_empty() {
                return false;
            }
            return work.authors.iter().any(|au| {
                let m = openalex::match_author_names(name, au);
                if openalex::is_full_latin_name(name) && openalex::is_full_latin_name(au) {
                    m >= openalex::AuthorNameMatch::MiddleNameExpanded
                } else {
                    m >= openalex::AuthorNameMatch::InitialOnly
                }
            });
        }
        return true;
    }

    // Pure CJK scholar name (or empty name) with ORCID: PubMed XML omits `<Identifier Source="ORCID">`
    // on ~70-80% of articles even when retrieved via `orcid[auid]` / `AUTHORID:"orcid"`.
    // Never drop such papers merely because XML ORCID tags are absent; only reject if EVERY author
    // explicitly carries a conflicting ORCID and no author matches the scholar's affiliation.
    if target_name.is_none() {
        if let Some(ref t_orcid) = target_orcid {
            if work
                .author_details
                .iter()
                .any(|au| !au.orcid.is_empty() && au.orcid.eq_ignore_ascii_case(t_orcid))
            {
                return true;
            }
            if work.author_details.iter().any(|au| au.orcid.is_empty()) {
                return true;
            }
            if !target_aff_tokens.is_empty() {
                let t_aff = target_aff.unwrap_or_default();
                let aff_hit = work.author_details.iter().any(|au| {
                    let au_aff_clean = strip_affiliation_email(&au.affiliation);
                    let au_aff_tokens = openalex::distinctive_institution_tokens(&au_aff_clean);
                    !au_aff_tokens.is_empty()
                        && openalex::affiliation_overlap_score(t_aff, &au_aff_clean)
                            .max(affiliation_similarity(t_aff, &au_aff_clean))
                            >= 0.5
                });
                if aff_hit {
                    return true;
                }
            }
            return false;
        }
        return true;
    }

    let parsed_name = target_name.as_deref().map(|n| ParsedScholarQuery {
        raw: n.to_string(),
        orcid: None,
        is_raw_pubmed_syntax: false,
        author_name: n.to_string(),
        affiliation_hint: target_aff.map(String::from),
        topic_hint: None,
    });

    for au in &work.author_details {
        if let Some(ref t_orcid) = target_orcid {
            if !au.orcid.is_empty() && au.orcid.eq_ignore_ascii_case(t_orcid) {
                return true;
            }
        }

        let Some(ref parsed) = parsed_name else {
            continue;
        };
        if !author_matches_query(au, parsed) {
            continue;
        }

        let au_aff_clean = strip_affiliation_email(&au.affiliation);
        let au_aff_tokens = openalex::distinctive_institution_tokens(&au_aff_clean);
        let comparable_affs = !target_aff_tokens.is_empty() && !au_aff_tokens.is_empty();
        let aff_overlap = if comparable_affs {
            let t_aff = target_aff.unwrap_or_default();
            openalex::affiliation_overlap_score(t_aff, &au_aff_clean)
                .max(affiliation_similarity(t_aff, &au_aff_clean))
        } else {
            0.0
        };

        if let Some(ref t_orcid) = target_orcid {
            if !au.orcid.is_empty() && !au.orcid.eq_ignore_ascii_case(t_orcid) {
                if comparable_affs && aff_overlap >= 0.5 {
                    return true;
                }
                continue;
            }
        }

        if comparable_affs {
            if aff_overlap >= 0.45 {
                return true;
            }
            continue;
        }

        let fore_alpha_len = au.fore_name.chars().filter(|c| c.is_alphabetic()).count();
        let has_full_fore = fore_alpha_len >= 3
            || (fore_alpha_len == 2 && au.fore_name.chars().any(|c| c.is_lowercase()));
        if has_full_fore || target_aff_tokens.is_empty() {
            return true;
        }
    }

    false
}

pub fn names_likely_same_person(a: &str, b: &str) -> bool {
    openalex::match_author_names(a, b) >= openalex::AuthorNameMatch::MiddleNameExpanded
}

/// Executes a raw AI-constructed PubMed boolean term (plus optional Europe PMC query)
/// and clusters the retrieved publications into deduplicated scholar candidates.
pub async fn search_scholars_by_raw_query(
    raw_pubmed_term: &str,
    europepmc_query: Option<&str>,
    author_name_hint: &str,
    affiliation_hint: Option<&str>,
    opts: &PubMedOptions,
) -> Result<Vec<PubMedScholarCandidate>> {
    let pm_term = raw_pubmed_term.trim();
    if pm_term.is_empty() {
        return Ok(Vec::new());
    }

    let epmc_q = europepmc_query
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);

    let (pm_res, epmc_res) = tokio::join!(
        Box::pin(search_pubmed_papers(pm_term, None, 20, opts)),
        Box::pin(async {
            if let Some(ref q) = epmc_q {
                search_europepmc_papers(q, None, 20, Some("CITED desc"), opts).await
            } else {
                Ok((0, Vec::new()))
            }
        })
    );

    let mut combined_works = Vec::new();
    let mut pm_count = 0i64;
    let mut epmc_count = 0i64;
    let mut pm_err: Option<anyhow::Error> = None;

    match pm_res {
        Ok((cnt, works)) => {
            pm_count = cnt;
            combined_works.extend(works);
        }
        Err(e) => pm_err = Some(e),
    }
    if let Ok((cnt, works)) = epmc_res {
        epmc_count = cnt;
        combined_works.extend(works);
    }

    if combined_works.is_empty() {
        if let Some(e) = pm_err {
            return Err(e);
        }
        return Ok(Vec::new());
    }

    let parsed = ParsedScholarQuery {
        raw: pm_term.to_string(),
        orcid: extract_orcid(pm_term),
        is_raw_pubmed_syntax: true,
        author_name: author_name_hint.trim().to_string(),
        affiliation_hint: affiliation_hint
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from),
        topic_hint: None,
    };

    let deduped = dedupe_works(combined_works);
    Ok(cluster_scholars_from_works(
        deduped, &parsed, pm_count, epmc_count,
    ))
}

pub fn merge_pubmed_and_openalex(
    pm_candidates: Vec<PubMedScholarCandidate>,
    oa_candidates: Vec<OpenAlexAuthorEnriched>,
) -> Vec<ScholarSearchCandidate> {
    let mut merged: Vec<ScholarSearchCandidate> = pm_candidates
        .into_iter()
        .map(PubMedScholarCandidate::into_scholar_search_candidate)
        .collect();

    for oa in oa_candidates {
        let cand = oa.candidate;
        let match_idx = merged.iter().position(|pm| {
            // 1. Authoritative ORCID comparison: matching ORCIDs ALWAYS merge;
            //    CONFLICTING non-empty ORCIDs NEVER auto-merge!
            if !pm.orcid.is_empty() && !cand.orcid.is_empty() {
                return pm.orcid.eq_ignore_ascii_case(&cand.orcid);
            }

            // 2. Strict person name check (rejects "Xin Chen" <-> "Xinyi Chen" / "Shuchang Chen",
            //    and rejects abbreviated "X. Chen" alias when OpenAlex display_name is "Xinyi Chen")
            let name_match = openalex::match_scholar_to_openalex_author(
                &pm.display_name,
                &cand.display_name,
                &oa.name_alternatives,
            );
            if name_match < openalex::AuthorNameMatch::MiddleNameExpanded {
                return false;
            }

            // 3. Affiliation & biomedical domain check: never blindly merge PubMed-only scholars
            //    onto unrelated OpenAlex profiles!
            if pm.affiliation.is_empty() || oa.all_affiliations.is_empty() {
                let topic_overlap = pm.topics.iter().any(|pt| {
                    let pt_lc = openalex::fold_latin_ascii(pt);
                    cand.topics.iter().any(|ot| {
                        let ot_lc = openalex::fold_latin_ascii(ot);
                        pt_lc.len() >= 4
                            && (ot_lc.contains(&pt_lc) || pt_lc.contains(&ot_lc))
                    })
                });
                return oa.is_biomedical
                    && name_match >= openalex::AuthorNameMatch::Exact
                    && topic_overlap;
            }

            let best_aff = oa
                .all_affiliations
                .iter()
                .map(|aff| {
                    openalex::affiliation_overlap_score(&pm.affiliation, aff)
                        .max(affiliation_similarity(&pm.affiliation, aff))
                })
                .fold(0.0f64, f64::max);

            if best_aff < 0.45 {
                return false;
            }

            if !oa.is_biomedical && best_aff < 0.75 {
                return false;
            }

            true
        });

        if let Some(idx) = match_idx {
            let target = &mut merged[idx];
            target.source = "merged".to_string();
            if target.openalex_id.is_empty() {
                target.openalex_id = cand.openalex_id;
            }
            if target.orcid.is_empty() && !cand.orcid.is_empty() {
                target.orcid = cand.orcid;
            }
            if cand.h_index > target.h_index {
                target.h_index = cand.h_index;
            }
            if cand.citations_count > target.citations_count {
                target.citations_count = cand.citations_count;
            }
            if cand.works_count > target.works_count {
                target.works_count = cand.works_count;
            }
            if target.affiliation.is_empty() && !cand.affiliation.is_empty() {
                target.affiliation = cand.affiliation;
            }
            for t in cand.topics {
                if target.topics.len() < 6
                    && !target
                        .topics
                        .iter()
                        .any(|x| x.eq_ignore_ascii_case(&t))
                {
                    target.topics.push(t);
                }
            }
        } else {
            // Standalone OpenAlex candidate: pre-populate a sensible `pubmed_query` if Latin name
            let suggested_pm_query = if !contains_cjk(&cand.display_name) {
                if !cand.orcid.is_empty() {
                    format!("{}[auid]", cand.orcid)
                } else {
                    let anchor = extract_institution_anchor(&cand.affiliation);
                    let safe_name = sanitize_query_fragment(&cand.display_name);
                    if !anchor.is_empty() {
                        format!(
                            "\"{safe_name}\"[Author] AND \"{}\"[Affiliation]",
                            sanitize_query_fragment(&anchor)
                        )
                    } else {
                        format!("\"{safe_name}\"[Author]")
                    }
                }
            } else {
                String::new()
            };

            merged.push(ScholarSearchCandidate {
                source: "openalex".to_string(),
                openalex_id: cand.openalex_id,
                pubmed_query: suggested_pm_query,
                display_name: cand.display_name,
                affiliation: cand.affiliation,
                orcid: cand.orcid,
                h_index: cand.h_index,
                works_count: cand.works_count,
                citations_count: cand.citations_count,
                topics: cand.topics,
                recent_journals: Vec::new(),
                sample_papers: Vec::new(),
                avatar_url: String::new(),
                match_reason: String::new(),
                chinese_name: String::new(),
            });
        }
    }

    // Rank: merged (both PubMed + OpenAlex) > pubmed/europepmc > openalex, then citations & works
    merged.sort_by(|a, b| {
        let src_weight = |s: &str| match s {
            "merged" => 3i64,
            "pubmed" | "europepmc" => 2,
            _ => 1,
        };
        let score = |c: &ScholarSearchCandidate| {
            src_weight(&c.source) * 10_000
                + (c.citations_count.min(200_000) / 25)
                + (c.works_count.min(2_000) * 5)
                + if !c.orcid.is_empty() { 400 } else { 0 }
                + (c.sample_papers.len() as i64 * 150)
        };
        score(b).cmp(&score(a))
    });
    merged.truncate(15);
    merged
}

/// Unified multi-source scholar search combining PubMed, Europe PMC, and OpenAlex.
/// - `sources`: `None` or empty means all sources (`["pubmed", "europepmc", "openalex"]`).
/// - Automatically bridges Chinese-script scholar names via OpenAlex ORCID / Romanized name
///   alternatives into PubMed/Europe PMC so Chinese medical clinicians are found cleanly.
/// - Gracefully succeeds even if one upstream source fails or hits rate limits.
pub async fn search_unified_scholars(
    query: &str,
    sources: Option<&[String]>,
    affiliation: Option<&str>,
    openalex_email: Option<&str>,
    opts: &PubMedOptions,
) -> Result<Vec<ScholarSearchCandidate>> {
    Box::pin(search_unified_scholars_inner(
        query,
        sources,
        affiliation,
        openalex_email,
        opts,
    ))
    .await
}

async fn search_unified_scholars_inner(
    query: &str,
    sources: Option<&[String]>,
    affiliation: Option<&str>,
    openalex_email: Option<&str>,
    opts: &PubMedOptions,
) -> Result<Vec<ScholarSearchCandidate>> {
    let trimmed = query.trim();
    if trimmed.is_empty() {
        return Ok(Vec::new());
    }

    let (want_pubmed, want_openalex) = match sources {
        None | Some([]) => (true, true),
        Some(list) => {
            let mut pm = false;
            let mut oa = false;
            for s in list {
                match s.trim().to_ascii_lowercase().as_str() {
                    "all" => {
                        pm = true;
                        oa = true;
                    }
                    "pubmed" | "europepmc" | "medical" => pm = true,
                    "openalex" => oa = true,
                    _ => {}
                }
            }
            if !pm && !oa {
                (true, true)
            } else {
                (pm, oa)
            }
        }
    };

    // For CJK scholar names (e.g. "朱军", "施一公"), query OpenAlex first to discover
    // ORCID / Romanized English names, then bridge into PubMed/Europe PMC automatically!
    if contains_cjk(trimmed) && extract_orcid(trimmed).is_none() {
        let oa_res = openalex::search_authors_enhanced(trimmed, affiliation, openalex_email).await;
        let oa_list = match oa_res {
            Ok(v) => v,
            Err(e) if !want_pubmed => return Err(e),
            Err(_) => Vec::new(),
        };

        let mut pm_list = Vec::new();
        if want_pubmed {
            // Find the best ORCID or Latin name alternative from OpenAlex results to query PubMed
            let bridge_query = oa_list
                .iter()
                .find_map(|e| {
                    if !e.candidate.orcid.is_empty() {
                        Some(e.candidate.orcid.clone())
                    } else if !contains_cjk(&e.candidate.display_name) {
                        Some(e.candidate.display_name.clone())
                    } else {
                        e.name_alternatives
                            .iter()
                            .find(|alt| {
                                !contains_cjk(alt) && alt.split_whitespace().count() >= 2
                            })
                            .cloned()
                    }
                });
            if let Some(bq) = bridge_query {
                if let Ok(found) = search_scholars(&bq, affiliation, opts).await {
                    pm_list = found;
                }
            }
        }

        if want_openalex {
            return Ok(merge_pubmed_and_openalex(pm_list, oa_list));
        } else {
            return Ok(pm_list
                .into_iter()
                .map(PubMedScholarCandidate::into_scholar_search_candidate)
                .collect());
        }
    }

    let (pm_res, oa_res) = tokio::join!(
        Box::pin(async {
            if want_pubmed {
                search_scholars(trimmed, affiliation, opts).await
            } else {
                Ok(Vec::new())
            }
        }),
        Box::pin(async {
            if want_openalex {
                openalex::search_authors_enhanced(trimmed, affiliation, openalex_email).await
            } else {
                Ok(Vec::new())
            }
        })
    );

    let mut pm_err: Option<anyhow::Error> = None;
    let mut oa_err: Option<anyhow::Error> = None;

    let pm_list = match pm_res {
        Ok(v) => v,
        Err(e) => {
            pm_err = Some(e);
            Vec::new()
        }
    };
    let mut oa_list = match oa_res {
        Ok(v) => v,
        Err(e) => {
            oa_err = Some(e);
            Vec::new()
        }
    };

    // Enrich top PubMed candidates that carry a verified ORCID not yet present in `oa_list`
    // so common-name scholars accurately link to their exact OpenAlex ID instead of homonyms.
    if want_pubmed && want_openalex && !pm_list.is_empty() {
        let mut seen_oa_orcids: HashSet<String> = oa_list
            .iter()
            .filter(|e| !e.candidate.orcid.is_empty())
            .map(|e| e.candidate.orcid.to_ascii_uppercase())
            .collect();
        let mut seen_oa_ids: HashSet<String> = oa_list
            .iter()
            .map(|e| e.candidate.openalex_id.clone())
            .collect();
        let missing_orcids: Vec<(String, Option<String>)> = pm_list
            .iter()
            .filter(|pm| !pm.orcid.is_empty())
            .filter(|pm| seen_oa_orcids.insert(pm.orcid.to_ascii_uppercase()))
            .take(2)
            .map(|pm| {
                let aff = (!pm.affiliation.is_empty())
                    .then(|| pm.affiliation.clone())
                    .or_else(|| affiliation.map(String::from));
                (pm.orcid.clone(), aff)
            })
            .collect();
        for (orcid, aff_hint) in missing_orcids {
            if let Ok(found) =
                openalex::fetch_authors_by_orcid(&orcid, aff_hint.as_deref(), openalex_email).await
            {
                if let Some(primary) = found.into_iter().next() {
                    if seen_oa_ids.insert(primary.candidate.openalex_id.clone()) {
                        oa_list.push(primary);
                    }
                }
            }
        }
    }

    if pm_list.is_empty() && oa_list.is_empty() {
        if want_pubmed && want_openalex {
            if let (Some(e1), Some(e2)) = (pm_err, oa_err) {
                return Err(anyhow!("所有学者检索源均失败: PubMed({e1}); OpenAlex({e2})"));
            }
        } else if let Some(e) = pm_err.or(oa_err) {
            return Err(e);
        }
    }

    Ok(merge_pubmed_and_openalex(pm_list, oa_list))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn test_extract_identifiers() {
        assert_eq!(
            extract_pmid("https://pubmed.ncbi.nlm.nih.gov/43013683/"),
            Some("43013683".to_string())
        );
        assert_eq!(
            extract_pmid("PMID: 39123456"),
            Some("39123456".to_string())
        );
        assert_eq!(
            extract_pmid("https://europepmc.org/article/MED/42906433"),
            Some("42906433".to_string())
        );
        assert_eq!(extract_pmid("Just a title"), None);

        assert_eq!(
            extract_pmcid("https://pmc.ncbi.nlm.nih.gov/articles/PMC11234567/"),
            Some("PMC11234567".to_string())
        );
        assert_eq!(
            extract_orcid("https://orcid.org/0000-0002-7181-8032"),
            Some("0000-0002-7181-8032".to_string())
        );
        assert_eq!(
            extract_orcid("0000-0001-2345-678x"),
            Some("0000-0001-2345-678X".to_string())
        );
    }

    #[test]
    fn test_parse_scholar_query_variants() {
        let q1 = parse_scholar_query("David Hunter Sydney", None);
        assert_eq!(q1.author_name, "David Hunter");
        assert_eq!(q1.affiliation_hint.as_deref(), Some("Sydney"));
        assert!(build_pubmed_term(&q1).contains("Hunter David[Author]"));
        assert!(build_pubmed_term(&q1).contains("\"Sydney\"[Affiliation]"));

        let q2 = parse_scholar_query("Mary B. Goldring", None);
        assert_eq!(q2.author_name, "Mary B. Goldring");
        assert!(q2.affiliation_hint.is_none());
        assert!(build_pubmed_term(&q2).contains("Goldring MB[Author]"));

        let q3 = parse_scholar_query("Chuanju Liu, Yale University", None);
        assert_eq!(q3.author_name, "Chuanju Liu");
        assert_eq!(q3.affiliation_hint.as_deref(), Some("Yale University"));

        let q4 = parse_scholar_query("Jianhua Lin orthopedic", None);
        assert_eq!(q4.author_name, "Jianhua Lin");
        assert_eq!(q4.topic_hint.as_deref(), Some("orthopedic"));

        let q5 = parse_scholar_query("0000-0002-7181-8032", None);
        assert_eq!(q5.orcid.as_deref(), Some("0000-0002-7181-8032"));
        assert_eq!(build_pubmed_term(&q5), "0000-0002-7181-8032[auid]");
        assert_eq!(build_europepmc_query(&q5), "AUTHORID:\"0000-0002-7181-8032\"");

        let q6 = parse_scholar_query("Berenbaum F[Author]", None);
        assert!(q6.is_raw_pubmed_syntax);
        assert_eq!(build_pubmed_term(&q6), "Berenbaum F[Author]");

        // 2-letter Chinese surnames (Li, Wu, Xu, He, Ma) must NOT be misclassified as middle initials
        let q7 = parse_scholar_query("Wei Li Peking Union", None);
        assert_eq!(q7.author_name, "Wei Li");
        assert_eq!(q7.affiliation_hint.as_deref(), Some("Peking Union"));

        let q8 = parse_scholar_query("Jun Wu Harvard", None);
        assert_eq!(q8.author_name, "Jun Wu");
        assert_eq!(q8.affiliation_hint.as_deref(), Some("Harvard"));
    }

    #[test]
    fn test_parse_pubmed_efetch_xml_isolates_references_and_decodes_entities() {
        let sample_xml = r#"
        <PubmedArticleSet>
          <PubmedArticle>
            <MedlineCitation>
              <PMID Version="1">43013683</PMID>
              <Article>
                <Journal>
                  <Title>Science translational medicine</Title>
                  <JournalIssue>
                    <PubDate>
                      <Year>2026</Year>
                      <Month>Mar</Month>
                      <Day>18</Day>
                    </PubDate>
                  </JournalIssue>
                </Journal>
                <ArticleTitle>Dual inhibition of TNF-&#x3b1; and IL-1&#x3b2; in <i>osteoarthritis</i> &amp; joint repair.</ArticleTitle>
                <Abstract>
                  <AbstractText Label="BACKGROUND">Osteoarthritis involves synovial inflammation.</AbstractText>
                  <AbstractText Label="RESULTS">BIG2 reduced cartilage degradation.</AbstractText>
                </Abstract>
                <AuthorList>
                  <Author>
                    <LastName>Liu</LastName>
                    <ForeName>Chuan-Ju</ForeName>
                    <Initials>CJ</Initials>
                    <Identifier Source="ORCID">0000-0002-7181-8032</Identifier>
                    <AffiliationInfo>
                      <Affiliation>Department of Orthopaedics and Rehabilitation, Yale University School of Medicine, New Haven, CT, USA. Electronic address: test@yale.edu.</Affiliation>
                    </AffiliationInfo>
                  </Author>
                </AuthorList>
              </Article>
              <MeshHeadingList>
                <MeshHeading><DescriptorName>Animals</DescriptorName></MeshHeading>
                <MeshHeading><DescriptorName>Osteoarthritis</DescriptorName></MeshHeading>
                <MeshHeading><DescriptorName>Tumor Necrosis Factor-alpha</DescriptorName></MeshHeading>
              </MeshHeadingList>
            </MedlineCitation>
            <PubmedData>
              <ArticleIdList>
                <ArticleId IdType="pubmed">43013683</ArticleId>
                <ArticleId IdType="doi">10.1126/scitranslmed.aec8494</ArticleId>
                <ArticleId IdType="pmc">PMC11999999</ArticleId>
              </ArticleIdList>
              <ReferenceList>
                <Reference>
                  <ArticleIdList>
                    <ArticleId IdType="doi">10.1038/should-not-be-picked</ArticleId>
                  </ArticleIdList>
                </Reference>
              </ReferenceList>
            </PubmedData>
          </PubmedArticle>
        </PubmedArticleSet>
        "#;

        let recs = parse_pubmed_efetch_xml(sample_xml);
        assert_eq!(recs.len(), 1);
        let r = &recs[0];
        assert_eq!(r.pmid, "43013683");
        assert_eq!(r.pmcid, "PMC11999999");
        assert_eq!(r.doi, "10.1126/scitranslmed.aec8494");
        assert_eq!(
            r.title,
            "Dual inhibition of TNF-α and IL-1β in osteoarthritis & joint repair."
        );
        assert_eq!(r.published_date, "2026-03-18");
        assert_eq!(r.year, Some(2026));
        assert!(r.abstract_text.contains("BACKGROUND: Osteoarthritis"));
        assert!(r.abstract_text.contains("RESULTS: BIG2"));
        assert_eq!(r.author_details.len(), 1);
        assert_eq!(r.author_details[0].orcid, "0000-0002-7181-8032");
        assert_eq!(
            r.pdf_url,
            "https://pmc.ncbi.nlm.nih.gov/articles/PMC11999999/pdf/"
        );
    }

    #[test]
    fn test_parse_pubmed_date_preserves_month_and_year_precision() {
        let month_only_xml = r#"
        <PubmedArticleSet>
          <PubmedArticle>
            <MedlineCitation>
              <PMID Version="1">50000001</PMID>
              <Article>
                <Journal><JournalIssue><PubDate><Year>2026</Year><Month>Dec</Month></PubDate></JournalIssue></Journal>
                <ArticleTitle>Month precision paper</ArticleTitle>
              </Article>
            </MedlineCitation>
          </PubmedArticle>
          <PubmedArticle>
            <MedlineCitation>
              <PMID Version="1">50000002</PMID>
              <Article>
                <Journal><JournalIssue><PubDate><Year>2025</Year></PubDate></JournalIssue></Journal>
                <ArticleTitle>Year precision paper</ArticleTitle>
              </Article>
            </MedlineCitation>
          </PubmedArticle>
        </PubmedArticleSet>
        "#;
        let recs = parse_pubmed_efetch_xml(month_only_xml);
        assert_eq!(recs.len(), 2);
        assert_eq!(recs[0].published_date, "2026-12");
        assert_eq!(recs[0].year, Some(2026));
        assert_eq!(recs[1].published_date, "2025");
        assert_eq!(recs[1].year, Some(2025));
    }

    #[test]
    fn test_parse_europepmc_and_cluster_scholars() {
        let epmc_json = json!({
            "hitCount": 185,
            "resultList": {
                "result": [
                    {
                        "pmid": "43013683",
                        "pmcid": "PMC11999999",
                        "doi": "10.1126/scitranslmed.aec8494",
                        "title": "Dual inhibition of TNF-alpha in osteoarthritis",
                        "pubYear": "2026",
                        "firstPublicationDate": "2026-03-18",
                        "citedByCount": 42,
                        "journalInfo": { "journal": { "title": "Science Translational Medicine" } },
                        "abstractText": "Cartilage and synovial macrophage study.",
                        "meshHeadingList": {
                            "meshHeading": [
                                { "descriptorName": "Humans" },
                                { "descriptorName": "Osteoarthritis" },
                                { "descriptorName": "Cartilage" }
                            ]
                        },
                        "authorList": {
                            "author": [
                                {
                                    "fullName": "Chuan-Ju Liu",
                                    "firstName": "Chuan-Ju",
                                    "lastName": "Liu",
                                    "initials": "CJ",
                                    "authorId": { "type": "ORCID", "value": "0000-0002-7181-8032" },
                                    "authorAffiliationDetailsList": {
                                        "authorAffiliation": [
                                            { "affiliation": "Department of Orthopaedics and Rehabilitation, Yale University School of Medicine, New Haven, CT." }
                                        ]
                                    }
                                }
                            ]
                        }
                    },
                    {
                        "pmid": "42906433",
                        "doi": "10.1016/j.bioadv.2026.215253",
                        "title": "Injectable hydrogel enables Atsttrin/TNFR2 signaling",
                        "pubYear": "2027",
                        "firstPublicationDate": "2027-01-01",
                        "citedByCount": 15,
                        "journalInfo": { "journal": { "title": "Biomaterials Advances" } },
                        "meshHeadingList": {
                            "meshHeading": [
                                { "descriptorName": "Animals" },
                                { "descriptorName": "Bone Regeneration" }
                            ]
                        },
                        "authorList": {
                            "author": [
                                {
                                    "fullName": "Chuanju Liu",
                                    "firstName": "Chuanju",
                                    "lastName": "Liu",
                                    "initials": "C",
                                    "authorAffiliationDetailsList": {
                                        "authorAffiliation": [
                                            { "affiliation": "Department of Orthopaedics, Yale University School of Medicine, USA." }
                                        ]
                                    }
                                }
                            ]
                        }
                    }
                ]
            }
        });

        let (hits, works) = parse_europepmc_response(&epmc_json);
        assert_eq!(hits, 185);
        assert_eq!(works.len(), 2);

        let parsed = parse_scholar_query("Chuanju Liu", None);
        let candidates = cluster_scholars_from_works(works, &parsed, 185, hits);
        assert_eq!(candidates.len(), 1, "hyphenated & non-hyphenated same-Yale author must cluster into 1 scholar");
        let c = &candidates[0];
        assert_eq!(c.orcid, "0000-0002-7181-8032");
        assert_eq!(c.works_count, 185);
        assert_eq!(c.citations_count, 57);
        assert_eq!(c.h_index, 2);
        assert!(!c.topics.iter().any(|t| t == "Humans" || t == "Animals"));
        assert!(c.topics.iter().any(|t| t == "Osteoarthritis"));
        assert_eq!(c.sample_papers.len(), 2);
        assert!(c.affiliation.contains("Yale University"));
    }

    #[test]
    fn test_institution_anchor_and_email_stripping() {
        let raw = "Department of Orthopedics, Shanghai Sixth People's Hospital Affiliated to Shanghai Jiao Tong University School of Medicine, Shanghai 200233, China. Electronic address: doctor@sjtu.edu.cn.";
        let disp = clean_affiliation_display(raw);
        assert!(!disp.contains("doctor@sjtu.edu.cn"));
        let anchor = extract_institution_anchor(raw);
        assert!(anchor.contains("Shanghai Sixth People's Hospital"));
    }

    #[test]
    fn test_author_matches_query_rejects_prefix_and_sibling_collisions() {
        let q = parse_scholar_query("Xin Chen", None);
        let make_au = |fore: &str, last: &str, init: &str| PubMedAuthorDetail {
            full_name: format!("{fore} {last}"),
            last_name: last.into(),
            fore_name: fore.into(),
            initials: init.into(),
            orcid: String::new(),
            affiliation: String::new(),
        };

        assert!(author_matches_query(&make_au("Xin", "Chen", "X"), &q));
        assert!(author_matches_query(&make_au("XIN", "CHEN", "X"), &q));
        assert!(!author_matches_query(&make_au("Xinyi", "Chen", "X"), &q));
        assert!(!author_matches_query(&make_au("Xin-Yi", "Chen", "XY"), &q));
        assert!(!author_matches_query(&make_au("Shuchang", "Chen", "S"), &q));
        assert!(!author_matches_query(&make_au("Yuxin", "Chen", "Y"), &q));
        assert!(!author_matches_query(&make_au("Ming-Xin", "Chen", "MX"), &q));

        let q_init = parse_scholar_query("Weber F", None);
        assert!(author_matches_query(&make_au("Francis", "Weber", "F"), &q_init));
        let q_dj = parse_scholar_query("Miller DJ", None);
        assert!(author_matches_query(&make_au("David J", "Miller", "DJ"), &q_dj));
        let q_hyp = parse_scholar_query("Wei-Ming Lin", None);
        assert!(author_matches_query(&make_au("Weiming", "Lin", "W"), &q_hyp));

        assert!(!names_likely_same_person("Xin Chen", "Xinyi Chen"));
        assert!(!names_likely_same_person("Xin Chen", "Shuchang Chen"));
        assert!(names_likely_same_person("Xin Chen", "Chen Xin"));
        assert!(names_likely_same_person("Wei-Ming Lin", "Weiming Lin"));
        assert!(names_likely_same_person("David J Miller", "David John Miller"));
    }

    #[test]
    fn test_merge_pubmed_and_openalex_preserves_pubmed_only_and_rejects_orcid_or_name_conflicts() {
        let pm_xin = PubMedScholarCandidate {
            source: "pubmed".into(),
            openalex_id: String::new(),
            pubmed_query: "\"Xin Chen\"[Author] AND \"Pacific General Hospital\"[Affiliation]".into(),
            display_name: "Xin Chen".into(),
            affiliation: "Department of Oncology, Pacific General Hospital, Stanford University, USA".into(),
            orcid: "0000-0002-5000-1189".into(),
            h_index: 12,
            works_count: 45,
            citations_count: 800,
            topics: vec!["Immunotherapy".into(), "Tumor Microenvironment".into()],
            recent_journals: vec!["Nature Medicine".into()],
            sample_papers: Vec::new(),
        };

        let oa_wrong_xinyi = OpenAlexAuthorEnriched {
            candidate: crate::core_models::OpenAlexAuthorCandidate {
                openalex_id: "A5060000001".into(),
                display_name: "Xinyi Chen".into(),
                affiliation: "Mayo Clinic".into(),
                orcid: "0000-0002-1800-4562".into(),
                h_index: 34,
                works_count: 175,
                citations_count: 3457,
                topics: vec!["Lymphoma Diagnosis and Treatment".into()],
            },
            all_affiliations: vec!["Mayo Clinic".into()],
            name_alternatives: vec!["X. Chen".into(), "Chen, X.".into(), "Xinyi Chen".into()],
            is_biomedical: true,
        };

        // 1. PubMed Xin Chen + unrelated OpenAlex Xinyi Chen MUST NOT merge
        let res1 = merge_pubmed_and_openalex(vec![pm_xin.clone()], vec![oa_wrong_xinyi]);
        let pm_entry = res1
            .iter()
            .find(|c| c.display_name == "Xin Chen")
            .expect("PubMed Xin Chen preserved");
        assert_eq!(pm_entry.source, "pubmed");
        assert_eq!(pm_entry.openalex_id, "");
        assert_eq!(pm_entry.orcid, "0000-0002-5000-1189");

        // 2. PubMed-only scholar without ORCID/affiliation MUST NOT blindly merge on `merged.len() == 1`
        let pm_only_no_orcid = PubMedScholarCandidate {
            orcid: String::new(),
            affiliation: String::new(),
            ..pm_xin.clone()
        };
        let oa_unrelated_xin = OpenAlexAuthorEnriched {
            candidate: crate::core_models::OpenAlexAuthorCandidate {
                openalex_id: "A5099999999".into(),
                display_name: "Xin Chen".into(),
                affiliation: String::new(),
                orcid: String::new(),
                h_index: 50,
                works_count: 300,
                citations_count: 12000,
                topics: vec!["Photovoltaic Power Systems".into()],
            },
            all_affiliations: Vec::new(),
            name_alternatives: vec!["Xin Chen".into()],
            is_biomedical: false,
        };
        let res2 = merge_pubmed_and_openalex(vec![pm_only_no_orcid], vec![oa_unrelated_xin]);
        assert_eq!(res2.len(), 2);
        let pm_kept = res2.iter().find(|c| c.source == "pubmed").unwrap();
        assert_eq!(pm_kept.openalex_id, "");

        // 3. Matching ORCID merges cleanly into `source = "merged"`
        let oa_real_xin = OpenAlexAuthorEnriched {
            candidate: crate::core_models::OpenAlexAuthorCandidate {
                openalex_id: "A5100001001".into(),
                display_name: "Xin Chen".into(),
                affiliation: "Pacific General Hospital".into(),
                orcid: "0000-0002-5000-1189".into(),
                h_index: 25,
                works_count: 135,
                citations_count: 1748,
                topics: vec!["Cancer Immunotherapy".into()],
            },
            all_affiliations: vec![
                "Stanford University".into(),
                "Pacific General Hospital".into(),
            ],
            name_alternatives: vec!["Xin Chen".into()],
            is_biomedical: true,
        };
        let res3 = merge_pubmed_and_openalex(vec![pm_xin], vec![oa_real_xin]);
        assert_eq!(res3.len(), 1);
        assert_eq!(res3[0].source, "merged");
        assert_eq!(res3[0].openalex_id, "A5100001001");
    }

    #[test]
    fn test_work_matches_pubmed_scholar_filters_wrong_authors_and_multicenter_homonyms() {
        let make_work = |details: Vec<PubMedAuthorDetail>| PubMedWorkRecord {
            external_id: "pmid:41900001".into(),
            pmid: "41900001".into(),
            pmcid: String::new(),
            title: "Targeted Immunotherapy Outcomes".into(),
            authors: details.iter().map(|d| d.full_name.clone()).collect(),
            author_details: details,
            venue: "Nature Medicine".into(),
            year: Some(2026),
            published_date: "2026-03-27".into(),
            doi: "10.1038/s41591-026-00001-1".into(),
            url: "https://pubmed.ncbi.nlm.nih.gov/41900001/".into(),
            pdf_url: String::new(),
            abstract_text: String::new(),
            mesh_terms: Vec::new(),
            keywords: Vec::new(),
            citation_count: None,
            source: "pubmed".into(),
        };

        let pac_aff = Some("Department of Oncology, Pacific General Hospital, Stanford University, USA");

        let wrong_authors_work = make_work(vec![
            PubMedAuthorDetail {
                full_name: "Xinyi Chen".into(),
                last_name: "Chen".into(),
                fore_name: "Xinyi".into(),
                initials: "X".into(),
                orcid: String::new(),
                affiliation: "Pacific General Hospital, Stanford University".into(),
            },
            PubMedAuthorDetail {
                full_name: "Shuchang Chen".into(),
                last_name: "Chen".into(),
                fore_name: "Shuchang".into(),
                initials: "S".into(),
                orcid: String::new(),
                affiliation: "Northern Polytechnic Institute".into(),
            },
        ]);
        assert!(!work_matches_pubmed_scholar(
            &wrong_authors_work,
            Some("Xin Chen"),
            Some("0000-0002-5000-1189"),
            pac_aff,
        ));

        // Multicenter homonym: Xin Chen is at unrelated hospital while co-author is at tracked hospital -> REJECTED
        let multicenter_homonym = make_work(vec![
            PubMedAuthorDetail {
                full_name: "Xin Chen".into(),
                last_name: "Chen".into(),
                fore_name: "Xin".into(),
                initials: "X".into(),
                orcid: String::new(),
                affiliation: "Eastern Memorial Hospital, Boston, USA".into(),
            },
            PubMedAuthorDetail {
                full_name: "Jian Li".into(),
                last_name: "Li".into(),
                fore_name: "Jian".into(),
                initials: "J".into(),
                orcid: String::new(),
                affiliation: "Pacific General Hospital, Stanford University".into(),
            },
        ]);
        assert!(!work_matches_pubmed_scholar(
            &multicenter_homonym,
            Some("Xin Chen"),
            Some("0000-0002-5000-1189"),
            pac_aff,
        ));

        let real_work = make_work(vec![PubMedAuthorDetail {
            full_name: "Xin Chen".into(),
            last_name: "Chen".into(),
            fore_name: "Xin".into(),
            initials: "X".into(),
            orcid: String::new(),
            affiliation: "Department of Oncology, Pacific General Hospital, Stanford University".into(),
        }]);
        assert!(work_matches_pubmed_scholar(
            &real_work,
            Some("Xin Chen"),
            Some("0000-0002-5000-1189"),
            pac_aff,
        ));
    }

    #[test]
    fn test_work_matches_pubmed_scholar_cjk_and_mixed_with_orcid() {
        let make_work = |venue: &str, doi: &str, details: Vec<PubMedAuthorDetail>| PubMedWorkRecord {
            external_id: "pmid:41900002".into(),
            pmid: "41900002".into(),
            pmcid: String::new(),
            title: "Immunotherapy Clinical Cohort".into(),
            authors: details.iter().map(|d| d.full_name.clone()).collect(),
            author_details: details,
            venue: venue.into(),
            year: Some(2026),
            published_date: "2026-04-01".into(),
            doi: doi.into(),
            url: "https://pubmed.ncbi.nlm.nih.gov/41900002/".into(),
            pdf_url: String::new(),
            abstract_text: String::new(),
            mesh_terms: Vec::new(),
            keywords: Vec::new(),
            citation_count: None,
            source: "pubmed".into(),
        };

        let pac_aff = Some("Pacific General Hospital, Stanford University, USA");

        // Pure CJK scholar ("陈新") + ORCID on PubMed paper WITHOUT XML ORCID tags -> ACCEPTED
        let pm_no_xml_orcid = make_work(
            "Lancet Oncology",
            "10.1016/s1470-2045(26)00001-1",
            vec![
                PubMedAuthorDetail {
                    full_name: "Yifan Zhang".into(),
                    last_name: "Zhang".into(),
                    fore_name: "Yifan".into(),
                    initials: "Y".into(),
                    orcid: String::new(),
                    affiliation: "Pacific General Hospital, Stanford University".into(),
                },
                PubMedAuthorDetail {
                    full_name: "Xin Chen".into(),
                    last_name: "Chen".into(),
                    fore_name: "Xin".into(),
                    initials: "X".into(),
                    orcid: String::new(),
                    affiliation: "Pacific General Hospital, Stanford University".into(),
                },
            ],
        );
        assert!(work_matches_pubmed_scholar(
            &pm_no_xml_orcid,
            Some("陈新"),
            Some("0000-0002-5000-1189"),
            pac_aff,
        ));

        // Figshare dataset -> REJECTED even for pure CJK scholar
        let figshare_item = make_work(
            "Figshare",
            "10.6084/m9.figshare.32681988",
            pm_no_xml_orcid.author_details.clone(),
        );
        assert!(!work_matches_pubmed_scholar(
            &figshare_item,
            Some("陈新"),
            Some("0000-0002-5000-1189"),
            pac_aff,
        ));

        // All authors have explicit conflicting ORCID at unrelated institution -> REJECTED
        let all_conflicting = make_work(
            "BMC Medicine",
            "10.1186/s12916-026-00001-1",
            vec![PubMedAuthorDetail {
                full_name: "Xinyi Chen".into(),
                last_name: "Chen".into(),
                fore_name: "Xinyi".into(),
                initials: "X".into(),
                orcid: "0000-0002-1800-4562".into(),
                affiliation: "Mayo Clinic, Rochester, MN".into(),
            }],
        );
        assert!(!work_matches_pubmed_scholar(
            &all_conflicting,
            Some("陈新"),
            Some("0000-0002-5000-1189"),
            pac_aff,
        ));

        // Mixed CJK+Latin scholar ("陈新 (Xin Chen)") + ORCID without XML ORCID:
        // accepts real Xin Chen, rejects Xinyi Chen
        assert!(work_matches_pubmed_scholar(
            &pm_no_xml_orcid,
            Some("陈新 (Xin Chen)"),
            Some("0000-0002-5000-1189"),
            pac_aff,
        ));

        let xinyi_pac = make_work(
            "BMC Medicine",
            "10.1186/s12916-026-00002-2",
            vec![PubMedAuthorDetail {
                full_name: "Xinyi Chen".into(),
                last_name: "Chen".into(),
                fore_name: "Xinyi".into(),
                initials: "X".into(),
                orcid: String::new(),
                affiliation: "Pacific General Hospital, Stanford University".into(),
            }],
        );
        assert!(!work_matches_pubmed_scholar(
            &xinyi_pac,
            Some("陈新 (Xin Chen)"),
            Some("0000-0002-5000-1189"),
            pac_aff,
        ));
    }

    #[test]
    fn test_extract_orcid_utf8_cjk_and_accented_safe() {
        // Long CJK strings (>= 19 UTF-8 bytes) must never panic on non-char-boundary slicing
        assert_eq!(extract_orcid("清华大学 人工智能 朱军"), None);
        assert_eq!(extract_orcid("北京协和医院神经内科主任医师教授"), None);
        // Accented Latin names >= 19 bytes
        assert_eq!(
            extract_orcid("José García-López Universidad Autónoma de Madrid"),
            None
        );
        // Valid ORCID embedded after multi-byte CJK text
        assert_eq!(
            extract_orcid("清华大学朱军 ORCID: 0000-0002-7181-803x 人工智能"),
            Some("0000-0002-7181-803X".to_string())
        );
        assert_eq!(
            extract_orcid("https://orcid.org/0000-0002-5000-1189"),
            Some("0000-0002-5000-1189".to_string())
        );
        assert_eq!(extract_orcid("0000-0000-0000-0000"), None);
    }

    #[test]
    fn test_search_unified_scholars_future_size_is_small() {
        let opts = PubMedOptions::new(None, None);
        let fut = search_unified_scholars("Jun Zhu", None, None, None, &opts);
        let size = std::mem::size_of_val(&fut);
        assert!(
            size <= 2048,
            "search_unified_scholars future size {size} bytes exceeds 2048 bytes"
        );
    }
}
