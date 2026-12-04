use std::collections::{HashMap, HashSet};
use std::sync::OnceLock;
use std::time::Duration;

use anyhow::{Context, Result};
use chrono::{DateTime, Duration as ChronoDuration, Utc};
use reqwest::Client;
use rusqlite::{params, Connection, OptionalExtension};
use serde::Deserialize;
use serde_json::Value;
use tauri::State;

use crate::core_models::{JournalEnrichReport, JournalMetrics};
use crate::db;
use crate::state::AppState;

const BUNDLED_JOURNAL_METRICS_JSON: &str = include_str!("../data/journal_metrics.json");
const CACHE_TTL_DAYS: i64 = 30;
const MAX_REMOTE_PER_BATCH: usize = 25;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BundledDataset {
    meta: BundledMeta,
    journals: Vec<BundledRow>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BundledMeta {
    cas_edition: String,
    jcr_edition: String,
    #[allow(dead_code)]
    count: usize,
}

/// Tuple encoding:
/// `(canonical_name, issns, aliases, cas_category, cas_zone, cas_top_int, impact_factor, jcr_quartile)`
type BundledRow = (
    String,
    Vec<String>,
    Vec<String>,
    String,
    Option<i64>,
    u8,
    Option<f64>,
    String,
);

#[derive(Debug, Clone)]
struct IndexedJournal {
    canonical_name: String,
    primary_issn: String,
    cas_category: String,
    cas_zone: Option<i64>,
    cas_top: bool,
    impact_factor: Option<f64>,
    jcr_quartile: String,
}

struct JournalIndex {
    edition_label: String,
    entries: Vec<IndexedJournal>,
    by_name: HashMap<String, usize>,
    by_issn: HashMap<String, usize>,
}

static JOURNAL_INDEX: OnceLock<JournalIndex> = OnceLock::new();

fn entry_quality_rank(e: &IndexedJournal) -> (u8, i64, i64) {
    let zone_score = match e.cas_zone {
        Some(1) => 4,
        Some(2) => 3,
        Some(3) => 2,
        Some(4) => 1,
        _ => 0,
    };
    let top_score = if e.cas_top { 1 } else { 0 };
    let if_score = e
        .impact_factor
        .map(|v| (v * 100.0).round() as i64)
        .unwrap_or(0);
    (zone_score, top_score, if_score)
}

fn load_journal_index() -> &'static JournalIndex {
    JOURNAL_INDEX.get_or_init(|| {
        let dataset: BundledDataset = serde_json::from_str(BUNDLED_JOURNAL_METRICS_JSON)
            .expect("bundled journal_metrics.json must be valid JSON");

        let edition_label = format!(
            "CAS {} / JCR {}",
            dataset.meta.cas_edition, dataset.meta.jcr_edition
        );

        let mut entries: Vec<IndexedJournal> = Vec::with_capacity(dataset.journals.len());
        let mut by_name: HashMap<String, usize> = HashMap::with_capacity(dataset.journals.len() * 2);
        let mut by_issn: HashMap<String, usize> = HashMap::with_capacity(dataset.journals.len() * 2);
        let mut raw_aliases: Vec<(usize, Vec<String>)> = Vec::with_capacity(dataset.journals.len());

        // Pass 1: Insert canonical titles and ISSNs first so aliases can never shadow canonical titles.
        for (name, issns, aliases, cas_cat, cas_zone, cas_top_int, impact_factor, jcr_quartile) in
            dataset.journals
        {
            let idx = entries.len();
            let primary_issn = issns.first().cloned().unwrap_or_default();
            let entry = IndexedJournal {
                canonical_name: name.clone(),
                primary_issn,
                cas_category: cas_cat,
                cas_zone,
                cas_top: cas_top_int != 0,
                impact_factor,
                jcr_quartile,
            };
            let rank = entry_quality_rank(&entry);

            let norm_canon = normalize_venue_key(&name);
            if !norm_canon.is_empty() {
                match by_name.get(&norm_canon).copied() {
                    Some(prev) if entry_quality_rank(&entries[prev]) >= rank => {}
                    _ => {
                        by_name.insert(norm_canon, idx);
                    }
                }
            }
            if name.contains(':') {
                let stripped = normalize_venue_strip_subtitle(&name);
                if !stripped.is_empty() {
                    by_name.entry(stripped).or_insert(idx);
                }
            }
            for issn in issns {
                if let Some(clean_issn) = normalize_issn(&issn) {
                    by_issn.entry(clean_issn).or_insert(idx);
                }
            }

            entries.push(entry);
            if !aliases.is_empty() {
                raw_aliases.push((idx, aliases));
            }
        }

        // Pass 2: Insert aliases without overwriting canonical titles.
        let canonical_keys: HashSet<String> = by_name.keys().cloned().collect();
        for (idx, aliases) in raw_aliases {
            let rank = entry_quality_rank(&entries[idx]);
            for alias in aliases {
                let key = normalize_venue_key(&alias);
                if key.is_empty() || canonical_keys.contains(&key) {
                    continue;
                }
                match by_name.get(&key).copied() {
                    Some(prev) if entry_quality_rank(&entries[prev]) >= rank => {}
                    _ => {
                        by_name.insert(key, idx);
                    }
                }
            }
        }

        JournalIndex {
            edition_label,
            entries,
            by_name,
            by_issn,
        }
    })
}

