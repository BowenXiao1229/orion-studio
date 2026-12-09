use anyhow::{anyhow, Result};
use chrono::{Duration, Utc};
use rusqlite::{params, Connection, OptionalExtension, Row};
use tauri::State;
use uuid::Uuid;

use crate::core_models::{
    CapturePaperInput, OpenAlexAuthorCandidate, PatrolRun, ResearchTopic, ResearchTopicInput,
    Scholar, ScholarInput, ScholarPaper, ScholarPaperFilter, ScholarSearchCandidate,
};
use crate::db;
use crate::journal_metrics;
use crate::openalex::{self, OpenAlexWorkRecord};
use crate::pubmed::{self, PubMedOptions};
use crate::state::AppState;

fn parse_string_vec(raw: &str) -> Vec<String> {
    serde_json::from_str(raw).unwrap_or_default()
}

fn map_scholar_row(row: &Row<'_>) -> rusqlite::Result<Scholar> {
    let tags_json: String = row.get(13)?;
    let active_int: i64 = row.get(14)?;
    Ok(Scholar {
        id: row.get(0)?,
        name: row.get(1)?,
        affiliation: row.get(2)?,
        research_focus: row.get(3)?,
        homepage_url: row.get(4)?,
        orcid: row.get(5)?,
        openalex_id: row.get(6)?,
        google_scholar_id: row.get(7)?,
        pubmed_query: row.get(8)?,
        avatar_url: row.get(9)?,
        h_index: row.get(10)?,
        works_count: row.get(11)?,
        citations_count: row.get(12)?,
        tags: parse_string_vec(&tags_json),
        active: active_int != 0,
        last_synced_at: row.get(15)?,
        created_at: row.get(16)?,
        updated_at: row.get(17)?,
    })
}

fn map_topic_row(row: &Row<'_>) -> rusqlite::Result<ResearchTopic> {
    let keywords_json: String = row.get(2)?;
    let active_int: i64 = row.get(5)?;
    Ok(ResearchTopic {
        id: row.get(0)?,
        name: row.get(1)?,
        keywords: parse_string_vec(&keywords_json),
        description: row.get(3)?,
        color: row.get(4)?,
        active: active_int != 0,
        created_at: row.get(6)?,
        updated_at: row.get(7)?,
    })
}

fn map_paper_row(row: &Row<'_>) -> rusqlite::Result<ScholarPaper> {
    let authors_json: String = row.get(5)?;
    let matched_json: String = row.get(17)?;
    let is_read: i64 = row.get(19)?;
    let is_starred: i64 = row.get(20)?;
    let imported: i64 = row.get(21)?;
    Ok(ScholarPaper {
        id: row.get(0)?,
        scholar_id: row.get(1)?,
        scholar_name: row.get(2)?,
        topic_id: row.get(3)?,
        external_id: row.get(4)?,
        title: row.get(6)?,
        authors: parse_string_vec(&authors_json),
        venue: row.get(7)?,
        year: row.get(8)?,
        published_date: row.get(9)?,
        doi: row.get(10)?,
        url: row.get(11)?,
        pdf_url: row.get(12)?,
        abstract_text: row.get(13)?,
        abstract_zh: row.get(14)?,
        ai_summary: row.get(15)?,
        key_takeaway: row.get(16)?,
        relevance_score: row.get(18)?,
        matched_topics: parse_string_vec(&matched_json),
        source: row.get(22)?,
        is_read: is_read != 0,
        is_starred: is_starred != 0,
        imported_to_zotero: imported != 0,
        created_at: row.get(23)?,
        updated_at: row.get(24)?,
        journal_metrics: None,
    })
}

fn map_patrol_run_row(row: &Row<'_>) -> rusqlite::Result<PatrolRun> {
    Ok(PatrolRun {
        id: row.get(0)?,
        mode: row.get(1)?,
        status: row.get(2)?,
        scholars_checked: row.get(3)?,
        new_papers_count: row.get(4)?,
        summary_markdown: row.get(5)?,
        error_message: row.get(6)?,
        started_at: row.get(7)?,
        finished_at: row.get(8)?,
    })
}

pub fn scholar_list_inner(conn: &Connection) -> Result<Vec<Scholar>> {
    let mut stmt = conn.prepare(
        "SELECT id, name, affiliation, research_focus, homepage_url, orcid, openalex_id,
                google_scholar_id, pubmed_query, avatar_url, h_index, works_count, citations_count,
                tags_json, active, last_synced_at, created_at, updated_at
         FROM scholars
         ORDER BY active DESC, updated_at DESC",
    )?;
    let rows = stmt.query_map([], map_scholar_row)?;
    let mut out = Vec::new();
    for r in rows {
        out.push(r?);
    }
    Ok(out)
}

pub fn scholar_get_by_id(conn: &Connection, id: &str) -> Result<Scholar> {
    conn.query_row(
        "SELECT id, name, affiliation, research_focus, homepage_url, orcid, openalex_id,
                google_scholar_id, pubmed_query, avatar_url, h_index, works_count, citations_count,
                tags_json, active, last_synced_at, created_at, updated_at
         FROM scholars WHERE id = ?1",
        params![id],
        map_scholar_row,
    )
    .map_err(|e| anyhow!("Scholar not found ({id}): {e}"))
}

pub fn scholar_update_avatar_inner(
    conn: &Connection,
    id: &str,
    avatar_url: &str,
) -> Result<Scholar> {
    let now = db::now_iso();
    let updated = conn.execute(
        "UPDATE scholars SET avatar_url = ?1, updated_at = ?2 WHERE id = ?3",
        params![avatar_url.trim(), now, id],
    )?;
    if updated == 0 {
        return Err(anyhow!("Scholar not found ({id})"));
    }
    scholar_get_by_id(conn, id)
}

pub fn scholar_upsert_inner(conn: &Connection, payload: ScholarInput) -> Result<Scholar> {
    let name = payload.name.trim().to_string();
    if name.is_empty() {
        return Err(anyhow!("Scholar name cannot be empty"));
    }

    let now = db::now_iso();
    let openalex_id = payload
        .openalex_id
        .as_deref()
        .map(openalex::short_openalex_id)
        .unwrap_or_default();
    let orcid = payload
        .orcid
        .as_deref()
        .map(openalex::short_orcid)
        .unwrap_or_default();
    let pubmed_query = payload
        .pubmed_query
        .as_deref()
        .map(str::trim)
        .unwrap_or_default()
        .to_string();
    let avatar_opt = payload.avatar_url.as_deref().map(|s| s.trim().to_string());
    let tags_json = serde_json::to_string(&payload.tags.unwrap_or_default())?;
    let active_int = if payload.active.unwrap_or(true) { 1 } else { 0 };

    let target_id = payload
        .id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);

    if let Some(ref existing_id) = target_id {
        let exists: bool = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM scholars WHERE id = ?1)",
            params![existing_id],
            |r| r.get(0),
        )?;
        if exists {
            conn.execute(
                "UPDATE scholars
                 SET name = ?1, affiliation = ?2, research_focus = ?3, homepage_url = ?4,
                     orcid = ?5, openalex_id = ?6, google_scholar_id = ?7, pubmed_query = ?8,
                     avatar_url = COALESCE(?9, avatar_url),
                     h_index = COALESCE(?10, h_index),
                     works_count = COALESCE(?11, works_count),
                     citations_count = COALESCE(?12, citations_count),
                     tags_json = ?13, active = ?14, updated_at = ?15
                 WHERE id = ?16",
                params![
                    name,
                    payload.affiliation.unwrap_or_default().trim(),
                    payload.research_focus.unwrap_or_default().trim(),
                    payload.homepage_url.unwrap_or_default().trim(),
                    orcid,
                    openalex_id,
                    payload.google_scholar_id.unwrap_or_default().trim(),
                    pubmed_query,
                    avatar_opt,
                    payload.h_index,
                    payload.works_count,
                    payload.citations_count,
                    tags_json,
                    active_int,
                    now,
                    existing_id
                ],
            )?;
            return scholar_get_by_id(conn, existing_id);
        }
    }

    let id = target_id.unwrap_or_else(|| Uuid::new_v4().to_string());
    conn.execute(
        "INSERT INTO scholars (
            id, name, affiliation, research_focus, homepage_url, orcid, openalex_id,
            google_scholar_id, pubmed_query, avatar_url, h_index, works_count, citations_count,
            tags_json, active, last_synced_at, created_at, updated_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, NULL, ?16, ?16)",
        params![
            id,
            name,
            payload.affiliation.unwrap_or_default().trim(),
            payload.research_focus.unwrap_or_default().trim(),
            payload.homepage_url.unwrap_or_default().trim(),
            orcid,
            openalex_id,
            payload.google_scholar_id.unwrap_or_default().trim(),
            pubmed_query,
            avatar_opt.unwrap_or_default(),
            payload.h_index.unwrap_or(0),
            payload.works_count.unwrap_or(0),
            payload.citations_count.unwrap_or(0),
            tags_json,
            active_int,
            now
        ],
    )?;
    scholar_get_by_id(conn, &id)
}

pub fn scholar_delete_inner(conn: &Connection, id: &str) -> Result<()> {
    let deleted = conn.execute("DELETE FROM scholars WHERE id = ?1", params![id])?;
    if deleted > 0 {
        db::record_sync_tombstone(conn, "scholars", id);
    }
    Ok(())
}

