use std::fs;
use std::path::{Component, Path, PathBuf};

use anyhow::{anyhow, Context, Result};
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, State};
use tauri_plugin_shell::ShellExt;

use crate::db;
use crate::omicwork_core;
use crate::omicwork_http::{
    self, read_mcp_http_config, SETTING_MCP_HTTP_ENABLED, SETTING_MCP_HTTP_PORT,
};
use crate::omicwork_migration;
use crate::omicwork_models::{
    ClearScannedOutcome, DecisionNode, FilePreviewResult, HarnessConfigStatus, NoteItem,
    OmicWorkDeleteFilesPreview, OmicWorkDeleteSessionResult, OmicWorkProject,
    OmicWorkSessionDetail, SaveNoteInput, ScanWorkspaceOutcome, SubmitDecisionInput,
    TablePreviewResult,
};
use crate::omicwork_scanner;
use crate::state::AppState;

const BLOCKED_DIRECT_OPEN_EXTENSIONS: &[&str] = &[
    "exe", "bat", "cmd", "ps1", "vbs", "vbe", "js", "jse", "wsf", "wsh", "msi", "msp", "com",
    "scr", "pif", "reg", "dll", "cpl", "hta", "app", "command",
];

// ============================================================
// Command Response DTOs (camelCase JSON)
// ============================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OmicWorkDecisionMutationResult {
    pub session: OmicWorkSessionDetail,
    pub decision: DecisionNode,
    pub newly_stale_results: Vec<String>,
    pub newly_stale_assets: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OmicWorkSaveNoteResult {
    pub session: OmicWorkSessionDetail,
    pub note: Option<NoteItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OmicWorkDeletePendingFeedbackResult {
    pub session: OmicWorkSessionDetail,
    pub deleted_feedback_id: String,
    pub restored_decision_id: Option<String>,
    pub restored_decision_status: Option<String>,
    pub cleared_stale_results: Vec<String>,
    pub cleared_stale_assets: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OmicWorkExportMarkdownResult {
    pub markdown: String,
    pub saved_path: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OmicWorkMcpStatus {
    pub http_enabled: bool,
    pub http_running: bool,
    pub http_port: u16,
    pub http_url: String,
    pub stdio_binary_path: String,
    pub stdio_binary_exists: bool,
    pub last_error: Option<String>,
    pub harness_status: HarnessConfigStatus,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OmicWorkHarnessInstallResult {
    pub ok: bool,
    pub message: String,
    pub config_path: String,
    pub skill_path: Option<String>,
    pub status: OmicWorkMcpStatus,
}

// ============================================================
// Internal Helpers
// ============================================================

fn build_mcp_status(conn: &Connection) -> OmicWorkMcpStatus {
    let (http_enabled, configured_port) = read_mcp_http_config(conn);
    let runtime = omicwork_http::get_status();
    let effective_port = if runtime.running && runtime.port >= 1024 {
        runtime.port
    } else {
        configured_port
    };
    let http_url = format!("http://127.0.0.1:{effective_port}/mcp");
    let stdio_binary_path = omicwork_migration::resolve_orion_mcp_binary_path();
    let stdio_binary_exists = !stdio_binary_path.trim().is_empty() && Path::new(&stdio_binary_path).is_file();
    let harness_status = omicwork_migration::get_harness_config_status(effective_port, http_enabled);

    OmicWorkMcpStatus {
        http_enabled,
        http_running: runtime.running,
        http_port: effective_port,
        http_url,
        stdio_binary_path,
        stdio_binary_exists,
        last_error: runtime.last_error,
        harness_status,
    }
}

fn normalize_open_target_path(raw: &str, reveal: bool) -> Result<PathBuf> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(anyhow!("路径不能为空 / Path cannot be empty"));
    }

    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("http://")
        || lower.starts_with("https://")
        || lower.starts_with("javascript:")
        || lower.starts_with("data:")
    {
        return Err(anyhow!("仅允许打开本地文件系统路径 / Only local file paths are allowed"));
    }

    let clean_str = if let Some(rest) = trimmed.strip_prefix("file:///") {
        let decoded = urlencoding::decode(rest)
            .map(|c| c.into_owned())
            .unwrap_or_else(|_| rest.to_string());
        #[cfg(windows)]
        {
            decoded.replace('/', "\\")
        }
        #[cfg(not(windows))]
        {
            format!("/{decoded}")
        }
    } else if let Some(rest) = trimmed.strip_prefix("file://") {
        urlencoding::decode(rest)
            .map(|c| c.into_owned())
            .unwrap_or_else(|_| rest.to_string())
    } else {
        trimmed.to_string()
    };

    let path = PathBuf::from(&clean_str);
    if path.components().any(|c| matches!(c, Component::ParentDir)) {
        return Err(anyhow!("路径不允许包含 '..' 穿越 / Path traversal '..' is blocked"));
    }
    if !path.exists() {
        return Err(anyhow!(
            "文件或目录不存在 / Path does not exist: {}",
            path.display()
        ));
    }

    if !reveal && path.is_file() {
        if let Some(ext) = path.extension().and_then(|e| e.to_str()) {
            if BLOCKED_DIRECT_OPEN_EXTENSIONS.contains(&ext.to_ascii_lowercase().as_str()) {
                return Err(anyhow!(
                    "出于安全策略禁止直接运行可执行文件 (.{ext})，请改用「在文件夹中显示」"
                ));
            }
        }
    }

    let canonical = fs::canonicalize(&path).unwrap_or(path);
    let canonical_str = canonical.to_string_lossy();
    if let Some(stripped) = canonical_str.strip_prefix(r"\\?\") {
        Ok(PathBuf::from(stripped))
    } else {
        Ok(canonical)
    }
}

fn validate_markdown_target_path(raw: &str) -> Result<PathBuf> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(anyhow!("导出路径不能为空"));
    }
    let path = PathBuf::from(trimmed);
    if path.components().any(|c| matches!(c, Component::ParentDir)) {
        return Err(anyhow!("导出路径不允许包含 '..'"));
    }
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)
                .with_context(|| format!("创建导出目录失败: {}", parent.display()))?;
        }
    }
    Ok(path)
}