/// Returns total number of bundled journals loaded from `journal_metrics.json`.
pub fn bundled_journal_count() -> usize {
    load_journal_index().entries.len()
}

/// Normalizes an ISSN string (with or without hyphen) to `XXXX-XXXX` uppercase.
pub fn normalize_issn(raw: &str) -> Option<String> {
    let clean: String = raw
        .trim()
        .chars()
        .filter(|c| !c.is_whitespace() && *c != '-')
        .map(|c| c.to_ascii_uppercase())
        .collect();
    if clean.len() != 8 {
        return None;
    }
    let bytes = clean.as_bytes();
    if bytes[..7].iter().all(|b| b.is_ascii_digit())
        && (bytes[7].is_ascii_digit() || bytes[7] == b'X')
    {
        Some(format!("{}-{}", &clean[..4], &clean[4..]))
    } else {
        None
    }
}

/// Strips a single trailing parenthetical qualifier such as `(Clifton, N.J.)` or `(Weinheim, ...)`.
fn strip_trailing_parens(s: &str) -> &str {
    let trimmed = s.trim();
    if trimmed.ends_with(')') {
        if let Some(open_idx) = trimmed.rfind('(') {
            let prefix = trimmed[..open_idx].trim();
            if prefix.len() >= 3 {
                return prefix;
            }
        }
    }
    trimmed
}

/// Normalizes a journal title or PubMed ISO abbreviation into a canonical lookup key:
/// - Strips trailing parenthetical qualifiers like `(Weinheim, Baden-Wurttemberg, Germany)`
/// - Replaces `&` with ` and `
/// - Keeps ASCII alphanumerics separated by single spaces, lowercased
/// - Drops leading `"the "`
pub fn normalize_venue_key(raw: &str) -> String {
    let base = strip_trailing_parens(raw);
    let mut expanded = String::with_capacity(base.len() + 8);
    for ch in base.chars() {
        if ch == '&' {
            expanded.push_str(" and ");
        } else if ch.is_ascii_alphanumeric() {
            expanded.push(ch.to_ascii_lowercase());
        } else {
            expanded.push(' ');
        }
    }
    let collapsed = expanded
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    if let Some(rest) = collapsed.strip_prefix("the ") {
        rest.to_string()
    } else {
        collapsed
    }
}

/// Strips colon subtitle (e.g. `"Knee surgery, sports traumatology, arthroscopy : official journal of the ESSKA"`)
/// before applying `normalize_venue_key`.
pub fn normalize_venue_strip_subtitle(raw: &str) -> String {
    let trimmed = raw.trim();
    if let Some((left, _)) = trimmed.split_once(':') {
        let left_trim = left.trim();
        if left_trim.len() >= 4 {
            return normalize_venue_key(left_trim);
        }
    }
    normalize_venue_key(trimmed)
}

/// Returns true if the venue string denotes a preprint server rather than a peer-reviewed journal.
pub fn is_preprint_venue(raw: &str) -> bool {
    let norm = normalize_venue_key(raw);
    if norm.is_empty() {
        return false;
    }
    matches!(
        norm.as_str(),
        "arxiv"
            | "biorxiv"
            | "medrxiv"
            | "chemrxiv"
            | "ssrn"
            | "ssrn electronic journal"
            | "research square"
            | "preprints"
            | "preprints org"
            | "osf preprints"
            | "authorea"
            | "psyarxiv"
            | "socarxiv"
            | "eartharxiv"
            | "engrxiv"
            | "techrxiv"
    ) || norm.starts_with("arxiv ")
        || norm.starts_with("biorxiv ")
        || norm.starts_with("medrxiv ")
        || norm.contains("preprint")
}