pub fn topic_list_inner(conn: &Connection) -> Result<Vec<ResearchTopic>> {
    let mut stmt = conn.prepare(
        "SELECT id, name, keywords_json, description, color, active, created_at,
                COALESCE(NULLIF(TRIM(updated_at), ''), created_at)
         FROM research_topics
         ORDER BY active DESC, created_at ASC",
    )?;
    let rows = stmt.query_map([], map_topic_row)?;
    let mut out = Vec::new();
    for r in rows {
        out.push(r?);
    }
    Ok(out)
}

fn topic_get_by_id(conn: &Connection, id: &str) -> Result<ResearchTopic> {
    conn.query_row(
        "SELECT id, name, keywords_json, description, color, active, created_at,
                COALESCE(NULLIF(TRIM(updated_at), ''), created_at)
         FROM research_topics WHERE id = ?1",
        params![id],
        map_topic_row,
    )
    .map_err(|e| anyhow!("Research topic not found ({id}): {e}"))
}

pub fn topic_upsert_inner(conn: &Connection, payload: ResearchTopicInput) -> Result<ResearchTopic> {
    let name = payload.name.trim().to_string();
    if name.is_empty() {
        return Err(anyhow!("Research topic name cannot be empty"));
    }
    let now = db::now_iso();
    let cleaned_keywords: Vec<String> = payload
        .keywords
        .into_iter()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    let keywords_json = serde_json::to_string(&cleaned_keywords)?;
    let description = payload.description.unwrap_or_default().trim().to_string();
    let color = payload
        .color
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("#6366f1")
        .to_string();
    let active_int = if payload.active.unwrap_or(true) { 1 } else { 0 };

    let target_id = payload
        .id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);

    if let Some(ref existing_id) = target_id {
        let exists: bool = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM research_topics WHERE id = ?1)",
            params![existing_id],
            |r| r.get(0),
        )?;
        if exists {
            conn.execute(
                "UPDATE research_topics
                 SET name = ?1, keywords_json = ?2, description = ?3, color = ?4, active = ?5, updated_at = ?6
                 WHERE id = ?7",
                params![name, keywords_json, description, color, active_int, now, existing_id],
            )?;
            db::clear_sync_tombstone(conn, "research_topics", existing_id);
            return topic_get_by_id(conn, existing_id);
        }
    }

    let id = target_id.unwrap_or_else(|| Uuid::new_v4().to_string());
    conn.execute(
        "INSERT INTO research_topics (id, name, keywords_json, description, color, active, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7)",
        params![id, name, keywords_json, description, color, active_int, now],
    )?;
    db::clear_sync_tombstone(conn, "research_topics", &id);
    topic_get_by_id(conn, &id)
}

pub fn topic_delete_inner(conn: &Connection, id: &str) -> Result<()> {
    let deleted = conn.execute("DELETE FROM research_topics WHERE id = ?1", params![id])?;
    if deleted > 0 {
        db::record_sync_tombstone(conn, "research_topics", id);
    }
    Ok(())
}

pub fn patrol_list_runs_inner(conn: &Connection, limit: Option<u32>) -> Result<Vec<PatrolRun>> {
    let lim = limit.unwrap_or(20).clamp(1, 200) as i64;
    let mut stmt = conn.prepare(
        "SELECT id, mode, status, scholars_checked, new_papers_count, summary_markdown,
                error_message, started_at, finished_at
         FROM patrol_runs
         ORDER BY started_at DESC
         LIMIT ?1",
    )?;
    let rows = stmt.query_map(params![lim], map_patrol_run_row)?;
    let mut out = Vec::new();
    for r in rows {
        out.push(r?);
    }
    Ok(out)
}

fn paper_get_by_id(conn: &Connection, id: &str) -> Result<ScholarPaper> {
    let mut paper = conn
        .query_row(
            "SELECT p.id, p.scholar_id, s.name, p.topic_id, p.external_id, p.authors_json,
                    p.title, p.venue, p.year, p.published_date, p.doi, p.url, p.pdf_url,
                    p.abstract_text, p.abstract_zh, p.ai_summary, p.key_takeaway, p.matched_topics_json,
                    p.relevance_score, p.is_read, p.is_starred, p.imported_to_zotero,
                    p.source, p.created_at, COALESCE(NULLIF(TRIM(p.updated_at), ''), p.created_at)
             FROM scholar_papers p
             LEFT JOIN scholars s ON p.scholar_id = s.id
             WHERE p.id = ?1",
            params![id],
            map_paper_row,
        )
        .map_err(|e| anyhow!("Scholar paper not found ({id}): {e}"))?;
    paper.journal_metrics = journal_metrics::resolve_local(conn, &paper.venue);
    Ok(paper)
}

pub fn scholar_list_papers_inner(
    conn: &Connection,
    filter: Option<ScholarPaperFilter>,
) -> Result<Vec<ScholarPaper>> {
    let f = filter.unwrap_or_default();
    let lightweight = f.lightweight.unwrap_or(false);
    let mut sql = String::from(if lightweight {
        "SELECT p.id, p.scholar_id, s.name, p.topic_id, p.external_id, p.authors_json,
                p.title, p.venue, p.year, p.published_date, p.doi, p.url, p.pdf_url,
                '', '', '', '', p.matched_topics_json,
                p.relevance_score, p.is_read, p.is_starred, p.imported_to_zotero,
                p.source, p.created_at, COALESCE(NULLIF(TRIM(p.updated_at), ''), p.created_at)
         FROM scholar_papers p
         LEFT JOIN scholars s ON p.scholar_id = s.id
         WHERE 1=1"
    } else {
        "SELECT p.id, p.scholar_id, s.name, p.topic_id, p.external_id, p.authors_json,
                p.title, p.venue, p.year, p.published_date, p.doi, p.url, p.pdf_url,
                p.abstract_text, p.abstract_zh, p.ai_summary, p.key_takeaway, p.matched_topics_json,
                p.relevance_score, p.is_read, p.is_starred, p.imported_to_zotero,
                p.source, p.created_at, COALESCE(NULLIF(TRIM(p.updated_at), ''), p.created_at)
         FROM scholar_papers p
         LEFT JOIN scholars s ON p.scholar_id = s.id
         WHERE 1=1"
    });
    let mut values: Vec<rusqlite::types::Value> = Vec::new();

    if let Some(sid) = f.scholar_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        sql.push_str(" AND p.scholar_id = ?");
        values.push(rusqlite::types::Value::Text(sid.to_string()));
    }
    if let Some(topic) = f
        .topic
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != "all")
    {
        sql.push_str(" AND (p.topic_id = ? OR p.matched_topics_json LIKE ?)");
        values.push(rusqlite::types::Value::Text(topic.to_string()));
        values.push(rusqlite::types::Value::Text(format!("%{topic}%")));
    }
    if let Some(src) = f
        .source
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != "all")
    {
        sql.push_str(" AND p.source = ?");
        values.push(rusqlite::types::Value::Text(src.to_string()));
    }
    if f.unread_only.unwrap_or(false) {
        sql.push_str(" AND p.is_read = 0");
    }
    if f.starred_only.unwrap_or(false) {
        sql.push_str(" AND p.is_starred = 1");
    }
    if let Some(q) = f.search.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        let like = format!("%{q}%");
        sql.push_str(
            " AND (p.title LIKE ? OR p.authors_json LIKE ? OR p.venue LIKE ? OR p.abstract_text LIKE ? OR p.abstract_zh LIKE ? OR p.ai_summary LIKE ? OR p.key_takeaway LIKE ? OR p.doi LIKE ?)",
        );
        for _ in 0..8 {
            values.push(rusqlite::types::Value::Text(like.clone()));
        }
    }

    let limit = if lightweight {
        f.limit.unwrap_or(5_000).clamp(1, 10_000) as i64
    } else {
        f.limit.unwrap_or(100).clamp(1, 500) as i64
    };
    sql.push_str(" ORDER BY p.published_date DESC, p.created_at DESC LIMIT ?");
    values.push(rusqlite::types::Value::Integer(limit));

    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map(rusqlite::params_from_iter(values), map_paper_row)?;
    let mut out = Vec::new();
    let mut venue_cache: std::collections::HashMap<String, Option<crate::core_models::JournalMetrics>> =
        std::collections::HashMap::new();
    for r in rows {
        let mut paper = r?;
        if !lightweight {
            let trimmed_venue = paper.venue.trim();
            if !trimmed_venue.is_empty() {
                let cached = venue_cache
                    .entry(trimmed_venue.to_string())
                    .or_insert_with(|| journal_metrics::resolve_local(conn, trimmed_venue));
                paper.journal_metrics = cached.clone();
            }
        }
        out.push(paper);
    }
    Ok(out)
}

pub fn scholar_update_paper_flags_inner(
    conn: &Connection,
    id: &str,
    is_read: Option<bool>,
    is_starred: Option<bool>,
    imported_to_zotero: Option<bool>,
) -> Result<ScholarPaper> {
    let existing = paper_get_by_id(conn, id)?;
    let read_val = if is_read.unwrap_or(existing.is_read) { 1 } else { 0 };
    let star_val = if is_starred.unwrap_or(existing.is_starred) { 1 } else { 0 };
    let imp_val = if imported_to_zotero.unwrap_or(existing.imported_to_zotero) {
        1
    } else {
        0
    };
    let now = db::now_iso();
    conn.execute(
        "UPDATE scholar_papers SET is_read = ?1, is_starred = ?2, imported_to_zotero = ?3, updated_at = ?4 WHERE id = ?5",
        params![read_val, star_val, imp_val, now, id],
    )?;
    paper_get_by_id(conn, id)
}

