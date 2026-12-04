use std::path::PathBuf;

use rusqlite::{params, OptionalExtension};
use tauri::{AppHandle, Manager, State};
use uuid::Uuid;

use crate::academic_search::{self, SearchApiCredentials};
use crate::agy_service::{self, AgyStatus};
use crate::ai_provider;
use crate::citation_export;
use crate::codex_service::{self, CodexExecRequest, CodexRunError};
use crate::custom_api::{self, ChatMessage, CustomApiChatRequest};
use crate::db;
use crate::oa_pdf;
use crate::patrol_engine;
use crate::state::AppState;
use crate::zotero_models::{
    AcademicSearchInput, AcademicSearchResponse, AiModelsResponse, AiProviderStatus,
    CitationExportInput, CitationExportResponse, CodexDonePayload, CodexLoginHandle,
    CodexQuickPromptInput, CodexRunHandle, CodexStatus, CodexStreamEvent, CodexUsage,
    ConvertedArticleId, CustomApiTestInput, CustomApiTestResponse, DownloadOaPdfInput,
    MeshTermEntry, OaPdfDownloadResult, OaPdfResolveResult, PaperChatInput, PaperLookupResult,
    ResolveOaPdfInput, TranslateAbstractInput, TranslateAbstractResponse, ZoteroItemDetail,
    ZoteroMessage, ZoteroSessionDetail,
};
use crate::zotero_service;

fn resolve_work_dir(state: &AppState) -> PathBuf {
    state
        .db_path
        .parent()
        .map(|p| p.to_path_buf())
        .unwrap_or_else(|| state.cache_dir.clone())
}