fn entry_to_metrics(index: &JournalIndex, entry: &IndexedJournal, source: &str) -> JournalMetrics {
    JournalMetrics {
        canonical_name: entry.canonical_name.clone(),
        issn: entry.primary_issn.clone(),
        cas_zone: entry.cas_zone,
        cas_top: entry.cas_top,
        cas_category: entry.cas_category.clone(),
        impact_factor: entry.impact_factor,
        jcr_quartile: entry.jcr_quartile.clone(),
        two_yr_citedness: None,
        source: source.to_string(),
        edition: index.edition_label.clone(),
    }
}

/// Pure in-memory lookup against the bundled CAS 2025 + JCR 2024 + NLM Medline dictionary.
/// Sub-millisecond, zero network I/O, zero hallucination.
pub fn lookup_bundled(venue_or_issn: &str) -> Option<JournalMetrics> {
    let trimmed = venue_or_issn.trim();
    if trimmed.is_empty() || is_preprint_venue(trimmed) {
        return None;
    }

    let index = load_journal_index();

    // 1. Direct ISSN match
    if let Some(issn) = normalize_issn(trimmed) {
        if let Some(&idx) = index.by_issn.get(&issn) {
            return Some(entry_to_metrics(index, &index.entries[idx], "cas_jcr_bundled"));
        }
    }

    // 2. Full normalized title / PubMed ISO abbreviation match
    let key = normalize_venue_key(trimmed);
    if !key.is_empty() {
        if let Some(&idx) = index.by_name.get(&key) {
            return Some(entry_to_metrics(index, &index.entries[idx], "cas_jcr_bundled"));
        }
    }

    // 3. Colon-subtitle stripped match (handles Europe PMC "Title : official journal of ...")
    if trimmed.contains(':') {
        let stripped = normalize_venue_strip_subtitle(trimmed);
        if !stripped.is_empty() && stripped != key {
            if let Some(&idx) = index.by_name.get(&stripped) {
                return Some(entry_to_metrics(index, &index.entries[idx], "cas_jcr_bundled"));
            }
        }
    }

    // 4. Retry stripping dash-delimited suffixes
    if let Some((left, _)) = trimmed.split_once(" - ") {
        let left_key = normalize_venue_key(left);
        if !left_key.is_empty() && left_key != key {
            if let Some(&idx) = index.by_name.get(&left_key) {
                return Some(entry_to_metrics(index, &index.entries[idx], "cas_jcr_bundled"));
            }
        }
    }

    None
}

/// Looks up a journal metric by ISSN against the bundled CAS/JCR dictionary.
pub fn lookup_bundled_by_issn(issn: &str) -> Option<JournalMetrics> {
    let clean = normalize_issn(issn)?;
    let index = load_journal_index();
    let &idx = index.by_issn.get(&clean)?;
    Some(entry_to_metrics(index, &index.entries[idx], "cas_jcr_bundled"))
}

// ============================================================
// SQLite Cache (`journal_metrics_cache`)
// ============================================================

#[derive(Debug, Clone)]
enum CacheLookup {
    Hit(JournalMetrics),
    NegativeFresh,
    MissOrStale,
}

fn is_cache_fresh(updated_at: &str) -> bool {
    let Ok(parsed) = DateTime::parse_from_rfc3339(updated_at) else {
        return false;
    };
    Utc::now() - parsed.with_timezone(&Utc) < ChronoDuration::days(CACHE_TTL_DAYS)
}