pub fn scholar_save_abstract_zh_inner(
    conn: &Connection,
    paper_id: &str,
    abstract_zh: &str,
) -> Result<usize> {
    let now = db::now_iso();
    let updated = conn.execute(
        "UPDATE scholar_papers SET abstract_zh = ?1, updated_at = ?2 WHERE id = ?3",
        params![abstract_zh, now, paper_id],
    )?;
    Ok(updated)
}

fn load_scoring_context(
    conn: &Connection,
) -> Result<(Vec<(String, String, Vec<String>)>, Vec<String>)> {
    let topics: Vec<(String, String, Vec<String>)> = topic_list_inner(conn)?
        .into_iter()
        .filter(|t| t.active)
        .map(|t| (t.id, t.name, t.keywords))
        .collect();
    let settings = db::load_app_settings(conn)?;
    Ok((topics, settings.research_topics_keywords))
}

pub fn insert_captured_paper_inner(
    conn: &Connection,
    payload: CapturePaperInput,
    lookup: Option<OpenAlexWorkRecord>,
) -> Result<ScholarPaper> {
    let raw = payload.url_or_title.trim();
    if raw.is_empty() {
        return Err(anyhow!("urlOrTitle cannot be empty"));
    }

    let now = db::now_iso();
    let why_read = payload.why_read.unwrap_or_default().trim().to_string();
    let (topics, global_keywords) = load_scoring_context(conn)?;

    let (external_id, title, authors, venue, year, published_date, doi, url, pdf_url, abstract_text) =
        if let Some(rec) = lookup {
            (
                rec.external_id,
                rec.title,
                rec.authors,
                rec.venue,
                rec.year,
                rec.published_date,
                rec.doi,
                rec.url,
                rec.pdf_url,
                rec.abstract_text,
            )
        } else {
            let detected_pmid = pubmed::extract_pmid(raw);
            let detected_doi = openalex::extract_doi(raw).unwrap_or_default();
            let detected_arxiv = openalex::extract_arxiv_id(raw);
            let is_url = raw.starts_with("http://") || raw.starts_with("https://");
            let ext_id = if let Some(ref pmid) = detected_pmid {
                format!("pmid:{pmid}")
            } else if !detected_doi.is_empty() {
                format!("doi:{}", detected_doi.to_lowercase())
            } else if let Some(ref aid) = detected_arxiv {
                format!("arxiv:{}", aid.to_lowercase())
            } else {
                format!("manual:{}", Uuid::new_v4())
            };
            let derived_url = if is_url {
                raw.to_string()
            } else if let Some(ref pmid) = detected_pmid {
                format!("https://pubmed.ncbi.nlm.nih.gov/{pmid}/")
            } else if !detected_doi.is_empty() {
                format!("https://doi.org/{detected_doi}")
            } else if let Some(ref aid) = detected_arxiv {
                format!("https://arxiv.org/abs/{aid}")
            } else {
                String::new()
            };
            let derived_pdf = detected_arxiv
                .as_ref()
                .map(|aid| format!("https://arxiv.org/pdf/{aid}.pdf"))
                .unwrap_or_default();
            let derived_title = if !is_url {
                raw.to_string()
            } else if let Some(ref pmid) = detected_pmid {
                format!("PMID:{pmid}")
            } else if let Some(ref aid) = detected_arxiv {
                format!("arXiv:{aid}")
            } else if !detected_doi.is_empty() {
                format!("DOI:{detected_doi}")
            } else {
                raw.to_string()
            };
            (
                ext_id,
                derived_title,
                Vec::new(),
                if detected_arxiv.is_some() {
                    "arXiv".to_string()
                } else if detected_pmid.is_some() {
                    "PubMed".to_string()
                } else {
                    String::new()
                },
                None,
                String::new(),
                detected_doi,
                derived_url,
                derived_pdf,
                String::new(),
            )
        };

    let (relevance_score, matched_topics, auto_topic_id) =
        openalex::score_relevance(&title, &abstract_text, &topics, &global_keywords);
    let final_topic_id = payload
        .topic_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .or(auto_topic_id);
    let final_scholar_id = payload
        .scholar_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);

    let existing_id: Option<String> = conn
        .query_row(
            "SELECT id FROM scholar_papers WHERE external_id = ?1",
            params![&external_id],
            |r| r.get(0),
        )
        .optional()?;

    if let Some(eid) = existing_id {
        if !why_read.is_empty() {
            conn.execute(
                "UPDATE scholar_papers SET key_takeaway = ?1, updated_at = ?2 WHERE id = ?3",
                params![why_read, now, &eid],
            )?;
        }
        return paper_get_by_id(conn, &eid);
    }

    let id = Uuid::new_v4().to_string();
    conn.execute(
        "INSERT INTO scholar_papers (
            id, scholar_id, topic_id, external_id, title, authors_json, venue, year,
            published_date, doi, url, pdf_url, abstract_text, ai_summary, key_takeaway,
            relevance_score, matched_topics_json, source, is_read, is_starred,
            imported_to_zotero, created_at, updated_at
         ) VALUES (
            ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8,
            ?9, ?10, ?11, ?12, ?13, '', ?14,
            ?15, ?16, 'manual', 0, 0,
            0, ?17, ?17
         )",
        params![
            id,
            final_scholar_id,
            final_topic_id,
            external_id,
            title,
            serde_json::to_string(&authors)?,
            venue,
            year,
            published_date,
            doi,
            url,
            pdf_url,
            abstract_text,
            why_read,
            relevance_score,
            serde_json::to_string(&matched_topics)?,
            now
        ],
    )?;

    paper_get_by_id(conn, &id)
}

// ============================================================
// Synced Work Upsert Helper (OpenAlex + PubMed / Europe PMC)
// ============================================================

/// Inserts or updates a single work record in `scholar_papers`, deduplicating by BOTH `external_id`
/// and case-insensitive `doi` so OpenAlex + PubMed / Europe PMC never create duplicate rows.
fn upsert_synced_work(
    conn: &Connection,
    scholar_id: &str,
    work: &OpenAlexWorkRecord,
    source: &str,
    topics: &[(String, String, Vec<String>)],
    global_keywords: &[String],
    now: &str,
) -> bool {
    let (score, matched, topic_id) =
        openalex::score_relevance(&work.title, &work.abstract_text, topics, global_keywords);
    let matched_json = serde_json::to_string(&matched).unwrap_or_else(|_| "[]".to_string());

    let existing_id: Option<String> = conn
        .query_row(
            "SELECT id FROM scholar_papers WHERE external_id = ?1",
            params![&work.external_id],
            |r| r.get(0),
        )
        .optional()
        .ok()
        .flatten()
        .or_else(|| {
            let clean_doi = openalex::strip_doi_prefix(&work.doi).to_ascii_lowercase();
            if clean_doi.is_empty() {
                None
            } else {
                conn.query_row(
                    "SELECT id FROM scholar_papers WHERE LOWER(doi) = ?1 LIMIT 1",
                    params![clean_doi],
                    |r| r.get(0),
                )
                .optional()
                .ok()
                .flatten()
            }
        });

    if let Some(eid) = existing_id {
        let _ = conn.execute(
            "UPDATE scholar_papers
             SET updated_at = CASE
                     WHEN scholar_id IS NULL
                       OR (topic_id IS NULL AND ?2 IS NOT NULL)
                       OR (venue = '' AND ?3 != '')
                       OR (pdf_url = '' AND ?4 != '')
                       OR LENGTH(abstract_text) < LENGTH(?5)
                       OR relevance_score < ?6
                       OR (matched_topics_json = '[]' AND ?7 != '[]')
                       OR TRIM(updated_at) = ''
                     THEN ?8 ELSE updated_at END,
                 scholar_id = COALESCE(scholar_id, ?1),
                 topic_id = COALESCE(topic_id, ?2),
                 venue = CASE WHEN venue = '' THEN ?3 ELSE venue END,
                 pdf_url = CASE WHEN pdf_url = '' THEN ?4 ELSE pdf_url END,
                 abstract_text = CASE WHEN LENGTH(abstract_text) < LENGTH(?5) THEN ?5 ELSE abstract_text END,
                 relevance_score = MAX(relevance_score, ?6),
                 matched_topics_json = CASE WHEN matched_topics_json = '[]' THEN ?7 ELSE matched_topics_json END
             WHERE id = ?9",
            params![
                scholar_id,
                topic_id,
                &work.venue,
                &work.pdf_url,
                &work.abstract_text,
                score,
                matched_json,
                now,
                eid
            ],
        );
        false
    } else {
        let res = conn.execute(
            "INSERT INTO scholar_papers (
                id, scholar_id, topic_id, external_id, title, authors_json, venue,
                year, published_date, doi, url, pdf_url, abstract_text, ai_summary,
                key_takeaway, relevance_score, matched_topics_json, source,
                is_read, is_starred, imported_to_zotero, created_at, updated_at
             ) VALUES (
                ?1, ?2, ?3, ?4, ?5, ?6, ?7,
                ?8, ?9, ?10, ?11, ?12, ?13, '',
                '', ?14, ?15, ?16,
                0, 0, 0, ?17, ?17
             )",
            params![
                Uuid::new_v4().to_string(),
                scholar_id,
                topic_id,
                &work.external_id,
                &work.title,
                serde_json::to_string(&work.authors).unwrap_or_else(|_| "[]".to_string()),
                &work.venue,
                work.year,
                &work.published_date,
                &work.doi,
                &work.url,
                &work.pdf_url,
                &work.abstract_text,
                score,
                matched_json,
                source,
                now
            ],
        );
        res.is_ok()
    }
}

