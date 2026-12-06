use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use std::sync::Arc;

use chrono::{Duration as ChronoDuration, Utc};
use rusqlite::params;
use serde::Deserialize;
use tauri::{AppHandle, Manager};
use tokio::sync::{oneshot, Mutex as AsyncMutex, Semaphore};
use uuid::Uuid;

use crate::academic_search::{self, SearchApiCredentials};
use crate::ai_provider;
use crate::codex_service::{self, CodexExecRequest, CodexRunError};
use crate::custom_api::{self, ChatMessage, CustomApiChatRequest};
use crate::db::{self, AppSettings};
use crate::oa_pdf;
use crate::openalex;
use crate::pubmed::{self, PubMedOptions};
use crate::state::AppState;
use crate::zotero_models::{
    AcademicPaperHit, AcademicSearchInput, CodexDonePayload, CodexRunHandle, CodexStreamEvent,
    ResolveOaPdfInput,
};

const PATROL_RAG_SCHEMA_JSON: &str = r#"{
  "type": "object",
  "additionalProperties": false,
  "required": ["summaryMarkdown", "papers"],
  "properties": {
    "summaryMarkdown": { "type": "string" },
    "papers": {
      "type": "array",
      "items": {
        "type": "object",
        "additionalProperties": false,
        "required": [
          "candidateIndex", "scholarName", "title", "doi",
          "abstractSummary", "keyTakeaway", "whyInsight", "howInsight", "whatInsight",
          "relevanceScore", "matchedTopics"
        ],
        "properties": {
          "candidateIndex": { "type": "integer", "minimum": 1 },
          "scholarName": { "type": "string" },
          "title": { "type": "string" },
          "doi": { "type": "string" },
          "abstractSummary": { "type": "string" },
          "keyTakeaway": { "type": "string" },
          "whyInsight": { "type": "string" },
          "howInsight": { "type": "string" },
          "whatInsight": { "type": "string" },
          "relevanceScore": { "type": "integer", "minimum": 0, "maximum": 100 },
          "matchedTopics": { "type": "array", "items": { "type": "string" } }
        }
      }
    }
  }
}"#;

#[derive(Debug, Clone)]
pub struct TrackedScholarRef {
    pub id: String,
    pub name: String,
    pub affiliation: String,
    pub research_focus: String,
    pub orcid: String,
    pub openalex_id: String,
    pub pubmed_query: String,
}

#[derive(Debug, Clone)]
pub struct TrackedTopicRef {
    pub id: String,
    pub name: String,
    pub keywords: Vec<String>,
    pub description: String,
}