fn read_cache_entry(conn: &Connection, venue_key: &str) -> Result<CacheLookup> {
    let row: Option<(
        String,
        String,
        Option<i64>,
        i64,
        String,
        Option<f64>,
        String,
        Option<f64>,
        String,
        String,
    )> = conn
        .query_row(
            "SELECT canonical_name, issn, cas_zone, cas_top, cas_category,
                    impact_factor, jcr_quartile, two_yr_citedness, metrics_source, updated_at
             FROM journal_metrics_cache
             WHERE venue_key = ?1",
            params![venue_key],
            |r| {
                Ok((
                    r.get(0)?,
                    r.get(1)?,
                    r.get(2)?,
                    r.get(3)?,
                    r.get(4)?,
                    r.get(5)?,
                    r.get(6)?,
                    r.get(7)?,
                    r.get(8)?,
                    r.get(9)?,
                ))
            },
        )
        .optional()?;

    let Some((
        canonical_name,
        issn,
        cas_zone,
        cas_top_int,
        cas_category,
        impact_factor,
        jcr_quartile,
        two_yr_citedness,
        metrics_source,
        updated_at,
    )) = row
    else {
        return Ok(CacheLookup::MissOrStale);
    };

    if metrics_source == "not_found" {
        return Ok(if is_cache_fresh(&updated_at) {
            CacheLookup::NegativeFresh
        } else {
            CacheLookup::MissOrStale
        });
    }

    if !issn.is_empty() && cas_zone.is_none() && impact_factor.is_none() {
        if let Some(bundled) = lookup_bundled_by_issn(&issn) {
            return Ok(CacheLookup::Hit(bundled));
        }
    }

    let edition = if cas_zone.is_some() || impact_factor.is_some() {
        load_journal_index().edition_label.clone()
    } else {
        "OpenAlex".to_string()
    };

    Ok(CacheLookup::Hit(JournalMetrics {
        canonical_name,
        issn,
        cas_zone,
        cas_top: cas_top_int != 0,
        cas_category,
        impact_factor,
        jcr_quartile,
        two_yr_citedness,
        source: metrics_source,
        edition,
    }))
}

pub fn upsert_cache_metric(
    conn: &Connection,
    venue_key: &str,
    metrics: Option<&JournalMetrics>,
) -> Result<()> {
    if venue_key.trim().is_empty() {
        return Ok(());
    }
    let now = db::now_iso();
    if let Some(m) = metrics {
        conn.execute(
            "INSERT INTO journal_metrics_cache (
                venue_key, canonical_name, issn, cas_zone, cas_top, cas_category,
                impact_factor, jcr_quartile, two_yr_citedness, metrics_source, updated_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
             ON CONFLICT(venue_key) DO UPDATE SET
                canonical_name = excluded.canonical_name,
                issn = excluded.issn,
                cas_zone = excluded.cas_zone,
                cas_top = excluded.cas_top,
                cas_category = excluded.cas_category,
                impact_factor = excluded.impact_factor,
                jcr_quartile = excluded.jcr_quartile,
                two_yr_citedness = excluded.two_yr_citedness,
                metrics_source = excluded.metrics_source,
                updated_at = excluded.updated_at",
            params![
                venue_key,
                m.canonical_name,
                m.issn,
                m.cas_zone,
                if m.cas_top { 1i64 } else { 0i64 },
                m.cas_category,
                m.impact_factor,
                m.jcr_quartile,
                m.two_yr_citedness,
                m.source,
                now
            ],
        )?;
    } else {
        conn.execute(
            "INSERT INTO journal_metrics_cache (
                venue_key, canonical_name, issn, cas_zone, cas_top, cas_category,
                impact_factor, jcr_quartile, two_yr_citedness, metrics_source, updated_at
             ) VALUES (?1, '', '', NULL, 0, '', NULL, '', NULL, 'not_found', ?2)
             ON CONFLICT(venue_key) DO UPDATE SET
                metrics_source = 'not_found',
                updated_at = excluded.updated_at",
            params![venue_key, now],
        )?;
    }
    Ok(())
}

/// Fast synchronous lookup: bundled CAS 2025 + JCR 2024 + NLM first, then SQLite `journal_metrics_cache`.
/// Designed to run on every paper read with zero network blocking.
pub fn resolve_local(conn: &Connection, venue: &str) -> Option<JournalMetrics> {
    if let Some(bundled) = lookup_bundled(venue) {
        return Some(bundled);
    }
    let trimmed = venue.trim();
    if trimmed.is_empty() || is_preprint_venue(trimmed) {
        return None;
    }
    let key = normalize_venue_key(trimmed);
    if key.is_empty() {
        return None;
    }
    if let Ok(CacheLookup::Hit(m)) = read_cache_entry(conn, &key) {
        return Some(m);
    }
    if trimmed.contains(':') {
        let stripped = normalize_venue_strip_subtitle(trimmed);
        if !stripped.is_empty() && stripped != key {
            if let Ok(CacheLookup::Hit(m)) = read_cache_entry(conn, &stripped) {
                return Some(m);
            }
        }
    }
    None
}