/// Removes previously misattributed `source = 'openalex'` rows for a tracked scholar while
/// strictly preserving starred, Zotero-imported, manual, AI, and PubMed/Europe PMC papers.
/// - When `purge_all_unstarred_openalex` is true (e.g. stored `openalex_id` was proven to belong
///   to a different person and repaired/cleared), removes all unstarred, unimported OpenAlex rows.
/// - Otherwise removes unstarred OpenAlex rows from data/code repositories (Figshare/Zenodo/Dryad)
///   or non-truncated author lists (`len < 15`) that contain no strict match for `scholar.name`.
pub fn prune_mismatched_openalex_papers_for_scholar(
    conn: &Connection,
    scholar: &Scholar,
    purge_all_unstarred_openalex: bool,
) -> Result<usize> {
    let mut stmt = conn.prepare(
        "SELECT id, authors_json, venue, doi, url
         FROM scholar_papers
         WHERE scholar_id = ?1
           AND source = 'openalex'
           AND is_starred = 0
           AND imported_to_zotero = 0",
    )?;
    let rows: Vec<(String, String, String, String, String)> = stmt
        .query_map(params![&scholar.id], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?))
        })?
        .filter_map(Result::ok)
        .collect();

    let latin_scholar_name = openalex::extract_latin_name_from_scholar(&scholar.name);
    let mut to_delete: Vec<String> = Vec::new();

    for (paper_id, authors_json, venue, doi, url) in rows {
        if purge_all_unstarred_openalex
            || openalex::is_excluded_data_or_code_repository(&venue, &doi, &url)
        {
            to_delete.push(paper_id);
            continue;
        }
        if let Some(ref scholar_name) = latin_scholar_name {
            let authors = parse_string_vec(&authors_json);
            // Only judge by stored `authors_json` when not truncated at the legacy 15-author cap
            if !authors.is_empty() && authors.len() < 15 {
                let any_match = authors.iter().any(|au| {
                    let m = openalex::match_author_names(scholar_name, au);
                    if openalex::is_full_latin_name(scholar_name) && openalex::is_full_latin_name(au)
                    {
                        m >= openalex::AuthorNameMatch::MiddleNameExpanded
                    } else {
                        m >= openalex::AuthorNameMatch::InitialOnly
                    }
                });
                if !any_match {
                    to_delete.push(paper_id);
                }
            }
        }
    }

    let mut deleted = 0usize;
    for pid in to_delete {
        let rows = conn.execute("DELETE FROM scholar_papers WHERE id = ?1", params![&pid])?;
        if rows > 0 {
            db::record_sync_tombstone(conn, "scholar_papers", &pid);
            deleted += rows;
        }
    }
    Ok(deleted)
}

// ============================================================
// Tauri Command Exports
// ============================================================