#[derive(Debug, Clone)]
pub struct PatrolCandidate {
    pub hit: AcademicPaperHit,
    pub scholar_id: Option<String>,
    pub scholar_name: Option<String>,
    pub topic_id: Option<String>,
    pub matched_topics: Vec<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PatrolAiOutput {
    pub summary_markdown: String,
    #[serde(default)]
    pub papers: Vec<PatrolAiPaperItem>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PatrolAiPaperItem {
    #[serde(default)]
    pub candidate_index: Option<usize>,
    #[serde(default)]
    pub scholar_name: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub doi: String,
    #[serde(default)]
    pub abstract_summary: String,
    #[serde(default)]
    pub key_takeaway: String,
    #[serde(default)]
    pub why_insight: String,
    #[serde(default)]
    pub how_insight: String,
    #[serde(default)]
    pub what_insight: String,
    #[serde(default = "default_patrol_relevance")]
    pub relevance_score: i64,
    #[serde(default)]
    pub matched_topics: Vec<String>,
}

fn default_patrol_relevance() -> i64 {
    70
}

#[derive(Debug, Clone)]
pub struct ReconciledPatrolPaper {
    pub hit: AcademicPaperHit,
    pub scholar_id: Option<String>,
    pub topic_id: Option<String>,
    pub ai_summary: String,
    pub key_takeaway: String,
    pub relevance_score: i64,
    pub matched_topics: Vec<String>,
}

fn emit_status(app: &AppHandle, run_id: &str, session_key: &str, msg: impl Into<String>) {
    codex_service::emit_codex_event(
        app,
        &CodexStreamEvent {
            run_id: run_id.to_string(),
            session_key: session_key.to_string(),
            kind: "status".to_string(),
            thread_id: None,
            text: None,
            tool_name: None,
            status: Some(msg.into()),
            usage: None,
            raw_type: "patrol.stage".to_string(),
        },
    );
}

fn emit_tool(
    app: &AppHandle,
    run_id: &str,
    session_key: &str,
    kind: &str,
    tool_name: &str,
    detail: impl Into<String>,
    status: impl Into<String>,
) {
    codex_service::emit_codex_event(
        app,
        &CodexStreamEvent {
            run_id: run_id.to_string(),
            session_key: session_key.to_string(),
            kind: kind.to_string(),
            thread_id: None,
            text: Some(detail.into()),
            tool_name: Some(tool_name.to_string()),
            status: Some(status.into()),
            usage: None,
            raw_type: format!("patrol.{kind}"),
        },
    );
}

fn work_record_to_hit(w: openalex::OpenAlexWorkRecord, source: &str) -> AcademicPaperHit {
    let pmid = pubmed::extract_pmid(&w.external_id)
        .or_else(|| pubmed::extract_pmid(&w.url))
        .unwrap_or_default();
    let pmcid = pubmed::extract_pmcid(&w.pdf_url).unwrap_or_default();
    let arxiv_id = openalex::extract_arxiv_id(&w.url).unwrap_or_default();
    let is_preprint = source == "arxiv"
        || source == "biorxiv"
        || source == "medrxiv"
        || w.venue.to_ascii_lowercase().contains("biorxiv")
        || w.venue.to_ascii_lowercase().contains("medrxiv")
        || w.venue.to_ascii_lowercase().contains("arxiv");

    AcademicPaperHit {
        external_id: w.external_id,
        title: w.title,
        authors: w.authors,
        venue: w.venue,
        year: w.year,
        published_date: w.published_date,
        doi: w.doi,
        pmid,
        pmcid,
        arxiv_id,
        url: w.url,
        pdf_url: w.pdf_url,
        abstract_text: w.abstract_text,
        citation_count: None,
        source: source.to_string(),
        is_retracted: false,
        is_preprint,
        relevance_score: None,
    }
}

fn strip_json_code_fences(raw: &str) -> &str {
    let trimmed = raw.trim();
    if let Some(rest) = trimmed.strip_prefix("```json") {
        if let Some(inner) = rest.strip_suffix("```") {
            return inner.trim();
        }
    }
    if let Some(rest) = trimmed.strip_prefix("```") {
        if let Some(inner) = rest.strip_suffix("```") {
            return inner.trim();
        }
    }
    if let (Some(start), Some(end)) = (trimmed.find('{'), trimmed.rfind('}')) {
        if start < end {
            return &trimmed[start..=end];
        }
    }
    trimmed
}

fn format_why_how_what_takeaway(item: &PatrolAiPaperItem) -> String {
    let mut sections = Vec::new();
    let kt = item.key_takeaway.trim();
    if !kt.is_empty() {
        sections.push(kt.to_string());
    }
    let why = item.why_insight.trim();
    let how = item.how_insight.trim();
    let what = item.what_insight.trim();
    let mut whw = Vec::new();
    if !why.is_empty() {
        whw.push(format!("WHY: {why}"));
    }
    if !how.is_empty() {
        whw.push(format!("HOW: {how}"));
    }
    if !what.is_empty() {
        whw.push(format!("WHAT: {what}"));
    }
    if !whw.is_empty() {
        let joined = whw.join(" | ");
        if !sections.iter().any(|s| s.contains(&joined)) {
            sections.push(joined);
        }
    }
    sections.join("\n")
}

/// Strictly reconciles Stage-2 AI synthesis items back to Stage-1 ground-truth candidates.
/// - Drops any paper that does not match a verified Stage-1 candidate (zero hallucination).
/// - Always preserves real Stage-1 `title`, `authors`, `venue`, `doi`, `url`, `pdf_url`, and `abstract_text`.
pub fn reconcile_patrol_papers(
    candidates: &[PatrolCandidate],
    ai_items: &[PatrolAiPaperItem],
    scholar_name_to_id: &HashMap<String, String>,
    topic_name_to_id: &HashMap<String, String>,
) -> Vec<ReconciledPatrolPaper> {
    let mut reconciled = Vec::new();
    let mut used_candidate_indices = std::collections::HashSet::new();

    for item in ai_items {
        // 1. Match by 1-based candidateIndex (with sanity check against title/doi if both present)
        let mut matched_idx: Option<usize> = item
            .candidate_index
            .and_then(|idx| idx.checked_sub(1))
            .filter(|&i| i < candidates.len());

        // Verify candidateIndex wasn't wildly mismatched when DOI or title is explicitly provided
        if let Some(i) = matched_idx {
            let cand = &candidates[i];
            let item_doi = openalex::strip_doi_prefix(&item.doi).to_ascii_lowercase();
            let cand_doi = openalex::strip_doi_prefix(&cand.hit.doi).to_ascii_lowercase();
            if !item_doi.is_empty() && !cand_doi.is_empty() && item_doi != cand_doi {
                matched_idx = None;
            }
        }

        // 2. Fallback match by normalized DOI
        if matched_idx.is_none() {
            let item_doi = openalex::strip_doi_prefix(&item.doi).to_ascii_lowercase();
            if !item_doi.is_empty() {
                matched_idx = candidates.iter().position(|c| {
                    openalex::strip_doi_prefix(&c.hit.doi).to_ascii_lowercase() == item_doi
                });
            }
        }

        // 3. Fallback match by title Jaccard >= 0.85
        if matched_idx.is_none() && !item.title.trim().is_empty() {
            matched_idx = candidates
                .iter()
                .enumerate()
                .filter_map(|(i, c)| {
                    let sim = academic_search::title_jaccard_similarity(&c.hit.title, &item.title);
                    if sim >= 0.85 {
                        Some((i, sim))
                    } else {
                        None
                    }
                })
                .max_by(|a, b| a.1.partial_cmp(&b.1).unwrap_or(std::cmp::Ordering::Equal))
                .map(|(i, _)| i);
        }

        let Some(idx) = matched_idx else {
            // Unverified / hallucinated item -> drop strictly!
            continue;
        };
        if !used_candidate_indices.insert(idx) {
            continue;
        }

        let cand = &candidates[idx];
        let scholar_id = cand.scholar_id.clone().or_else(|| {
            scholar_name_to_id
                .get(&item.scholar_name.trim().to_ascii_lowercase())
                .cloned()
        });
        let mut merged_topics = cand.matched_topics.clone();
        for t in &item.matched_topics {
            let clean = t.trim();
            if !clean.is_empty() && !merged_topics.iter().any(|x| x.eq_ignore_ascii_case(clean)) {
                merged_topics.push(clean.to_string());
            }
        }
        let topic_id = cand.topic_id.clone().or_else(|| {
            merged_topics.iter().find_map(|tn| {
                topic_name_to_id
                    .get(&tn.trim().to_ascii_lowercase())
                    .cloned()
            })
        });

        reconciled.push(ReconciledPatrolPaper {
            hit: cand.hit.clone(),
            scholar_id,
            topic_id,
            ai_summary: item.abstract_summary.trim().to_string(),
            key_takeaway: format_why_how_what_takeaway(item),
            relevance_score: item.relevance_score.clamp(0, 100),
            matched_topics: merged_topics,
        });
    }

    reconciled
}

fn build_rag_synthesis_prompt(
    since_date: &str,
    scholars: &[TrackedScholarRef],
    topics: &[TrackedTopicRef],
    global_keywords: &[String],
    candidates: &[PatrolCandidate],
) -> String {
    let mut prompt = String::with_capacity(8192);
    prompt.push_str(
        "你是 Orion Studio 原生双阶段 RAG 学界前沿巡检分析专家。\n\
         Stage 1 原生多源开源学术引擎（OpenAlex / PubMed / Europe PMC / CrossRef / arXiv / bioRxiv）已完成真实文献检索与去重。\n\
         你的任务是严格基于下方提供的【已核验候选文献列表】进行相关性筛选、优先级排序与深度简体中文综述（严禁编造任何不在列表中的文献、DOI、作者或数据）。\n\n\
         严格要求：\n\
         1. 只能从下方编号 `[1]`..`[N]` 的候选文献中挑选高价值论文，并在每条输出中填写准确的 `candidateIndex`（1-based 编号）、`title` 与 `doi`。\n\
         2. 对每篇入选论文用简洁专业的简体中文填写：\n\
            - `abstractSummary`：核心发现摘要（2-3 句）\n\
            - `whyInsight`：WHY — 解决的核心科学痛点/动机\n\
            - `howInsight`：HOW — 关键方法学/技术路线创新\n\
            - `whatInsight`：WHAT — 关键实证结果与对我方课题的可迁移启发\n\
            - `keyTakeaway`：一句话核心启发\n\
         3. `summaryMarkdown` 使用简体中文输出结构化巡检简报（包含：本期热点趋势、按 WHY/HOW/WHAT 提炼的重点论文速览、标记 `[PREPRINT]` 与 `[RETRACTED]` 风险提示）。\n\
         4. 严格输出符合指定 JSON Schema 的纯 JSON 对象，不要附加任何代码块标记或额外解释。\n\n",
    );
    prompt.push_str(&format!("巡检时间窗口：自 {since_date} 至今\n\n"));

    if !scholars.is_empty() {
        prompt.push_str("=== 关注学者 ===\n");
        for s in scholars {
            prompt.push_str(&format!(
                "- {} | 机构: {} | 方向: {}\n",
                s.name, s.affiliation, s.research_focus
            ));
        }
        prompt.push('\n');
    }

    prompt.push_str("=== 关注研究主题与关键词 ===\n");
    if !topics.is_empty() {
        for t in topics {
            prompt.push_str(&format!(
                "- {}: 关键词 [{}] ({})\n",
                t.name,
                t.keywords.join(", "),
                t.description
            ));
        }
    } else if !global_keywords.is_empty() {
        prompt.push_str(&format!("- 关注关键词: {}\n", global_keywords.join(", ")));
    } else {
        prompt.push_str("- 未设定特定主题，请按关注学者方向综合排序\n");
    }

    prompt.push_str("\n=== Stage 1 已核验候选文献列表（仅可从中选取） ===\n");
    let hits: Vec<AcademicPaperHit> = candidates.iter().map(|c| c.hit.clone()).collect();
    prompt.push_str(&academic_search::format_hits_for_ai_context(&hits, 28));
    prompt
}

fn persist_reconciled_papers(
    conn: &rusqlite::Connection,
    papers: &[ReconciledPatrolPaper],
    now: &str,
) -> i64 {
    let mut inserted_count = 0i64;
    for p in papers {
        if p.hit.title.trim().is_empty() {
            continue;
        }
        let ext_id = if !p.hit.external_id.trim().is_empty() {
            p.hit.external_id.trim().to_string()
        } else if !p.hit.doi.trim().is_empty() {
            format!("doi:{}", openalex::strip_doi_prefix(&p.hit.doi).to_ascii_lowercase())
        } else {
            format!("patrol:{}", academic_search::normalize_title_key(&p.hit.title))
        };

        let authors_json =
            serde_json::to_string(&p.hit.authors).unwrap_or_else(|_| "[]".to_string());
        let topics_json =
            serde_json::to_string(&p.matched_topics).unwrap_or_else(|_| "[]".to_string());

        // Check duplicate by external_id OR lowercase DOI so we never create duplicate rows
        let existing_id: Option<String> = conn
            .query_row(
                "SELECT id FROM scholar_papers WHERE external_id = ?1",
                params![&ext_id],
                |r| r.get(0),
            )
            .ok()
            .or_else(|| {
                let clean_doi = openalex::strip_doi_prefix(&p.hit.doi).to_ascii_lowercase();
                if clean_doi.is_empty() {
                    None
                } else {
                    conn.query_row(
                        "SELECT id FROM scholar_papers WHERE LOWER(doi) = ?1 LIMIT 1",
                        params![clean_doi],
                        |r| r.get(0),
                    )
                    .ok()
                }
            });

        if let Some(eid) = existing_id {
            // Preserve real abstract_text and enrich pdf_url; only update AI synthesis fields
            let _ = conn.execute(
                "UPDATE scholar_papers
                 SET updated_at = CASE
                         WHEN (scholar_id IS NULL AND ?1 IS NOT NULL)
                           OR (topic_id IS NULL AND ?2 IS NOT NULL)
                           OR (pdf_url = '' AND ?3 != '')
                           OR LENGTH(abstract_text) < LENGTH(?4)
                           OR (?5 != '' AND ai_summary != ?5)
                           OR (?6 != '' AND key_takeaway != ?6)
                           OR relevance_score < ?7
                           OR (matched_topics_json = '[]' AND ?8 != '[]')
                           OR TRIM(updated_at) = ''
                         THEN ?9 ELSE updated_at END,
                     scholar_id = COALESCE(scholar_id, ?1),
                     topic_id = COALESCE(topic_id, ?2),
                     pdf_url = CASE WHEN pdf_url = '' AND ?3 != '' THEN ?3 ELSE pdf_url END,
                     abstract_text = CASE WHEN LENGTH(abstract_text) < LENGTH(?4) THEN ?4 ELSE abstract_text END,
                     ai_summary = CASE WHEN ?5 != '' THEN ?5 ELSE ai_summary END,
                     key_takeaway = CASE WHEN ?6 != '' THEN ?6 ELSE key_takeaway END,
                     relevance_score = MAX(relevance_score, ?7),
                     matched_topics_json = CASE WHEN matched_topics_json = '[]' AND ?8 != '[]' THEN ?8 ELSE matched_topics_json END
                 WHERE id = ?10",
                params![
                    p.scholar_id.as_deref(),
                    p.topic_id.as_deref(),
                    p.hit.pdf_url.trim(),
                    p.hit.abstract_text.trim(),
                    p.ai_summary.trim(),
                    p.key_takeaway.trim(),
                    p.relevance_score.clamp(0, 100),
                    &topics_json,
                    now,
                    &eid
                ],
            );
        } else {
            let changed = conn
                .execute(
                    "INSERT INTO scholar_papers (
                       id, scholar_id, topic_id, external_id, title, authors_json,
                       venue, year, published_date, doi, url, pdf_url,
                       abstract_text, ai_summary, key_takeaway, relevance_score,
                       matched_topics_json, source, is_read, is_starred,
                       imported_to_zotero, created_at, updated_at
                     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12,
                               ?13, ?14, ?15, ?16, ?17, ?18, 0, 0, 0, ?19, ?19)",
                    params![
                        Uuid::new_v4().to_string(),
                        p.scholar_id.as_deref(),
                        p.topic_id.as_deref(),
                        &ext_id,
                        p.hit.title.trim(),
                        &authors_json,
                        p.hit.venue.trim(),
                        p.hit.year,
                        p.hit.published_date.trim(),
                        p.hit.doi.trim(),
                        p.hit.url.trim(),
                        p.hit.pdf_url.trim(),
                        p.hit.abstract_text.trim(),
                        p.ai_summary.trim(),
                        p.key_takeaway.trim(),
                        p.relevance_score.clamp(0, 100),
                        &topics_json,
                        p.hit.source.trim(),
                        now
                    ],
                )
                .unwrap_or(0);
            if changed > 0 {
                inserted_count += 1;
            }
        }
    }
    inserted_count
}

/// Runs the 2-Stage Native RAG Academic Patrol asynchronously (with optional local Codex MCP
/// enhancement when `use_mcp == Some(true)` and `codex_cli` is active), emitting live `codex:event`,
/// `codex:done`, and `codex:error` events and supporting cancellation via `codex_cancel`.
pub async fn run_native_rag_patrol(
    app: AppHandle,
    state: &AppState,
    days_back: Option<u32>,
    use_mcp: Option<bool>,
    topic_ids: Option<Vec<String>>,
    model: Option<String>,
    provider_override: Option<String>,
) -> Result<CodexRunHandle, String> {
    let days = days_back.unwrap_or(90).clamp(7, 730);
    let since_date = (Utc::now() - ChronoDuration::days(days as i64))
        .format("%Y-%m-%d")
        .to_string();

    let (
        settings,
        custom_api_key,
        creds,
        scholars,
        topics,
        patrol_run_id,
        effective_provider,
        effective_use_mcp,
    ) = {
        let conn = state.lock_db().map_err(|e| e.to_string())?;
        let settings = db::load_app_settings(&conn).map_err(|e| e.to_string())?;
        let effective_provider =
            ai_provider::resolve_effective_provider(&settings, provider_override.as_deref());
        let effective_use_mcp = effective_provider == "codex_cli" && use_mcp.unwrap_or(false);
        let patrol_mode = if effective_use_mcp {
            "hybrid"
        } else {
            "native_rag"
        };
        let custom_api_key = db::get_secret_setting(&conn, "custom_api_key").ok().flatten();
        let mailto = db::get_setting(&conn, "openalex_email")
            .ok()
            .flatten()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let ncbi_api_key = db::get_secret_setting(&conn, "ncbi_api_key").ok().flatten();
        let semantic_scholar_api_key = db::get_secret_setting(&conn, "semantic_scholar_api_key")
            .ok()
            .flatten();
        let openalex_api_key = db::get_secret_setting(&conn, "openalex_api_key")
            .ok()
            .flatten();
        let creds = SearchApiCredentials {
            mailto,
            ncbi_api_key,
            semantic_scholar_api_key,
            openalex_api_key,
        };

        let mut s_stmt = conn
            .prepare(
                "SELECT id, name, affiliation, research_focus, orcid, openalex_id, pubmed_query
                 FROM scholars WHERE active = 1 ORDER BY name ASC",
            )
            .map_err(|e| e.to_string())?;
        let scholars: Vec<TrackedScholarRef> = s_stmt
            .query_map([], |r| {
                Ok(TrackedScholarRef {
                    id: r.get(0)?,
                    name: r.get(1)?,
                    affiliation: r.get(2)?,
                    research_focus: r.get(3)?,
                    orcid: r.get(4)?,
                    openalex_id: r.get(5)?,
                    pubmed_query: r.get(6)?,
                })
            })
            .map_err(|e| e.to_string())?
            .filter_map(|r| r.ok())
            .collect();

        let mut t_stmt = conn
            .prepare(
                "SELECT id, name, keywords_json, description
                 FROM research_topics WHERE active = 1 ORDER BY created_at ASC",
            )
            .map_err(|e| e.to_string())?;
        let all_topics: Vec<TrackedTopicRef> = t_stmt
            .query_map([], |r| {
                let kw_raw: String = r.get(2)?;
                let keywords: Vec<String> = serde_json::from_str(&kw_raw).unwrap_or_default();
                Ok(TrackedTopicRef {
                    id: r.get(0)?,
                    name: r.get(1)?,
                    keywords,
                    description: r.get(3)?,
                })
            })
            .map_err(|e| e.to_string())?
            .filter_map(|r| r.ok())
            .collect();

        let topics = match topic_ids {
            Some(ref ids) if !ids.is_empty() => all_topics
                .into_iter()
                .filter(|t| ids.contains(&t.id))
                .collect(),
            _ => all_topics,
        };

        let patrol_id = Uuid::new_v4().to_string();
        let now = db::now_iso();
        conn.execute(
            "INSERT INTO patrol_runs (
               id, mode, status, scholars_checked, new_papers_count,
               summary_markdown, error_message, started_at, finished_at
             ) VALUES (?1, ?2, 'running', ?3, 0, '', NULL, ?4, NULL)",
            params![&patrol_id, patrol_mode, scholars.len() as i64, &now],
        )
        .map_err(|e| e.to_string())?;

        (
            settings,
            custom_api_key,
            creds,
            scholars,
            topics,
            patrol_id,
            effective_provider,
            effective_use_mcp,
        )
    };