// ============================================================
// OpenAlex `/sources` Live Fallback (Long-Tail Journals)
// ============================================================

fn token_jaccard(a: &str, b: &str) -> f64 {
    let stop: HashSet<&str> = ["of", "the", "and", "in", "on", "for", "to", "a", "an"]
        .into_iter()
        .collect();
    let set_a: HashSet<&str> = a
        .split_whitespace()
        .filter(|t| !stop.contains(t))
        .collect();
    let set_b: HashSet<&str> = b
        .split_whitespace()
        .filter(|t| !stop.contains(t))
        .collect();
    if set_a.is_empty() || set_b.is_empty() {
        return 0.0;
    }
    let inter = set_a.intersection(&set_b).count() as f64;
    let union = set_a.union(&set_b).count() as f64;
    inter / union
}

fn source_candidate_matches_query(query_norm: &str, display_name: &str, abbr: &str) -> bool {
    let disp_norm = normalize_venue_key(display_name);
    let abbr_norm = normalize_venue_key(abbr);
    if query_norm == disp_norm || (!abbr_norm.is_empty() && query_norm == abbr_norm) {
        return true;
    }
    if token_jaccard(query_norm, &disp_norm) >= 0.78 {
        return true;
    }
    if !abbr_norm.is_empty() && token_jaccard(query_norm, &abbr_norm) >= 0.85 {
        return true;
    }
    false
}

fn build_http_client(mailto: Option<&str>) -> Result<Client> {
    let ua = match mailto.map(str::trim).filter(|s| !s.is_empty()) {
        Some(email) => format!("OrionStudio/{} (mailto:{email})", env!("CARGO_PKG_VERSION")),
        None => format!("OrionStudio/{}", env!("CARGO_PKG_VERSION")),
    };
    Client::builder()
        .user_agent(ua)
        .timeout(Duration::from_secs(12))
        .build()
        .context("Failed to construct OpenAlex journal HTTP client")
}

/// Queries OpenAlex `/sources?search=...` for a single long-tail journal.
/// - Verifies strict title/abbreviation similarity so unrelated journals are never attached.
/// - If OpenAlex resolves an ISSN present in our bundled CAS 2025 / JCR 2024 index, upgrades
///   immediately to authoritative CAS + JCR metrics!
/// - Otherwise returns honest OpenAlex `two_yr_citedness` (`2yr_mean_citedness`) without faking JIF.
pub async fn fetch_openalex_source_metric(
    client: &Client,
    venue: &str,
    mailto: Option<&str>,
) -> Option<JournalMetrics> {
    let trimmed = venue.trim();
    if trimmed.is_empty() || is_preprint_venue(trimmed) {
        return None;
    }
    let clean_query = strip_trailing_parens(trimmed.split(':').next().unwrap_or(trimmed)).trim();
    if clean_query.len() < 3 {
        return None;
    }
    let query_norm = normalize_venue_key(clean_query);
    if query_norm.is_empty() {
        return None;
    }

    let mut url = format!(
        "https://api.openalex.org/sources?search={}&per-page=4",
        urlencoding::encode(clean_query)
    );
    if let Some(email) = mailto.map(str::trim).filter(|s| !s.is_empty()) {
        url.push_str("&mailto=");
        url.push_str(&urlencoding::encode(email));
    }

    let resp = client.get(&url).send().await.ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let body: Value = resp.json().await.ok()?;
    let results = body.get("results").and_then(Value::as_array)?;

    for item in results {
        let display_name = item
            .get("display_name")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .trim();
        let abbr = item
            .get("abbreviated_title")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .trim();
        if display_name.is_empty() {
            continue;
        }
        if !source_candidate_matches_query(&query_norm, display_name, abbr) {
            continue;
        }

        let mut issns: Vec<String> = Vec::new();
        if let Some(issn_l) = item.get("issn_l").and_then(Value::as_str) {
            if let Some(clean) = normalize_issn(issn_l) {
                issns.push(clean);
            }
        }
        if let Some(arr) = item.get("issn").and_then(Value::as_array) {
            for v in arr {
                if let Some(s) = v.as_str().and_then(normalize_issn) {
                    if !issns.contains(&s) {
                        issns.push(s);
                    }
                }
            }
        }

        for issn in &issns {
            if let Some(mut bundled) = lookup_bundled_by_issn(issn) {
                bundled.source = "cas_jcr_bundled".to_string();
                return Some(bundled);
            }
        }
        if let Some(mut bundled) = lookup_bundled(display_name) {
            bundled.source = "cas_jcr_bundled".to_string();
            return Some(bundled);
        }

        let two_yr = item
            .pointer("/summary_stats/2yr_mean_citedness")
            .and_then(Value::as_f64)
            .filter(|v| v.is_finite() && *v > 0.0)
            .map(|v| (v * 100.0).round() / 100.0);

        if two_yr.is_some() {
            return Some(JournalMetrics {
                canonical_name: display_name.to_string(),
                issn: issns.into_iter().next().unwrap_or_default(),
                cas_zone: None,
                cas_top: false,
                cas_category: String::new(),
                impact_factor: None,
                jcr_quartile: String::new(),
                two_yr_citedness: two_yr,
                source: "openalex_cache".to_string(),
                edition: "OpenAlex".to_string(),
            });
        }
    }

    None
}