#[tauri::command]
pub fn scholar_list(state: State<'_, AppState>) -> Result<Vec<Scholar>, String> {
    let conn = state.lock_db().map_err(|e| e.to_string())?;
    scholar_list_inner(&conn).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn scholar_upsert(
    state: State<'_, AppState>,
    payload: ScholarInput,
) -> Result<Scholar, String> {
    let conn = state.lock_db().map_err(|e| e.to_string())?;
    scholar_upsert_inner(&conn, payload).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn scholar_delete(state: State<'_, AppState>, id: String) -> Result<(), String> {
    let conn = state.lock_db().map_err(|e| e.to_string())?;
    scholar_delete_inner(&conn, &id).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn scholar_search_openalex_authors(
    state: State<'_, AppState>,
    query: String,
) -> Result<Vec<OpenAlexAuthorCandidate>, String> {
    Box::pin(async move {
        let email = {
            let conn = state.lock_db().map_err(|e| e.to_string())?;
            db::get_setting(&conn, "openalex_email")
                .map_err(|e| e.to_string())?
                .filter(|s| !s.trim().is_empty())
        };
        openalex::search_authors(&query, email.as_deref())
            .await
            .map_err(|e| e.to_string())
    })
    .await
}

#[tauri::command]
pub async fn scholar_search_authors(
    state: State<'_, AppState>,
    query: String,
    sources: Option<Vec<String>>,
    affiliation: Option<String>,
) -> Result<Vec<ScholarSearchCandidate>, String> {
    Box::pin(async move {
        let trimmed = query.trim().to_string();
        if trimmed.is_empty() {
            return Ok(Vec::new());
        }

        let (email, ncbi_key) = {
            let conn = state.lock_db().map_err(|e| e.to_string())?;
            let email = db::get_setting(&conn, "openalex_email")
                .map_err(|e| e.to_string())?
                .filter(|s| !s.trim().is_empty());
            let ncbi =
                db::get_secret_setting(&conn, "ncbi_api_key").map_err(|e| e.to_string())?;
            (email, ncbi)
        };

        let aff_clean = affiliation
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from);
        let pm_opts = PubMedOptions::new(ncbi_key, email.clone());

        pubmed::search_unified_scholars(
            &trimmed,
            sources.as_deref(),
            aff_clean.as_deref(),
            email.as_deref(),
            &pm_opts,
        )
        .await
        .map_err(|e| e.to_string())
    })
    .await
}

#[tauri::command]
pub async fn scholar_sync_openalex(
    state: State<'_, AppState>,
    scholar_ids: Option<Vec<String>>,
    days_back: Option<u32>,
) -> Result<PatrolRun, String> {
    Box::pin(scholar_sync_openalex_inner(state.inner(), scholar_ids, days_back)).await
}

pub(crate) async fn scholar_sync_openalex_inner(
    state: &AppState,
    scholar_ids: Option<Vec<String>>,
    days_back: Option<u32>,
) -> Result<PatrolRun, String> {
    let window_days = days_back.unwrap_or(90).clamp(7, 3650) as i64;
    let from_date = (Utc::now().date_naive() - Duration::days(window_days))
        .format("%Y-%m-%d")
        .to_string();
    let run_id = Uuid::new_v4().to_string();
    let started_at = db::now_iso();

    let (target_scholars, topics, global_keywords, email, ncbi_key) = {
        let conn = state.lock_db().map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO patrol_runs (id, mode, status, scholars_checked, new_papers_count, summary_markdown, error_message, started_at, finished_at)
             VALUES (?1, 'openalex', 'running', 0, 0, '', NULL, ?2, NULL)",
            params![&run_id, &started_at],
        )
        .map_err(|e| e.to_string())?;

        let all = scholar_list_inner(&conn).map_err(|e| e.to_string())?;
        let selected: Vec<Scholar> = match scholar_ids {
            Some(ref ids) if !ids.is_empty() => {
                all.into_iter().filter(|s| ids.contains(&s.id)).collect()
            }
            _ => all.into_iter().filter(|s| s.active).collect(),
        };
        let (topics, global_kw) = load_scoring_context(&conn).map_err(|e| e.to_string())?;
        let mail = db::get_setting(&conn, "openalex_email")
            .map_err(|e| e.to_string())?
            .filter(|s| !s.trim().is_empty());
        let ncbi = db::get_secret_setting(&conn, "ncbi_api_key").map_err(|e| e.to_string())?;
        (selected, topics, global_kw, mail, ncbi)
    };

    let pm_opts = PubMedOptions::new(ncbi_key, email.clone());

    let mut scholars_checked: i64 = 0;
    let mut new_papers_count: i64 = 0;
    let mut errors: Vec<String> = Vec::new();
    let mut summary_lines: Vec<String> = Vec::new();

    for scholar in target_scholars {
        let aff_opt = (!scholar.affiliation.trim().is_empty()).then_some(scholar.affiliation.as_str());
        let orcid_opt = (!scholar.orcid.trim().is_empty()).then_some(scholar.orcid.as_str());
        let focus_opt =
            (!scholar.research_focus.trim().is_empty()).then_some(scholar.research_focus.as_str());
        let has_pubmed_query = !scholar.pubmed_query.trim().is_empty();

        let match_ctx = openalex::ScholarMatchContext {
            openalex_id: None,
            name: &scholar.name,
            orcid: orcid_opt,
            affiliation: aff_opt,
            research_focus: focus_opt,
        };

        // 1. Verify existing OpenAlex binding or carefully resolve a verified one:
        //    - Never blindly bind a PubMed-only scholar to an unverified OpenAlex homonym.
        //    - If a previously stored `openalex_id` fails identity verification, auto-repair via
        //      ORCID-first verified resolution or unbind cleanly back to PubMed-only tracking.
        let mut oa_id = openalex::short_openalex_id(&scholar.openalex_id);
        let mut oa_binding_repaired = false;
        let mut binding_note: Option<String> = None;

        if !oa_id.is_empty() {
            if let Ok(Some(existing_profile)) =
                openalex::fetch_author_enriched_by_id(&oa_id, aff_opt, email.as_deref()).await
            {
                if !openalex::verify_openalex_profile_for_scholar(&existing_profile, &match_ctx, true)
                {
                    let old_oa = oa_id.clone();
                    oa_binding_repaired = true;
                    match openalex::resolve_verified_openalex_author(&match_ctx, email.as_deref())
                        .await
                    {
                        Ok(Some(verified)) => {
                            oa_id = verified.candidate.openalex_id.clone();
                            if let Ok(conn) = state.lock_db() {
                                let _ = conn.execute(
                                    "UPDATE scholars
                                     SET openalex_id = ?1, h_index = ?2, works_count = ?3, citations_count = ?4, updated_at = ?5
                                     WHERE id = ?6",
                                    params![
                                        &oa_id,
                                        verified.candidate.h_index,
                                        verified.candidate.works_count,
                                        verified.candidate.citations_count,
                                        db::now_iso(),
                                        &scholar.id
                                    ],
                                );
                            }
                            binding_note = Some(format!(
                                "已纠偏 OpenAlex 绑定 ({old_oa} → {oa_id})"
                            ));
                        }
                        _ => {
                            oa_id.clear();
                            if let Ok(conn) = state.lock_db() {
                                let _ = conn.execute(
                                    "UPDATE scholars
                                     SET openalex_id = '', h_index = 0, works_count = 0, citations_count = 0, updated_at = ?1
                                     WHERE id = ?2",
                                    params![db::now_iso(), &scholar.id],
                                );
                            }
                            binding_note = Some(format!(
                                "原 OpenAlex 绑定 ({old_oa}) 与学者不符已解绑，保留纯 PubMed 追踪"
                            ));
                        }
                    }
                }
            }
        } else if has_pubmed_query {
            // Respect PubMed-only scholars: only attach OpenAlex automatically when exact ORCID matches
            if let Some(orcid) = orcid_opt {
                if let Ok(by_orcid) =
                    openalex::fetch_authors_by_orcid(orcid, aff_opt, email.as_deref()).await
                {
                    if let Some(verified) = by_orcid
                        .into_iter()
                        .find(|p| openalex::verify_openalex_profile_for_scholar(p, &match_ctx, false))
                    {
                        oa_id = verified.candidate.openalex_id.clone();
                        if let Ok(conn) = state.lock_db() {
                            let _ = conn.execute(
                                "UPDATE scholars SET openalex_id = ?1, updated_at = ?2 WHERE id = ?3",
                                params![&oa_id, db::now_iso(), &scholar.id],
                            );
                        }
                    }
                }
            }
        } else if let Ok(Some(verified)) =
            openalex::resolve_verified_openalex_author(&match_ctx, email.as_deref()).await
        {
            oa_id = verified.candidate.openalex_id.clone();
            if let Ok(conn) = state.lock_db() {
                let _ = conn.execute(
                    "UPDATE scholars SET openalex_id = ?1, updated_at = ?2 WHERE id = ?3",
                    params![&oa_id, db::now_iso(), &scholar.id],
                );
            }
        }

        // Clean up any legacy misattributed/Figshare OpenAlex rows for this scholar before inserting fresh works
        let pruned_count = state
            .lock_db()
            .ok()
            .and_then(|conn| {
                prune_mismatched_openalex_papers_for_scholar(&conn, &scholar, oa_binding_repaired)
                    .ok()
            })
            .unwrap_or(0);

        let should_sync_pubmed = has_pubmed_query
            || orcid_opt.is_some()
            || oa_id.is_empty()
            || openalex::extract_latin_name_from_scholar(&scholar.name).is_some();

        if oa_id.is_empty() && !should_sync_pubmed {
            summary_lines.push(format!(
                "- **{}**: 未配置 OpenAlex ID 或 PubMed 检索式，已跳过",
                scholar.name
            ));
            continue;
        }

        scholars_checked += 1;
        let mut added_oa = 0i64;
        let mut added_pm = 0i64;
        let mut synced_any = false;

        // 2. OpenAlex metrics + strictly verified scholarly works
        if !oa_id.is_empty() {
            if let Ok(metrics) = openalex::fetch_author_metrics(&oa_id, email.as_deref()).await {
                if let Ok(conn) = state.lock_db() {
                    let now = db::now_iso();
                    let _ = conn.execute(
                        "UPDATE scholars
                         SET h_index = ?1, works_count = ?2, citations_count = ?3,
                             affiliation = CASE WHEN affiliation = '' AND ?4 IS NOT NULL THEN ?4 ELSE affiliation END,
                             orcid = CASE WHEN orcid = '' AND ?5 IS NOT NULL THEN ?5 ELSE orcid END,
                             last_synced_at = ?6, updated_at = ?6
                         WHERE id = ?7",
                        params![
                            metrics.h_index,
                            metrics.works_count,
                            metrics.citations_count,
                            metrics.affiliation,
                            metrics.orcid,
                            now,
                            &scholar.id
                        ],
                    );
                }
            }

            match openalex::fetch_author_works_for_scholar(
                &oa_id,
                &match_ctx,
                &from_date,
                email.as_deref(),
            )
            .await
            {
                Ok(works) => {
                    synced_any = true;
                    if let Ok(conn) = state.lock_db() {
                        let now = db::now_iso();
                        for w in &works {
                            if upsert_synced_work(
                                &conn,
                                &scholar.id,
                                w,
                                "openalex",
                                &topics,
                                &global_keywords,
                                &now,
                            ) {
                                added_oa += 1;
                                new_papers_count += 1;
                            }
                        }
                    }
                }
                Err(e) => {
                    errors.push(format!("{} (OpenAlex): {}", scholar.name, e));
                }
            }
        }

        // 3. PubMed + Europe PMC works sync (medical & biomedical coverage)
        if should_sync_pubmed {
            let pm_query_opt = (!scholar.pubmed_query.trim().is_empty())
                .then_some(scholar.pubmed_query.as_str());
            let name_opt = (!scholar.name.trim().is_empty()).then_some(scholar.name.as_str());

            match pubmed::fetch_scholar_works(
                pm_query_opt,
                orcid_opt,
                name_opt,
                aff_opt,
                &from_date,
                20,
                &pm_opts,
            )
            .await
            {
                Ok(pm_works) => {
                    synced_any = true;
                    if let Ok(conn) = state.lock_db() {
                        let now = db::now_iso();
                        for pm_rec in pm_works {
                            let src = pm_rec.source.clone();
                            let w = pm_rec.into_work_record();
                            if upsert_synced_work(
                                &conn,
                                &scholar.id,
                                &w,
                                &src,
                                &topics,
                                &global_keywords,
                                &now,
                            ) {
                                added_pm += 1;
                                new_papers_count += 1;
                            }
                        }
                        let _ = conn.execute(
                            "UPDATE scholars SET last_synced_at = ?1, updated_at = ?1 WHERE id = ?2",
                            params![&now, &scholar.id],
                        );
                    }
                }
                Err(e) => {
                    errors.push(format!("{} (PubMed): {}", scholar.name, e));
                }
            }
        }

        let mut extra_notes: Vec<String> = Vec::new();
        if let Some(note) = binding_note {
            extra_notes.push(note);
        }
        if pruned_count > 0 {
            extra_notes.push(format!("已清理 {pruned_count} 条历史误归入/非论文条目"));
        }
        let extra_suffix = if extra_notes.is_empty() {
            String::new()
        } else {
            format!(" · {}", extra_notes.join("；"))
        };

        if synced_any {
            summary_lines.push(format!(
                "- **{}**: 新增 {} 篇（OpenAlex {} / PubMed+Europe PMC {}，窗口起始 {}）{}",
                scholar.name,
                added_oa + added_pm,
                added_oa,
                added_pm,
                from_date,
                extra_suffix
            ));
        } else {
            summary_lines.push(format!(
                "- **{}**: 同步失败，请稍后重试{}",
                scholar.name, extra_suffix
            ));
        }
    }

    let finished_at = db::now_iso();
    let status = if scholars_checked == 0 && !errors.is_empty() {
        "failed"
    } else {
        "completed"
    };
    let summary_markdown = if summary_lines.is_empty() {
        format!("本次 OpenAlex + PubMed 巡检共检查 {scholars_checked} 位学者，未发现可同步的活跃学者。")
    } else {
        format!(
            "### OpenAlex + PubMed 快速巡检完成\n- 巡检窗口：近 {window_days} 天（自 {from_date} 起）\n- 检查学者：{scholars_checked} 位，新增论文：{new_papers_count} 篇\n\n{}",
            summary_lines.join("\n")
        )
    };
    let error_message = if errors.is_empty() {
        None
    } else {
        Some(errors.join("; "))
    };

    let conn = state.lock_db().map_err(|e| e.to_string())?;
    conn.execute(
        "UPDATE patrol_runs
         SET status = ?1, scholars_checked = ?2, new_papers_count = ?3,
             summary_markdown = ?4, error_message = ?5, finished_at = ?6
         WHERE id = ?7",
        params![
            status,
            scholars_checked,
            new_papers_count,
            summary_markdown,
            error_message,
            finished_at,
            &run_id
        ],
    )
    .map_err(|e| e.to_string())?;

    conn.query_row(
        "SELECT id, mode, status, scholars_checked, new_papers_count, summary_markdown,
                error_message, started_at, finished_at
         FROM patrol_runs WHERE id = ?1",
        params![&run_id],
        map_patrol_run_row,
    )
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn scholar_capture_paper(
    state: State<'_, AppState>,
    payload: CapturePaperInput,
) -> Result<ScholarPaper, String> {
    Box::pin(async move {
        let (email, ncbi_key) = {
            let conn = state.lock_db().map_err(|e| e.to_string())?;
            let mail = db::get_setting(&conn, "openalex_email")
                .map_err(|e| e.to_string())?
                .filter(|s| !s.trim().is_empty());
            let ncbi =
                db::get_secret_setting(&conn, "ncbi_api_key").map_err(|e| e.to_string())?;
            (mail, ncbi)
        };
        let pm_opts = PubMedOptions::new(ncbi_key, email.clone());

        let is_pubmed_ref = pubmed::extract_pmid(&payload.url_or_title).is_some()
            || pubmed::extract_pmcid(&payload.url_or_title).is_some();

        let lookup = if is_pubmed_ref {
            match pubmed::lookup_paper_by_input(&payload.url_or_title, &pm_opts).await {
                Some(rec) => Some(rec.into_work_record()),
                None => {
                    openalex::lookup_paper_by_input(&payload.url_or_title, email.as_deref()).await
                }
            }
        } else {
            match openalex::lookup_paper_by_input(&payload.url_or_title, email.as_deref()).await {
                Some(rec) => Some(rec),
                None => pubmed::lookup_paper_by_input(&payload.url_or_title, &pm_opts)
                    .await
                    .map(|rec| rec.into_work_record()),
            }
        };

        let conn = state.lock_db().map_err(|e| e.to_string())?;
        insert_captured_paper_inner(&conn, payload, lookup).map_err(|e| e.to_string())
    })
    .await
}

#[tauri::command]
pub fn scholar_list_papers(
    state: State<'_, AppState>,
    filter: Option<ScholarPaperFilter>,
) -> Result<Vec<ScholarPaper>, String> {
    let conn = state.lock_db().map_err(|e| e.to_string())?;
    scholar_list_papers_inner(&conn, filter).map_err(|e| e.to_string())
}

pub fn scholar_batch_update_paper_flags_inner(
    conn: &Connection,
    ids: &[String],
    is_read: Option<bool>,
    is_starred: Option<bool>,
) -> Result<usize> {
    if is_read.is_none() && is_starred.is_none() {
        return Ok(0);
    }

    let mut clean_ids: Vec<String> = Vec::with_capacity(ids.len());
    let mut seen = std::collections::HashSet::with_capacity(ids.len());
    for raw in ids {
        let t = raw.trim();
        if !t.is_empty() && seen.insert(t.to_string()) {
            clean_ids.push(t.to_string());
        }
    }
    if clean_ids.is_empty() {
        return Ok(0);
    }

    let read_opt: Option<i64> = is_read.map(|b| if b { 1 } else { 0 });
    let star_opt: Option<i64> = is_starred.map(|b| if b { 1 } else { 0 });
    let now = db::now_iso();

    let tx = conn.unchecked_transaction()?;
    let mut total_updated = 0usize;
    for chunk in clean_ids.chunks(400) {
        let placeholders = vec!["?"; chunk.len()].join(",");
        let sql = format!(
            "UPDATE scholar_papers
             SET is_read = COALESCE(?1, is_read),
                 is_starred = COALESCE(?2, is_starred),
                 updated_at = ?3
             WHERE id IN ({placeholders})"
        );
        let mut values: Vec<rusqlite::types::Value> = Vec::with_capacity(chunk.len() + 3);
        values.push(match read_opt {
            Some(v) => rusqlite::types::Value::Integer(v),
            None => rusqlite::types::Value::Null,
        });
        values.push(match star_opt {
            Some(v) => rusqlite::types::Value::Integer(v),
            None => rusqlite::types::Value::Null,
        });
        values.push(rusqlite::types::Value::Text(now.clone()));
        for id in chunk {
            values.push(rusqlite::types::Value::Text(id.clone()));
        }
        let changed = tx.execute(&sql, rusqlite::params_from_iter(values))?;
        total_updated += changed;
    }
    tx.commit()?;
    Ok(total_updated)
}

#[tauri::command]
pub fn scholar_update_paper_flags(
    state: State<'_, AppState>,
    id: String,
    is_read: Option<bool>,
    is_starred: Option<bool>,
    imported_to_zotero: Option<bool>,
) -> Result<ScholarPaper, String> {
    let conn = state.lock_db().map_err(|e| e.to_string())?;
    scholar_update_paper_flags_inner(&conn, &id, is_read, is_starred, imported_to_zotero)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn scholar_batch_update_paper_flags(
    state: State<'_, AppState>,
    ids: Vec<String>,
    is_read: Option<bool>,
    is_starred: Option<bool>,
) -> Result<usize, String> {
    let conn = state.lock_db().map_err(|e| e.to_string())?;
    scholar_batch_update_paper_flags_inner(&conn, &ids, is_read, is_starred)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn topic_list(state: State<'_, AppState>) -> Result<Vec<ResearchTopic>, String> {
    let conn = state.lock_db().map_err(|e| e.to_string())?;
    topic_list_inner(&conn).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn topic_upsert(
    state: State<'_, AppState>,
    payload: ResearchTopicInput,
) -> Result<ResearchTopic, String> {
    let conn = state.lock_db().map_err(|e| e.to_string())?;
    topic_upsert_inner(&conn, payload).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn topic_delete(state: State<'_, AppState>, id: String) -> Result<(), String> {
    let conn = state.lock_db().map_err(|e| e.to_string())?;
    topic_delete_inner(&conn, &id).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn patrol_list_runs(
    state: State<'_, AppState>,
    limit: Option<u32>,
) -> Result<Vec<PatrolRun>, String> {
    let conn = state.lock_db().map_err(|e| e.to_string())?;
    patrol_list_runs_inner(&conn, limit).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_scholar_upsert_roundtrips_pubmed_query_and_dedupes_by_doi() {
        let conn = Connection::open_in_memory().unwrap();
        db::init_db(&conn).unwrap();
        let saved = scholar_upsert_inner(
            &conn,
            ScholarInput {
                name: "Alex Chen".into(),
                affiliation: Some("Stanford University".into()),
                pubmed_query: Some("\"Alex Chen\"[Author] AND \"Stanford\"[Affiliation]".into()),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(
            saved.pubmed_query,
            "\"Alex Chen\"[Author] AND \"Stanford\"[Affiliation]"
        );
        let listed = scholar_list_inner(&conn).unwrap();
        assert_eq!(listed[0].pubmed_query, saved.pubmed_query);

        let now = db::now_iso();
        let oa_work = OpenAlexWorkRecord {
            external_id: "W123456789".into(),
            title: "Spatial Transcriptomics Benchmark".into(),
            authors: vec!["Alex Chen".into()],
            venue: "Nature Methods".into(),
            year: Some(2025),
            published_date: "2025-05-01".into(),
            doi: "10.1038/s41592-025-00001-1".into(),
            url: "https://doi.org/10.1038/s41592-025-00001-1".into(),
            pdf_url: String::new(),
            abstract_text: "Short abstract".into(),
        };
        let pm_work = OpenAlexWorkRecord {
            external_id: "pmid:39999999".into(),
            title: "Spatial Transcriptomics Benchmark".into(),
            authors: vec!["Alex Chen".into()],
            venue: "Nature Methods".into(),
            year: Some(2025),
            published_date: "2025-05-01".into(),
            doi: "10.1038/s41592-025-00001-1".into(),
            url: "https://pubmed.ncbi.nlm.nih.gov/39999999/".into(),
            pdf_url: "https://pmc.ncbi.nlm.nih.gov/articles/PMC12345/pdf/".into(),
            abstract_text: "Much longer detailed PubMed abstract text".into(),
        };
        assert!(upsert_synced_work(&conn, &saved.id, &oa_work, "openalex", &[], &[], &now));
        // Same DOI from PubMed should enrich instead of duplicating
        assert!(!upsert_synced_work(&conn, &saved.id, &pm_work, "pubmed", &[], &[], &now));
        let papers = scholar_list_papers_inner(&conn, None).unwrap();
        assert_eq!(papers.len(), 1);
        assert!(papers[0].pdf_url.contains("PMC12345"));
        assert!(papers[0].abstract_text.contains("Much longer"));
        assert_eq!(papers[0].abstract_zh, "");

        let updated_rows = scholar_save_abstract_zh_inner(
            &conn,
            &papers[0].id,
            "本研究评估了空间转录组学基准测试结果。",
        )
        .unwrap();
        assert_eq!(updated_rows, 1);

        let reloaded = scholar_list_papers_inner(&conn, None).unwrap();
        assert_eq!(
            reloaded[0].abstract_zh,
            "本研究评估了空间转录组学基准测试结果。"
        );
        let json_str = serde_json::to_string(&reloaded[0]).unwrap();
        assert!(json_str.contains("\"abstractZh\":\"本研究评估了空间转录组学基准测试结果。\""));
    }

    #[test]
    fn test_scholar_avatar_roundtrip_and_batch_paper_flags() {
        let conn = Connection::open_in_memory().unwrap();
        db::init_db(&conn).unwrap();

        let saved = scholar_upsert_inner(
            &conn,
            ScholarInput {
                name: "Alice Smith".into(),
                affiliation: Some("Stanford University".into()),
                avatar_url: Some("/cache/avatars/alice.jpg".into()),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(saved.avatar_url, "/cache/avatars/alice.jpg");

        // Updating without avatar_url preserves existing avatar
        let edited = scholar_upsert_inner(
            &conn,
            ScholarInput {
                id: Some(saved.id.clone()),
                name: "Alice Smith".into(),
                affiliation: Some("MIT CSAIL".into()),
                avatar_url: None,
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(edited.avatar_url, "/cache/avatars/alice.jpg");

        let updated_avatar =
            scholar_update_avatar_inner(&conn, &saved.id, "/cache/avatars/alice_v2.png").unwrap();
        assert_eq!(updated_avatar.avatar_url, "/cache/avatars/alice_v2.png");

        // Insert 3 papers and batch mark read/starred
        let now = db::now_iso();
        for idx in 1..=3 {
            let rec = OpenAlexWorkRecord {
                external_id: format!("pmid:9000000{idx}"),
                title: format!("Computational Biology Benchmark {idx}"),
                authors: vec!["Alice Smith".into()],
                venue: "Bioinformatics".into(),
                year: Some(2026),
                published_date: format!("2026-01-0{idx}"),
                doi: format!("10.1000/bio.{idx}"),
                url: format!("https://doi.org/10.1000/bio.{idx}"),
                pdf_url: String::new(),
                abstract_text: "Benchmark abstract.".into(),
            };
            assert!(upsert_synced_work(&conn, &saved.id, &rec, "pubmed", &[], &[], &now));
        }

        let papers = scholar_list_papers_inner(&conn, None).unwrap();
        assert_eq!(papers.len(), 3);
        let ids: Vec<String> = papers.iter().take(2).map(|p| p.id.clone()).collect();

        let n = scholar_batch_update_paper_flags_inner(&conn, &ids, Some(true), None).unwrap();
        assert_eq!(n, 2);

        let after_read = scholar_list_papers_inner(&conn, None).unwrap();
        let read_count = after_read.iter().filter(|p| p.is_read).count();
        assert_eq!(read_count, 2);

        let all_ids: Vec<String> = after_read.iter().map(|p| p.id.clone()).collect();
        let n_star = scholar_batch_update_paper_flags_inner(&conn, &all_ids, None, Some(true)).unwrap();
        assert_eq!(n_star, 3);
        assert_eq!(
            scholar_list_papers_inner(&conn, None)
                .unwrap()
                .iter()
                .filter(|p| p.is_starred)
                .count(),
            3
        );
        // Empty input is a no-op
        assert_eq!(
            scholar_batch_update_paper_flags_inner(&conn, &[], Some(false), None).unwrap(),
            0
        );

        // Verify papers auto-enrich with CAS/JCR journal metrics on read
        let enriched = scholar_list_papers_inner(&conn, None).unwrap();
        let jm = enriched[0]
            .journal_metrics
            .as_ref()
            .expect("Bioinformatics paper should auto-enrich with journal_metrics on read");
        assert_eq!(jm.cas_zone, Some(3));
        assert!(jm.impact_factor.unwrap_or(0.0) > 0.0);
        assert_eq!(jm.jcr_quartile, "Q1");
        let serialized = serde_json::to_string(&enriched[0]).unwrap();
        assert!(serialized.contains("\"journalMetrics\""));
        assert!(serialized.contains("\"casZone\":3"));
    }

    #[test]
    fn test_prune_mismatched_openalex_papers_preserves_valid_and_starred_entries() {
        let conn = Connection::open_in_memory().unwrap();
        db::init_db(&conn).unwrap();

        let xin = scholar_upsert_inner(
            &conn,
            ScholarInput {
                name: "Xin Chen".into(),
                affiliation: Some("Department of Oncology, Pacific General Hospital, Stanford University".into()),
                orcid: Some("0000-0002-5000-1189".into()),
                openalex_id: Some("A5100001001".into()),
                pubmed_query: Some(
                    "\"Xin Chen\"[Author] AND \"Pacific General Hospital\"[Affiliation]".into(),
                ),
                ..Default::default()
            },
        )
        .unwrap();

        let now = db::now_iso();
        let figshare = OpenAlexWorkRecord {
            external_id: "W7200000001".into(),
            title: "Codes of PV-Refined framework".into(),
            authors: vec!["Xinyi Chen".into(), "Qingrui Wang".into(), "Shuchang Chen".into()],
            venue: "Figshare".into(),
            year: Some(2026),
            published_date: "2026-09-02".into(),
            doi: "10.6084/m9.figshare.32681988".into(),
            url: "https://doi.org/10.6084/m9.figshare.32681988".into(),
            pdf_url: String::new(),
            abstract_text: String::new(),
        };
        assert!(upsert_synced_work(&conn, &xin.id, &figshare, "openalex", &[], &[], &now));

        let xinyi_journal = OpenAlexWorkRecord {
            external_id: "W7204591545".into(),
            title: "Cohort study of maternal nutrition".into(),
            authors: vec!["Jing Tan".into(), "Xinyi Chen".into()],
            venue: "BMC Medicine".into(),
            year: Some(2026),
            published_date: "2026-08-28".into(),
            doi: "10.1186/s12916-026-09897-2".into(),
            url: "https://doi.org/10.1186/s12916-026-09897-2".into(),
            pdf_url: String::new(),
            abstract_text: String::new(),
        };
        assert!(upsert_synced_work(&conn, &xin.id, &xinyi_journal, "openalex", &[], &[], &now));

        let valid_oa = OpenAlexWorkRecord {
            external_id: "W7000001".into(),
            title: "Checkpoint blockade remodeling in solid tumors".into(),
            authors: vec!["Yifan Zhang".into(), "Xin Chen".into()],
            venue: "Nature Medicine".into(),
            year: Some(2026),
            published_date: "2026-10-01".into(),
            doi: "10.1038/s41591-026-00001-1".into(),
            url: "https://doi.org/10.1038/s41591-026-00001-1".into(),
            pdf_url: String::new(),
            abstract_text: String::new(),
        };
        assert!(upsert_synced_work(&conn, &xin.id, &valid_oa, "openalex", &[], &[], &now));

        let long_authors: Vec<String> = (1..=15).map(|i| format!("Coauthor {i} Name")).collect();
        let legacy_long = OpenAlexWorkRecord {
            external_id: "W7000002".into(),
            title: "Large multicenter oncology trial".into(),
            authors: long_authors,
            venue: "Lancet Oncology".into(),
            year: Some(2026),
            published_date: "2026-05-01".into(),
            doi: "10.1016/s1470-2045(26)00002-2".into(),
            url: "https://doi.org/10.1016/s1470-2045(26)00002-2".into(),
            pdf_url: String::new(),
            abstract_text: String::new(),
        };
        assert!(upsert_synced_work(&conn, &xin.id, &legacy_long, "openalex", &[], &[], &now));

        let starred_wrong = OpenAlexWorkRecord {
            external_id: "W7000003".into(),
            title: "Starred item kept by user".into(),
            authors: vec!["Xinyi Chen".into()],
            venue: "Figshare".into(),
            year: Some(2026),
            published_date: "2026-06-01".into(),
            doi: "10.6084/m9.figshare.99999999".into(),
            url: "https://doi.org/10.6084/m9.figshare.99999999".into(),
            pdf_url: String::new(),
            abstract_text: String::new(),
        };
        assert!(upsert_synced_work(&conn, &xin.id, &starred_wrong, "openalex", &[], &[], &now));
        let starred_id: String = conn
            .query_row(
                "SELECT id FROM scholar_papers WHERE external_id = 'W7000003'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        scholar_update_paper_flags_inner(&conn, &starred_id, None, Some(true), None).unwrap();

        let valid_epmc = OpenAlexWorkRecord {
            external_id: "pmid:41900001".into(),
            title: "Targeted Immunotherapy Outcomes".into(),
            authors: vec!["Yifan Zhang".into(), "Xin Chen".into()],
            venue: "Nature Medicine".into(),
            year: Some(2026),
            published_date: "2026-03-27".into(),
            doi: "10.1038/s41591-026-00003-3".into(),
            url: "https://pubmed.ncbi.nlm.nih.gov/41900001/".into(),
            pdf_url: String::new(),
            abstract_text: String::new(),
        };
        assert!(upsert_synced_work(&conn, &xin.id, &valid_epmc, "europepmc", &[], &[], &now));

        let removed = prune_mismatched_openalex_papers_for_scholar(&conn, &xin, false).unwrap();
        assert_eq!(removed, 2);
        let remaining = scholar_list_papers_inner(&conn, None).unwrap();
        let rem_ids: Vec<&str> = remaining.iter().map(|p| p.external_id.as_str()).collect();
        assert!(!rem_ids.contains(&"W7200000001"));
        assert!(!rem_ids.contains(&"W7204591545"));
        assert!(rem_ids.contains(&"W7000001"));
        assert!(rem_ids.contains(&"W7000002"));
        assert!(rem_ids.contains(&"W7000003"));
        assert!(rem_ids.contains(&"pmid:41900001"));

        let purged = prune_mismatched_openalex_papers_for_scholar(&conn, &xin, true).unwrap();
        assert_eq!(purged, 2);
        let after_purge = scholar_list_papers_inner(&conn, None).unwrap();
        let after_ids: Vec<&str> = after_purge.iter().map(|p| p.external_id.as_str()).collect();
        assert_eq!(after_ids.len(), 2);
        assert!(after_ids.contains(&"W7000003"));
        assert!(after_ids.contains(&"pmid:41900001"));
    }

    #[test]
    fn test_prune_mismatched_openalex_papers_cjk_and_mixed_names() {
        let conn = Connection::open_in_memory().unwrap();
        db::init_db(&conn).unwrap();
        let now = db::now_iso();

        let cjk_scholar = scholar_upsert_inner(
            &conn,
            ScholarInput {
                name: "陈新".into(),
                affiliation: Some("Pacific General Hospital, Stanford University".into()),
                openalex_id: Some("A5100001001".into()),
                orcid: Some("0000-0002-5000-1189".into()),
                research_focus: Some("Oncology".into()),
                ..Default::default()
            },
        )
        .unwrap();

        let valid_latin = OpenAlexWorkRecord {
            external_id: "W8000001".into(),
            title: "Tumor microenvironment atlas".into(),
            authors: vec!["Yifan Zhang".into(), "Xin Chen".into()],
            venue: "Nature Cancer".into(),
            year: Some(2026),
            published_date: "2026-04-01".into(),
            doi: "10.1038/s43018-026-00010-1".into(),
            url: "https://doi.org/10.1038/s43018-026-00010-1".into(),
            pdf_url: String::new(),
            abstract_text: String::new(),
        };
        let figshare_bad = OpenAlexWorkRecord {
            external_id: "W8000002".into(),
            title: "Codes of PV-Refined framework".into(),
            authors: vec!["Xinyi Chen".into()],
            venue: "Figshare".into(),
            year: Some(2026),
            published_date: "2026-04-02".into(),
            doi: "10.6084/m9.figshare.32681988".into(),
            url: "https://doi.org/10.6084/m9.figshare.32681988".into(),
            pdf_url: String::new(),
            abstract_text: String::new(),
        };
        assert!(upsert_synced_work(&conn, &cjk_scholar.id, &valid_latin, "openalex", &[], &[], &now));
        assert!(upsert_synced_work(&conn, &cjk_scholar.id, &figshare_bad, "openalex", &[], &[], &now));

        let removed_cjk = prune_mismatched_openalex_papers_for_scholar(&conn, &cjk_scholar, false).unwrap();
        assert_eq!(removed_cjk, 1);
        let rem_cjk = scholar_list_papers_inner(
            &conn,
            Some(ScholarPaperFilter {
                scholar_id: Some(cjk_scholar.id.clone()),
                ..Default::default()
            }),
        )
        .unwrap();
        assert_eq!(rem_cjk.len(), 1);
        assert_eq!(rem_cjk[0].external_id, "W8000001");

        let mixed_scholar = scholar_upsert_inner(
            &conn,
            ScholarInput {
                name: "陈新 (Xin Chen)".into(),
                affiliation: Some("Pacific General Hospital, Stanford University".into()),
                openalex_id: Some("A5100001001".into()),
                orcid: Some("0000-0002-5000-1189".into()),
                research_focus: Some("Oncology".into()),
                ..Default::default()
            },
        )
        .unwrap();

        let valid_latin_mixed = OpenAlexWorkRecord {
            external_id: "W8000004".into(),
            title: "Single-cell immune checkpoint atlas".into(),
            authors: vec!["Yifan Zhang".into(), "Xin Chen".into()],
            venue: "Nature Cancer".into(),
            year: Some(2026),
            published_date: "2026-04-04".into(),
            doi: "10.1038/s43018-026-00011-2".into(),
            url: "https://doi.org/10.1038/s43018-026-00011-2".into(),
            pdf_url: String::new(),
            abstract_text: String::new(),
        };
        let xinyi_journal = OpenAlexWorkRecord {
            external_id: "W8000003".into(),
            title: "Cohort study of maternal nutrition".into(),
            authors: vec!["Jing Tan".into(), "Xinyi Chen".into()],
            venue: "BMC Medicine".into(),
            year: Some(2026),
            published_date: "2026-04-03".into(),
            doi: "10.1186/s12916-026-09897-2".into(),
            url: "https://doi.org/10.1186/s12916-026-09897-2".into(),
            pdf_url: String::new(),
            abstract_text: String::new(),
        };
        assert!(upsert_synced_work(&conn, &mixed_scholar.id, &valid_latin_mixed, "openalex", &[], &[], &now));
        assert!(upsert_synced_work(&conn, &mixed_scholar.id, &xinyi_journal, "openalex", &[], &[], &now));

        let removed_mixed = prune_mismatched_openalex_papers_for_scholar(&conn, &mixed_scholar, false).unwrap();
        assert_eq!(removed_mixed, 1);
        let rem_mixed = scholar_list_papers_inner(
            &conn,
            Some(ScholarPaperFilter {
                scholar_id: Some(mixed_scholar.id.clone()),
                ..Default::default()
            }),
        )
        .unwrap();
        assert_eq!(rem_mixed.len(), 1);
        assert_eq!(rem_mixed[0].external_id, "W8000004");
    }

    #[test]
    fn test_heavy_scholar_command_future_sizes_are_small() {
        fn size_of_2<A, B, Fut, F>(_: F) -> usize
        where
            F: FnOnce(A, B) -> Fut,
            Fut: std::future::Future,
        {
            std::mem::size_of::<Fut>()
        }

        fn size_of_3<A, B, C, Fut, F>(_: F) -> usize
        where
            F: FnOnce(A, B, C) -> Fut,
            Fut: std::future::Future,
        {
            std::mem::size_of::<Fut>()
        }

        fn size_of_4<A, B, C, D, Fut, F>(_: F) -> usize
        where
            F: FnOnce(A, B, C, D) -> Fut,
            Fut: std::future::Future,
        {
            std::mem::size_of::<Fut>()
        }

        let search_sz = size_of_4(
            |s: State<'static, AppState>,
             q: String,
             srcs: Option<Vec<String>>,
             aff: Option<String>| scholar_search_authors(s, q, srcs, aff),
        );
        let sync_sz = size_of_3(
            |s: State<'static, AppState>, ids: Option<Vec<String>>, days: Option<u32>| {
                scholar_sync_openalex(s, ids, days)
            },
        );
        let capture_sz = size_of_2(
            |s: State<'static, AppState>, p: CapturePaperInput| scholar_capture_paper(s, p),
        );

        assert!(
            search_sz <= 2048,
            "scholar_search_authors future size {search_sz} bytes exceeds 2048"
        );
        assert!(
            sync_sz <= 2048,
            "scholar_sync_openalex future size {sync_sz} bytes exceeds 2048"
        );
        assert!(
            capture_sz <= 2048,
            "scholar_capture_paper future size {capture_sz} bytes exceeds 2048"
        );
    }

    #[test]
    fn test_capture_paper_without_lookup_leaves_unknown_published_date_empty() {
        let conn = Connection::open_in_memory().unwrap();
        db::init_db(&conn).unwrap();

        let saved = insert_captured_paper_inner(
            &conn,
            CapturePaperInput {
                url_or_title: "Unresolved Manual Paper Title".into(),
                why_read: Some("Check methods".into()),
                scholar_id: None,
                topic_id: None,
            },
            None,
        )
        .unwrap();

        assert_eq!(saved.published_date, "");
        assert_eq!(saved.year, None);
        assert!(!saved.created_at.trim().is_empty());
    }

    #[test]
    fn test_lightweight_paper_list_loads_beyond_500_cap_and_omits_abstracts() {
        let conn = Connection::open_in_memory().unwrap();
        db::init_db(&conn).unwrap();

        let scholar = scholar_upsert_inner(
            &conn,
            ScholarInput {
                name: "Jennifer Doudna".into(),
                affiliation: Some("UC Berkeley".into()),
                ..Default::default()
            },
        )
        .unwrap();

        let now = db::now_iso();
        for idx in 1..=525 {
            let rec = OpenAlexWorkRecord {
                external_id: format!("W9000{idx:04}"),
                title: format!("CRISPR Collaboration Study {idx}"),
                authors: vec!["Jennifer Doudna".into(), format!("Coauthor {idx}")],
                venue: "Nature".into(),
                year: Some(2025),
                published_date: "2025-06-01".into(),
                doi: format!("10.1038/crispr.{idx}"),
                url: format!("https://doi.org/10.1038/crispr.{idx}"),
                pdf_url: String::new(),
                abstract_text: format!("Detailed abstract text {idx} that should be omitted in lightweight mode."),
            };
            assert!(upsert_synced_work(&conn, &scholar.id, &rec, "openalex", &[], &[], &now));
        }

        // Standard query still caps at 500 and includes abstracts + journal metrics
        let standard = scholar_list_papers_inner(
            &conn,
            Some(ScholarPaperFilter {
                limit: Some(1000),
                ..Default::default()
            }),
        )
        .unwrap();
        assert_eq!(standard.len(), 500);
        assert!(!standard[0].abstract_text.is_empty());

        // Lightweight network query loads all 525 papers without truncation and omits heavy text fields
        let lightweight = scholar_list_papers_inner(
            &conn,
            Some(ScholarPaperFilter {
                lightweight: Some(true),
                ..Default::default()
            }),
        )
        .unwrap();
        assert_eq!(lightweight.len(), 525);
        assert_eq!(lightweight[0].abstract_text, "");
        assert_eq!(lightweight[0].authors.len(), 2);
        assert!(lightweight[0].journal_metrics.is_none());
    }
}