    let effective_model = ai_provider::resolve_effective_model_for_provider(
        &settings,
        &effective_provider,
        model.as_deref(),
    );
    let run_id = Uuid::new_v4().to_string();
    let session_key = format!("patrol:{patrol_run_id}");
    let work_dir = state
        .db_path
        .parent()
        .map(PathBuf::from)
        .unwrap_or_else(|| state.cache_dir.clone());
    let cache_dir = state.cache_dir.clone();
    let active_runs = state.active_codex_runs.clone();

    let app_clone = app.clone();
    let run_id_clone = run_id.clone();
    let session_key_clone = session_key.clone();

    tokio::spawn(async move {
        execute_patrol_task(
            app_clone,
            active_runs,
            run_id_clone,
            session_key_clone,
            patrol_run_id,
            since_date,
            settings,
            custom_api_key,
            creds,
            scholars,
            topics,
            effective_provider,
            effective_model,
            effective_use_mcp,
            work_dir,
            cache_dir,
        )
        .await;
    });

    Ok(CodexRunHandle {
        run_id,
        session_key,
    })
}

#[allow(clippy::too_many_arguments)]
async fn execute_patrol_task(
    app: AppHandle,
    active_runs: Arc<AsyncMutex<HashMap<String, oneshot::Sender<()>>>>,
    run_id: String,
    session_key: String,
    patrol_run_id: String,
    since_date: String,
    settings: AppSettings,
    custom_api_key: Option<String>,
    creds: SearchApiCredentials,
    scholars: Vec<TrackedScholarRef>,
    topics: Vec<TrackedTopicRef>,
    effective_provider: String,
    effective_model: String,
    effective_use_mcp: bool,
    work_dir: PathBuf,
    cache_dir: PathBuf,
) {
    let started_total = std::time::Instant::now();

    // Register Stage-1 cancellation receiver so `codex_cancel` can abort Stage 1 cleanly
    let (stage1_cancel_tx, mut stage1_cancel_rx) = oneshot::channel::<()>();
    {
        let mut map = active_runs.lock().await;
        map.insert(run_id.clone(), stage1_cancel_tx);
    }

    emit_status(
        &app,
        &run_id,
        &session_key,
        format!(
            "Stage 1/2：正在通过原生开源学术引擎检索 {} 位关注学者与 {} 个研究主题（自 {} 起）...",
            scholars.len(),
            topics.len(),
            since_date
        ),
    );

    let scholar_name_to_id: HashMap<String, String> = scholars
        .iter()
        .map(|s| (s.name.trim().to_ascii_lowercase(), s.id.clone()))
        .collect();
    let topic_name_to_id: HashMap<String, String> = topics
        .iter()
        .map(|t| (t.name.trim().to_ascii_lowercase(), t.id.clone()))
        .collect();

    // Stage 1A + 1B: Parallel bounded native retrieval
    let sem = Arc::new(Semaphore::new(4));
    let mut stage1_handles = Vec::new();

    for scholar in &scholars {
        let permit_sem = sem.clone();
        let sc = scholar.clone();
        let since = since_date.clone();
        let c = creds.clone();
        let app_ev = app.clone();
        let rid = run_id.clone();
        let skey = session_key.clone();

        stage1_handles.push(tokio::spawn(async move {
            let _permit = permit_sem.acquire_owned().await.ok();
            emit_tool(
                &app_ev,
                &rid,
                &skey,
                "tool_start",
                "native_scholar_search",
                sc.name.clone(),
                format!("正在检索学者：{}", sc.name),
            );
            let mut found = Vec::new();

            if !sc.openalex_id.trim().is_empty() {
                if let Ok(works) =
                    openalex::fetch_author_works(&sc.openalex_id, &since, c.mailto.as_deref()).await
                {
                    for w in works {
                        found.push((
                            work_record_to_hit(w, "openalex"),
                            Some(sc.id.clone()),
                            Some(sc.name.clone()),
                            None,
                            None,
                        ));
                    }
                }
            }

            let should_pm = !sc.pubmed_query.trim().is_empty()
                || !sc.orcid.trim().is_empty()
                || sc.openalex_id.trim().is_empty()
                || !pubmed::contains_cjk(&sc.name);
            if should_pm {
                let pm_opts = PubMedOptions::new(c.ncbi_api_key.clone(), c.mailto.clone());
                let pmq = (!sc.pubmed_query.trim().is_empty()).then_some(sc.pubmed_query.as_str());
                let orcid = (!sc.orcid.trim().is_empty()).then_some(sc.orcid.as_str());
                let name = (!sc.name.trim().is_empty()).then_some(sc.name.as_str());
                let aff = (!sc.affiliation.trim().is_empty()).then_some(sc.affiliation.as_str());
                if let Ok(pm_works) =
                    pubmed::fetch_scholar_works(pmq, orcid, name, aff, &since, 10, &pm_opts).await
                {
                    for rec in pm_works {
                        let src = rec.source.clone();
                        found.push((
                            work_record_to_hit(rec.into_work_record(), &src),
                            Some(sc.id.clone()),
                            Some(sc.name.clone()),
                            None,
                            None,
                        ));
                    }
                }
            }

            emit_tool(
                &app_ev,
                &rid,
                &skey,
                "tool_end",
                "native_scholar_search",
                format!("{}（{} 篇）", sc.name, found.len()),
                format!("学者 {} 检索完成", sc.name),
            );
            found
        }));
    }

    // Topic searches
    let topic_queries: Vec<(Option<String>, String, String)> = if !topics.is_empty() {
        topics
            .iter()
            .filter_map(|t| {
                let q = if !t.keywords.is_empty() {
                    t.keywords.iter().take(4).cloned().collect::<Vec<_>>().join(" ")
                } else {
                    t.name.clone()
                };
                if q.trim().is_empty() {
                    None
                } else {
                    Some((Some(t.id.clone()), t.name.clone(), q))
                }
            })
            .collect()
    } else if !settings.research_topics_keywords.is_empty() {
        vec![(
            None,
            "关注关键词".to_string(),
            settings
                .research_topics_keywords
                .iter()
                .take(5)
                .cloned()
                .collect::<Vec<_>>()
                .join(" "),
        )]
    } else {
        Vec::new()
    };

    for (tid, tname, tquery) in topic_queries {
        let permit_sem = sem.clone();
        let since = since_date.clone();
        let c = creds.clone();
        let app_ev = app.clone();
        let rid = run_id.clone();
        let skey = session_key.clone();

        stage1_handles.push(tokio::spawn(async move {
            let _permit = permit_sem.acquire_owned().await.ok();
            emit_tool(
                &app_ev,
                &rid,
                &skey,
                "tool_start",
                "native_topic_search",
                tname.clone(),
                format!("正在多源检索主题：{tname}"),
            );
            let input = AcademicSearchInput {
                query: tquery,
                sources: Some(vec![
                    "pubmed".into(),
                    "europepmc".into(),
                    "openalex".into(),
                    "crossref".into(),
                    "arxiv".into(),
                    "biorxiv".into(),
                ]),
                domain: None,
                sort: Some("combined".into()),
                limit_per_source: Some(6),
                from_date: Some(since),
            };
            let resp = academic_search::search_academic_papers(input, &c).await;
            let count = resp.results.len();
            let out: Vec<_> = resp
                .results
                .into_iter()
                .map(|h| (h, None, None, tid.clone(), Some(tname.clone())))
                .collect();
            emit_tool(
                &app_ev,
                &rid,
                &skey,
                "tool_end",
                "native_topic_search",
                format!("{tname}（{count} 篇）"),
                format!("主题 {tname} 检索完成"),
            );
            out
        }));
    }

    // Collect Stage-1 results while honoring cancellation
    let mut raw_tagged = Vec::new();
    let mut cancelled_in_stage1 = false;
    for handle in stage1_handles {
        tokio::select! {
            _ = &mut stage1_cancel_rx => {
                cancelled_in_stage1 = true;
                break;
            }
            res = handle => {
                if let Ok(items) = res {
                    raw_tagged.extend(items);
                }
            }
        }
    }

    active_runs.lock().await.remove(&run_id);

    if cancelled_in_stage1 {
        mark_patrol_failed(&app, &patrol_run_id, "cancelled", "已取消当前巡检任务");
        codex_service::emit_codex_error(
            &app,
            &CodexRunError::Cancelled.to_error_payload(&run_id, &session_key),
        );
        return;
    }

    // Map provenance (scholar/topic) by DOI / normalized title before cross-source dedup
    let mut prov_by_key: HashMap<String, (Option<String>, Option<String>, Option<String>, Vec<String>)> =
        HashMap::new();
    let mut raw_hits = Vec::with_capacity(raw_tagged.len());
    for (hit, sid, sname, tid, tname) in raw_tagged {
        let key = if !hit.doi.trim().is_empty() {
            format!("doi:{}", openalex::strip_doi_prefix(&hit.doi).to_ascii_lowercase())
        } else {
            format!("title:{}", academic_search::normalize_title_key(&hit.title))
        };
        let entry = prov_by_key
            .entry(key)
            .or_insert_with(|| (None, None, None, Vec::new()));
        if entry.0.is_none() && sid.is_some() {
            entry.0 = sid;
            entry.1 = sname;
        }
        if entry.2.is_none() && tid.is_some() {
            entry.2 = tid;
        }
        if let Some(tn) = tname {
            if !entry.3.iter().any(|x| x.eq_ignore_ascii_case(&tn)) {
                entry.3.push(tn);
            }
        }
        raw_hits.push(hit);
    }

    let deduped_hits = academic_search::deduplicate_paper_hits(raw_hits);
    let combined_query: String = topics
        .iter()
        .flat_map(|t| t.keywords.iter().cloned())
        .chain(settings.research_topics_keywords.iter().cloned())
        .take(8)
        .collect::<Vec<_>>()
        .join(" ");
    let mut ranked_hits =
        academic_search::rank_paper_hits(deduped_hits, &combined_query, Some("combined"));
    ranked_hits.truncate(28);

    // Stage 1C: Lightweight parallel OA PDF enrichment for top hits lacking `pdf_url`
    let missing_pdf_indices: Vec<usize> = ranked_hits
        .iter()
        .enumerate()
        .filter(|(_, h)| h.pdf_url.is_empty() && (!h.doi.is_empty() || !h.pmid.is_empty()))
        .take(8)
        .map(|(i, _)| i)
        .collect();

    if !missing_pdf_indices.is_empty() {
        emit_status(
            &app,
            &run_id,
            &session_key,
            format!(
                "Stage 1/2：正在为 {} 篇候选论文补充免费 OA PDF 链接...",
                missing_pdf_indices.len()
            ),
        );
        let mut oa_handles = Vec::new();
        for idx in missing_pdf_indices {
            let h = ranked_hits[idx].clone();
            let mailto = creds.mailto.clone();
            oa_handles.push(tokio::spawn(async move {
                let req = ResolveOaPdfInput {
                    doi: (!h.doi.is_empty()).then_some(h.doi),
                    pmid: (!h.pmid.is_empty()).then_some(h.pmid),
                    pmcid: (!h.pmcid.is_empty()).then_some(h.pmcid),
                    arxiv_id: (!h.arxiv_id.is_empty()).then_some(h.arxiv_id),
                    title: Some(h.title),
                };
                let res = oa_pdf::resolve_oa_pdf(&req, mailto.as_deref()).await;
                (idx, res.best_url)
            }));
        }
        for oh in oa_handles {
            if let Ok((idx, Some(best_pdf))) = oh.await {
                if ranked_hits[idx].pdf_url.is_empty() {
                    ranked_hits[idx].pdf_url = best_pdf;
                }
            }
        }
    }

    let candidates: Vec<PatrolCandidate> = ranked_hits
        .into_iter()
        .map(|hit| {
            let doi_k = if !hit.doi.trim().is_empty() {
                Some(format!(
                    "doi:{}",
                    openalex::strip_doi_prefix(&hit.doi).to_ascii_lowercase()
                ))
            } else {
                None
            };
            let title_k = format!("title:{}", academic_search::normalize_title_key(&hit.title));
            let prov = doi_k
                .as_deref()
                .and_then(|k| prov_by_key.get(k))
                .or_else(|| prov_by_key.get(&title_k));
            let (scholar_id, scholar_name, topic_id, matched_topics) = match prov {
                Some((sid, sname, tid, tnames)) => {
                    (sid.clone(), sname.clone(), tid.clone(), tnames.clone())
                }
                None => (None, None, None, Vec::new()),
            };
            PatrolCandidate {
                hit,
                scholar_id,
                scholar_name,
                topic_id,
                matched_topics,
            }
        })
        .collect();

    if candidates.is_empty() {
        let msg = format!(
            "### 原生学术巡检完成\n\n在自 **{since_date}** 至今的窗口内，公开学术数据源（OpenAlex / PubMed / Europe PMC / CrossRef / arXiv / bioRxiv）未检索到新文献。\n\n建议：\n- 在「学者管理」或「研究主题」中添加关注学者/英文关键词；\n- 或适当扩大巡检时间窗口（如 180 天）。"
        );
        let now = db::now_iso();
        {
            let app_state = app.state::<AppState>();
            if let Ok(conn) = app_state.lock_db() {
                let _ = conn.execute(
                    "UPDATE patrol_runs
                     SET status = 'completed', new_papers_count = 0,
                         summary_markdown = ?1, finished_at = ?2
                     WHERE id = ?3",
                    params![&msg, &now, &patrol_run_id],
                );
            };
        }
        codex_service::emit_codex_done(
            &app,
            &CodexDonePayload {
                run_id,
                session_key,
                thread_id: None,
                final_text: msg,
                usage: None,
                duration_ms: started_total.elapsed().as_millis() as u64,
                exit_code: 0,
            },
        );
        return;
    }

    // Stage 2: Unified AI Synthesis (grounded on Stage 1; optionally enhanced with local Codex MCP)
    emit_status(
        &app,
        &run_id,
        &session_key,
        format!(
            "Stage 2/2：Stage 1 已核验 {} 篇去重文献，正在调用 {} ({}){} 进行深度排序与 WHY/HOW/WHAT 综述...",
            candidates.len(),
            if effective_provider == "custom_api" {
                "自定义 API"
            } else if effective_provider == "antigravity_cli" {
                "Antigravity CLI (Gemini)"
            } else {
                "Codex CLI"
            },
            effective_model,
            if effective_use_mcp {
                " + Local MCP"
            } else {
                ""
            }
        ),
    );

    let mut prompt = build_rag_synthesis_prompt(
        &since_date,
        &scholars,
        &topics,
        &settings.research_topics_keywords,
        &candidates,
    );
    if effective_use_mcp {
        prompt.push_str(
            "\n\n[Optional Local MCP Enabled] You may additionally invoke configured local Codex MCP tools (e.g. academic search / Zotero / Scopus) if helpful to cross-verify details or enrich your markdown briefing, while still outputting strictly valid JSON matching the schema and grounding candidateIndex entries on the Stage 1 list.",
        );
    }

    let ai_result = if effective_provider == "custom_api" {
        let req = CustomApiChatRequest {
            run_id: run_id.clone(),
            session_key: session_key.clone(),
            base_url: settings.custom_api_base_url.clone(),
            api_key: custom_api_key,
            model: effective_model.clone(),
            messages: vec![
                ChatMessage {
                    role: "system".to_string(),
                    content: "You are a rigorous academic frontier synthesis engine. Output strictly valid JSON matching the requested schema without markdown fences.".to_string(),
                },
                ChatMessage {
                    role: "user".to_string(),
                    content: format!("{prompt}\n\nJSON Schema:\n{PATROL_RAG_SCHEMA_JSON}"),
                },
            ],
            temperature: Some(0.2),
            json_mode: true,
            timeout_secs: 300,
        };
        custom_api::execute_custom_api_streaming(&app, active_runs, req).await
    } else {
        let schema_path = cache_dir.join(format!("patrol_rag_schema_{run_id}.json"));
        if let Err(e) = fs::write(&schema_path, PATROL_RAG_SCHEMA_JSON) {
            mark_patrol_failed(&app, &patrol_run_id, "failed", &e.to_string());
            codex_service::emit_codex_error(
                &app,
                &CodexRunError::SpawnFailed(e.to_string()).to_error_payload(&run_id, &session_key),
            );
            return;
        }
        let req = CodexExecRequest {
            run_id: run_id.clone(),
            session_key: session_key.clone(),
            prompt,
            binary_path: settings.codex_path.clone(),
            work_dir,
            model: effective_model.clone(),
            reasoning_effort: settings.codex_effort.clone(),
            use_mcp: effective_use_mcp,
            enable_search: false,
            ephemeral: true,
            resume_thread_id: None,
            output_schema_path: Some(schema_path.clone()),
            timeout_secs: 360,
        };
        let res = ai_provider::execute_ai_streaming(
            &app,
            active_runs,
            &settings,
            Some(&effective_provider),
            req,
        )
        .await;
        let _ = fs::remove_file(&schema_path);
        res
    };

    match ai_result {
        Ok(outcome) => {
            let cleaned = strip_json_code_fences(&outcome.final_text);
            let now = db::now_iso();

            match serde_json::from_str::<PatrolAiOutput>(cleaned) {
                Ok(parsed) => {
                    let reconciled = reconcile_patrol_papers(
                        &candidates,
                        &parsed.papers,
                        &scholar_name_to_id,
                        &topic_name_to_id,
                    );
                    let inserted_count = {
                        let app_state = app.state::<AppState>();
                        let count = if let Ok(conn) = app_state.lock_db() {
                            let c = persist_reconciled_papers(&conn, &reconciled, &now);
                            let _ = conn.execute(
                                "UPDATE patrol_runs
                                 SET status = 'completed', new_papers_count = ?1,
                                     summary_markdown = ?2, finished_at = ?3
                                 WHERE id = ?4",
                                params![c, &parsed.summary_markdown, &now, &patrol_run_id],
                            );
                            c
                        } else {
                            0
                        };
                        count
                    };
                    let _ = inserted_count;
                    codex_service::emit_codex_done(
                        &app,
                        &CodexDonePayload {
                            run_id,
                            session_key,
                            thread_id: outcome.thread_id,
                            final_text: parsed.summary_markdown,
                            usage: outcome.usage,
                            duration_ms: started_total.elapsed().as_millis() as u64,
                            exit_code: outcome.exit_code,
                        },
                    );
                }
                Err(parse_err) => {
                    // Fallback: still persist verified Stage-1 candidates with real abstracts & OA PDFs
                    let fallback_papers: Vec<ReconciledPatrolPaper> = candidates
                        .iter()
                        .take(12)
                        .map(|c| ReconciledPatrolPaper {
                            hit: c.hit.clone(),
                            scholar_id: c.scholar_id.clone(),
                            topic_id: c.topic_id.clone(),
                            ai_summary: String::new(),
                            key_takeaway: String::new(),
                            relevance_score: ((c.hit.relevance_score.unwrap_or(0.6) * 100.0) as i64)
                                .clamp(20, 95),
                            matched_topics: c.matched_topics.clone(),
                        })
                        .collect();

                    {
                        let app_state = app.state::<AppState>();
                        if let Ok(conn) = app_state.lock_db() {
                            let count = persist_reconciled_papers(&conn, &fallback_papers, &now);
                            let _ = conn.execute(
                                "UPDATE patrol_runs
                                 SET status = 'completed', new_papers_count = ?1,
                                     summary_markdown = ?2, error_message = ?3, finished_at = ?4
                                 WHERE id = ?5",
                                params![
                                    count,
                                    &outcome.final_text,
                                    format!("JSON 解析回退为 Stage-1 核验入库 + 原始综述: {parse_err}"),
                                    &now,
                                    &patrol_run_id
                                ],
                            );
                        };
                    }

                    codex_service::emit_codex_done(
                        &app,
                        &CodexDonePayload {
                            run_id,
                            session_key,
                            thread_id: outcome.thread_id,
                            final_text: outcome.final_text,
                            usage: outcome.usage,
                            duration_ms: started_total.elapsed().as_millis() as u64,
                            exit_code: outcome.exit_code,
                        },
                    );
                }
            }
        }
        Err(err) => {
            let status_str = if matches!(err, CodexRunError::Cancelled) {
                "cancelled"
            } else {
                "failed"
            };
            let payload_err = err.to_error_payload(&run_id, &session_key);
            mark_patrol_failed(&app, &patrol_run_id, status_str, &payload_err.message);
            codex_service::emit_codex_error(&app, &payload_err);
        }
    }
}