// ============================================================
// Tauri Commands
// ============================================================

/// Looks up journal partition + IF for any journal name / PubMed abbreviation / ISSN.
/// Checks bundled CAS 2025 + JCR 2024 + NLM dictionary and SQLite cache first,
/// optionally falling back to live OpenAlex `/sources` if `allow_remote` is true.
#[tauri::command]
pub async fn journal_lookup_metric(
    state: State<'_, AppState>,
    venue: String,
    allow_remote: Option<bool>,
) -> Result<Option<JournalMetrics>, String> {
    Box::pin(journal_lookup_metric_inner(state.inner(), venue, allow_remote)).await
}

async fn journal_lookup_metric_inner(
    state: &AppState,
    venue: String,
    allow_remote: Option<bool>,
) -> Result<Option<JournalMetrics>, String> {
    let trimmed = venue.trim().to_string();
    if trimmed.is_empty() || is_preprint_venue(&trimmed) {
        return Ok(None);
    }

    if let Some(hit) = lookup_bundled(&trimmed) {
        return Ok(Some(hit));
    }

    let key = normalize_venue_key(&trimmed);
    let (cached, mailto) = {
        let conn = state.lock_db().map_err(|e| e.to_string())?;
        let cached = read_cache_entry(&conn, &key).map_err(|e| e.to_string())?;
        let mailto = db::get_setting(&conn, "openalex_email")
            .map_err(|e| e.to_string())?
            .filter(|s| !s.trim().is_empty());
        (cached, mailto)
    };

    match cached {
        CacheLookup::Hit(m) => return Ok(Some(m)),
        CacheLookup::NegativeFresh => return Ok(None),
        CacheLookup::MissOrStale => {}
    }

    if !allow_remote.unwrap_or(false) {
        return Ok(None);
    }

    let client = build_http_client(mailto.as_deref()).map_err(|e| e.to_string())?;
    let fetched = fetch_openalex_source_metric(&client, &trimmed, mailto.as_deref()).await;
    if let Ok(conn) = state.lock_db() {
        let _ = upsert_cache_metric(&conn, &key, fetched.as_ref());
    }
    Ok(fetched)
}

/// Batch-enriches journal metrics for papers stored in `scholar_papers`:
/// 1. Counts papers already matched locally via bundled CAS 2025 + JCR 2024 + NLM or SQLite cache.
/// 2. Deduplicates uncached long-tail venues and queries OpenAlex `/sources` (bounded & polite),
///    persisting results (including negative hits) into `journal_metrics_cache`.
#[tauri::command]
pub async fn scholar_enrich_journal_metrics(
    state: State<'_, AppState>,
    paper_ids: Option<Vec<String>>,
    force_refresh: Option<bool>,
) -> Result<JournalEnrichReport, String> {
    Box::pin(scholar_enrich_journal_metrics_inner(
        state.inner(),
        paper_ids,
        force_refresh,
    ))
    .await
}