pub fn compute_omicwork_db_revision(conn: &Connection) -> Result<i64> {
    let data_version: i64 = conn
        .query_row("PRAGMA data_version", [], |row| row.get(0))
        .unwrap_or(0);
    let total_changes = conn.total_changes();
    let (proj_count, proj_max_upd): (i64, String) = conn
        .query_row(
            "SELECT COUNT(*), COALESCE(MAX(updated_at), '') FROM omicwork_projects",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap_or((0, String::new()));
    let (
        sess_count,
        sess_max_upd,
        sess_max_mcp,
        sess_payload_bytes,
        sess_pinned_count,
        sess_pinned_max,
        sess_title_bytes,
    ): (i64, String, String, i64, i64, String, i64) = conn
        .query_row(
            "SELECT COUNT(*), COALESCE(MAX(updated_at), ''), COALESCE(MAX(last_mcp_activity_at), ''),
                    COALESCE(SUM(LENGTH(decisions_json) + LENGTH(results_json) + LENGTH(assets_json) + LENGTH(notes_json) + LENGTH(pending_feedback_json)), 0),
                    COALESCE(SUM(pinned), 0),
                    COALESCE(MAX(pinned_at), ''),
                    COALESCE(SUM(LENGTH(title)), 0)
             FROM omicwork_sessions",
            [],
            |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                    row.get(5)?,
                    row.get(6)?,
                ))
            },
        )
        .unwrap_or((0, String::new(), String::new(), 0, 0, String::new(), 0));

    // Deterministic 64-bit FNV-1a hash masked to 52-bit non-negative integer
    // so JavaScript `number` preserves exact precision without rounding.
    let fingerprint = format!(
        "{data_version}|{total_changes}|{proj_count}|{proj_max_upd}|{sess_count}|{sess_max_upd}|{sess_max_mcp}|{sess_payload_bytes}|{sess_pinned_count}|{sess_pinned_max}|{sess_title_bytes}"
    );
    let mut hash: u64 = 0xcbf29ce484222325;
    for byte in fingerprint.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x100000001b3);
    }
    Ok((hash & 0x000F_FFFF_FFFF_FFFF) as i64)
}