fn mark_patrol_failed(app: &AppHandle, patrol_run_id: &str, status: &str, msg: &str) {
    let app_state = app.state::<AppState>();
    if let Ok(conn) = app_state.lock_db() {
        let _ = conn.execute(
            "UPDATE patrol_runs
             SET status = ?1, error_message = ?2, finished_at = ?3
             WHERE id = ?4",
            params![status, msg, db::now_iso(), patrol_run_id],
        );
    };
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_reconcile_patrol_papers_preserves_ground_truth_and_drops_hallucinations() {
        let cand = PatrolCandidate {
            hit: AcademicPaperHit {
                external_id: "doi:10.1038/s41586-025-00042-1".into(),
                title: "Unified Sparse Foundation Models for Long-Horizon Science".into(),
                authors: vec!["Alice Chen".into(), "Wei Zhang".into()],
                venue: "Nature".into(),
                year: Some(2025),
                published_date: "2025-07-01".into(),
                doi: "10.1038/s41586-025-00042-1".into(),
                pmid: "40111222".into(),
                pmcid: "PMC999888".into(),
                arxiv_id: String::new(),
                url: "https://doi.org/10.1038/s41586-025-00042-1".into(),
                pdf_url: "https://europepmc.org/articles/PMC999888?pdf=render".into(),
                abstract_text: "REAL GROUND TRUTH ENGLISH ABSTRACT.".into(),
                citation_count: Some(18),
                source: "europepmc".into(),
                is_retracted: false,
                is_preprint: false,
                relevance_score: Some(0.92),
            },
            scholar_id: Some("sch-1".into()),
            scholar_name: Some("Alice Chen".into()),
            topic_id: Some("top-1".into()),
            matched_topics: vec!["Foundation Models".into()],
        };

        let ai_items = vec![
            PatrolAiPaperItem {
                candidate_index: Some(1),
                scholar_name: "Alice Chen".into(),
                title: "Unified Sparse Foundation Models for Long-Horizon Science".into(),
                doi: "10.1038/s41586-025-00042-1".into(),
                abstract_summary: "本文提出统一稀疏基础模型。".into(),
                key_takeaway: "适合迁移到长文档推理任务。".into(),
                why_insight: "解决二次注意力瓶颈".into(),
                how_insight: "引入分层动态路由".into(),
                what_insight: "长序列精度提升 12%".into(),
                relevance_score: 94,
                matched_topics: vec!["Sparse Attention".into()],
            },
            // Hallucinated paper NOT in Stage-1 candidates -> MUST be dropped!
            PatrolAiPaperItem {
                candidate_index: Some(99),
                scholar_name: "Fake Author".into(),
                title: "Completely Fabricated Paper Title".into(),
                doi: "10.9999/fake.0001".into(),
                abstract_summary: "编造摘要".into(),
                key_takeaway: "编造结论".into(),
                why_insight: String::new(),
                how_insight: String::new(),
                what_insight: String::new(),
                relevance_score: 99,
                matched_topics: Vec::new(),
            },
        ];

        let out = reconcile_patrol_papers(&[cand], &ai_items, &HashMap::new(), &HashMap::new());
        assert_eq!(out.len(), 1, "Hallucinated paper must be dropped");
        assert_eq!(out[0].hit.abstract_text, "REAL GROUND TRUTH ENGLISH ABSTRACT.");
        assert_eq!(
            out[0].hit.pdf_url,
            "https://europepmc.org/articles/PMC999888?pdf=render"
        );
        assert_eq!(out[0].ai_summary, "本文提出统一稀疏基础模型。");
        assert!(out[0].key_takeaway.contains("WHY: 解决二次注意力瓶颈"));
        assert!(out[0].key_takeaway.contains("HOW: 引入分层动态路由"));
        assert!(out[0].key_takeaway.contains("WHAT: 长序列精度提升 12%"));
        assert_eq!(out[0].matched_topics.len(), 2);
    }
}