async fn scholar_enrich_journal_metrics_inner(
    state: &AppState,
    paper_ids: Option<Vec<String>>,
    force_refresh: Option<bool>,
) -> Result<JournalEnrichReport, String> {
    let force = force_refresh.unwrap_or(false);

    let (total_papers, matched_local, pending_venues, mailto) = {
        let conn = state.lock_db().map_err(|e| e.to_string())?;
        let mailto = db::get_setting(&conn, "openalex_email")
            .map_err(|e| e.to_string())?
            .filter(|s| !s.trim().is_empty());

        let venues: Vec<String> = match paper_ids.as_ref().filter(|ids| !ids.is_empty()) {
            Some(ids) => {
                let mut out = Vec::with_capacity(ids.len());
                let mut stmt = conn
                    .prepare("SELECT venue FROM scholar_papers WHERE id = ?1")
                    .map_err(|e| e.to_string())?;
                for id in ids {
                    if let Ok(Some(v)) = stmt
                        .query_row(params![id.trim()], |r| r.get::<_, String>(0))
                        .optional()
                    {
                        out.push(v);
                    }
                }
                out
            }
            None => {
                let mut stmt = conn
                    .prepare("SELECT venue FROM scholar_papers")
                    .map_err(|e| e.to_string())?;
                let rows = stmt
                    .query_map([], |r| r.get::<_, String>(0))
                    .map_err(|e| e.to_string())?;
                let mut out = Vec::new();
                for r in rows {
                    out.push(r.map_err(|e| e.to_string())?);
                }
                out
            }
        };

        let total = venues.len();
        let mut local_hits = 0usize;
        let mut seen_pending: HashSet<String> = HashSet::new();
        let mut to_query: Vec<(String, String)> = Vec::new();

        for raw_venue in venues {
            let trimmed = raw_venue.trim();
            if trimmed.is_empty() || is_preprint_venue(trimmed) {
                continue;
            }
            if lookup_bundled(trimmed).is_some() {
                local_hits += 1;
                continue;
            }
            let key = normalize_venue_key(trimmed);
            if key.is_empty() {
                continue;
            }
            if !force {
                match read_cache_entry(&conn, &key).unwrap_or(CacheLookup::MissOrStale) {
                    CacheLookup::Hit(_) => {
                        local_hits += 1;
                        continue;
                    }
                    CacheLookup::NegativeFresh => {
                        continue;
                    }
                    CacheLookup::MissOrStale => {}
                }
            }
            if seen_pending.insert(key.clone()) && to_query.len() < MAX_REMOTE_PER_BATCH {
                to_query.push((key, trimmed.to_string()));
            }
        }

        (total, local_hits, to_query, mailto)
    };

    let mut queried_remote = 0usize;
    let mut matched_remote = 0usize;
    let mut newly_cached = 0usize;

    if !pending_venues.is_empty() {
        let client = build_http_client(mailto.as_deref()).map_err(|e| e.to_string())?;
        for (key, raw_venue) in pending_venues {
            queried_remote += 1;
            let fetched = fetch_openalex_source_metric(&client, &raw_venue, mailto.as_deref()).await;
            if fetched.is_some() {
                matched_remote += 1;
            }
            if let Ok(conn) = state.lock_db() {
                if upsert_cache_metric(&conn, &key, fetched.as_ref()).is_ok() {
                    newly_cached += 1;
                }
            }
        }
    }

    Ok(JournalEnrichReport {
        total_papers,
        matched_local,
        queried_remote,
        matched_remote,
        newly_cached,
        bundled_journal_count: bundled_journal_count(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_bundled_dataset_loads_with_broad_coverage() {
        let count = bundled_journal_count();
        assert!(
            count >= 20_000,
            "Expected >= 20,000 bundled CAS/JCR journals, got {count}"
        );
    }

    #[test]
    fn test_pubmed_abbreviations_and_canonical_lookup() {
        let cases = [
            ("Osteoarthritis Cartilage", 1, true),
            ("Osteoarthritis and Cartilage", 1, true),
            ("Ann Rheum Dis", 1, true),
            ("J Bone Joint Surg Am", 1, true),
            ("JBJS", 1, true),
            ("Nat Med", 1, true),
            ("Nat Commun", 1, true),
            ("Lancet", 1, true),
            ("The Lancet", 1, true),
            ("N Engl J Med", 1, true),
            ("NEJM", 1, true),
            ("JAMA", 1, true),
            ("BMJ", 1, true),
            ("Science", 1, true),
            ("Cell", 1, true),
            ("Nature", 1, true),
            ("Adv Mater", 1, true),
            ("Adv Sci (Weinh)", 1, true),
            ("Nucleic Acids Res", 2, true),
            ("Arthritis Rheumatol", 1, true),
            ("Arthritis and Rheumatology", 1, true),
            ("Bioinformatics", 3, false),
            ("BMJ open", 4, false),
            ("RMD Open", 2, true),
            ("0028-0836", 1, true),
            ("1063-4584", 1, true),
        ];

        for (query, expected_zone, expected_top) in cases {
            let hit = lookup_bundled(query)
                .unwrap_or_else(|| panic!("Expected bundled match for '{query}'"));
            assert_eq!(
                hit.cas_zone,
                Some(expected_zone),
                "Unexpected CAS zone for '{query}': {hit:?}"
            );
            assert_eq!(
                hit.cas_top, expected_top,
                "Unexpected CAS Top flag for '{query}': {hit:?}"
            );
            assert!(
                hit.impact_factor.unwrap_or(0.0) > 0.0,
                "Expected positive IF for '{query}': {hit:?}"
            );
            assert!(!hit.jcr_quartile.is_empty(), "Expected JCR quartile for '{query}'");
            assert_eq!(hit.source, "cas_jcr_bundled");
        }
    }

    #[test]
    fn test_europepmc_parenthetical_and_colon_subtitle_normalization() {
        let adv = lookup_bundled("Advanced science (Weinheim, Baden-Wurttemberg, Germany)")
            .expect("should strip parenthetical location");
        assert_eq!(adv.cas_zone, Some(1));
        assert!(adv.cas_top);
        assert!(adv.impact_factor.unwrap_or(0.0) > 10.0);

        let kssta = lookup_bundled(
            "Knee surgery, sports traumatology, arthroscopy : official journal of the ESSKA",
        )
        .expect("should strip colon subtitle");
        assert_eq!(kssta.cas_zone, Some(2));
        assert!(kssta.impact_factor.unwrap_or(0.0) > 3.0);

        let cachexia = lookup_bundled("Journal of Cachexia Sarcopenia and Muscle")
            .expect("should match missing-comma punctuation variant");
        assert_eq!(cachexia.cas_zone, Some(1));
        assert!(cachexia.cas_top);
    }

    #[test]
    fn test_preprints_never_receive_fake_metrics() {
        for preprint in [
            "arXiv",
            "bioRxiv",
            "medRxiv",
            "Research Square",
            "SSRN Electronic Journal",
            "Preprints.org",
        ] {
            assert!(is_preprint_venue(preprint), "Should detect '{preprint}' as preprint");
            assert!(
                lookup_bundled(preprint).is_none(),
                "Preprint '{preprint}' must not return journal IF/partition"
            );
        }
    }

    #[test]
    fn test_sqlite_cache_roundtrip_and_negative_cache() {
        let conn = Connection::open_in_memory().unwrap();
        db::init_db(&conn).unwrap();

        let venue = "Synthetic Niche OA Journal of Testing";
        let key = normalize_venue_key(venue);
        assert!(resolve_local(&conn, venue).is_none());

        let oa_metric = JournalMetrics {
            canonical_name: venue.to_string(),
            issn: "9999-888X".to_string(),
            cas_zone: None,
            cas_top: false,
            cas_category: String::new(),
            impact_factor: None,
            jcr_quartile: String::new(),
            two_yr_citedness: Some(3.45),
            source: "openalex_cache".to_string(),
            edition: "OpenAlex".to_string(),
        };
        upsert_cache_metric(&conn, &key, Some(&oa_metric)).unwrap();

        let loaded = resolve_local(&conn, venue).expect("should hit SQLite cache");
        assert_eq!(loaded.canonical_name, venue);
        assert_eq!(loaded.impact_factor, None);
        assert_eq!(loaded.two_yr_citedness, Some(3.45));
        assert_eq!(loaded.source, "openalex_cache");

        let unknown_key = normalize_venue_key("Completely Nonexistent Venue XYZ");
        upsert_cache_metric(&conn, &unknown_key, None).unwrap();
        assert!(matches!(
            read_cache_entry(&conn, &unknown_key).unwrap(),
            CacheLookup::NegativeFresh
        ));
        assert!(resolve_local(&conn, "Completely Nonexistent Venue XYZ").is_none());
    }
}