// ============================================================
// Tauri IPC Commands (24 Commands)
// ============================================================

#[tauri::command]
pub fn omicwork_list_projects(
    state: State<'_, AppState>,
    include_sessions: Option<bool>,
    limit_per_project: Option<usize>,
) -> Result<Vec<OmicWorkProject>, String> {
    let conn = state.lock_db().map_err(|e| e.to_string())?;
    omicwork_core::list_projects(&conn, include_sessions.unwrap_or(true), limit_per_project)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn omicwork_create_project(
    state: State<'_, AppState>,
    workspace_path: String,
    name: Option<String>,
) -> Result<OmicWorkProject, String> {
    let conn = state.lock_db().map_err(|e| e.to_string())?;
    let proj = omicwork_core::create_project(&conn, &workspace_path, name.as_deref())
        .map_err(|e| e.to_string())?;
    omicwork_http::notify_sse_resources_changed();
    Ok(proj)
}

#[tauri::command]
pub fn omicwork_update_project(
    state: State<'_, AppState>,
    project_id: String,
    name: Option<String>,
    pinned: Option<bool>,
    collapsed: Option<bool>,
) -> Result<OmicWorkProject, String> {
    let conn = state.lock_db().map_err(|e| e.to_string())?;
    let proj = omicwork_core::update_project(&conn, &project_id, name.as_deref(), pinned, collapsed)
        .map_err(|e| e.to_string())?;
    Ok(proj)
}

#[tauri::command]
pub fn omicwork_delete_project(
    state: State<'_, AppState>,
    project_id: String,
) -> Result<(), String> {
    let conn = state.lock_db().map_err(|e| e.to_string())?;
    omicwork_core::delete_project(&conn, &project_id).map_err(|e| e.to_string())?;
    omicwork_http::notify_sse_resources_changed();
    Ok(())
}

#[tauri::command]
pub fn omicwork_get_session(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<OmicWorkSessionDetail, String> {
    let conn = state.lock_db().map_err(|e| e.to_string())?;
    omicwork_core::get_session_detail(&conn, &session_id).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn omicwork_create_session(
    state: State<'_, AppState>,
    project_id: String,
    title: Option<String>,
    task_dir: Option<String>,
) -> Result<OmicWorkSessionDetail, String> {
    let conn = state.lock_db().map_err(|e| e.to_string())?;
    let session = omicwork_core::create_local_session(
        &conn,
        &project_id,
        title.as_deref(),
        task_dir.as_deref(),
    )
    .map_err(|e| e.to_string())?;
    omicwork_http::notify_sse_resources_changed();
    Ok(session)
}

#[tauri::command]
pub fn omicwork_rename_session(
    app: AppHandle,
    state: State<'_, AppState>,
    session_id: String,
    title: String,
) -> Result<OmicWorkSessionDetail, String> {
    let detail = {
        let conn = state.lock_db().map_err(|e| e.to_string())?;
        omicwork_core::rename_session(&conn, &session_id, &title).map_err(|e| e.to_string())?
    };
    let _ = app.emit(
        omicwork_http::OMICWORK_UPDATED_EVENT,
        &omicwork_http::OmicWorkUpdatedEvent {
            project_id: Some(detail.project_id.clone()),
            session_id: Some(detail.id.clone()),
            reason: "rename_session".to_string(),
            source: "ui".to_string(),
        },
    );
    omicwork_http::notify_sse_resources_changed();
    Ok(detail)
}

#[tauri::command]
pub fn omicwork_pin_session(
    app: AppHandle,
    state: State<'_, AppState>,
    session_id: String,
    pinned: bool,
) -> Result<OmicWorkSessionDetail, String> {
    let detail = {
        let conn = state.lock_db().map_err(|e| e.to_string())?;
        omicwork_core::set_session_pinned(&conn, &session_id, pinned).map_err(|e| e.to_string())?
    };
    let _ = app.emit(
        omicwork_http::OMICWORK_UPDATED_EVENT,
        &omicwork_http::OmicWorkUpdatedEvent {
            project_id: Some(detail.project_id.clone()),
            session_id: Some(detail.id.clone()),
            reason: "pin_session".to_string(),
            source: "ui".to_string(),
        },
    );
    omicwork_http::notify_sse_resources_changed();
    Ok(detail)
}

#[tauri::command]
pub fn omicwork_preview_session_delete_files(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<OmicWorkDeleteFilesPreview, String> {
    let conn = state.lock_db().map_err(|e| e.to_string())?;
    omicwork_core::preview_session_delete_files(&conn, &session_id).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn omicwork_delete_session(
    app: AppHandle,
    state: State<'_, AppState>,
    session_id: String,
    delete_files: Option<bool>,
) -> Result<OmicWorkDeleteSessionResult, String> {
    let outcome = {
        let conn = state.lock_db().map_err(|e| e.to_string())?;
        omicwork_core::delete_session_with_options(
            &conn,
            &session_id,
            delete_files.unwrap_or(false),
        )
        .map_err(|e| e.to_string())?
    };
    let _ = app.emit(
        omicwork_http::OMICWORK_UPDATED_EVENT,
        &omicwork_http::OmicWorkUpdatedEvent {
            project_id: None,
            session_id: Some(outcome.session_id.clone()),
            reason: "delete_session".to_string(),
            source: "ui".to_string(),
        },
    );
    omicwork_http::notify_sse_resources_changed();
    Ok(outcome)
}

#[tauri::command]
pub fn omicwork_update_goal(
    state: State<'_, AppState>,
    session_id: String,
    title: String,
    summary: String,
) -> Result<OmicWorkSessionDetail, String> {
    let conn = state.lock_db().map_err(|e| e.to_string())?;
    let detail = omicwork_core::update_goal(&conn, &session_id, &title, &summary, "ui")
        .map_err(|e| e.to_string())?;
    omicwork_http::notify_sse_resources_changed();
    Ok(detail)
}

/// Retained for external harness / backward compatibility only.
/// Orion Studio desktop UI is read-only for decision confirmation and submits change requests instead.
#[tauri::command]
pub fn omicwork_submit_decision(
    state: State<'_, AppState>,
    session_id: String,
    decision_id: String,
    selected_option: String,
    human_note: Option<String>,
) -> Result<OmicWorkDecisionMutationResult, String> {
    let conn = state.lock_db().map_err(|e| e.to_string())?;
    let (session, decision, newly_stale_results, newly_stale_assets) =
        omicwork_core::submit_decision(
            &conn,
            SubmitDecisionInput {
                conversation_id: session_id,
                workspace: None,
                decision_id,
                selected_option,
                human_note,
            },
            "ui",
        )
        .map_err(|e| e.to_string())?;
    omicwork_http::notify_sse_resources_changed();
    Ok(OmicWorkDecisionMutationResult {
        session,
        decision,
        newly_stale_results,
        newly_stale_assets,
    })
}

#[tauri::command]
pub fn omicwork_request_decision_change(
    state: State<'_, AppState>,
    session_id: String,
    decision_id: String,
    feedback: String,
    new_option: Option<String>,
) -> Result<OmicWorkDecisionMutationResult, String> {
    let conn = state.lock_db().map_err(|e| e.to_string())?;
    let (session, decision, newly_stale_results, newly_stale_assets) =
        omicwork_core::request_decision_change(
            &conn,
            &session_id,
            &decision_id,
            &feedback,
            new_option.as_deref(),
            "ui",
        )
        .map_err(|e| e.to_string())?;
    omicwork_http::notify_sse_resources_changed();
    Ok(OmicWorkDecisionMutationResult {
        session,
        decision,
        newly_stale_results,
        newly_stale_assets,
    })
}

#[tauri::command]
pub fn omicwork_save_note(
    state: State<'_, AppState>,
    session_id: String,
    note_id: Option<String>,
    title: Option<String>,
    content: Option<String>,
    tags: Option<Vec<String>>,
    delete: Option<bool>,
) -> Result<OmicWorkSaveNoteResult, String> {
    let is_delete = delete.unwrap_or(false);
    let conn = state.lock_db().map_err(|e| e.to_string())?;
    let (session, note) = omicwork_core::save_note(
        &conn,
        SaveNoteInput {
            conversation_id: session_id,
            workspace: None,
            note_id,
            title,
            content,
            tags,
            author: Some("human".to_string()),
            delete: Some(is_delete),
            record_feedback: Some(!is_delete),
            harness: None,
        },
    )
    .map_err(|e| e.to_string())?;
    omicwork_http::notify_sse_resources_changed();
    Ok(OmicWorkSaveNoteResult { session, note })
}

#[tauri::command]
pub fn omicwork_scan_workspace(
    state: State<'_, AppState>,
    session_id: String,
    sub_dir: Option<String>,
) -> Result<ScanWorkspaceOutcome, String> {
    let conn = state.lock_db().map_err(|e| e.to_string())?;
    omicwork_scanner::scan_workspace(&conn, &session_id, sub_dir.as_deref())
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn omicwork_clear_scanned(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<ClearScannedOutcome, String> {
    let conn = state.lock_db().map_err(|e| e.to_string())?;
    omicwork_scanner::clear_scanned_assets(&conn, &session_id).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn omicwork_preview_file(
    state: State<'_, AppState>,
    session_id: String,
    path: String,
) -> Result<FilePreviewResult, String> {
    let conn = state.lock_db().map_err(|e| e.to_string())?;
    omicwork_scanner::preview_file(&conn, &session_id, &path).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn omicwork_preview_table(
    state: State<'_, AppState>,
    session_id: String,
    path: String,
    page: Option<usize>,
    page_size: Option<usize>,
) -> Result<TablePreviewResult, String> {
    let conn = state.lock_db().map_err(|e| e.to_string())?;
    omicwork_scanner::preview_table(&conn, &session_id, &path, page, page_size)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn omicwork_open_path(
    app: AppHandle,
    path: String,
    reveal_in_folder: Option<bool>,
) -> Result<(), String> {
    let reveal = reveal_in_folder.unwrap_or(false);
    let target = normalize_open_target_path(&path, reveal).map_err(|e| e.to_string())?;

    if reveal {
        #[cfg(windows)]
        {
            if target.is_file() {
                std::process::Command::new("explorer.exe")
                    .arg("/select,")
                    .arg(&target)
                    .spawn()
                    .map_err(|e| format!("无法在资源管理器中定位文件: {e}"))?;
                return Ok(());
            }
            std::process::Command::new("explorer.exe")
                .arg(&target)
                .spawn()
                .map_err(|e| format!("无法打开文件夹: {e}"))?;
            return Ok(());
        }

        #[cfg(target_os = "macos")]
        {
            if target.is_file() {
                std::process::Command::new("open")
                    .arg("-R")
                    .arg(&target)
                    .spawn()
                    .map_err(|e| format!("Failed to reveal file in Finder: {e}"))?;
                return Ok(());
            }
            std::process::Command::new("open")
                .arg(&target)
                .spawn()
                .map_err(|e| format!("Failed to open folder in Finder: {e}"))?;
            return Ok(());
        }

        #[cfg(all(not(windows), not(target_os = "macos")))]
        {
            let dir_target = if target.is_file() {
                target.parent().unwrap_or(target.as_path()).to_path_buf()
            } else {
                target
            };
            #[allow(deprecated)]
            app.shell()
                .open(dir_target.to_string_lossy().into_owned(), None)
                .map_err(|e| format!("Failed to open folder: {e}"))?;
            return Ok(());
        }
    }

    #[allow(deprecated)]
    app.shell()
        .open(target.to_string_lossy().into_owned(), None)
        .map_err(|e| format!("无法打开文件: {e}"))
}

#[tauri::command]
pub fn omicwork_delete_pending_feedback(
    app: AppHandle,
    state: State<'_, AppState>,
    session_id: String,
    feedback_id: String,
) -> Result<OmicWorkDeletePendingFeedbackResult, String> {
    let outcome = {
        let conn = state.lock_db().map_err(|e| e.to_string())?;
        omicwork_core::delete_pending_feedback(&conn, &session_id, &feedback_id)
            .map_err(|e| e.to_string())?
    };

    let _ = app.emit(
        omicwork_http::OMICWORK_UPDATED_EVENT,
        &omicwork_http::OmicWorkUpdatedEvent {
            project_id: Some(outcome.session.project_id.clone()),
            session_id: Some(outcome.session.id.clone()),
            reason: "delete_pending_feedback".to_string(),
            source: "ui".to_string(),
        },
    );
    omicwork_http::notify_sse_resources_changed();

    Ok(OmicWorkDeletePendingFeedbackResult {
        session: outcome.session,
        deleted_feedback_id: outcome.deleted_feedback_id,
        restored_decision_id: outcome.restored_decision_id,
        restored_decision_status: outcome.restored_decision_status,
        cleared_stale_results: outcome.cleared_stale_results,
        cleared_stale_assets: outcome.cleared_stale_assets,
    })
}

#[tauri::command]
pub fn omicwork_acknowledge_feedback(
    state: State<'_, AppState>,
    session_id: String,
    feedback_ids: Option<Vec<String>>,
) -> Result<OmicWorkSessionDetail, String> {
    let conn = state.lock_db().map_err(|e| e.to_string())?;
    omicwork_core::acknowledge_feedback(&conn, &session_id, feedback_ids).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn omicwork_build_feedback_prompt(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<String, String> {
    let conn = state.lock_db().map_err(|e| e.to_string())?;
    let detail = omicwork_core::get_session_detail(&conn, &session_id).map_err(|e| e.to_string())?;
    Ok(omicwork_core::build_feedback_prompt(&detail))
}

#[tauri::command]
pub fn omicwork_export_markdown(
    state: State<'_, AppState>,
    session_id: String,
    target_path: Option<String>,
) -> Result<OmicWorkExportMarkdownResult, String> {
    let markdown = {
        let conn = state.lock_db().map_err(|e| e.to_string())?;
        let detail =
            omicwork_core::get_session_detail(&conn, &session_id).map_err(|e| e.to_string())?;
        omicwork_core::export_session_markdown(&detail)
    };

    let saved_path = if let Some(raw_target) = target_path.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()) {
        let dest = validate_markdown_target_path(&raw_target).map_err(|e| e.to_string())?;
        fs::write(&dest, markdown.as_bytes())
            .map_err(|e| format!("写入 Markdown 文件失败 ({}): {e}", dest.display()))?;
        Some(dest.to_string_lossy().into_owned())
    } else {
        None
    };

    Ok(OmicWorkExportMarkdownResult {
        markdown,
        saved_path,
    })
}

#[tauri::command]
pub fn omicwork_mcp_get_status(state: State<'_, AppState>) -> Result<OmicWorkMcpStatus, String> {
    let conn = state.lock_db().map_err(|e| e.to_string())?;
    Ok(build_mcp_status(&conn))
}

#[tauri::command]
pub async fn omicwork_mcp_update_config(
    app: AppHandle,
    state: State<'_, AppState>,
    http_enabled: bool,
    http_port: u16,
) -> Result<OmicWorkMcpStatus, String> {
    omicwork_http::validate_port(http_port).map_err(|e| e.to_string())?;

    // Persist settings inside a short synchronous DB lock (dropped before awaiting server restart)
    {
        let conn = state.lock_db().map_err(|e| e.to_string())?;
        db::set_setting(
            &conn,
            SETTING_MCP_HTTP_ENABLED,
            if http_enabled { "true" } else { "false" },
        )
        .map_err(|e| e.to_string())?;
        db::set_setting(&conn, SETTING_MCP_HTTP_PORT, &http_port.to_string())
            .map_err(|e| e.to_string())?;
    }

    if http_enabled {
        omicwork_http::restart_server(app, http_port)
            .await
            .map_err(|e| e.to_string())?;
    } else {
        omicwork_http::stop_server()
            .await
            .map_err(|e| e.to_string())?;
    }

    let conn = state.lock_db().map_err(|e| e.to_string())?;
    Ok(build_mcp_status(&conn))
}

#[tauri::command]
pub fn omicwork_mcp_install_harness(
    state: State<'_, AppState>,
    harness: String,
    transport: String,
    install_skill: bool,
) -> Result<OmicWorkHarnessInstallResult, String> {
    let (_http_enabled, http_port) = {
        let conn = state.lock_db().map_err(|e| e.to_string())?;
        read_mcp_http_config(&conn)
    };

    let installed =
        omicwork_migration::install_harness_config(&harness, &transport, http_port, install_skill)
            .map_err(|e| e.to_string())?;

    let conn = state.lock_db().map_err(|e| e.to_string())?;
    let status = build_mcp_status(&conn);

    Ok(OmicWorkHarnessInstallResult {
        ok: installed.ok,
        message: installed.message,
        config_path: installed.config_path,
        skill_path: installed.skill_path,
        status,
    })
}

#[tauri::command]
pub fn omicwork_get_db_revision(state: State<'_, AppState>) -> Result<i64, String> {
    let conn = state.lock_db().map_err(|e| e.to_string())?;
    compute_omicwork_db_revision(&conn).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_compute_omicwork_db_revision_changes_on_mutation() {
        let conn = Connection::open_in_memory().unwrap();
        db::init_db(&conn).unwrap();

        let rev1 = compute_omicwork_db_revision(&conn).unwrap();
        assert!(rev1 >= 0);

        let proj = omicwork_core::create_project(&conn, r"D:\科研\VMS_RevTest", None).unwrap();
        let rev2 = compute_omicwork_db_revision(&conn).unwrap();
        assert_ne!(rev1, rev2);

        let sess = omicwork_core::create_local_session(&conn, &proj.id, Some("QC Run"), None).unwrap();
        let rev3 = compute_omicwork_db_revision(&conn).unwrap();
        assert_ne!(rev2, rev3);

        omicwork_core::set_session_pinned(&conn, &sess.id, true).unwrap();
        let rev4 = compute_omicwork_db_revision(&conn).unwrap();
        assert_ne!(rev3, rev4);

        omicwork_core::set_session_pinned(&conn, &sess.id, false).unwrap();
        let rev5 = compute_omicwork_db_revision(&conn).unwrap();
        assert_ne!(rev4, rev5);
    }

    #[test]
    fn test_normalize_open_target_path_blocks_traversal_and_executables() {
        let tmp = std::env::temp_dir().join(format!(
            "orion_open_path_test_{}",
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&tmp).unwrap();
        let txt = tmp.join("report.md");
        let exe = tmp.join("tool.exe");
        fs::write(&txt, "# hello").unwrap();
        fs::write(&exe, b"MZ").unwrap();

        assert!(normalize_open_target_path("../evil.txt", false).is_err());
        assert!(normalize_open_target_path("https://example.com", false).is_err());
        assert!(normalize_open_target_path(txt.to_str().unwrap(), false).is_ok());
        // Direct open of executable blocked, but reveal-in-folder allowed
        assert!(normalize_open_target_path(exe.to_str().unwrap(), false).is_err());
        assert!(normalize_open_target_path(exe.to_str().unwrap(), true).is_ok());

        let _ = fs::remove_dir_all(&tmp);
    }
}