fn strip_html_tags_compact(html: &str, max_chars: usize) -> String {
    let mut out = String::new();
    let mut in_tag = false;
    for ch in html.chars() {
        match ch {
            '<' => in_tag = true,
            '>' => {
                in_tag = false;
                out.push(' ');
            }
            _ if !in_tag => out.push(ch),
            _ => {}
        }
        if out.chars().count() >= max_chars {
            break;
        }
    }
    out.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn build_paper_system_context(detail: &ZoteroItemDetail, fulltext: Option<&str>) -> String {
    let mut p = String::with_capacity(4096);
    p.push_str("你是 Orion Studio 内置的科研文献深度精读助手（学术合作者）。请使用专业、客观、凝练的简体中文回答，尽量引用论文中的具体章节、实验方法、数据或页码，严禁编造论文中未出现的数据。\n\n");
    p.push_str("=== 论文元数据 ===\n");
    p.push_str(&format!("标题: {}\n", detail.summary.title));
    if !detail.summary.authors.is_empty() {
        p.push_str(&format!("作者: {}\n", detail.summary.authors.join(", ")));
    }
    if !detail.summary.venue.is_empty() || !detail.summary.year.is_empty() {
        p.push_str(&format!(
            "期刊/年份: {} ({})\n",
            detail.summary.venue, detail.summary.year
        ));
    }
    if !detail.summary.doi.is_empty() {
        p.push_str(&format!("DOI: {}\n", detail.summary.doi));
    }
    if !detail.summary.abstract_note.trim().is_empty() {
        p.push_str(&format!("摘要: {}\n", detail.summary.abstract_note.trim()));
    }

    if !detail.annotations.is_empty() || !detail.notes.is_empty() {
        p.push_str("\n=== 已有 Zotero 高亮批注与笔记 ===\n");
        let mut budget = 3000usize;
        for ann in &detail.annotations {
            if budget == 0 {
                break;
            }
            let snippet = format!(
                "- [P.{}] {}{}\n",
                ann.page_label,
                ann.text.as_deref().unwrap_or(""),
                ann.comment
                    .as_deref()
                    .filter(|c| !c.trim().is_empty())
                    .map(|c| format!(" | 批注: {c}"))
                    .unwrap_or_default()
            );
            let taken: String = snippet.chars().take(budget).collect();
            budget = budget.saturating_sub(taken.chars().count());
            p.push_str(&taken);
        }
        for note in &detail.notes {
            if budget == 0 {
                break;
            }
            let plain = strip_html_tags_compact(&note.note_html, budget.min(600));
            if !plain.is_empty() {
                let line = format!("- [笔记: {}] {}\n", note.title, plain);
                let taken: String = line.chars().take(budget).collect();
                budget = budget.saturating_sub(taken.chars().count());
                p.push_str(&taken);
            }
        }
    }

    if let Some(ft) = fulltext {
        p.push_str("\n=== PDF 全文缓存节选 ===\n");
        p.push_str(ft);
        p.push('\n');
    }

    p
}

fn build_turn1_paper_prompt(
    detail: &ZoteroItemDetail,
    fulltext: Option<&str>,
    recent_history: &[(String, String)],
    user_message: &str,
    quoted_text: Option<&str>,
    quoted_page: Option<i64>,
    has_quoted_image: bool,
) -> String {
    let mut p = build_paper_system_context(detail, fulltext);
    if !recent_history.is_empty() {
        p.push_str("\n=== 近期对话上下文 ===\n");
        for (role, content) in recent_history {
            let label = if role == "user" { "用户" } else { "助手" };
            let trimmed: String = content.chars().take(1200).collect();
            p.push_str(&format!("[{label}]: {trimmed}\n"));
        }
    }
    p.push_str("\n=== 当前提问 ===\n");
    p.push_str(&build_followup_paper_prompt(
        user_message,
        quoted_text,
        quoted_page,
        has_quoted_image,
    ));
    p
}

fn build_followup_paper_prompt(
    user_message: &str,
    quoted_text: Option<&str>,
    quoted_page: Option<i64>,
    has_quoted_image: bool,
) -> String {
    let mut p = String::new();
    if has_quoted_image {
        if let Some(pg) = quoted_page {
            p.push_str(&format!(
                "[附图：PDF 第 {pg} 页鼠标框选区域图像（已通过图片附件提供，请仔细查看附图并结合论文上下文回答）]\n"
            ));
        } else {
            p.push_str("[附图：PDF 鼠标框选区域图像（已通过图片附件提供，请仔细查看附图并结合论文上下文回答）]\n");
        }
    }
    if let Some(qt) = quoted_text.filter(|s| !s.trim().is_empty()) {
        if has_quoted_image {
            p.push_str(&format!("[框选区域提取文字参考]:\n\"{}\"\n\n", qt.trim()));
        } else if let Some(pg) = quoted_page {
            p.push_str(&format!("[引用 PDF 第 {pg} 页原文]:\n\"{}\"\n\n", qt.trim()));
        } else {
            p.push_str(&format!("[引用原文]:\n\"{}\"\n\n", qt.trim()));
        }
    } else if has_quoted_image {
        p.push('\n');
    }
    p.push_str(user_message.trim());
    p
}

/// Builds a multi-turn OpenAI `messages` array preserving paper metadata, PDF fulltext,
/// Zotero highlights/notes, and full prior `zotero_messages` conversation history.
fn build_paper_chat_messages(
    detail: Option<&ZoteroItemDetail>,
    fulltext: Option<&str>,
    prior_messages: &[(String, String)],
    user_message: &str,
    quoted_text: Option<&str>,
    quoted_page: Option<i64>,
    has_quoted_image: bool,
) -> Vec<ChatMessage> {
    let mut msgs = Vec::with_capacity(prior_messages.len() + 2);
    let system_text = match detail {
        Some(d) => build_paper_system_context(d, fulltext),
        None => "你是 Orion Studio 内置的科研文献深度精读助手。请使用专业、客观、凝练的简体中文回答，严禁编造论文数据。".to_string(),
    };
    msgs.push(ChatMessage {
        role: "system".to_string(),
        content: system_text,
    });

    for (role, content) in prior_messages {
        let norm_role = match role.as_str() {
            "assistant" => "assistant",
            "user" => "user",
            _ => continue,
        };
        if !content.trim().is_empty() {
            msgs.push(ChatMessage {
                role: norm_role.to_string(),
                content: content.clone(),
            });
        }
    }

    msgs.push(ChatMessage {
        role: "user".to_string(),
        content: build_followup_paper_prompt(
            user_message,
            quoted_text,
            quoted_page,
            has_quoted_image,
        ),
    });
    msgs
}

/// Builds a focused academic prompt for translating a paper abstract into Simplified Chinese.
pub fn build_abstract_translation_prompt(title: Option<&str>, abstract_text: &str) -> String {
    let mut prompt = String::with_capacity(abstract_text.len() + 512);
    prompt.push_str(
        "你是一位专业的跨学科科研学术论文翻译专家。请将下方论文摘要准确、流畅地翻译为规范的简体中文。\n\
         严格要求：\n\
         1. 仅输出中文摘要译文本身，不要添加任何开场白、说明、标题、注释、Markdown 代码块（```）或“中文翻译如下”等前缀。\n\
         2. 专业术语、方法学与统计缩写（如 scRNA-seq、CRISPR、Transformer、MRI、AUC、p 值、95% CI 等）可按中文学术论文习惯自然保留英文缩写或中英并注，不得编造或遗漏任何数据与统计结论。\n\
         3. 若原文包含结构化段落（如 Background/Methods/Results/Conclusion），请保留对应结构并译为规范中文（如“背景：”“方法：”“结果：”“结论：”）。\n\n",
    );
    if let Some(t) = title.map(str::trim).filter(|s| !s.is_empty()) {
        prompt.push_str("【论文标题（仅供参考上下文，无需翻译输出）】\n");
        prompt.push_str(t);
        prompt.push_str("\n\n");
    }
    prompt.push_str("【待翻译原文摘要】\n");
    prompt.push_str(abstract_text.trim());
    prompt
}

/// Cleans stray markdown fences, preambles, wrapping quotes, and excess blank lines
/// from an AI-translated Chinese abstract.
pub fn clean_translated_abstract(raw: &str) -> String {
    let normalized = raw
        .trim_start_matches('\u{feff}')
        .replace("\r\n", "\n")
        .replace('\r', "\n");
    let mut text = normalized.trim().to_string();

    if text.starts_with("```") && text.ends_with("```") && text.len() >= 6 {
        let without_end = &text[..text.len() - 3];
        if let Some(first_nl) = without_end.find('\n') {
            text = without_end[first_nl + 1..].trim().to_string();
        } else {
            text = without_end.trim_start_matches('`').trim().to_string();
        }
    }

    const PREAMBLE_PREFIXES: &[&str] = &[
        "以下是摘要的中文翻译：",
        "以下是摘要的中文翻译:",
        "以下是中文翻译：",
        "以下是中文翻译:",
        "摘要中文翻译：",
        "摘要中文翻译:",
        "中文摘要翻译：",
        "中文摘要翻译:",
        "中文翻译：",
        "中文翻译:",
        "中文译文：",
        "中文译文:",
        "摘要译文：",
        "摘要译文:",
        "翻译结果：",
        "翻译结果:",
        "翻译如下：",
        "翻译如下:",
        "中文摘要：",
        "中文摘要:",
        "译文：",
        "译文:",
        "### 中文摘要",
        "## 中文摘要",
        "**中文摘要**：",
        "**中文摘要**:",
        "**中文翻译**：",
        "**中文翻译**:",
    ];
    loop {
        let mut stripped = false;
        for prefix in PREAMBLE_PREFIXES {
            if let Some(rest) = text.strip_prefix(prefix) {
                text = rest
                    .trim_start_matches([' ', '\t', '\n', '：', ':'])
                    .trim()
                    .to_string();
                stripped = true;
                break;
            }
        }
        if !stripped {
            let lower = text.to_ascii_lowercase();
            let en_prefixes = ["chinese translation:", "translation:"];
            for ep in en_prefixes {
                if lower.starts_with(ep) {
                    text = text[ep.len()..].trim().to_string();
                    stripped = true;
                    break;
                }
            }
        }
        if !stripped {
            break;
        }
    }

    if text.starts_with('"') && text.ends_with('"') && text.len() >= 2 {
        let inner = &text[1..text.len() - 1];
        if !inner.contains('"') {
            text = inner.trim().to_string();
        }
    } else if text.starts_with('“') && text.ends_with('”') {
        let inner = &text['“'.len_utf8()..text.len() - '”'.len_utf8()];
        if !inner.contains('”') {
            text = inner.trim().to_string();
        }
    }

    let mut collapsed = String::with_capacity(text.len());
    let mut consecutive_newlines = 0usize;
    for ch in text.chars() {
        if ch == '\n' {
            consecutive_newlines += 1;
            if consecutive_newlines <= 2 {
                collapsed.push(ch);
            }
        } else {
            consecutive_newlines = 0;
            collapsed.push(ch);
        }
    }

    collapsed.trim().to_string()
}

// ============================================================
// Auth, AI Provider Status, Model Discovery & Custom API Test
// ============================================================

#[tauri::command]
pub async fn codex_get_status(state: State<'_, AppState>) -> Result<CodexStatus, String> {
    codex_service::get_codex_status(&state)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn codex_login_start(
    app: AppHandle,
    state: State<'_, AppState>,
    mode: Option<String>,
) -> Result<CodexLoginHandle, String> {
    codex_service::start_codex_login(&app, &state, mode)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn codex_login_cancel(state: State<'_, AppState>) -> Result<(), String> {
    codex_service::cancel_codex_login(&state).await;
    Ok(())
}

#[tauri::command]
pub async fn codex_login_with_api_key(
    state: State<'_, AppState>,
    api_key: String,
) -> Result<CodexStatus, String> {
    codex_service::login_codex_with_api_key(&state, &api_key)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn codex_logout(state: State<'_, AppState>) -> Result<CodexStatus, String> {
    codex_service::logout_codex(&state)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn agy_get_status(
    state: State<'_, AppState>,
    force_refresh: Option<bool>,
) -> Result<AgyStatus, String> {
    agy_service::get_agy_status(&state, force_refresh.unwrap_or(false))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn agy_refresh_models(state: State<'_, AppState>) -> Result<AiModelsResponse, String> {
    let (status, models) = agy_service::get_agy_status_with_models(&state, true)
        .await
        .map_err(|e| e.to_string())?;
    let settings = {
        let conn = state.lock_db().map_err(|e| e.to_string())?;
        db::load_app_settings(&conn).map_err(|e| e.to_string())?
    };
    let mut resp = agy_service::build_agy_model_list(
        if status.authenticated { &models } else { &[] },
        &settings.agy_model,
        &settings.agy_saved_models,
    );
    if !status.authenticated {
        resp.error = Some(status.auth_summary);
    }
    Ok(resp)
}

#[tauri::command]
pub fn agy_launch_login(
    state: State<'_, AppState>,
    binary_path: Option<String>,
) -> Result<String, String> {
    let path = match binary_path.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(custom) => custom.to_string(),
        None => {
            let conn = state.lock_db().map_err(|e| e.to_string())?;
            db::load_app_settings(&conn)
                .map(|s| s.agy_path)
                .unwrap_or_default()
        }
    };
    agy_service::launch_agy_login(Some(&path)).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn ai_get_status(state: State<'_, AppState>) -> Result<AiProviderStatus, String> {
    Box::pin(async move {
        ai_provider::get_unified_ai_status(&state)
            .await
            .map_err(|e| e.to_string())
    })
    .await
}

#[tauri::command]
pub async fn ai_list_models(
    state: State<'_, AppState>,
    provider: Option<String>,
    base_url: Option<String>,
    api_key: Option<String>,
) -> Result<AiModelsResponse, String> {
    Box::pin(async move {
        ai_provider::list_models_for_provider(
            &state,
            provider.as_deref(),
            base_url.as_deref(),
            api_key.as_deref(),
        )
        .await
        .map_err(|e| e.to_string())
    })
    .await
}

#[tauri::command]
pub fn codex_list_models(state: State<'_, AppState>) -> Result<AiModelsResponse, String> {
    ai_provider::list_codex_models(&state).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn ai_test_custom_api(
    state: State<'_, AppState>,
    payload: Option<CustomApiTestInput>,
) -> Result<CustomApiTestResponse, String> {
    Box::pin(async move {
        let draft = payload.unwrap_or_default();
        let (settings, saved_key) = {
            let conn = state.lock_db().map_err(|e| e.to_string())?;
            let st = db::load_app_settings(&conn).map_err(|e| e.to_string())?;
            let key = db::get_secret_setting(&conn, "custom_api_key").map_err(|e| e.to_string())?;
            (st, key)
        };

        let base_url = draft
            .base_url
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(settings.custom_api_base_url.as_str())
            .to_string();
        let effective_key = draft
            .api_key
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .or(saved_key);
        let model = draft
            .model
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .or_else(|| {
                let m = settings.custom_api_model.trim();
                (!m.is_empty()).then(|| m.to_string())
            });

        Ok(custom_api::test_custom_api_connection(
            &base_url,
            effective_key.as_deref(),
            model.as_deref(),
            &settings.custom_api_saved_models,
        )
        .await)
    })
    .await
}

// ============================================================
// Native Login-Free Academic Search, MeSH, IDs, OA PDF & Citations
// ============================================================

#[tauri::command]
pub async fn academic_search_papers(
    state: State<'_, AppState>,
    payload: AcademicSearchInput,
) -> Result<AcademicSearchResponse, String> {
    Box::pin(async move {
        let creds = SearchApiCredentials::load(&state).map_err(|e| e.to_string())?;
        Ok(academic_search::search_academic_papers(payload, &creds).await)
    })
    .await
}

#[tauri::command]
pub async fn academic_lookup_mesh(
    state: State<'_, AppState>,
    term: String,
    limit: Option<u32>,
) -> Result<Vec<MeshTermEntry>, String> {
    Box::pin(async move {
        let creds = SearchApiCredentials::load(&state).map_err(|e| e.to_string())?;
        academic_search::lookup_mesh_terms(&term, limit, &creds)
            .await
            .map_err(|e| e.to_string())
    })
    .await
}

#[tauri::command]
pub async fn academic_get_paper_by_id(
    state: State<'_, AppState>,
    identifier: String,
    expected_title: Option<String>,
) -> Result<PaperLookupResult, String> {
    Box::pin(async move {
        let creds = SearchApiCredentials::load(&state).map_err(|e| e.to_string())?;
        academic_search::get_paper_by_id(&identifier, expected_title.as_deref(), &creds)
            .await
            .map_err(|e| e.to_string())
    })
    .await
}

#[tauri::command]
pub async fn academic_convert_ids(
    state: State<'_, AppState>,
    ids: Vec<String>,
) -> Result<Vec<ConvertedArticleId>, String> {
    Box::pin(async move {
        let creds = SearchApiCredentials::load(&state).map_err(|e| e.to_string())?;
        academic_search::convert_article_ids(ids, &creds)
            .await
            .map_err(|e| e.to_string())
    })
    .await
}

#[tauri::command]
pub async fn academic_resolve_oa_pdf(
    state: State<'_, AppState>,
    payload: ResolveOaPdfInput,
) -> Result<OaPdfResolveResult, String> {
    Box::pin(async move {
        let mailto = {
            let conn = state.lock_db().map_err(|e| e.to_string())?;
            db::get_setting(&conn, "openalex_email")
                .map_err(|e| e.to_string())?
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
        };
        Ok(oa_pdf::resolve_oa_pdf(&payload, mailto.as_deref()).await)
    })
    .await
}

#[tauri::command]
pub async fn academic_download_oa_pdf(
    state: State<'_, AppState>,
    payload: DownloadOaPdfInput,
) -> Result<OaPdfDownloadResult, String> {
    Box::pin(async move {
        let mailto = {
            let conn = state.lock_db().map_err(|e| e.to_string())?;
            db::get_setting(&conn, "openalex_email")
                .map_err(|e| e.to_string())?
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
        };
        let default_dir = state.cache_dir.join("oa_pdfs");
        oa_pdf::download_oa_pdf(&payload, &default_dir, mailto.as_deref())
            .await
            .map_err(|e| e.to_string())
    })
    .await
}

#[tauri::command]
pub async fn academic_export_citation(
    state: State<'_, AppState>,
    payload: CitationExportInput,
) -> Result<CitationExportResponse, String> {
    Box::pin(async move {
        let mailto = {
            let conn = state.lock_db().map_err(|e| e.to_string())?;
            db::get_setting(&conn, "openalex_email")
                .map_err(|e| e.to_string())?
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
        };
        citation_export::export_citation(&payload, mailto.as_deref())
            .await
            .map_err(|e| e.to_string())
    })
    .await
}

// ============================================================
// AI Workflows (All 5 Routed Through Active Provider Mode!)
// ============================================================

#[tauri::command]
pub fn codex_get_paper_session(
    state: State<'_, AppState>,
    zotero_item_key: String,
) -> Result<ZoteroSessionDetail, String> {
    let conn = state.lock_db().map_err(|e| e.to_string())?;
    let settings = db::load_app_settings(&conn).map_err(|e| e.to_string())?;

    let session_row: Option<(String, Option<String>, String, String, i64)> = conn
        .query_row(
            "SELECT id, codex_thread_id, model, reasoning_effort, use_mcp
             FROM zotero_sessions WHERE zotero_item_key = ?1",
            params![&zotero_item_key],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
        )
        .optional()
        .map_err(|e| e.to_string())?;

    let Some((session_id, codex_thread_id, model, reasoning_effort, use_mcp)) = session_row else {
        return Ok(ZoteroSessionDetail {
            session_id: None,
            zotero_item_key,
            codex_thread_id: None,
            model: ai_provider::resolve_effective_model(&settings, None),
            reasoning_effort: settings.codex_effort,
            use_mcp: settings.codex_use_mcp,
            messages: Vec::new(),
        });
    };

    let mut stmt = conn
        .prepare(
            "SELECT id, session_id, role, content, quoted_text, quoted_page, quoted_image_path, usage_json, created_at
             FROM zotero_messages
             WHERE session_id = ?1
             ORDER BY created_at ASC",
        )
        .map_err(|e| e.to_string())?;

    let rows = stmt
        .query_map(params![&session_id], |r| {
            let usage_raw: Option<String> = r.get(7)?;
            let usage: Option<CodexUsage> = usage_raw
                .as_deref()
                .and_then(|s| serde_json::from_str(s).ok());
            Ok(ZoteroMessage {
                id: r.get(0)?,
                session_id: r.get(1)?,
                role: r.get(2)?,
                content: r.get(3)?,
                quoted_text: r.get(4)?,
                quoted_page: r.get(5)?,
                quoted_image_path: r.get(6)?,
                usage,
                created_at: r.get(8)?,
            })
        })
        .map_err(|e| e.to_string())?;

    let mut messages = Vec::new();
    for r in rows {
        messages.push(r.map_err(|e| e.to_string())?);
    }

    let effective_session_model =
        ai_provider::resolve_effective_model(&settings, Some(model.as_str()));

    Ok(ZoteroSessionDetail {
        session_id: Some(session_id),
        zotero_item_key,
        codex_thread_id,
        model: effective_session_model,
        reasoning_effort,
        use_mcp: use_mcp != 0,
        messages,
    })
}

#[tauri::command]
pub fn codex_reset_paper_session(
    state: State<'_, AppState>,
    zotero_item_key: String,
) -> Result<(), String> {
    let conn = state.lock_db().map_err(|e| e.to_string())?;
    let existing_session_id: Option<String> = conn
        .query_row(
            "SELECT id FROM zotero_sessions WHERE zotero_item_key = ?1",
            params![&zotero_item_key],
            |r| r.get(0),
        )
        .ok();
    let existing_message_ids: Vec<String> = if let Some(ref sid) = existing_session_id {
        conn.prepare("SELECT id FROM zotero_messages WHERE session_id = ?1")
            .and_then(|mut stmt| {
                let rows = stmt.query_map(params![sid], |r| r.get::<_, String>(0))?;
                Ok(rows.filter_map(|r| r.ok()).collect())
            })
            .unwrap_or_default()
    } else {
        Vec::new()
    };

    let deleted = conn
        .execute(
            "DELETE FROM zotero_sessions WHERE zotero_item_key = ?1",
            params![&zotero_item_key],
        )
        .map_err(|e| e.to_string())?;
    if deleted > 0 {
        if let Some(ref sid) = existing_session_id {
            db::record_sync_tombstone(&conn, "zotero_sessions", sid);
        }
        for mid in existing_message_ids {
            db::record_sync_tombstone(&conn, "zotero_messages", &mid);
        }
    }
    Ok(())
}

/// Workflow 2: Zotero PDF Deep Reading Chat (Codex CLI stateful thread OR Custom API multi-turn messages)
#[tauri::command]
pub async fn codex_send_paper_message(
    app: AppHandle,
    state: State<'_, AppState>,
    payload: PaperChatInput,
) -> Result<CodexRunHandle, String> {
    Box::pin(codex_send_paper_message_inner(app, state.inner(), payload)).await
}

async fn codex_send_paper_message_inner(
    app: AppHandle,
    state: &AppState,
    payload: PaperChatInput,
) -> Result<CodexRunHandle, String> {
    let raw_image = payload
        .quoted_image_base64
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let effective_message = if payload.message.trim().is_empty() {
        if raw_image.is_some() {
            "请结合论文上下文解读这张框选区域的内容。".to_string()
        } else {
            return Err("提问内容不能为空".to_string());
        }
    } else {
        payload.message.trim().to_string()
    };

    // Persist cropped PDF region image to disk if attached, and build vision data URL for Custom API
    let (saved_image_path, image_paths, image_data_urls): (
        Option<String>,
        Vec<PathBuf>,
        Vec<String>,
    ) = match raw_image {
        Some(img_b64) => {
            let clips_dir = zotero_service::resolve_media_clips_dir(&state);
            let (path, mime) = zotero_service::save_clip_image_to_dir(
                &clips_dir,
                img_b64,
                Some("chat"),
            )
            .map_err(|e| e.to_string())?;
            let data_url = if img_b64.starts_with("data:image/") {
                img_b64.to_string()
            } else {
                let compact: String = img_b64.chars().filter(|c| !c.is_whitespace()).collect();
                format!("data:{mime};base64,{compact}")
            };
            let path_str = path.to_string_lossy().into_owned();
            (Some(path_str), vec![path], vec![data_url])
        }
        None => (None, Vec::new(), Vec::new()),
    };
    let has_quoted_image = !image_paths.is_empty();

    let (settings, custom_api_key) = {
        let conn = state.lock_db().map_err(|e| e.to_string())?;
        let st = db::load_app_settings(&conn).map_err(|e| e.to_string())?;
        let key = db::get_secret_setting(&conn, "custom_api_key").map_err(|e| e.to_string())?;
        (st, key)
    };

    let effective_provider =
        ai_provider::resolve_effective_provider(&settings, payload.provider.as_deref());
    let model = ai_provider::resolve_effective_model_for_provider(
        &settings,
        &effective_provider,
        payload.model.as_deref(),
    );
    let effort = payload
        .reasoning_effort
        .clone()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| settings.codex_effort.clone());
    let use_mcp = payload.use_mcp.unwrap_or(settings.codex_use_mcp);
    let enable_search = payload.enable_web_search.unwrap_or(false);
    let binary_path = settings.codex_path.clone();
    let work_dir = resolve_work_dir(&state);

    let paper_detail = zotero_service::get_item_detail(&state, &payload.zotero_item_key)
        .await
        .ok();
    let paper_title = paper_detail
        .as_ref()
        .map(|d| d.summary.title.clone())
        .unwrap_or_default();
    let effective_att_key = payload.attachment_key.clone().or_else(|| {
        paper_detail
            .as_ref()
            .and_then(|d| d.summary.primary_pdf_key.clone())
    });

    // Upsert zotero_sessions & persist user message immediately
    let (session_id, existing_thread_id, prior_messages): (
        String,
        Option<String>,
        Vec<(String, String)>,
    ) = {
        let conn = state.lock_db().map_err(|e| e.to_string())?;
        let now = db::now_iso();

        let existing: Option<(String, Option<String>)> = conn
            .query_row(
                "SELECT id, codex_thread_id FROM zotero_sessions WHERE zotero_item_key = ?1",
                params![&payload.zotero_item_key],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .map_err(|e| e.to_string())?;

        let (sid, tid) = match existing {
            Some((sid, tid)) => {
                conn.execute(
                    "UPDATE zotero_sessions
                     SET paper_title = CASE WHEN ?1 != '' THEN ?1 ELSE paper_title END,
                         attachment_key = COALESCE(?2, attachment_key),
                         model = ?3, reasoning_effort = ?4, use_mcp = ?5, updated_at = ?6
                     WHERE id = ?7",
                    params![
                        &paper_title,
                        effective_att_key.as_deref(),
                        &model,
                        &effort,
                        if use_mcp { 1 } else { 0 },
                        &now,
                        &sid
                    ],
                )
                .map_err(|e| e.to_string())?;
                (sid, tid)
            }
            None => {
                let sid = Uuid::new_v4().to_string();
                conn.execute(
                    "INSERT INTO zotero_sessions (
                       id, zotero_item_key, paper_title, attachment_key, codex_thread_id,
                       model, reasoning_effort, use_mcp, created_at, updated_at
                     ) VALUES (?1, ?2, ?3, ?4, NULL, ?5, ?6, ?7, ?8, ?8)",
                    params![
                        &sid,
                        &payload.zotero_item_key,
                        &paper_title,
                        effective_att_key.as_deref(),
                        &model,
                        &effort,
                        if use_mcp { 1 } else { 0 },
                        &now
                    ],
                )
                .map_err(|e| e.to_string())?;
                (sid, None)
            }
        };

        // Load up to 20 recent messages for multi-turn Custom API context & Turn-1 Codex recovery
        let mut hist = Vec::new();
        {
            let mut stmt = conn
                .prepare(
                    "SELECT role, content FROM zotero_messages
                     WHERE session_id = ?1 ORDER BY created_at DESC LIMIT 20",
                )
                .map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map(params![&sid], |r| {
                    Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
                })
                .map_err(|e| e.to_string())?;
            for r in rows {
                hist.push(r.map_err(|e| e.to_string())?);
            }
            hist.reverse();
        }

        let msg_id = Uuid::new_v4().to_string();
        conn.execute(
            "INSERT INTO zotero_messages (
               id, session_id, role, content, quoted_text, quoted_page, quoted_image_path, usage_json, created_at
             ) VALUES (?1, ?2, 'user', ?3, ?4, ?5, ?6, NULL, ?7)",
            params![
                &msg_id,
                &sid,
                &effective_message,
                payload.quoted_text.as_deref(),
                payload.quoted_page,
                saved_image_path.as_deref(),
                &now
            ],
        )
        .map_err(|e| e.to_string())?;

        (sid, tid, hist)
    };

    let fulltext = match effective_att_key.as_deref() {
        Some(att_key) => {
            zotero_service::load_paper_fulltext_for_codex(&state, att_key, 24_000).await
        }
        None => None,
    };

    let run_id = Uuid::new_v4().to_string();
    let session_key = format!("zotero:{}", payload.zotero_item_key);
    let active_runs = state.active_codex_runs.clone();

    let run_id_clone = run_id.clone();
    let session_key_clone = session_key.clone();
    let app_clone = app.clone();
    let custom_base_url = settings.custom_api_base_url.clone();

    tokio::spawn(async move {
        let result = if effective_provider == "custom_api" {
            let messages = build_paper_chat_messages(
                paper_detail.as_ref(),
                fulltext.as_deref(),
                &prior_messages,
                &effective_message,
                payload.quoted_text.as_deref(),
                payload.quoted_page,
                has_quoted_image,
            );
            let req = CustomApiChatRequest {
                run_id: run_id_clone.clone(),
                session_key: session_key_clone.clone(),
                base_url: custom_base_url,
                api_key: custom_api_key,
                model,
                messages,
                temperature: None,
                json_mode: false,
                timeout_secs: 300,
            };
            custom_api::execute_custom_api_streaming_with_images(
                &app_clone,
                active_runs,
                req,
                image_data_urls,
            )
            .await
        } else {
            let recent_for_codex: Vec<(String, String)> = prior_messages
                .iter()
                .rev()
                .take(6)
                .cloned()
                .collect::<Vec<_>>()
                .into_iter()
                .rev()
                .collect();

            let initial_prompt = if existing_thread_id.is_some() {
                build_followup_paper_prompt(
                    &effective_message,
                    payload.quoted_text.as_deref(),
                    payload.quoted_page,
                    has_quoted_image,
                )
            } else if let Some(ref detail) = paper_detail {
                build_turn1_paper_prompt(
                    detail,
                    fulltext.as_deref(),
                    &recent_for_codex,
                    &effective_message,
                    payload.quoted_text.as_deref(),
                    payload.quoted_page,
                    has_quoted_image,
                )
            } else {
                build_followup_paper_prompt(
                    &effective_message,
                    payload.quoted_text.as_deref(),
                    payload.quoted_page,
                    has_quoted_image,
                )
            };

            let req = CodexExecRequest {
                run_id: run_id_clone.clone(),
                session_key: session_key_clone.clone(),
                prompt: initial_prompt,
                binary_path: binary_path.clone(),
                work_dir: work_dir.clone(),
                model: model.clone(),
                reasoning_effort: effort.clone(),
                use_mcp,
                enable_search,
                ephemeral: false,
                resume_thread_id: existing_thread_id.clone(),
                output_schema_path: None,
                timeout_secs: 300,
            };

            let mut res = ai_provider::execute_ai_streaming_with_images(
                &app_clone,
                active_runs.clone(),
                &settings,
                Some(&effective_provider),
                req,
                image_paths.clone(),
            )
            .await;

            let should_retry_turn1 = existing_thread_id.is_some()
                && matches!(
                    &res,
                    Err(err) if !matches!(err, CodexRunError::Cancelled | CodexRunError::Timeout(_))
                );
            if should_retry_turn1 {
                {
                    let app_state = app_clone.state::<AppState>();
                    if let Ok(conn) = app_state.lock_db() {
                        let _ = conn.execute(
                            "UPDATE zotero_sessions SET codex_thread_id = NULL WHERE id = ?1",
                            params![&session_id],
                        );
                    };
                }
                codex_service::emit_codex_event(
                    &app_clone,
                    &CodexStreamEvent {
                        run_id: run_id_clone.clone(),
                        session_key: session_key_clone.clone(),
                        kind: "status".to_string(),
                        thread_id: None,
                        text: None,
                        tool_name: None,
                        status: Some("旧会话已过期，正在重建论文上下文并重试...".to_string()),
                        usage: None,
                        raw_type: "orion.resume_fallback".to_string(),
                    },
                );

                let rebuilt_prompt = if let Some(ref detail) = paper_detail {
                    build_turn1_paper_prompt(
                        detail,
                        fulltext.as_deref(),
                        &recent_for_codex,
                        &effective_message,
                        payload.quoted_text.as_deref(),
                        payload.quoted_page,
                        has_quoted_image,
                    )
                } else {
                    build_followup_paper_prompt(
                        &effective_message,
                        payload.quoted_text.as_deref(),
                        payload.quoted_page,
                        has_quoted_image,
                    )
                };

                let retry_req = CodexExecRequest {
                    run_id: run_id_clone.clone(),
                    session_key: session_key_clone.clone(),
                    prompt: rebuilt_prompt,
                    binary_path,
                    work_dir,
                    model,
                    reasoning_effort: effort,
                    use_mcp,
                    enable_search,
                    ephemeral: false,
                    resume_thread_id: None,
                    output_schema_path: None,
                    timeout_secs: 300,
                };
                res = ai_provider::execute_ai_streaming_with_images(
                    &app_clone,
                    active_runs,
                    &settings,
                    Some(&effective_provider),
                    retry_req,
                    image_paths,
                )
                .await;
            }
            res
        };

        match result {
            Ok(outcome) => {
                {
                    let app_state = app_clone.state::<AppState>();
                    if let Ok(conn) = app_state.lock_db() {
                        let now = db::now_iso();
                        if let Some(ref tid) = outcome.thread_id {
                            let _ = conn.execute(
                                "UPDATE zotero_sessions SET codex_thread_id = ?1, updated_at = ?2 WHERE id = ?3",
                                params![tid, &now, &session_id],
                            );
                        } else {
                            let _ = conn.execute(
                                "UPDATE zotero_sessions SET updated_at = ?1 WHERE id = ?2",
                                params![&now, &session_id],
                            );
                        }
                        let usage_json = outcome
                            .usage
                            .as_ref()
                            .and_then(|u| serde_json::to_string(u).ok());
                        let _ = conn.execute(
                            "INSERT INTO zotero_messages (
                               id, session_id, role, content, quoted_text, quoted_page, usage_json, created_at
                             ) VALUES (?1, ?2, 'assistant', ?3, NULL, NULL, ?4, ?5)",
                            params![
                                Uuid::new_v4().to_string(),
                                &session_id,
                                &outcome.final_text,
                                usage_json.as_deref(),
                                &now
                            ],
                        );
                    };
                }

                codex_service::emit_codex_done(
                    &app_clone,
                    &CodexDonePayload {
                        run_id: run_id_clone,
                        session_key: session_key_clone,
                        thread_id: outcome.thread_id,
                        final_text: outcome.final_text,
                        usage: outcome.usage,
                        duration_ms: outcome.duration_ms,
                        exit_code: outcome.exit_code,
                    },
                );
            }
            Err(err) => {
                codex_service::emit_codex_error(
                    &app_clone,
                    &err.to_error_payload(&run_id_clone, &session_key_clone),
                );
            }
        }
    });

    Ok(CodexRunHandle {
        run_id,
        session_key,
    })
}

#[tauri::command]
pub async fn codex_cancel(state: State<'_, AppState>, run_id: String) -> Result<(), String> {
    let mut map = state.active_codex_runs.lock().await;
    if let Some(tx) = map.remove(&run_id) {
        let _ = tx.send(());
    }
    Ok(())
}

/// Workflow 4: 2-Stage Native RAG Scholar & Topic Patrol (optional local Codex MCP enhancement)
#[tauri::command]
pub async fn scholar_run_codex_patrol(
    app: AppHandle,
    state: State<'_, AppState>,
    days_back: Option<u32>,
    use_mcp: Option<bool>,
    topic_ids: Option<Vec<String>>,
    model: Option<String>,
    provider: Option<String>,
) -> Result<CodexRunHandle, String> {
    Box::pin(async move {
        patrol_engine::run_native_rag_patrol(
            app, &state, days_back, use_mcp, topic_ids, model, provider,
        )
        .await
    })
    .await
}

/// Workflow 5: Idea Vault AI Structured Organization (Codex CLI OR Custom API)
#[tauri::command]
pub async fn idea_ai_organize(
    app: AppHandle,
    state: State<'_, AppState>,
    idea_id: String,
    instruction: Option<String>,
    model: Option<String>,
    provider: Option<String>,
) -> Result<CodexRunHandle, String> {
    Box::pin(idea_ai_organize_inner(
        app,
        state.inner(),
        idea_id,
        instruction,
        model,
        provider,
    ))
    .await
}

async fn idea_ai_organize_inner(
    app: AppHandle,
    state: &AppState,
    idea_id: String,
    instruction: Option<String>,
    model: Option<String>,
    provider: Option<String>,
) -> Result<CodexRunHandle, String> {
    let (
        settings,
        custom_api_key,
        title,
        content,
        research_line,
        tags_raw,
        linked_zotero_key,
        linked_lab_id,
        linked_lab_info,
    ) = {
        let conn = state.lock_db().map_err(|e| e.to_string())?;
        let settings = db::load_app_settings(&conn).map_err(|e| e.to_string())?;
        let custom_api_key = db::get_secret_setting(&conn, "custom_api_key").map_err(|e| e.to_string())?;

        let row: (String, String, String, String, Option<String>, Option<String>) = conn
            .query_row(
                "SELECT title, content, research_line, tags_json, linked_zotero_key, linked_lab_id
                 FROM ideas WHERE id = ?1",
                params![&idea_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)),
            )
            .map_err(|e| format!("未找到 Idea (id={idea_id}): {e}"))?;

        let lab_info: Option<(String, String)> = match row.5.as_deref() {
            Some(lid) if !lid.trim().is_empty() => conn
                .query_row(
                    "SELECT title, summary FROM lab_sops WHERE id = ?1",
                    params![lid],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()
                .ok()
                .flatten(),
            _ => None,
        };

        (
            settings,
            custom_api_key,
            row.0,
            row.1,
            row.2,
            row.3,
            row.4,
            row.5,
            lab_info,
        )
    };

    let linked_paper_info = match linked_zotero_key.as_deref() {
        Some(zkey) if !zkey.trim().is_empty() => zotero_service::get_item_detail(&state, zkey)
            .await
            .ok()
            .map(|d| (d.summary.title, d.summary.abstract_note)),
        _ => None,
    };

    let mut prompt = String::with_capacity(2048);
    prompt.push_str("你是资深科研课题顾问与实验设计专家。请将下方科研灵感碎片整理为结构严谨、可直接指导课题推进的 Markdown 研究笔记，包含以下清晰章节：\n");
    prompt.push_str("1. `## 核心科学假设`（一句话明确可证伪假设与关键机制）\n");
    prompt.push_str("2. `## 创新点与差异化`\n");
    prompt.push_str("3. `## 验证实验设计`（含对照组、关键指标、湿/干实验路径与优先级）\n");
    prompt.push_str("4. `## 相关文献切入点`\n");
    prompt.push_str("5. `## 潜在风险与备选方案`\n\n");
    prompt.push_str(&format!("### 灵感标题\n{}\n\n", title));
    if !research_line.trim().is_empty() {
        prompt.push_str(&format!("### 所属研究线\n{}\n\n", research_line));
    }
    if tags_raw != "[]" {
        prompt.push_str(&format!("### 标签\n{}\n\n", tags_raw));
    }
    prompt.push_str(&format!("### 原始灵感记录\n{}\n\n", content));

    if let Some((ptitle, pabs)) = linked_paper_info {
        prompt.push_str(&format!(
            "### 关联 Zotero 文献\n- 标题: {ptitle}\n- 摘要: {pabs}\n\n"
        ));
    }
    if let Some((ltitle, lsum)) = linked_lab_info {
        prompt.push_str(&format!(
            "### 关联实验 SOP ({})\n- 标题: {ltitle}\n- 简介: {lsum}\n\n",
            linked_lab_id.as_deref().unwrap_or("")
        ));
    }
    if let Some(extra) = instruction.filter(|s| !s.trim().is_empty()) {
        prompt.push_str(&format!("### 用户附加整理要求\n{}\n", extra.trim()));
    }

    let run_id = Uuid::new_v4().to_string();
    let session_key = format!("idea:{idea_id}");
    let effective_provider =
        ai_provider::resolve_effective_provider(&settings, provider.as_deref());
    let effective_model = ai_provider::resolve_effective_model_for_provider(
        &settings,
        &effective_provider,
        model.as_deref(),
    );
    let work_dir = resolve_work_dir(&state);
    let active_runs = state.active_codex_runs.clone();
    let app_clone = app.clone();
    let run_id_clone = run_id.clone();
    let session_key_clone = session_key.clone();

    tokio::spawn(async move {
        let res = if effective_provider == "custom_api" {
            let req = CustomApiChatRequest {
                run_id: run_id_clone.clone(),
                session_key: session_key_clone.clone(),
                base_url: settings.custom_api_base_url,
                api_key: custom_api_key,
                model: effective_model,
                messages: vec![ChatMessage {
                    role: "user".to_string(),
                    content: prompt,
                }],
                temperature: None,
                json_mode: false,
                timeout_secs: 300,
            };
            custom_api::execute_custom_api_streaming(&app_clone, active_runs, req).await
        } else {
            let req = CodexExecRequest {
                run_id: run_id_clone.clone(),
                session_key: session_key_clone.clone(),
                prompt,
                binary_path: settings.codex_path.clone(),
                work_dir,
                model: effective_model,
                reasoning_effort: settings.codex_effort.clone(),
                use_mcp: false,
                enable_search: false,
                ephemeral: true,
                resume_thread_id: None,
                output_schema_path: None,
                timeout_secs: 300,
            };
            ai_provider::execute_ai_streaming(
                &app_clone,
                active_runs,
                &settings,
                Some(&effective_provider),
                req,
            )
            .await
        };

        match res {
            Ok(outcome) => {
                {
                    let app_state = app_clone.state::<AppState>();
                    if let Ok(conn) = app_state.lock_db() {
                        let _ = conn.execute(
                            "UPDATE ideas
                             SET organized_markdown = ?1, status = 'organized', updated_at = ?2
                             WHERE id = ?3",
                            params![&outcome.final_text, db::now_iso(), &idea_id],
                        );
                    };
                }
                codex_service::emit_codex_done(
                    &app_clone,
                    &CodexDonePayload {
                        run_id: run_id_clone,
                        session_key: session_key_clone,
                        thread_id: outcome.thread_id,
                        final_text: outcome.final_text,
                        usage: outcome.usage,
                        duration_ms: outcome.duration_ms,
                        exit_code: outcome.exit_code,
                    },
                );
            }
            Err(err) => {
                codex_service::emit_codex_error(
                    &app_clone,
                    &err.to_error_payload(&run_id_clone, &session_key_clone),
                );
            }
        }
    });

    Ok(CodexRunHandle {
        run_id,
        session_key,
    })
}

/// Workflow 3: Quick Ephemeral AI Prompt (Codex CLI OR Custom API)
#[tauri::command]
pub async fn codex_quick_prompt(
    app: AppHandle,
    state: State<'_, AppState>,
    payload: CodexQuickPromptInput,
) -> Result<CodexRunHandle, String> {
    Box::pin(codex_quick_prompt_inner(app, state.inner(), payload)).await
}

async fn codex_quick_prompt_inner(
    app: AppHandle,
    state: &AppState,
    payload: CodexQuickPromptInput,
) -> Result<CodexRunHandle, String> {
    if payload.prompt.trim().is_empty() {
        return Err("Prompt 不能为空".to_string());
    }

    let (settings, custom_api_key) = {
        let conn = state.lock_db().map_err(|e| e.to_string())?;
        let st = db::load_app_settings(&conn).map_err(|e| e.to_string())?;
        let key = db::get_secret_setting(&conn, "custom_api_key").map_err(|e| e.to_string())?;
        (st, key)
    };

    let run_id = Uuid::new_v4().to_string();
    let session_key = if payload.session_key.trim().is_empty() {
        format!("quick:{run_id}")
    } else {
        payload.session_key.clone()
    };
    let effective_provider =
        ai_provider::resolve_effective_provider(&settings, payload.provider.as_deref());
    let effective_model = ai_provider::resolve_effective_model_for_provider(
        &settings,
        &effective_provider,
        payload.model.as_deref(),
    );
    let effort = payload
        .reasoning_effort
        .clone()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| settings.codex_effort.clone());
    let use_mcp = payload.use_mcp.unwrap_or(false);
    let work_dir = resolve_work_dir(&state);
    let active_runs = state.active_codex_runs.clone();

    let app_clone = app.clone();
    let run_id_clone = run_id.clone();
    let session_key_clone = session_key.clone();

    tokio::spawn(async move {
        let res = if effective_provider == "custom_api" {
            let req = CustomApiChatRequest {
                run_id: run_id_clone.clone(),
                session_key: session_key_clone.clone(),
                base_url: settings.custom_api_base_url,
                api_key: custom_api_key,
                model: effective_model,
                messages: vec![ChatMessage {
                    role: "user".to_string(),
                    content: payload.prompt,
                }],
                temperature: None,
                json_mode: false,
                timeout_secs: 300,
            };
            custom_api::execute_custom_api_streaming(&app_clone, active_runs, req).await
        } else {
            let req = CodexExecRequest {
                run_id: run_id_clone.clone(),
                session_key: session_key_clone.clone(),
                prompt: payload.prompt,
                binary_path: settings.codex_path.clone(),
                work_dir,
                model: effective_model,
                reasoning_effort: effort,
                use_mcp,
                enable_search: false,
                ephemeral: true,
                resume_thread_id: None,
                output_schema_path: None,
                timeout_secs: 300,
            };
            ai_provider::execute_ai_streaming(
                &app_clone,
                active_runs,
                &settings,
                Some(&effective_provider),
                req,
            )
            .await
        };

        match res {
            Ok(outcome) => {
                codex_service::emit_codex_done(
                    &app_clone,
                    &CodexDonePayload {
                        run_id: run_id_clone,
                        session_key: session_key_clone,
                        thread_id: outcome.thread_id,
                        final_text: outcome.final_text,
                        usage: outcome.usage,
                        duration_ms: outcome.duration_ms,
                        exit_code: outcome.exit_code,
                    },
                );
            }
            Err(err) => {
                codex_service::emit_codex_error(
                    &app_clone,
                    &err.to_error_payload(&run_id_clone, &session_key_clone),
                );
            }
        }
    });

    Ok(CodexRunHandle {
        run_id,
        session_key,
    })
}

/// Workflow 1: Academic Abstract Chinese Translation (Codex CLI OR Custom API)
#[tauri::command]
pub async fn scholar_translate_abstract(
    app: AppHandle,
    state: State<'_, AppState>,
    payload: TranslateAbstractInput,
) -> Result<TranslateAbstractResponse, String> {
    Box::pin(scholar_translate_abstract_inner(app, state.inner(), payload)).await
}

pub(crate) async fn scholar_translate_abstract_inner(
    app: AppHandle,
    state: &AppState,
    payload: TranslateAbstractInput,
) -> Result<TranslateAbstractResponse, String> {
    let abstract_text = payload.abstract_text.trim();
    if abstract_text.is_empty() {
        return Err("摘要内容为空，无法翻译".to_string());
    }

    let (settings, custom_api_key) = {
        let conn = state.lock_db().map_err(|e| e.to_string())?;
        let st = db::load_app_settings(&conn).map_err(|e| e.to_string())?;
        let key = db::get_secret_setting(&conn, "custom_api_key").map_err(|e| e.to_string())?;
        (st, key)
    };

    let effective_provider =
        ai_provider::resolve_effective_provider(&settings, payload.provider.as_deref());
    let effective_model = ai_provider::resolve_effective_model_for_provider(
        &settings,
        &effective_provider,
        payload.model.as_deref(),
    );
    let prompt = build_abstract_translation_prompt(payload.title.as_deref(), abstract_text);

    let run_id = Uuid::new_v4().to_string();
    let paper_id_clean = payload
        .paper_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);
    let session_key = match paper_id_clean.as_deref() {
        Some(pid) => format!("translate:{pid}"),
        None => format!("translate:{run_id}"),
    };

    let outcome = if effective_provider == "custom_api" {
        let req = CustomApiChatRequest {
            run_id: run_id.clone(),
            session_key: session_key.clone(),
            base_url: settings.custom_api_base_url,
            api_key: custom_api_key,
            model: effective_model.clone(),
            messages: vec![
                ChatMessage {
                    role: "system".to_string(),
                    content: "你是严谨的科研论文摘要中文翻译专家，仅输出简体中文译文本身。".to_string(),
                },
                ChatMessage {
                    role: "user".to_string(),
                    content: prompt,
                },
            ],
            temperature: Some(0.1),
            json_mode: false,
            timeout_secs: 90,
        };
        custom_api::execute_custom_api_streaming(&app, state.active_codex_runs.clone(), req)
            .await
            .map_err(|err| err.to_error_payload(&run_id, &session_key).message)?
    } else {
        let req = CodexExecRequest {
            run_id: run_id.clone(),
            session_key: session_key.clone(),
            prompt,
            binary_path: settings.codex_path.clone(),
            work_dir: resolve_work_dir(&state),
            model: effective_model.clone(),
            reasoning_effort: "low".to_string(),
            use_mcp: false,
            enable_search: false,
            ephemeral: true,
            resume_thread_id: None,
            output_schema_path: None,
            timeout_secs: 90,
        };
        ai_provider::execute_ai_once(
            &app,
            state.active_codex_runs.clone(),
            &settings,
            Some(&effective_provider),
            req,
        )
        .await
        .map_err(|err| err.to_error_payload(&run_id, &session_key).message)?
    };

    let abstract_zh = clean_translated_abstract(&outcome.final_text);
    if abstract_zh.is_empty() {
        return Err("AI 未返回有效的中文译文，请重试".to_string());
    }

    if let Some(pid) = paper_id_clean {
        let conn = state.lock_db().map_err(|e| e.to_string())?;
        crate::core_commands::scholars::scholar_save_abstract_zh_inner(&conn, &pid, &abstract_zh)
            .map_err(|e| e.to_string())?;
    }

    Ok(TranslateAbstractResponse {
        abstract_zh,
        model: effective_model,
        duration_ms: outcome.duration_ms,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_build_abstract_translation_prompt_with_and_without_title() {
        let with_title = build_abstract_translation_prompt(
            Some("  Sparse Attention for Long-Context Scientific Papers  "),
            "  Hierarchical routing reduces attention complexity to linear time.  ",
        );
        assert!(with_title.contains("仅输出中文摘要译文本身"));
        assert!(with_title.contains("【论文标题（仅供参考上下文，无需翻译输出）】"));
        assert!(with_title.contains("Sparse Attention for Long-Context Scientific Papers"));
        assert!(with_title.contains("Hierarchical routing reduces attention complexity"));

        let without_title =
            build_abstract_translation_prompt(Some("   "), "Background: Transformer scaling.");
        assert!(!without_title.contains("【论文标题"));
        assert!(without_title.contains("Background: Transformer scaling."));
    }

    #[test]
    fn test_clean_translated_abstract_strips_fences_preambles_and_preserves_structure() {
        let fenced = "\u{feff}```markdown\r\n中文翻译：\r\n背景：长上下文建模面临显存瓶颈。\r\n\r\n\r\n结论：稀疏路由显著提升推理吞吐（p < 0.001）。\r\n```\n";
        let cleaned = clean_translated_abstract(fenced);
        assert_eq!(
            cleaned,
            "背景：长上下文建模面临显存瓶颈。\n\n结论：稀疏路由显著提升推理吞吐（p < 0.001）。"
        );

        let quoted = "“本研究利用多模态基础模型解析了跨尺度特征。”";
        assert_eq!(
            clean_translated_abstract(quoted),
            "本研究利用多模态基础模型解析了跨尺度特征。"
        );

        let en_prefix = "Chinese Translation:\n动态路由机制显著降低了计算延迟。";
        assert_eq!(
            clean_translated_abstract(en_prefix),
            "动态路由机制显著降低了计算延迟。"
        );

        let structured = "背景：本研究探讨高效注意力机制。\n方法：采用分层稀疏路由。";
        assert_eq!(clean_translated_abstract(structured), structured);
    }

    #[test]
    fn test_build_paper_chat_messages_preserves_multiturn_history() {
        let history = vec![
            ("user".to_string(), "这篇文章的核心假设是什么？".to_string()),
            ("assistant".to_string(), "核心假设是分层稀疏路由可兼顾精度与速度。".to_string()),
        ];
        let msgs = build_paper_chat_messages(
            None,
            None,
            &history,
            "消融实验结果如何？",
            Some("Table 3 shows a 2.4x speedup."),
            Some(7),
            false,
        );
        assert_eq!(msgs.len(), 4);
        assert_eq!(msgs[0].role, "system");
        assert_eq!(msgs[1].role, "user");
        assert_eq!(msgs[2].role, "assistant");
        assert_eq!(msgs[3].role, "user");
        assert!(msgs[3].content.contains("第 7 页原文"));
        assert!(msgs[3].content.contains("消融实验结果如何？"));

        let img_msgs = build_paper_chat_messages(
            None,
            None,
            &history,
            "解释图2",
            None,
            Some(4),
            true,
        );
        assert!(img_msgs[3].content.contains("PDF 第 4 页鼠标框选区域图像"));
        assert!(img_msgs[3].content.contains("解释图2"));
    }

    #[test]
    fn test_heavy_codex_command_future_sizes_are_small() {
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

        fn size_of_7<A, B, C, D, E, G, H, Fut, F>(_: F) -> usize
        where
            F: FnOnce(A, B, C, D, E, G, H) -> Fut,
            Fut: std::future::Future,
        {
            std::mem::size_of::<Fut>()
        }

        let translate_sz = size_of_3(
            |a: AppHandle, s: State<'static, AppState>, p: TranslateAbstractInput| {
                scholar_translate_abstract(a, s, p)
            },
        );
        let patrol_sz = size_of_7(
            |a: AppHandle,
             s: State<'static, AppState>,
             d: Option<u32>,
             m: Option<bool>,
             t: Option<Vec<String>>,
             mo: Option<String>,
             pr: Option<String>| scholar_run_codex_patrol(a, s, d, m, t, mo, pr),
        );
        let chat_sz = size_of_3(
            |a: AppHandle, s: State<'static, AppState>, p: PaperChatInput| {
                codex_send_paper_message(a, s, p)
            },
        );
        let search_sz = size_of_2(
            |s: State<'static, AppState>, p: AcademicSearchInput| academic_search_papers(s, p),
        );

        assert!(
            translate_sz <= 2048,
            "scholar_translate_abstract future size {translate_sz} bytes exceeds 2048"
        );
        assert!(
            patrol_sz <= 2048,
            "scholar_run_codex_patrol future size {patrol_sz} bytes exceeds 2048"
        );
        assert!(
            chat_sz <= 2048,
            "codex_send_paper_message future size {chat_sz} bytes exceeds 2048"
        );
        assert!(
            search_sz <= 2048,
            "academic_search_papers future size {search_sz} bytes exceeds 2048"
        );
    }
}
