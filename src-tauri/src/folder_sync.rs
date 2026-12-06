use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Component, Path, PathBuf};
use std::sync::OnceLock;
use std::time::{Duration, SystemTime};

use anyhow::{anyhow, Context, Result};
use base64::Engine as _;
use chrono::{DateTime, Utc};
use rusqlite::types::{Value as SqlValue, ValueRef};
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter};
use tokio::sync::Mutex as AsyncMutex;
use uuid::Uuid;

use crate::db;
use crate::state::AppState;

// ============================================================
// Constants & Setting Keys (ALL strictly local, NEVER synced)
// ============================================================

pub const FOLDER_SYNC_SCHEMA_VERSION: u32 = 1;
pub const SYNC_MEDIA_DIR_NAME: &str = "media";
pub const SYNC_MANIFEST_FILE_NAME: &str = "manifest.json";
pub const SYNC_DATA_FILE_NAME: &str = "orion-sync-data.json";
pub const SYNC_LOCK_FILE_NAME: &str = ".orion-sync.lock";
pub const SYNC_EVENT_PROGRESS: &str = "sync:progress";

const MAX_LOCAL_PRE_SYNC_BACKUPS: usize = 5;
pub(crate) const MAX_MEDIA_FILE_BYTES: u64 = 50 * 1024 * 1024; // 50 MB safety cap
pub(crate) const STALE_LOCK_TTL_SECS: i64 = 600; // 10 minutes
const ATOMIC_RENAME_RETRIES: usize = 5;

pub const SETTING_SYNC_FOLDER_PATH: &str = "sync_folder_path";
pub const SETTING_SYNC_AUTO_SYNC: &str = "sync_folder_auto_sync";
pub const SETTING_SYNC_LAST_SYNC_AT: &str = "sync_folder_last_sync_at";
pub const SETTING_SYNC_LAST_SYNC_SUMMARY: &str = "sync_folder_last_sync_summary";
pub const SETTING_SYNC_DEVICE_ID: &str = "sync_folder_device_id";
const LEGACY_GDRIVE_DEVICE_ID: &str = "gdrive_device_id";

/// Parent-before-child ordering of all 13 syncable SQLite tables.
/// Local-only/cache tables (`zotero_pending_writes`, `journal_metrics_cache`) are excluded.
pub const SYNCABLE_TABLES: &[&str] = &[
    "research_topics",
    "scholars",
    "scholar_papers",
    "patrol_runs",
    "ideas",
    "timeline_events",
    "zotero_sessions",
    "zotero_messages",
    "lab_sops",
    "lab_logs",
    "lab_daily_notes",
    "expenses",
    "app_settings",
];

/// Safe whitelist of portable `app_settings` keys allowed to sync across devices.
/// Machine-local paths (`zotero_dir`, `codex_path`, `agy_path`, `auto_start`, `sync_folder_*`,
/// `agy_cached_models_json`) and ALL API keys / secrets (`*_api_key`, etc.) are strictly excluded.
const SYNCABLE_APP_SETTING_KEYS: &[&str] = &[
    "theme",
    "contrast",
    "language",
    "nav_order",
    "user_name",
    "user_affiliation",
    "onboarding_completed",
    "close_to_tray",
    "research_topics_keywords",
    "openalex_email",
    "zotero_web_api_enabled",
    "zotero_user_id",
    "ai_provider_mode",
    "codex_model",
    "codex_effort",
    "codex_use_mcp",
    "codex_saved_models_json",
    "agy_model",
    "agy_saved_models_json",
    "custom_api_base_url",
    "custom_api_model",
    "custom_api_saved_models_json",
    "lab_builtin_sops_seeded_v1_1",
];

// ============================================================
// Process-Level Concurrency Lock
// ============================================================

pub(crate) fn sync_operation_lock() -> &'static AsyncMutex<()> {
    static LOCK: OnceLock<AsyncMutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| AsyncMutex::new(()))
}

// ============================================================
// Public DTOs
// ============================================================

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncableStats {
    pub total_records: usize,
    pub table_counts: BTreeMap<String, usize>,
    pub media_files_count: usize,
    pub media_total_bytes: u64,
    pub backups_count: usize,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderSyncSummary {
    pub mode: String,
    pub synced_at: String,
    pub pushed_records: usize,
    pub pulled_records: usize,
    pub deleted_locally: usize,
    pub deleted_remotely: usize,
    pub media_uploaded: usize,
    pub media_downloaded: usize,
    pub media_skipped: usize,
    pub total_records: usize,
    pub backup_path: Option<String>,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncFolderLockFile {
    pub lock_id: String,
    pub device_id: String,
    pub host_name: String,
    pub pid: u32,
    pub acquired_at: String,
    pub app_version: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncConflictFile {
    pub relative_path: String,
    pub full_path: String,
    pub size_bytes: u64,
    pub modified_at: String,
    /// `"conflict_copy"` or `"icloud_placeholder"`
    pub kind: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncFolderPackageInfo {
    pub exists: bool,
    pub accessible: bool,
    pub writable: bool,
    pub has_sync_package: bool,
    pub manifest_valid: bool,
    pub integrity_error: Option<String>,
    pub schema_version: Option<u32>,
    pub updated_at: Option<String>,
    pub last_device_id: Option<String>,
    pub last_device_name: Option<String>,
    pub last_device_os: Option<String>,
    pub total_records: Option<usize>,
    pub media_count: Option<usize>,
    pub data_size_bytes: Option<u64>,
    pub active_lock: Option<SyncFolderLockFile>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderSyncStatus {
    pub configured: bool,
    pub folder_path: String,
    pub auto_sync: bool,
    pub device_id: String,
    pub last_sync_at: Option<String>,
    pub last_sync_summary: Option<FolderSyncSummary>,
    pub syncable_stats: SyncableStats,
    pub package_info: SyncFolderPackageInfo,
    pub conflict_files: Vec<SyncConflictFile>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderSyncResult {
    pub ok: bool,
    pub mode: String,
    pub synced_at: String,
    pub pushed_records: usize,
    pub pulled_records: usize,
    pub deleted_locally: usize,
    pub deleted_remotely: usize,
    pub media_uploaded: usize,
    pub media_downloaded: usize,
    pub media_skipped: usize,
    pub total_records: usize,
    pub backup_path: Option<String>,
    pub folder_path: String,
    pub conflict_files: Vec<SyncConflictFile>,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncProgressEvent {
    pub stage: String,
    pub message: String,
    pub current: usize,
    pub total: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncBackupInfo {
    pub filename: String,
    pub path: String,
    pub size_bytes: u64,
    pub created_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncTombstone {
    pub table_name: String,
    pub record_id: String,
    pub deleted_at: String,
}

fn default_sync_schema_version() -> u32 {
    FOLDER_SYNC_SCHEMA_VERSION
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncPayload {
    #[serde(default = "default_sync_schema_version")]
    pub schema_version: u32,
    #[serde(default)]
    pub exported_at: String,
    #[serde(default)]
    pub device_id: String,
    #[serde(default)]
    pub app_version: String,
    #[serde(default)]
    pub tables: BTreeMap<String, Vec<Map<String, Value>>>,
    #[serde(default)]
    pub tombstones: Vec<SyncTombstone>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderMediaEntry {
    pub sync_rel_path: String,
    pub sha256: String,
    pub size_bytes: u64,
    pub updated_at: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderSyncManifest {
    pub schema_version: u32,
    pub updated_at: String,
    pub last_device_id: String,
    #[serde(default)]
    pub last_device_name: String,
    #[serde(default)]
    pub last_device_os: String,
    pub data_file: String,
    pub data_sha256: String,
    pub total_records: usize,
    #[serde(default)]
    pub media: BTreeMap<String, FolderMediaEntry>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SyncMode {
    SmartMerge,
    Push,
    Pull,
}

impl SyncMode {
    pub fn parse(raw: &str) -> Result<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "" | "smart_merge" | "smart-merge" | "merge" | "bidirectional" => {
                Ok(SyncMode::SmartMerge)
            }
            "push" | "local_to_folder" | "local_to_cloud" => Ok(SyncMode::Push),
            "pull" | "folder_to_local" | "cloud_to_local" => Ok(SyncMode::Pull),
            other => Err(anyhow!(
                "Unsupported sync mode '{other}' (expected 'smart_merge', 'push', or 'pull')"
            )),
        }
    }

    pub fn as_str(&self) -> &'static str {
        match self {
            SyncMode::SmartMerge => "smart_merge",
            SyncMode::Push => "push",
            SyncMode::Pull => "pull",
        }
    }
}

// ============================================================
// Data Dir, Device Identity & Folder Path Validation
// ============================================================

pub fn resolve_data_dir_from_db_path(db_path: &Path) -> PathBuf {
    db_path
        .parent()
        .map(Path::to_path_buf)
        .unwrap_or_else(|| PathBuf::from("."))
}

pub fn ensure_device_id(conn: &Connection) -> Result<String> {
    if let Some(existing) = db::get_setting(conn, SETTING_SYNC_DEVICE_ID)? {
        let clean = existing.trim().to_string();
        if !clean.is_empty() {
            return Ok(clean);
        }
    }
    // Preserve device identity seamlessly when upgrading from v1.6.0
    if let Some(legacy) = db::get_setting(conn, LEGACY_GDRIVE_DEVICE_ID)? {
        let clean = legacy.trim().to_string();
        if !clean.is_empty() {
            db::set_setting(conn, SETTING_SYNC_DEVICE_ID, &clean)?;
            return Ok(clean);
        }
    }
    let id = Uuid::new_v4().to_string();
    db::set_setting(conn, SETTING_SYNC_DEVICE_ID, &id)?;
    Ok(id)
}

pub(crate) fn current_device_hostname() -> String {
    for var in ["COMPUTERNAME", "HOSTNAME"] {
        if let Ok(val) = std::env::var(var) {
            let trimmed = val.trim();
            if !trimmed.is_empty() {
                return trimmed.to_string();
            }
        }
    }
    std::env::consts::OS.to_string()
}

pub(crate) fn current_device_os_label() -> &'static str {
    match std::env::consts::OS {
        "windows" => "Windows",
        "macos" => "macOS",
        "linux" => "Linux",
        other => other,
    }
}

fn strip_windows_verbatim_prefix(raw: &str) -> &str {
    raw.strip_prefix(r"\\?\")
        .or_else(|| raw.strip_prefix("//?/"))
        .unwrap_or(raw)
}

/// Normalizes a path for reliable ancestor/descendant comparisons across Windows and macOS/Linux.
/// Uses `fs::canonicalize` when possible and falls back to lexical normalization so non-existent
/// paths still compare cleanly.
fn normalize_path_for_comparison(path: &Path) -> PathBuf {
    let resolved = fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let cleaned_str = strip_windows_verbatim_prefix(&resolved.to_string_lossy()).to_string();
    let cleaned_path = PathBuf::from(cleaned_str);

    let mut normalized = PathBuf::new();
    for comp in cleaned_path.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                normalized.pop();
            }
            other => normalized.push(other.as_os_str()),
        }
    }
    normalized
}

fn comparable_path_components(path: &Path) -> Vec<String> {
    let norm = normalize_path_for_comparison(path);
    norm.components()
        .filter_map(|c| {
            let s = c.as_os_str().to_string_lossy();
            if s.is_empty() {
                return None;
            }
            #[cfg(windows)]
            {
                Some(s.to_ascii_lowercase())
            }
            #[cfg(not(windows))]
            {
                Some(s.into_owned())
            }
        })
        .collect()
}

fn is_path_same_or_prefix(a: &[String], b: &[String]) -> bool {
    a.len() <= b.len() && a.iter().zip(b.iter()).all(|(x, y)| x == y)
}

/// Validates that `candidate` is an existing, accessible directory that is NOT Orion Studio's
/// `data_dir` itself, NOR any ancestor (parent) or descendant (child) directory of `data_dir`.
pub fn validate_sync_folder_path(candidate: &Path, data_dir: &Path) -> Result<PathBuf> {
    let raw_str = candidate.to_string_lossy();
    if raw_str.trim().is_empty() {
        return Err(anyhow!(
            "同步文件夹路径不能为空 / Sync folder path cannot be empty"
        ));
    }
    if !candidate.is_absolute() {
        return Err(anyhow!(
            "同步文件夹必须使用绝对路径 / Sync folder must be an absolute path: {}",
            candidate.display()
        ));
    }

    let meta = fs::metadata(candidate).map_err(|_| {
        anyhow!(
            "同步文件夹不存在或所在磁盘/网盘未挂载，无法访问：{}（本地数据未做任何更改）",
            candidate.display()
        )
    })?;
    if !meta.is_dir() {
        return Err(anyhow!(
            "选择的路径不是文件夹 / Selected path is not a directory: {}",
            candidate.display()
        ));
    }

    // Verify directory listing actually works (catches unmounted/unreadable mounts)
    fs::read_dir(candidate).with_context(|| {
        format!(
            "无法读取同步文件夹（权限不足或网盘未挂载）：{}",
            candidate.display()
        )
    })?;

    let cand_comps = comparable_path_components(candidate);
    let data_comps = comparable_path_components(data_dir);

    if !cand_comps.is_empty() && !data_comps.is_empty() {
        if cand_comps == data_comps {
            return Err(anyhow!(
                "禁止选择 Orion Studio 应用数据目录自身作为同步文件夹，请选择独立的网盘同步目录（如 OneDrive / iCloud Drive / 坚果云中的专用子文件夹）"
            ));
        }
        if is_path_same_or_prefix(&cand_comps, &data_comps) {
            return Err(anyhow!(
                "禁止选择应用数据目录的父目录作为同步文件夹（{} 包含本机数据目录 {}），请改选独立子文件夹",
                candidate.display(),
                data_dir.display()
            ));
        }
        if is_path_same_or_prefix(&data_comps, &cand_comps) {
            return Err(anyhow!(
                "禁止选择应用数据目录的子目录作为同步文件夹（{} 位于本机数据目录 {} 内），请改选外部同步文件夹",
                candidate.display(),
                data_dir.display()
            ));
        }
    }

    Ok(candidate.to_path_buf())
}

// ============================================================
// App Settings Sync Filtering (Defense-in-Depth)
// ============================================================

/// Returns `true` if an `app_settings.key` MUST NEVER be exported or overwritten during sync.
pub fn is_setting_excluded_from_sync(key: &str) -> bool {
    let lower = key.trim().to_ascii_lowercase();
    if lower.is_empty() {
        return true;
    }
    if lower == "sync_provider"
        || lower.starts_with("sync_folder_")
        || lower.starts_with("sync_webdav_")
        || lower.starts_with("sync_auto_")
        || lower.starts_with("sync_last_")
        || lower.starts_with("webdav_")
        || lower.starts_with("gdrive_")
    {
        return true;
    }
    if lower.ends_with("_api_key")
        || lower.ends_with("_secret")
        || lower.ends_with("_token")
        || lower.contains("password")
        || lower.contains("credential")
        || lower.contains("private_key")
    {
        return true;
    }
    if matches!(
        lower.as_str(),
        "zotero_dir"
            | "codex_path"
            | "agy_path"
            | "auto_start"
            | "agy_cached_models_json"
            | "zotero_api_key"
            | "ncbi_api_key"
            | "semantic_scholar_api_key"
            | "openalex_api_key"
            | "custom_api_key"
    ) {
        return true;
    }
    !SYNCABLE_APP_SETTING_KEYS.contains(&lower.as_str())
}

// ============================================================
// Cross-OS Path Normalization (Windows \ <-> POSIX <-> macOS /)
// ============================================================

pub fn is_safe_sync_media_rel_path(rel: &str) -> bool {
    let trimmed = rel.trim();
    if trimmed.is_empty()
        || trimmed.starts_with('/')
        || trimmed.contains('\\')
        || trimmed.contains('\0')
        || trimmed.contains(':')
    {
        return false;
    }
    let allowed_root = trimmed.starts_with("media/")
        || trimmed.starts_with("cache/avatars/")
        || trimmed.starts_with("cache/clips/");
    if !allowed_root {
        return false;
    }
    for segment in trimmed.split('/') {
        if segment.is_empty() || segment == "." || segment == ".." {
            return false;
        }
    }
    true
}

/// Normalizes a local Orion-managed file path (from Windows or macOS/Linux) into a portable
/// POSIX relative path like `media/lab_notes/ln_xxx.png`, `media/expenses/exp_xxx.jpg`,
/// `media/clips/pdf_xxx.png`, or `cache/avatars/scholar_xxx.jpg`.
///
/// Returns `None` for remote URLs (`http://`, `https://`, `data:`), empty strings, or paths
/// outside Orion's managed media/avatar folders.
pub fn normalize_path_for_sync(raw: &str, data_dir: &Path) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("http://")
        || lower.starts_with("https://")
        || lower.starts_with("data:")
        || lower.starts_with("blob:")
    {
        return None;
    }

    let clean = strip_windows_verbatim_prefix(trimmed);
    let posix = clean.replace('\\', "/");

    // 1. Already a safe relative managed path
    let posix_no_dot = posix.strip_prefix("./").unwrap_or(&posix);
    if is_safe_sync_media_rel_path(posix_no_dot) {
        return Some(posix_no_dot.to_string());
    }

    // 2. Direct prefix strip against local data_dir (case-insensitive for Windows drive/casing)
    let data_dir_clean =
        strip_windows_verbatim_prefix(&data_dir.to_string_lossy()).replace('\\', "/");
    let data_dir_trimmed = data_dir_clean.trim_end_matches('/');
    if !data_dir_trimmed.is_empty() {
        let prefix_with_slash = format!("{data_dir_trimmed}/");
        if posix.len() > prefix_with_slash.len()
            && posix.is_char_boundary(prefix_with_slash.len())
            && posix[..prefix_with_slash.len()].eq_ignore_ascii_case(&prefix_with_slash)
        {
            let candidate = &posix[prefix_with_slash.len()..];
            if is_safe_sync_media_rel_path(candidate) {
                return Some(candidate.to_string());
            }
        }
    }

    // 3. Cross-OS fallback: extract managed subpath after `/OrionStudio/`
    let posix_lower = posix.to_ascii_lowercase();
    for marker in [
        "/orionstudio/media/",
        "/orionstudio/cache/avatars/",
        "/orionstudio/cache/clips/",
    ] {
        if let Some(idx) = posix_lower.rfind(marker) {
            let start = idx + "/orionstudio/".len();
            if posix.is_char_boundary(start) {
                let candidate = &posix[start..];
                if is_safe_sync_media_rel_path(candidate) {
                    return Some(candidate.to_string());
                }
            }
        }
    }

    None
}

/// Resolves a portable POSIX relative path (`media/...` or `cache/avatars/...`) back to
/// the local OS `<data_dir>` absolute path. Non-managed paths and URLs are preserved verbatim.
pub fn resolve_synced_path_to_local(raw: &str, data_dir: &Path) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("http://")
        || lower.starts_with("https://")
        || lower.starts_with("data:")
        || lower.starts_with("blob:")
    {
        return trimmed.to_string();
    }

    let candidate = trimmed.replace('\\', "/");
    let candidate = candidate.strip_prefix("./").unwrap_or(&candidate);
    if is_safe_sync_media_rel_path(candidate) {
        let mut out = data_dir.to_path_buf();
        for seg in candidate.split('/') {
            out.push(seg);
        }
        return out.to_string_lossy().into_owned();
    }

    // Rewrite foreign-OS absolute OrionStudio paths if encountered directly
    if let Some(rel) = normalize_path_for_sync(trimmed, data_dir) {
        let mut out = data_dir.to_path_buf();
        for seg in rel.split('/') {
            out.push(seg);
        }
        return out.to_string_lossy().into_owned();
    }

    trimmed.to_string()
}

pub fn resolve_rel_path_to_local_pathbuf(rel_path: &str, data_dir: &Path) -> Result<PathBuf> {
    if !is_safe_sync_media_rel_path(rel_path) {
        return Err(anyhow!(
            "Unsafe sync media relative path rejected: '{rel_path}'"
        ));
    }
    let mut out = data_dir.to_path_buf();
    for seg in rel_path.split('/') {
        out.push(seg);
    }
    Ok(out)
}

/// Maps a local managed relative path (`media/...`, `cache/avatars/...`, or legacy `cache/clips/...`)
/// into a clean relative path strictly under the sync folder's `media/` directory.
pub fn sync_folder_media_rel_for_local_rel(local_rel: &str) -> Result<String> {
    if !is_safe_sync_media_rel_path(local_rel) {
        return Err(anyhow!(
            "Unsafe sync media relative path rejected: '{local_rel}'"
        ));
    }
    if local_rel.starts_with("media/") {
        Ok(local_rel.to_string())
    } else if let Some(rest) = local_rel.strip_prefix("cache/avatars/") {
        Ok(format!("{SYNC_MEDIA_DIR_NAME}/avatars/{rest}"))
    } else if let Some(rest) = local_rel.strip_prefix("cache/clips/") {
        Ok(format!("{SYNC_MEDIA_DIR_NAME}/clips/{rest}"))
    } else {
        Err(anyhow!("Unsupported managed media root: '{local_rel}'"))
    }
}

pub fn resolve_sync_folder_media_path(sync_dir: &Path, local_rel: &str) -> Result<(String, PathBuf)> {
    let sync_rel = sync_folder_media_rel_for_local_rel(local_rel)?;
    let mut out = sync_dir.to_path_buf();
    for seg in sync_rel.split('/') {
        out.push(seg);
    }
    Ok((sync_rel, out))
}

fn transform_lab_images_json(
    raw_json: &str,
    data_dir: &Path,
    to_relative: bool,
    collected_media: &mut BTreeSet<String>,
) -> String {
    let trimmed = raw_json.trim();
    if trimmed.is_empty() || trimmed == "[]" {
        return raw_json.to_string();
    }
    let Ok(mut val) = serde_json::from_str::<Value>(trimmed) else {
        return raw_json.to_string();
    };
    let Some(arr) = val.as_array_mut() else {
        return raw_json.to_string();
    };

    for item in arr.iter_mut() {
        if let Some(obj) = item.as_object_mut() {
            if let Some(path_str) = obj.get("path").and_then(Value::as_str).map(String::from) {
                if to_relative {
                    if let Some(rel) = normalize_path_for_sync(&path_str, data_dir) {
                        collected_media.insert(rel.clone());
                        obj.insert("path".to_string(), Value::String(rel));
                    }
                } else {
                    if is_safe_sync_media_rel_path(&path_str) {
                        collected_media.insert(path_str.clone());
                    } else if let Some(rel) = normalize_path_for_sync(&path_str, data_dir) {
                        collected_media.insert(rel);
                    }
                    let local = resolve_synced_path_to_local(&path_str, data_dir);
                    obj.insert("path".to_string(), Value::String(local));
                }
            }
        } else if let Some(path_str) = item.as_str().map(String::from) {
            if to_relative {
                if let Some(rel) = normalize_path_for_sync(&path_str, data_dir) {
                    collected_media.insert(rel.clone());
                    *item = Value::String(rel);
                }
            } else {
                if is_safe_sync_media_rel_path(&path_str) {
                    collected_media.insert(path_str.clone());
                } else if let Some(rel) = normalize_path_for_sync(&path_str, data_dir) {
                    collected_media.insert(rel);
                }
                let local = resolve_synced_path_to_local(&path_str, data_dir);
                *item = Value::String(local);
            }
        }
    }

    serde_json::to_string(&val).unwrap_or_else(|_| raw_json.to_string())
}

fn normalize_row_paths_for_export(
    table: &str,
    row: &mut Map<String, Value>,
    data_dir: &Path,
    collected_media: &mut BTreeSet<String>,
) {
    let path_cols: &[&str] = match table {
        "scholars" => &["avatar_url"],
        "ideas" => &["image_path"],
        "zotero_messages" => &["quoted_image_path"],
        "expenses" => &["image_path", "delivery_note_path"],
        _ => &[],
    };

    for col in path_cols {
        if let Some(Value::String(raw)) = row.get(*col).cloned() {
            if let Some(rel) = normalize_path_for_sync(&raw, data_dir) {
                collected_media.insert(rel.clone());
                row.insert((*col).to_string(), Value::String(rel));
            }
        }
    }

    if table == "lab_daily_notes" {
        if let Some(Value::String(raw_json)) = row.get("images_json").cloned() {
            let transformed = transform_lab_images_json(&raw_json, data_dir, true, collected_media);
            row.insert("images_json".to_string(), Value::String(transformed));
        }
    }
}

fn resolve_row_paths_for_import(
    table: &str,
    row: &mut Map<String, Value>,
    data_dir: &Path,
    collected_media: &mut BTreeSet<String>,
) {
    let path_cols: &[&str] = match table {
        "scholars" => &["avatar_url"],
        "ideas" => &["image_path"],
        "zotero_messages" => &["quoted_image_path"],
        "expenses" => &["image_path", "delivery_note_path"],
        _ => &[],
    };

    for col in path_cols {
        if let Some(Value::String(raw)) = row.get(*col).cloned() {
            if is_safe_sync_media_rel_path(&raw) {
                collected_media.insert(raw.clone());
            } else if let Some(rel) = normalize_path_for_sync(&raw, data_dir) {
                collected_media.insert(rel);
            }
            let local = resolve_synced_path_to_local(&raw, data_dir);
            row.insert((*col).to_string(), Value::String(local));
        }
    }

    if table == "lab_daily_notes" {
        if let Some(Value::String(raw_json)) = row.get("images_json").cloned() {
            let transformed =
                transform_lab_images_json(&raw_json, data_dir, false, collected_media);
            row.insert("images_json".to_string(), Value::String(transformed));
        }
    }
}

pub fn collect_media_paths_from_payload(payload: &SyncPayload, data_dir: &Path) -> BTreeSet<String> {
    let mut media = BTreeSet::new();
    for (table, rows) in &payload.tables {
        for row in rows {
            let path_cols: &[&str] = match table.as_str() {
                "scholars" => &["avatar_url"],
                "ideas" => &["image_path"],
                "zotero_messages" => &["quoted_image_path"],
                "expenses" => &["image_path", "delivery_note_path"],
                _ => &[],
            };
            for col in path_cols {
                if let Some(Value::String(raw)) = row.get(*col) {
                    if let Some(rel) = normalize_path_for_sync(raw, data_dir) {
                        media.insert(rel);
                    }
                }
            }
            if table == "lab_daily_notes" {
                if let Some(Value::String(raw_json)) = row.get("images_json") {
                    let _ = transform_lab_images_json(raw_json, data_dir, true, &mut media);
                }
            }
        }
    }
    media
}

// ============================================================
// SQLite Schema Helpers, Tombstones, Backup & Export/Import
// ============================================================

pub fn ensure_sync_tombstones_table(conn: &Connection) -> Result<()> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS sync_tombstones (
            table_name TEXT NOT NULL,
            record_id TEXT NOT NULL,
            deleted_at TEXT NOT NULL,
            PRIMARY KEY (table_name, record_id)
        );",
    )?;
    Ok(())
}

fn table_columns(conn: &Connection, table: &str) -> Result<Vec<String>> {
    let sql = format!("PRAGMA table_info({table})");
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map([], |row| row.get::<_, String>(1))?;
    let mut cols = Vec::new();
    for c in rows {
        cols.push(c?);
    }
    Ok(cols)
}

fn sqlite_val_to_json(val: ValueRef<'_>) -> Value {
    match val {
        ValueRef::Null => Value::Null,
        ValueRef::Integer(i) => Value::Number(i.into()),
        ValueRef::Real(f) => serde_json::Number::from_f64(f)
            .map(Value::Number)
            .unwrap_or(Value::Null),
        ValueRef::Text(bytes) => Value::String(String::from_utf8_lossy(bytes).into_owned()),
        ValueRef::Blob(bytes) => {
            let mut m = Map::new();
            m.insert(
                "__orion_blob_b64__".to_string(),
                Value::String(base64::engine::general_purpose::STANDARD.encode(bytes)),
            );
            Value::Object(m)
        }
    }
}

fn json_val_to_sqlite(val: &Value) -> SqlValue {
    match val {
        Value::Null => SqlValue::Null,
        Value::Bool(b) => SqlValue::Integer(if *b { 1 } else { 0 }),
        Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                SqlValue::Integer(i)
            } else if let Some(u) = n.as_u64() {
                SqlValue::Integer(u as i64)
            } else if let Some(f) = n.as_f64() {
                SqlValue::Real(f)
            } else {
                SqlValue::Null
            }
        }
        Value::String(s) => SqlValue::Text(s.clone()),
        Value::Object(map) => {
            if map.len() == 1 {
                if let Some(Value::String(b64)) = map.get("__orion_blob_b64__") {
                    if let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(b64) {
                        return SqlValue::Blob(bytes);
                    }
                }
            }
            SqlValue::Text(serde_json::to_string(val).unwrap_or_default())
        }
        Value::Array(_) => SqlValue::Text(serde_json::to_string(val).unwrap_or_default()),
    }
}

pub fn load_local_tombstones(conn: &Connection) -> Result<Vec<SyncTombstone>> {
    ensure_sync_tombstones_table(conn)?;
    let mut stmt = conn.prepare(
        "SELECT table_name, record_id, deleted_at FROM sync_tombstones ORDER BY table_name, record_id",
    )?;
    let rows = stmt.query_map([], |r| {
        Ok(SyncTombstone {
            table_name: r.get(0)?,
            record_id: r.get(1)?,
            deleted_at: r.get(2)?,
        })
    })?;
    let mut out = Vec::new();
    for r in rows {
        out.push(r?);
    }
    Ok(out)
}

/// Exports all 13 syncable tables (normalizing managed media paths to POSIX relative paths
/// and filtering out machine-local & secret `app_settings` keys) plus `sync_tombstones`.
pub fn export_local_sync_payload(
    conn: &Connection,
    data_dir: &Path,
) -> Result<(SyncPayload, BTreeSet<String>)> {
    ensure_sync_tombstones_table(conn)?;
    let device_id = ensure_device_id(conn)?;
    let mut tables = BTreeMap::new();
    let mut referenced_media = BTreeSet::new();

    for &table in SYNCABLE_TABLES {
        let cols = table_columns(conn, table)?;
        if cols.is_empty() {
            tables.insert(table.to_string(), Vec::new());
            continue;
        }
        let col_list = cols.join(", ");
        let sql = format!("SELECT {col_list} FROM {table}");
        let mut stmt = conn.prepare(&sql)?;
        let mut rows_out = Vec::new();
        let mut rows = stmt.query([])?;
        while let Some(row) = rows.next()? {
            let mut obj = Map::with_capacity(cols.len());
            for (idx, col_name) in cols.iter().enumerate() {
                let raw_val = row.get_ref(idx)?;
                obj.insert(col_name.clone(), sqlite_val_to_json(raw_val));
            }
            if table == "app_settings" {
                let key = obj.get("key").and_then(Value::as_str).unwrap_or("");
                if is_setting_excluded_from_sync(key) {
                    continue;
                }
            }
            ensure_updated_at_fallback(table, &mut obj);
            normalize_row_paths_for_export(table, &mut obj, data_dir, &mut referenced_media);
            rows_out.push(obj);
        }
        tables.insert(table.to_string(), rows_out);
    }

    let tombstones = load_local_tombstones(conn)?;
    let payload = SyncPayload {
        schema_version: FOLDER_SYNC_SCHEMA_VERSION,
        exported_at: db::now_iso(),
        device_id,
        app_version: env!("CARGO_PKG_VERSION").to_string(),
        tables,
        tombstones,
    };
    Ok((payload, referenced_media))
}

fn table_pk_column(table: &str) -> &'static str {
    if table == "app_settings" {
        "key"
    } else {
        "id"
    }
}

fn row_pk(table: &str, row: &Map<String, Value>) -> Option<String> {
    row.get(table_pk_column(table))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
}

fn row_timestamp(row: &Map<String, Value>) -> String {
    for col in ["updated_at", "finished_at", "created_at", "started_at"] {
        if let Some(s) = row
            .get(col)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|v| !v.is_empty())
        {
            return s.to_string();
        }
    }
    String::new()
}

fn str_field(row: &Map<String, Value>, key: &str) -> String {
    row.get(key)
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string()
}

fn int_field(row: &Map<String, Value>, key: &str) -> i64 {
    row.get(key).and_then(Value::as_i64).unwrap_or(0)
}

fn ensure_updated_at_fallback(table: &str, row: &mut Map<String, Value>) {
    if !matches!(table, "research_topics" | "scholar_papers") {
        return;
    }
    let has_updated = row
        .get("updated_at")
        .and_then(Value::as_str)
        .map(|s| !s.trim().is_empty())
        .unwrap_or(false);
    if !has_updated {
        if let Some(created) = row
            .get("created_at")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            row.insert("updated_at".to_string(), Value::String(created.to_string()));
        }
    }
}

fn patrol_run_is_finished(row: &Map<String, Value>) -> bool {
    !str_field(row, "finished_at").is_empty()
        || !str_field(row, "status").eq_ignore_ascii_case("running")
}

fn topic_row_beats(candidate: &Map<String, Value>, incumbent: &Map<String, Value>) -> bool {
    let c_ts = row_timestamp(candidate);
    let i_ts = row_timestamp(incumbent);
    if c_ts != i_ts {
        return c_ts > i_ts;
    }
    let c_active = int_field(candidate, "active") != 0;
    let i_active = int_field(incumbent, "active") != 0;
    if c_active != i_active {
        return c_active;
    }
    str_field(candidate, "id") < str_field(incumbent, "id")
}

fn merge_topic_keywords_into(primary: &mut Map<String, Value>, secondary: &Map<String, Value>) {
    let p_raw = str_field(primary, "keywords_json");
    let s_raw = str_field(secondary, "keywords_json");
    let p_list: Vec<String> = serde_json::from_str(&p_raw).unwrap_or_default();
    let s_list: Vec<String> = serde_json::from_str(&s_raw).unwrap_or_default();
    if s_list.is_empty() {
        return;
    }
    let mut merged: Vec<String> = Vec::with_capacity(p_list.len() + s_list.len());
    let mut seen: HashSet<String> = HashSet::new();
    for kw in &p_list {
        let trimmed = kw.trim();
        if !trimmed.is_empty() && seen.insert(trimmed.to_lowercase()) {
            merged.push(trimmed.to_string());
        }
    }
    let base_len = merged.len();
    for kw in &s_list {
        let trimmed = kw.trim();
        if !trimmed.is_empty() && seen.insert(trimmed.to_lowercase()) {
            merged.push(trimmed.to_string());
        }
    }
    if merged.len() > base_len {
        if let Ok(json_str) = serde_json::to_string(&merged) {
            primary.insert("keywords_json".to_string(), Value::String(json_str));
        }
    }
}

fn merge_scholar_paper_rows(
    mut primary: Map<String, Value>,
    secondary: &Map<String, Value>,
    or_merge_flags: bool,
) -> Map<String, Value> {
    if or_merge_flags {
        for flag in ["is_read", "is_starred", "imported_to_zotero"] {
            let merged_flag = if int_field(&primary, flag) != 0 || int_field(secondary, flag) != 0 {
                1
            } else {
                0
            };
            primary.insert(flag.to_string(), Value::Number(merged_flag.into()));
        }
        let max_score = int_field(&primary, "relevance_score")
            .max(int_field(secondary, "relevance_score"));
        primary.insert(
            "relevance_score".to_string(),
            Value::Number(max_score.into()),
        );
    }
    for text_col in [
        "abstract_zh",
        "ai_summary",
        "key_takeaway",
        "pdf_url",
        "venue",
        "doi",
        "url",
    ] {
        if str_field(&primary, text_col).is_empty() && !str_field(secondary, text_col).is_empty() {
            if let Some(v) = secondary.get(text_col).cloned() {
                primary.insert(text_col.to_string(), v);
            }
        }
    }
    if str_field(&primary, "abstract_text").len() < str_field(secondary, "abstract_text").len() {
        if let Some(v) = secondary.get("abstract_text").cloned() {
            primary.insert("abstract_text".to_string(), v);
        }
    }
    let primary_mt = str_field(&primary, "matched_topics_json");
    let secondary_mt = str_field(secondary, "matched_topics_json");
    if (primary_mt.is_empty() || primary_mt == "[]")
        && !secondary_mt.is_empty()
        && secondary_mt != "[]"
    {
        if let Some(v) = secondary.get("matched_topics_json").cloned() {
            primary.insert("matched_topics_json".to_string(), v);
        }
    }
    for fk_col in ["scholar_id", "topic_id"] {
        if str_field(&primary, fk_col).is_empty() && !str_field(secondary, fk_col).is_empty() {
            if let Some(v) = secondary.get(fk_col).cloned() {
                primary.insert(fk_col.to_string(), v);
            }
        }
    }
    ensure_updated_at_fallback("scholar_papers", &mut primary);
    primary
}

fn flatten_id_remap(remap: &mut HashMap<String, String>) {
    let keys: Vec<String> = remap.keys().cloned().collect();
    for k in keys {
        let mut cur = k.clone();
        let mut hops = 0usize;
        while let Some(next) = remap.get(&cur) {
            if next == &cur || hops > 32 {
                break;
            }
            cur = next.clone();
            hops += 1;
        }
        if cur != k {
            remap.insert(k, cur);
        }
    }
}

#[derive(Debug, Clone, Default)]
pub struct MergeStats {
    pub pushed_records: usize,
    pub pulled_records: usize,
    pub deleted_locally: usize,
    pub deleted_remotely: usize,
    pub total_records: usize,
}

/// Pure, deterministic bidirectional smart-merge of local and remote `SyncPayload`s:
/// - Last-Write-Wins (LWW) per record using ISO-8601 UTC timestamps (`updated_at`/`finished_at`/`created_at`/`started_at`).
/// - Honors `sync_tombstones` (including same-second `deleted_at >= row_ts`) and prunes obsolete tombstones
///   whenever a surviving row is strictly newer than the tombstone.
/// - Deduplicates `research_topics` by case-insensitive trimmed name (uniting keywords, preserving descriptions,
///   and remapping `scholar_papers.topic_id`) as well as secondary `UNIQUE` keys (`scholar_papers.external_id`,
///   `zotero_sessions.zotero_item_key`).
/// - Sanitizes foreign key references so transactional SQLite import can never fail FK checks.
pub fn merge_sync_payloads(
    local: &SyncPayload,
    remote: &SyncPayload,
    device_id: &str,
) -> (SyncPayload, MergeStats) {
    let mut stats = MergeStats::default();

    // 1. Merge tombstones (latest deleted_at per (table_name, record_id))
    let mut tombstone_map: BTreeMap<(String, String), String> = BTreeMap::new();
    for t in local.tombstones.iter().chain(remote.tombstones.iter()) {
        let key = (
            t.table_name.trim().to_string(),
            t.record_id.trim().to_string(),
        );
        if key.0.is_empty() || key.1.is_empty() {
            continue;
        }
        let entry = tombstone_map.entry(key).or_default();
        if t.deleted_at > *entry {
            *entry = t.deleted_at.clone();
        }
    }

    let mut local_by_table: BTreeMap<&str, BTreeMap<String, &Map<String, Value>>> = BTreeMap::new();
    let mut remote_by_table: BTreeMap<&str, BTreeMap<String, &Map<String, Value>>> = BTreeMap::new();
    let mut merged_tables: BTreeMap<String, Vec<Map<String, Value>>> = BTreeMap::new();
    let mut obsolete_tombstones: Vec<(String, String)> = Vec::new();

    for &table in SYNCABLE_TABLES {
        let local_rows = local.tables.get(table).map(Vec::as_slice).unwrap_or(&[]);
        let remote_rows = remote.tables.get(table).map(Vec::as_slice).unwrap_or(&[]);

        let mut local_by_pk: BTreeMap<String, &Map<String, Value>> = BTreeMap::new();
        for r in local_rows {
            if let Some(pk) = row_pk(table, r) {
                if table == "app_settings" && is_setting_excluded_from_sync(&pk) {
                    continue;
                }
                local_by_pk.insert(pk, r);
            }
        }

        let mut remote_by_pk: BTreeMap<String, &Map<String, Value>> = BTreeMap::new();
        for r in remote_rows {
            if let Some(pk) = row_pk(table, r) {
                if table == "app_settings" && is_setting_excluded_from_sync(&pk) {
                    continue;
                }
                remote_by_pk.insert(pk, r);
            }
        }

        let mut all_pks: BTreeSet<String> = BTreeSet::new();
        all_pks.extend(local_by_pk.keys().cloned());
        all_pks.extend(remote_by_pk.keys().cloned());

        let mut out_rows: Vec<Map<String, Value>> = Vec::with_capacity(all_pks.len());

        for pk in all_pks {
            let tomb_key = (table.to_string(), pk.clone());
            let tomb_ts = tombstone_map.get(&tomb_key).map(String::as_str);

            match (local_by_pk.get(&pk), remote_by_pk.get(&pk)) {
                (Some(&l), None) => {
                    let l_ts = row_timestamp(l);
                    if let Some(del_ts) = tomb_ts {
                        if del_ts >= l_ts.as_str() {
                            continue;
                        }
                        obsolete_tombstones.push(tomb_key);
                    }
                    let mut row = l.clone();
                    ensure_updated_at_fallback(table, &mut row);
                    out_rows.push(row);
                }
                (None, Some(&r)) => {
                    let r_ts = row_timestamp(r);
                    if let Some(del_ts) = tomb_ts {
                        if del_ts >= r_ts.as_str() {
                            continue;
                        }
                        obsolete_tombstones.push(tomb_key);
                    }
                    let mut row = r.clone();
                    ensure_updated_at_fallback(table, &mut row);
                    out_rows.push(row);
                }
                (Some(&l), Some(&r)) => {
                    let l_ts = row_timestamp(l);
                    let r_ts = row_timestamp(r);
                    let max_ts = if r_ts > l_ts {
                        r_ts.as_str()
                    } else {
                        l_ts.as_str()
                    };

                    if let Some(del_ts) = tomb_ts {
                        if del_ts >= max_ts {
                            continue;
                        }
                        obsolete_tombstones.push(tomb_key);
                    }

                    let mut winning = if table == "scholar_papers" {
                        if r_ts > l_ts {
                            merge_scholar_paper_rows(r.clone(), l, false)
                        } else if l_ts > r_ts {
                            merge_scholar_paper_rows(l.clone(), r, false)
                        } else {
                            // Equal timestamp (including legacy v1.6.6 snapshots without updated_at):
                            // preserve flags and enrichments from both sides cleanly.
                            merge_scholar_paper_rows(l.clone(), r, true)
                        }
                    } else if table == "patrol_runs" {
                        let remote_wins = if r_ts != l_ts {
                            r_ts > l_ts
                        } else {
                            !patrol_run_is_finished(l) && patrol_run_is_finished(r)
                        };
                        if remote_wins {
                            r.clone()
                        } else {
                            l.clone()
                        }
                    } else if r_ts > l_ts {
                        r.clone()
                    } else {
                        l.clone()
                    };

                    ensure_updated_at_fallback(table, &mut winning);
                    out_rows.push(winning);
                }
                (None, None) => {}
            }
        }

        local_by_table.insert(table, local_by_pk);
        remote_by_table.insert(table, remote_by_pk);
        merged_tables.insert(table.to_string(), out_rows);
    }

    for key in obsolete_tombstones {
        tombstone_map.remove(&key);
    }

    // 2. Deduplicate `research_topics` by case-insensitive trimmed name across devices
    //    and remap `scholar_papers.topic_id` from losing topic IDs to the winning ID.
    let mut topic_id_remap: HashMap<String, String> = HashMap::new();
    if let Some(topics) = merged_tables.get_mut("research_topics") {
        let mut by_name: BTreeMap<String, Map<String, Value>> = BTreeMap::new();
        let mut no_name: Vec<Map<String, Value>> = Vec::new();
        for topic in topics.drain(..) {
            let norm_name = str_field(&topic, "name").to_lowercase();
            if norm_name.is_empty() {
                no_name.push(topic);
                continue;
            }
            if let Some(existing) = by_name.get_mut(&norm_name) {
                let candidate_wins = topic_row_beats(&topic, existing);
                let (mut winner, loser) = if candidate_wins {
                    (topic, existing.clone())
                } else {
                    (existing.clone(), topic)
                };
                if str_field(&winner, "description").is_empty()
                    && !str_field(&loser, "description").is_empty()
                {
                    if let Some(v) = loser.get("description").cloned() {
                        winner.insert("description".to_string(), v);
                    }
                }
                merge_topic_keywords_into(&mut winner, &loser);
                let win_id = str_field(&winner, "id");
                let lose_id = str_field(&loser, "id");
                if !lose_id.is_empty() && !win_id.is_empty() && lose_id != win_id {
                    topic_id_remap.insert(lose_id, win_id);
                }
                *existing = winner;
            } else {
                by_name.insert(norm_name, topic);
            }
        }
        *topics = by_name.into_values().chain(no_name).collect();
    }
    if !topic_id_remap.is_empty() {
        flatten_id_remap(&mut topic_id_remap);
        if let Some(papers) = merged_tables.get_mut("scholar_papers") {
            for paper in papers.iter_mut() {
                let tid = str_field(paper, "topic_id");
                if let Some(mapped) = topic_id_remap.get(&tid) {
                    paper.insert("topic_id".to_string(), Value::String(mapped.clone()));
                }
            }
        }
    }

    // 3. Deduplicate secondary UNIQUE constraint on `scholar_papers.external_id`
    if let Some(papers) = merged_tables.get_mut("scholar_papers") {
        let mut by_ext: BTreeMap<String, Map<String, Value>> = BTreeMap::new();
        let mut no_ext: Vec<Map<String, Value>> = Vec::new();
        for paper in papers.drain(..) {
            let ext_id = str_field(&paper, "external_id");
            if ext_id.is_empty() {
                no_ext.push(paper);
                continue;
            }
            if let Some(existing) = by_ext.get_mut(&ext_id) {
                let p_ts = row_timestamp(&paper);
                let e_ts = row_timestamp(existing);
                let keep_new = if p_ts != e_ts {
                    p_ts > e_ts
                } else {
                    str_field(&paper, "id") < str_field(existing, "id")
                };
                let (primary, secondary) = if keep_new {
                    (paper, existing.clone())
                } else {
                    (existing.clone(), paper)
                };
                *existing = merge_scholar_paper_rows(primary, &secondary, true);
            } else {
                by_ext.insert(ext_id, paper);
            }
        }
        *papers = by_ext.into_values().chain(no_ext).collect();
    }

    // 4. Deduplicate secondary UNIQUE constraint on `zotero_sessions.zotero_item_key`
    let mut session_id_remap: HashMap<String, String> = HashMap::new();
    if let Some(sessions) = merged_tables.get_mut("zotero_sessions") {
        let mut by_item_key: BTreeMap<String, Map<String, Value>> = BTreeMap::new();
        let mut no_key: Vec<Map<String, Value>> = Vec::new();
        for sess in sessions.drain(..) {
            let item_key = str_field(&sess, "zotero_item_key");
            if item_key.is_empty() {
                no_key.push(sess);
                continue;
            }
            if let Some(existing) = by_item_key.get_mut(&item_key) {
                let new_id = str_field(&sess, "id");
                let old_id = str_field(existing, "id");
                let s_ts = row_timestamp(&sess);
                let e_ts = row_timestamp(existing);
                let keep_new = if s_ts != e_ts {
                    s_ts > e_ts
                } else {
                    new_id < old_id
                };
                if keep_new {
                    if !old_id.is_empty() && !new_id.is_empty() && old_id != new_id {
                        session_id_remap.insert(old_id, new_id);
                    }
                    *existing = sess;
                } else if !new_id.is_empty() && !old_id.is_empty() && new_id != old_id {
                    session_id_remap.insert(new_id, old_id);
                }
            } else {
                by_item_key.insert(item_key, sess);
            }
        }
        *sessions = by_item_key.into_values().chain(no_key).collect();
    }
    if !session_id_remap.is_empty() {
        flatten_id_remap(&mut session_id_remap);
        if let Some(messages) = merged_tables.get_mut("zotero_messages") {
            for msg in messages.iter_mut() {
                let sid = str_field(msg, "session_id");
                if let Some(mapped) = session_id_remap.get(&sid) {
                    msg.insert("session_id".to_string(), Value::String(mapped.clone()));
                }
            }
        }
    }

    // 5. Sanitize foreign keys so SQLite import is guaranteed FK-consistent
    sanitize_foreign_keys(&mut merged_tables);

    // 6. Compute exact merge statistics by diffing final merged tables against local & remote inputs
    for &table in SYNCABLE_TABLES {
        let local_map = local_by_table.get(table);
        let remote_map = remote_by_table.get(table);
        let merged_rows = merged_tables.get(table).map(Vec::as_slice).unwrap_or(&[]);

        let mut merged_by_pk: BTreeMap<String, &Map<String, Value>> = BTreeMap::new();
        for row in merged_rows {
            if let Some(pk) = row_pk(table, row) {
                merged_by_pk.insert(pk, row);
            }
        }

        if let Some(lmap) = local_map {
            for pk in lmap.keys() {
                if !merged_by_pk.contains_key(pk) {
                    stats.deleted_locally += 1;
                }
            }
        }
        if let Some(rmap) = remote_map {
            for pk in rmap.keys() {
                if !merged_by_pk.contains_key(pk) {
                    stats.deleted_remotely += 1;
                }
            }
        }

        for (pk, m_row) in &merged_by_pk {
            let local_matches = local_map
                .and_then(|m| m.get(pk))
                .map(|l| *l == *m_row)
                .unwrap_or(false);
            if !local_matches {
                stats.pulled_records += 1;
            }

            let remote_matches = remote_map
                .and_then(|m| m.get(pk))
                .map(|r| *r == *m_row)
                .unwrap_or(false);
            if !remote_matches {
                stats.pushed_records += 1;
            }
        }
    }

    stats.total_records = merged_tables.values().map(Vec::len).sum();

    let tombstones: Vec<SyncTombstone> = tombstone_map
        .into_iter()
        .map(|((table_name, record_id), deleted_at)| SyncTombstone {
            table_name,
            record_id,
            deleted_at,
        })
        .collect();

    let merged_payload = SyncPayload {
        schema_version: FOLDER_SYNC_SCHEMA_VERSION,
        exported_at: db::now_iso(),
        device_id: device_id.to_string(),
        app_version: env!("CARGO_PKG_VERSION").to_string(),
        tables: merged_tables,
        tombstones,
    };

    (merged_payload, stats)
}

fn collect_ids(tables: &BTreeMap<String, Vec<Map<String, Value>>>, table: &str) -> HashSet<String> {
    tables
        .get(table)
        .map(|rows| rows.iter().filter_map(|r| row_pk(table, r)).collect())
        .unwrap_or_default()
}

fn collect_local_ids(conn: &Connection, table: &str) -> HashSet<String> {
    let pk_col = table_pk_column(table);
    let sql = format!("SELECT {pk_col} FROM {table}");
    let Ok(mut stmt) = conn.prepare(&sql) else {
        return HashSet::new();
    };
    stmt.query_map([], |r| r.get::<_, String>(0))
        .ok()
        .map(|rows| {
            rows.filter_map(Result::ok)
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect()
        })
        .unwrap_or_default()
}

fn collect_ids_or_local(
    tables: &BTreeMap<String, Vec<Map<String, Value>>>,
    table: &str,
    existing_conn: Option<&Connection>,
) -> HashSet<String> {
    if tables.contains_key(table) {
        collect_ids(tables, table)
    } else if let Some(conn) = existing_conn {
        collect_local_ids(conn, table)
    } else {
        HashSet::new()
    }
}

fn nullify_dangling_fk(row: &mut Map<String, Value>, fk_col: &str, valid_ids: &HashSet<String>) {
    if let Some(Value::String(ref target)) = row.get(fk_col) {
        let trimmed = target.trim();
        if !trimmed.is_empty() && !valid_ids.contains(trimmed) {
            row.insert(fk_col.to_string(), Value::Null);
        }
    }
}

fn sanitize_foreign_keys(tables: &mut BTreeMap<String, Vec<Map<String, Value>>>) {
    sanitize_foreign_keys_with_fallback(tables, None);
}

fn sanitize_foreign_keys_with_fallback(
    tables: &mut BTreeMap<String, Vec<Map<String, Value>>>,
    existing_conn: Option<&Connection>,
) {
    let topic_ids = collect_ids_or_local(tables, "research_topics", existing_conn);
    let scholar_ids = collect_ids_or_local(tables, "scholars", existing_conn);
    let idea_ids = collect_ids_or_local(tables, "ideas", existing_conn);
    let timeline_ids = collect_ids_or_local(tables, "timeline_events", existing_conn);
    let session_ids = collect_ids_or_local(tables, "zotero_sessions", existing_conn);
    let sop_ids = collect_ids_or_local(tables, "lab_sops", existing_conn);
    let log_ids = collect_ids_or_local(tables, "lab_logs", existing_conn);

    if let Some(papers) = tables.get_mut("scholar_papers") {
        for r in papers.iter_mut() {
            nullify_dangling_fk(r, "scholar_id", &scholar_ids);
            nullify_dangling_fk(r, "topic_id", &topic_ids);
        }
    }
    if let Some(events) = tables.get_mut("timeline_events") {
        for r in events.iter_mut() {
            nullify_dangling_fk(r, "linked_idea_id", &idea_ids);
        }
    }
    if let Some(messages) = tables.get_mut("zotero_messages") {
        messages.retain(|r| {
            let sid = str_field(r, "session_id");
            !sid.is_empty() && session_ids.contains(&sid)
        });
    }
    if let Some(logs) = tables.get_mut("lab_logs") {
        for r in logs.iter_mut() {
            nullify_dangling_fk(r, "sop_id", &sop_ids);
            nullify_dangling_fk(r, "linked_timeline_id", &timeline_ids);
        }
    }
    if let Some(expenses) = tables.get_mut("expenses") {
        for r in expenses.iter_mut() {
            nullify_dangling_fk(r, "linked_sop_id", &sop_ids);
            nullify_dangling_fk(r, "linked_log_id", &log_ids);
        }
    }
}

/// Applies a `SyncPayload` to the local SQLite database inside a single atomic transaction:
/// - Preserves ALL machine-local & secret `app_settings` (`sync_folder_*`, `*_api_key`, `zotero_dir`, etc.)
/// - Preserves local-only tables (`zotero_pending_writes`, `journal_metrics_cache`)
/// - Preserves local rows of any table omitted from a legacy/partial snapshot (`!payload.tables.contains_key(table)`)
/// - Backfills `updated_at` from `created_at` when importing legacy v1.6.6 `research_topics` / `scholar_papers`
/// - Resolves normalized relative media paths back to local OS `<data_dir>` paths
/// - Persists merged `sync_tombstones`
pub fn apply_sync_payload_to_local_db(
    conn: &mut Connection,
    payload: &SyncPayload,
    data_dir: &Path,
) -> Result<BTreeSet<String>> {
    ensure_sync_tombstones_table(conn)?;

    let mut sanitized_tables = payload.tables.clone();
    sanitize_foreign_keys_with_fallback(&mut sanitized_tables, Some(conn));
    let mut referenced_media = BTreeSet::new();

    for &table in SYNCABLE_TABLES {
        if let Some(rows) = sanitized_tables.get_mut(table) {
            for row in rows.iter_mut() {
                ensure_updated_at_fallback(table, row);
                resolve_row_paths_for_import(table, row, data_dir, &mut referenced_media);
            }
        }
    }

    let mut table_col_sets: HashMap<&str, Vec<String>> = HashMap::new();
    for &table in SYNCABLE_TABLES {
        table_col_sets.insert(table, table_columns(conn, table)?);
    }

    let tx = conn.transaction()?;

    // 1. Delete existing syncable rows in reverse FK order (child -> parent),
    //    skipping any table absent from `sanitized_tables` so legacy/partial snapshots never wipe local data.
    for &table in SYNCABLE_TABLES.iter().rev() {
        if !sanitized_tables.contains_key(table) {
            continue;
        }
        if table == "app_settings" {
            let mut stmt = tx.prepare("SELECT key FROM app_settings")?;
            let existing_keys: Vec<String> = stmt
                .query_map([], |r| r.get::<_, String>(0))?
                .filter_map(Result::ok)
                .collect();
            drop(stmt);

            let mut del_stmt = tx.prepare("DELETE FROM app_settings WHERE key = ?1")?;
            for k in existing_keys {
                if !is_setting_excluded_from_sync(&k) {
                    del_stmt.execute(params![k])?;
                }
            }
        } else {
            let del_sql = format!("DELETE FROM {table}");
            tx.execute(&del_sql, [])?;
        }
    }

    // 2. Insert rows in parent -> child order, intersecting with actual local table columns
    for &table in SYNCABLE_TABLES {
        let Some(local_cols) = table_col_sets.get(table) else {
            continue;
        };
        if local_cols.is_empty() {
            continue;
        }
        let Some(rows) = sanitized_tables.get(table) else {
            continue;
        };

        for row in rows {
            if table == "app_settings" {
                let k = row.get("key").and_then(Value::as_str).unwrap_or("");
                if is_setting_excluded_from_sync(k) {
                    continue;
                }
            }

            let mut cols_to_insert: Vec<&str> = Vec::with_capacity(local_cols.len());
            let mut vals_to_insert: Vec<SqlValue> = Vec::with_capacity(local_cols.len());

            for col in local_cols {
                if let Some(v) = row.get(col) {
                    cols_to_insert.push(col.as_str());
                    vals_to_insert.push(json_val_to_sqlite(v));
                }
            }

            if cols_to_insert.is_empty() {
                continue;
            }

            let placeholders = vec!["?"; cols_to_insert.len()].join(", ");
            let sql = format!(
                "INSERT OR REPLACE INTO {table} ({}) VALUES ({placeholders})",
                cols_to_insert.join(", ")
            );
            tx.execute(&sql, rusqlite::params_from_iter(vals_to_insert))
                .with_context(|| format!("Failed inserting synced row into table '{table}'"))?;
        }
    }

    // 3. Replace sync_tombstones with merged tombstone set
    tx.execute("DELETE FROM sync_tombstones", [])?;
    {
        let mut tstmt = tx.prepare(
            "INSERT OR REPLACE INTO sync_tombstones (table_name, record_id, deleted_at)
             VALUES (?1, ?2, ?3)",
        )?;
        for t in &payload.tombstones {
            if !t.table_name.trim().is_empty() && !t.record_id.trim().is_empty() {
                tstmt.execute(params![
                    t.table_name.trim(),
                    t.record_id.trim(),
                    t.deleted_at.trim()
                ])?;
            }
        }
    }

    tx.commit()?;
    Ok(referenced_media)
}

pub(crate) fn replace_local_tombstones(
    conn: &mut Connection,
    tombstones: &[SyncTombstone],
) -> Result<()> {
    ensure_sync_tombstones_table(conn)?;
    let tx = conn.transaction()?;
    tx.execute("DELETE FROM sync_tombstones", [])?;
    {
        let mut stmt = tx.prepare(
            "INSERT OR REPLACE INTO sync_tombstones (table_name, record_id, deleted_at)
             VALUES (?1, ?2, ?3)",
        )?;
        for t in tombstones {
            if !t.table_name.trim().is_empty() && !t.record_id.trim().is_empty() {
                stmt.execute(params![
                    t.table_name.trim(),
                    t.record_id.trim(),
                    t.deleted_at.trim()
                ])?;
            }
        }
    }
    tx.commit()?;
    Ok(())
}

// ============================================================
// Pre-Sync Safety Backups (`VACUUM INTO`, keep latest 5)
// ============================================================

pub fn backups_dir_for(data_dir: &Path) -> PathBuf {
    data_dir.join("backups")
}

pub fn create_pre_sync_backup(conn: &Connection, data_dir: &Path) -> Result<PathBuf> {
    let dir = backups_dir_for(data_dir);
    fs::create_dir_all(&dir)
        .with_context(|| format!("Failed to create backups dir: {}", dir.display()))?;

    let stamp = Utc::now().format("%Y%m%d-%H%M%S");
    let suffix = &Uuid::new_v4().simple().to_string()[..6];
    let backup_path = dir.join(format!("pre-sync-{stamp}-{suffix}.db"));
    let backup_str = backup_path.to_string_lossy().into_owned();

    conn.execute("VACUUM INTO ?1", params![backup_str])
        .with_context(|| {
            format!(
                "VACUUM INTO pre-sync backup failed: {}",
                backup_path.display()
            )
        })?;

    prune_old_pre_sync_backups(&dir, MAX_LOCAL_PRE_SYNC_BACKUPS);
    Ok(backup_path)
}

fn prune_old_pre_sync_backups(dir: &Path, keep_latest: usize) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    let mut files: Vec<PathBuf> = entries
        .flatten()
        .map(|e| e.path())
        .filter(|p| {
            p.is_file()
                && p.file_name()
                    .and_then(|n| n.to_str())
                    .map(|n| n.starts_with("pre-sync-") && n.ends_with(".db"))
                    .unwrap_or(false)
        })
        .collect();
    files.sort();
    if files.len() > keep_latest {
        let remove_count = files.len() - keep_latest;
        for old in files.into_iter().take(remove_count) {
            let _ = fs::remove_file(old);
        }
    }
}

pub fn list_local_pre_sync_backups(data_dir: &Path) -> Result<Vec<SyncBackupInfo>> {
    let dir = backups_dir_for(data_dir);
    if !dir.is_dir() {
        return Ok(Vec::new());
    }
    let mut out = Vec::new();
    for entry in fs::read_dir(&dir)? {
        let Ok(entry) = entry else { continue };
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let Some(filename) = path.file_name().and_then(|n| n.to_str()).map(String::from) else {
            continue;
        };
        if !filename.starts_with("pre-sync-") || !filename.ends_with(".db") {
            continue;
        }
        let Ok(meta) = fs::metadata(&path) else {
            continue;
        };
        let created_at = meta
            .modified()
            .ok()
            .map(system_time_to_iso)
            .unwrap_or_default();
        out.push(SyncBackupInfo {
            filename,
            path: path.to_string_lossy().into_owned(),
            size_bytes: meta.len(),
            created_at,
        });
    }
    out.sort_by(|a, b| b.filename.cmp(&a.filename));
    Ok(out)
}

// ============================================================
// SHA-256, Atomic Same-Dir File Write & Folder Lock / Conflict Checks
// ============================================================

fn system_time_to_iso(t: SystemTime) -> String {
    let dt: DateTime<Utc> = t.into();
    dt.format("%Y-%m-%dT%H:%M:%SZ").to_string()
}

pub fn sha256_bytes_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

pub fn sha256_file_hex(path: &Path) -> Result<(String, u64)> {
    let bytes = fs::read(path)
        .with_context(|| format!("Failed reading file for SHA-256: {}", path.display()))?;
    let size = bytes.len() as u64;
    Ok((sha256_bytes_hex(&bytes), size))
}

/// Atomically writes `bytes` into `dest` using a hidden temp file in the **same directory**,
/// calling `sync_all()` before renaming into place. Retries `fs::rename` briefly to tolerate
/// transient locks from cloud-drive daemons (OneDrive, iCloud, Dropbox, Nutstore) without
/// ever falling back to a non-atomic partial overwrite.
pub fn atomic_write_bytes_same_dir(dest: &Path, bytes: &[u8]) -> Result<()> {
    let parent = dest
        .parent()
        .ok_or_else(|| anyhow!("Target path has no parent directory: {}", dest.display()))?;
    fs::create_dir_all(parent)
        .with_context(|| format!("Failed creating parent directory: {}", parent.display()))?;

    let base_name = dest
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("file");
    let tmp_name = format!(".orion-tmp-{base_name}.{}.tmp", &Uuid::new_v4().simple().to_string()[..12]);
    let tmp_path = parent.join(tmp_name);

    {
        let mut f = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp_path)
            .with_context(|| format!("Failed creating temp file: {}", tmp_path.display()))?;
        if let Err(err) = f.write_all(bytes).and_then(|_| f.sync_all()) {
            drop(f);
            let _ = fs::remove_file(&tmp_path);
            return Err(err)
                .with_context(|| format!("Failed writing temp file: {}", tmp_path.display()));
        }
    }

    let mut last_err = None;
    for attempt in 0..ATOMIC_RENAME_RETRIES {
        match fs::rename(&tmp_path, dest) {
            Ok(()) => return Ok(()),
            Err(err) => {
                last_err = Some(err);
                if attempt + 1 < ATOMIC_RENAME_RETRIES {
                    std::thread::sleep(Duration::from_millis(60 * (1u64 << attempt)));
                }
            }
        }
    }

    let _ = fs::remove_file(&tmp_path);
    Err(anyhow!(
        "无法原子替换目标文件 {}（网盘客户端可能正在占用该文件，请稍后重试）: {}",
        dest.display(),
        last_err
            .map(|e| e.to_string())
            .unwrap_or_else(|| "unknown error".to_string())
    ))
}

pub(crate) fn is_lock_timestamp_stale(lock: &SyncFolderLockFile) -> bool {
    let now = Utc::now();
    if let Ok(dt) = DateTime::parse_from_rfc3339(lock.acquired_at.trim()) {
        let age = now.signed_duration_since(dt.with_timezone(&Utc)).num_seconds();
        return age > STALE_LOCK_TTL_SECS;
    }
    true
}

fn is_lock_stale(lock_info: Option<&SyncFolderLockFile>, lock_path: &Path) -> bool {
    let now = Utc::now();
    if let Some(info) = lock_info {
        if DateTime::parse_from_rfc3339(info.acquired_at.trim()).is_ok() {
            return is_lock_timestamp_stale(info);
        }
    }
    if let Ok(meta) = fs::metadata(lock_path) {
        if let Ok(modified) = meta.modified() {
            let dt: DateTime<Utc> = modified.into();
            let age = now.signed_duration_since(dt).num_seconds();
            return age > STALE_LOCK_TTL_SECS;
        }
    }
    // Unparseable & unreadable mtime: treat as stale so user is not wedged forever
    true
}

fn read_active_lock_file(sync_dir: &Path) -> Option<SyncFolderLockFile> {
    let lock_path = sync_dir.join(SYNC_LOCK_FILE_NAME);
    if !lock_path.is_file() {
        return None;
    }
    let parsed = fs::read(&lock_path)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<SyncFolderLockFile>(&bytes).ok());
    if is_lock_stale(parsed.as_ref(), &lock_path) {
        return None;
    }
    parsed.or_else(|| {
        let modified_at = fs::metadata(&lock_path)
            .ok()
            .and_then(|m| m.modified().ok())
            .map(system_time_to_iso)
            .unwrap_or_default();
        Some(SyncFolderLockFile {
            lock_id: String::new(),
            device_id: "unknown".to_string(),
            host_name: "unknown".to_string(),
            pid: 0,
            acquired_at: modified_at,
            app_version: String::new(),
        })
    })
}

pub(crate) fn format_active_lock_error(lock: &SyncFolderLockFile) -> anyhow::Error {
    anyhow!(
        "同步文件夹当前正被其他设备或进程锁定（主机：{}，时间：{}）。请等待对方同步完成再试；若确认已异常中断，请等待 10 分钟或手动删除目录中的 {}",
        if lock.host_name.is_empty() {
            "unknown"
        } else {
            &lock.host_name
        },
        if lock.acquired_at.is_empty() {
            "unknown"
        } else {
            &lock.acquired_at
        },
        SYNC_LOCK_FILE_NAME
    )
}

/// RAII exclusive lock guard on `<sync_folder>/.orion-sync.lock`.
/// Releases the lock automatically on drop only if the lock file still belongs to this acquisition.
pub struct SyncFolderLockGuard {
    lock_path: PathBuf,
    lock_id: String,
}

impl SyncFolderLockGuard {
    pub fn acquire(sync_dir: &Path, device_id: &str) -> Result<Self> {
        let lock_path = sync_dir.join(SYNC_LOCK_FILE_NAME);
        let lock_id = Uuid::new_v4().to_string();
        let info = SyncFolderLockFile {
            lock_id: lock_id.clone(),
            device_id: device_id.to_string(),
            host_name: current_device_hostname(),
            pid: std::process::id(),
            acquired_at: db::now_iso(),
            app_version: env!("CARGO_PKG_VERSION").to_string(),
        };
        let payload = serde_json::to_vec_pretty(&info)?;

        for attempt in 0..2 {
            match OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&lock_path)
            {
                Ok(mut f) => {
                    if let Err(err) = f.write_all(&payload).and_then(|_| f.sync_all()) {
                        drop(f);
                        let _ = fs::remove_file(&lock_path);
                        return Err(err).with_context(|| {
                            format!("无法写入同步锁文件：{}", lock_path.display())
                        });
                    }
                    return Ok(Self { lock_path, lock_id });
                }
                Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {
                    if let Some(active) = read_active_lock_file(sync_dir) {
                        return Err(format_active_lock_error(&active));
                    }
                    // Stale lock — clear once and retry exclusive create
                    if attempt == 0 {
                        let _ = fs::remove_file(&lock_path);
                        continue;
                    }
                    return Err(anyhow!(
                        "同步锁文件 {} 存在冲突，请稍后重试",
                        SYNC_LOCK_FILE_NAME
                    ));
                }
                Err(err) => {
                    return Err(err).with_context(|| {
                        format!(
                            "无法在同步目录中创建锁文件（请检查目录写入权限或网盘状态）：{}",
                            sync_dir.display()
                        )
                    });
                }
            }
        }

        Err(anyhow!("无法获取同步文件夹锁，请稍后重试"))
    }
}

impl Drop for SyncFolderLockGuard {
    fn drop(&mut self) {
        if let Ok(bytes) = fs::read(&self.lock_path) {
            if let Ok(existing) = serde_json::from_slice::<SyncFolderLockFile>(&bytes) {
                if existing.lock_id == self.lock_id {
                    let _ = fs::remove_file(&self.lock_path);
                }
                return;
            }
        }
        // Only remove if it matches or cannot be parsed and still exists; avoid deleting someone else's valid lock
    }
}

fn is_icloud_placeholder_name(name: &str) -> bool {
    name.starts_with('.') && name.to_ascii_lowercase().ends_with(".icloud")
}

fn has_conflict_keyword(name_lower: &str) -> bool {
    name_lower.contains("conflicted copy")
        || name_lower.contains("sync-conflict")
        || name_lower.contains("conflict")
        || name_lower.contains("冲突")
        || name_lower.contains("副本")
}

fn is_root_duplicate_core_file(name: &str) -> bool {
    if name == SYNC_MANIFEST_FILE_NAME
        || name == SYNC_DATA_FILE_NAME
        || name == SYNC_LOCK_FILE_NAME
    {
        return false;
    }
    let lower = name.to_ascii_lowercase();
    let is_manifest_variant = lower.starts_with("manifest")
        && lower.ends_with(".json")
        && lower != SYNC_MANIFEST_FILE_NAME;
    let is_data_variant = lower.starts_with("orion-sync-data")
        && lower.ends_with(".json")
        && lower != SYNC_DATA_FILE_NAME;
    let is_lock_variant = lower.starts_with(".orion-sync")
        && lower.ends_with(".lock")
        && lower != SYNC_LOCK_FILE_NAME;
    is_manifest_variant || is_data_variant || is_lock_variant
}

fn scan_conflict_dir_recursive(
    root: &Path,
    current: &Path,
    depth: usize,
    is_root_level: bool,
    out: &mut Vec<SyncConflictFile>,
) {
    if depth > 4 {
        return;
    }
    let Ok(entries) = fs::read_dir(current) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if path.is_dir() {
            if is_root_level && name == SYNC_MEDIA_DIR_NAME {
                scan_conflict_dir_recursive(root, &path, depth + 1, false, out);
            } else if !is_root_level {
                scan_conflict_dir_recursive(root, &path, depth + 1, false, out);
            }
            continue;
        }
        if !path.is_file() {
            continue;
        }
        // Ignore our own transient hidden temp files if any exist transiently
        if name.starts_with(".orion-tmp-") && name.ends_with(".tmp") {
            continue;
        }

        let lower = name.to_ascii_lowercase();
        let kind = if is_icloud_placeholder_name(name) {
            Some("icloud_placeholder")
        } else if has_conflict_keyword(&lower)
            || (is_root_level && is_root_duplicate_core_file(name))
        {
            Some("conflict_copy")
        } else {
            None
        };

        if let Some(kind_str) = kind {
            let meta = fs::metadata(&path).ok();
            let size_bytes = meta.as_ref().map(|m| m.len()).unwrap_or(0);
            let modified_at = meta
                .and_then(|m| m.modified().ok())
                .map(system_time_to_iso)
                .unwrap_or_default();
            let rel = path
                .strip_prefix(root)
                .map(|p| p.to_string_lossy().replace('\\', "/"))
                .unwrap_or_else(|_| name.to_string());
            out.push(SyncConflictFile {
                relative_path: rel,
                full_path: path.to_string_lossy().into_owned(),
                size_bytes,
                modified_at,
                kind: kind_str.to_string(),
            });
        }
    }
}

/// Scans the sync folder root and `media/` subtree for cloud-drive conflict copies
/// (OneDrive, Dropbox, iCloud Drive, Syncthing, Nutstore) and un-downloaded `.icloud` placeholders.
pub fn detect_sync_conflict_files(sync_dir: &Path) -> Vec<SyncConflictFile> {
    if !sync_dir.is_dir() {
        return Vec::new();
    }
    let mut found = Vec::new();
    scan_conflict_dir_recursive(sync_dir, sync_dir, 0, true, &mut found);
    found.sort_by(|a, b| a.relative_path.cmp(&b.relative_path));
    found
}

fn check_dir_writable_non_destructive(dir: &Path) -> bool {
    let probe = dir.join(format!(".orion-write-probe.{}.tmp", &Uuid::new_v4().simple().to_string()[..8]));
    match OpenOptions::new().write(true).create_new(true).open(&probe) {
        Ok(f) => {
            drop(f);
            let _ = fs::remove_file(&probe);
            true
        }
        Err(_) => false,
    }
}

/// Inspects a configured sync folder without modifying any sync files.
pub fn inspect_sync_folder(sync_dir: &Path, data_dir: &Path) -> (SyncFolderPackageInfo, Vec<SyncConflictFile>) {
    let mut info = SyncFolderPackageInfo::default();

    if let Err(err) = validate_sync_folder_path(sync_dir, data_dir) {
        info.exists = sync_dir.exists();
        info.accessible = false;
        info.writable = false;
        info.integrity_error = Some(err.to_string());
        return (info, Vec::new());
    }

    info.exists = true;
    info.accessible = true;
    info.writable = check_dir_writable_non_destructive(sync_dir);
    info.active_lock = read_active_lock_file(sync_dir);

    let conflicts = detect_sync_conflict_files(sync_dir);

    let manifest_path = sync_dir.join(SYNC_MANIFEST_FILE_NAME);
    let data_path = sync_dir.join(SYNC_DATA_FILE_NAME);
    let manifest_exists = manifest_path.is_file();
    let data_exists = data_path.is_file();

    info.has_sync_package = manifest_exists || data_exists;
    if data_exists {
        info.data_size_bytes = fs::metadata(&data_path).ok().map(|m| m.len());
    }

    if !info.has_sync_package {
        return (info, conflicts);
    }

    if manifest_exists {
        match fs::read(&manifest_path) {
            Ok(bytes) => match serde_json::from_slice::<FolderSyncManifest>(&bytes) {
                Ok(manifest) => {
                    info.schema_version = Some(manifest.schema_version);
                    if !manifest.updated_at.trim().is_empty() {
                        info.updated_at = Some(manifest.updated_at.clone());
                    }
                    if !manifest.last_device_id.trim().is_empty() {
                        info.last_device_id = Some(manifest.last_device_id.clone());
                    }
                    if !manifest.last_device_name.trim().is_empty() {
                        info.last_device_name = Some(manifest.last_device_name.clone());
                    }
                    if !manifest.last_device_os.trim().is_empty() {
                        info.last_device_os = Some(manifest.last_device_os.clone());
                    }
                    info.total_records = Some(manifest.total_records);
                    info.media_count = Some(manifest.media.len());

                    if manifest.schema_version == 0
                        || manifest.schema_version > FOLDER_SYNC_SCHEMA_VERSION
                    {
                        info.manifest_valid = false;
                        info.integrity_error = Some(format!(
                            "同步清单版本不受支持 (schemaVersion={})，请先升级 Orion Studio",
                            manifest.schema_version
                        ));
                    } else if !data_exists {
                        info.manifest_valid = false;
                        info.integrity_error = Some(format!(
                            "检测到 {SYNC_MANIFEST_FILE_NAME} 但缺少 {SYNC_DATA_FILE_NAME}（网盘可能仍在同步中，请稍后再试）"
                        ));
                    } else if !manifest.data_sha256.trim().is_empty() {
                        match sha256_file_hex(&data_path) {
                            Ok((actual_sha, actual_size)) => {
                                info.data_size_bytes = Some(actual_size);
                                if actual_sha.eq_ignore_ascii_case(manifest.data_sha256.trim()) {
                                    info.manifest_valid = true;
                                } else {
                                    info.manifest_valid = false;
                                    info.integrity_error = Some(
                                        "清单与数据文件 SHA-256 校验不一致（网盘可能尚未完成同步），请等待网盘同步完成后重试".to_string(),
                                    );
                                }
                            }
                            Err(err) => {
                                info.manifest_valid = false;
                                info.integrity_error = Some(format!(
                                    "无法读取同步数据文件：{err}"
                                ));
                            }
                        }
                    } else {
                        info.manifest_valid = true;
                    }
                }
                Err(err) => {
                    info.manifest_valid = false;
                    info.integrity_error = Some(format!(
                        "{SYNC_MANIFEST_FILE_NAME} 格式损坏或尚未同步完成：{err}"
                    ));
                }
            },
            Err(err) => {
                info.manifest_valid = false;
                info.integrity_error = Some(format!("无法读取 {SYNC_MANIFEST_FILE_NAME}：{err}"));
            }
        }
    } else if data_exists {
        // Legacy or partial package without manifest.json
        info.manifest_valid = false;
        info.integrity_error = Some(format!(
            "仅检测到 {SYNC_DATA_FILE_NAME} 但缺少 {SYNC_MANIFEST_FILE_NAME}（网盘可能仍在同步中，请稍候；若已确认完整可稍后重试）"
        ));
    }

    (info, conflicts)
}

/// Reads and verifies the sync package (`manifest.json` + `orion-sync-data.json`) from `sync_dir`.
/// Returns:
/// - `Ok(None)` ONLY when the directory is genuinely empty of both `manifest.json` and `orion-sync-data.json`.
/// - `Err(...)` whenever files are partial, corrupted, hash-mismatched, or unreadable — ensuring
///   local data can NEVER be wiped by a half-synced cloud folder.
fn read_verified_remote_package(
    sync_dir: &Path,
) -> Result<Option<(FolderSyncManifest, SyncPayload)>> {
    let manifest_path = sync_dir.join(SYNC_MANIFEST_FILE_NAME);
    let data_path = sync_dir.join(SYNC_DATA_FILE_NAME);
    let manifest_exists = manifest_path.is_file();
    let data_exists = data_path.is_file();

    if !manifest_exists && !data_exists {
        return Ok(None);
    }

    if manifest_exists && !data_exists {
        return Err(anyhow!(
            "同步目录中存在 {SYNC_MANIFEST_FILE_NAME} 但缺少 {SYNC_DATA_FILE_NAME}（网盘可能尚未同步完成），已中止以保护本地数据"
        ));
    }

    if !manifest_exists && data_exists {
        return Err(anyhow!(
            "同步目录中存在 {SYNC_DATA_FILE_NAME} 但缺少 {SYNC_MANIFEST_FILE_NAME}（网盘可能正在同步半截文件），请等待网盘同步完成后重试"
        ));
    }

    let manifest_bytes = fs::read(&manifest_path)
        .with_context(|| format!("无法读取同步清单 {}", manifest_path.display()))?;
    let manifest: FolderSyncManifest = serde_json::from_slice(&manifest_bytes).map_err(|e| {
        anyhow!(
            "同步清单 {SYNC_MANIFEST_FILE_NAME} 解析失败（网盘可能正在传输或文件已损坏），已中止以保护本地数据：{e}"
        )
    })?;
    if manifest.schema_version == 0 || manifest.schema_version > FOLDER_SYNC_SCHEMA_VERSION {
        return Err(anyhow!(
            "同步清单版本不受支持 (schemaVersion={})，请先升级 Orion Studio",
            manifest.schema_version
        ));
    }

    let data_bytes = fs::read(&data_path)
        .with_context(|| format!("无法读取同步数据文件 {}", data_path.display()))?;

    if !manifest.data_sha256.trim().is_empty() {
        let actual_sha = sha256_bytes_hex(&data_bytes);
        if !actual_sha.eq_ignore_ascii_case(manifest.data_sha256.trim()) {
            return Err(anyhow!(
                "同步清单与数据文件 SHA-256 不一致（网盘可能仍在同步中，尚未达到一致快照），请等待网盘同步完成后重试"
            ));
        }
    }

    let payload: SyncPayload = serde_json::from_slice(&data_bytes).map_err(|e| {
        anyhow!(
            "同步数据文件 {SYNC_DATA_FILE_NAME} 解析失败（文件可能不完整或损坏），已中止以保护本地数据：{e}"
        )
    })?;

    Ok(Some((manifest, payload)))
}

/// Builds a compact, deterministic signature for a `FolderSyncManifest` used by lightweight
/// background polling to detect remote changes without downloading `orion-sync-data.json`.
pub(crate) fn build_manifest_signature(mf: &FolderSyncManifest) -> String {
    format!(
        "{}:{}:{}",
        mf.data_sha256.trim(),
        mf.updated_at.trim(),
        mf.media.len()
    )
}

/// Reads `<sync_dir>/manifest.json` and returns its compact signature if the file exists, parses
/// as valid JSON, and carries a non-empty `data_sha256`.
pub(crate) fn read_local_manifest_signature(sync_dir: &Path) -> Option<String> {
    let manifest_path = sync_dir.join(SYNC_MANIFEST_FILE_NAME);
    if !manifest_path.is_file() {
        return None;
    }
    let bytes = fs::read(&manifest_path).ok()?;
    let mf: FolderSyncManifest = serde_json::from_slice(&bytes).ok()?;
    if mf.data_sha256.trim().is_empty() {
        return None;
    }
    Some(build_manifest_signature(&mf))
}

// ============================================================
// Syncable Stats Helper
// ============================================================

pub fn compute_syncable_stats(conn: &Connection, data_dir: &Path) -> Result<SyncableStats> {
    let (payload, media_paths) = export_local_sync_payload(conn, data_dir)?;
    let mut table_counts = BTreeMap::new();
    let mut total_records = 0usize;
    for (table, rows) in &payload.tables {
        let len = rows.len();
        table_counts.insert(table.clone(), len);
        total_records += len;
    }

    let mut media_files_count = 0usize;
    let mut media_total_bytes = 0u64;
    for rel in &media_paths {
        if let Ok(local) = resolve_rel_path_to_local_pathbuf(rel, data_dir) {
            if let Ok(meta) = fs::metadata(&local) {
                if meta.is_file() {
                    media_files_count += 1;
                    media_total_bytes += meta.len();
                }
            }
        }
    }

    let backups_count = list_local_pre_sync_backups(data_dir)
        .map(|b| b.len())
        .unwrap_or(0);

    Ok(SyncableStats {
        total_records,
        table_counts,
        media_files_count,
        media_total_bytes,
        backups_count,
    })
}

// ============================================================
// Public Service Operations (Status, Folder Config, Open, Sync)
// ============================================================

pub fn get_status_inner(state: &AppState) -> Result<FolderSyncStatus> {
    let data_dir = resolve_data_dir_from_db_path(&state.db_path);
    let conn = state.lock_db()?;
    ensure_sync_tombstones_table(&conn)?;

    let folder_path = db::get_setting(&conn, SETTING_SYNC_FOLDER_PATH)?
        .unwrap_or_default()
        .trim()
        .to_string();
    let auto_sync = db::get_setting(&conn, SETTING_SYNC_AUTO_SYNC)?
        .map(|s| matches!(s.trim().to_ascii_lowercase().as_str(), "true" | "1"))
        .unwrap_or(false);
    let last_sync_at = db::get_setting(&conn, SETTING_SYNC_LAST_SYNC_AT)?
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let last_sync_summary = db::get_setting(&conn, SETTING_SYNC_LAST_SYNC_SUMMARY)?
        .and_then(|raw| serde_json::from_str::<FolderSyncSummary>(&raw).ok());
    let device_id = ensure_device_id(&conn)?;
    let syncable_stats = compute_syncable_stats(&conn, &data_dir).unwrap_or_default();

    let configured = !folder_path.is_empty();
    let (package_info, conflict_files) = if configured {
        inspect_sync_folder(Path::new(&folder_path), &data_dir)
    } else {
        (SyncFolderPackageInfo::default(), Vec::new())
    };

    Ok(FolderSyncStatus {
        configured,
        folder_path,
        auto_sync,
        device_id,
        last_sync_at,
        last_sync_summary,
        syncable_stats,
        package_info,
        conflict_files,
    })
}

pub fn set_sync_folder_inner(state: &AppState, raw_folder_path: &str) -> Result<FolderSyncStatus> {
    let data_dir = resolve_data_dir_from_db_path(&state.db_path);
    let trimmed = raw_folder_path.trim();

    if trimmed.is_empty() {
        let conn = state.lock_db()?;
        db::set_setting(&conn, SETTING_SYNC_FOLDER_PATH, "")?;
        db::set_setting(&conn, SETTING_SYNC_AUTO_SYNC, "false")?;
        drop(conn);
        state.auto_sync.notify_config_changed();
        return get_status_inner(state);
    }

    let validated = validate_sync_folder_path(Path::new(trimmed), &data_dir)?;
    let normalized_display = strip_windows_verbatim_prefix(&validated.to_string_lossy()).to_string();

    {
        let conn = state.lock_db()?;
        db::set_setting(&conn, SETTING_SYNC_FOLDER_PATH, &normalized_display)?;
    }

    state.auto_sync.notify_config_changed();
    get_status_inner(state)
}

pub fn set_auto_sync_inner(state: &AppState, enabled: bool) -> Result<FolderSyncStatus> {
    {
        let conn = state.lock_db()?;
        db::set_setting(
            &conn,
            SETTING_SYNC_AUTO_SYNC,
            if enabled { "true" } else { "false" },
        )?;
    }
    state.auto_sync.notify_config_changed();
    get_status_inner(state)
}

pub fn open_sync_folder_in_file_manager(state: &AppState) -> Result<String> {
    let data_dir = resolve_data_dir_from_db_path(&state.db_path);
    let folder_path = {
        let conn = state.lock_db()?;
        db::get_setting(&conn, SETTING_SYNC_FOLDER_PATH)?
            .unwrap_or_default()
            .trim()
            .to_string()
    };
    if folder_path.is_empty() {
        return Err(anyhow!(
            "尚未配置同步文件夹，请先选择一个同步目录 / No sync folder configured yet"
        ));
    }
    let target = validate_sync_folder_path(Path::new(&folder_path), &data_dir)?;

    #[cfg(windows)]
    {
        std::process::Command::new("explorer.exe")
            .arg(&target)
            .spawn()
            .map_err(|e| anyhow!("无法在资源管理器打开同步文件夹: {e}"))?;
    }

    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(&target)
            .spawn()
            .map_err(|e| anyhow!("无法在 Finder 打开同步文件夹: {e}"))?;
    }

    #[cfg(all(not(windows), not(target_os = "macos")))]
    {
        std::process::Command::new("xdg-open")
            .arg(&target)
            .spawn()
            .map_err(|e| anyhow!("无法打开同步文件夹: {e}"))?;
    }

    Ok(folder_path)
}

pub(crate) fn emit_progress(
    app: Option<&AppHandle>,
    stage: &str,
    message: impl Into<String>,
    current: usize,
    total: usize,
) {
    if let Some(handle) = app {
        let _ = handle.emit(
            SYNC_EVENT_PROGRESS,
            SyncProgressEvent {
                stage: stage.to_string(),
                message: message.into(),
                current,
                total,
            },
        );
    }
}

/// Core testable folder sync routine operating directly on `Connection` + `data_dir` + `sync_dir`.
///
/// Safety guarantees:
/// - Validates `sync_dir` exists, is readable, and is not `data_dir` or its parent/child.
/// - Checks/acquires `.orion-sync.lock` to prevent concurrent multi-device corruption.
/// - Verifies `manifest.json` + `orion-sync-data.json` SHA-256 consistency before touching local DB.
/// - Always creates a local `VACUUM INTO` backup before mutating SQLite (Push never mutates local DB).
/// - Writes media files first, then `orion-sync-data.json`, then `manifest.json` LAST — all via
///   same-directory temp files + `sync_all()` + atomic rename.
pub fn sync_folder_with_conn(
    conn: &mut Connection,
    data_dir: &Path,
    sync_dir: &Path,
    mode: SyncMode,
    app: Option<&AppHandle>,
) -> Result<FolderSyncResult> {
    emit_progress(app, "folder", "正在检查同步文件夹可用性与完整性...", 0, 5);
    let validated_dir = validate_sync_folder_path(sync_dir, data_dir)?;
    let device_id = ensure_device_id(conn)?;

    // Acquire exclusive lock for write modes; check active lock for read-only Pull mode
    let _lock_guard: Option<SyncFolderLockGuard> = match mode {
        SyncMode::SmartMerge | SyncMode::Push => {
            Some(SyncFolderLockGuard::acquire(&validated_dir, &device_id)?)
        }
        SyncMode::Pull => {
            if let Some(active) = read_active_lock_file(&validated_dir) {
                return Err(format_active_lock_error(&active));
            }
            None
        }
    };

    emit_progress(app, "read", "正在读取同步文件夹清单与数据...", 1, 5);
    let remote_pkg = match mode {
        SyncMode::SmartMerge | SyncMode::Pull => read_verified_remote_package(&validated_dir)?,
        SyncMode::Push => {
            // For Push, read existing manifest if valid to reuse SHA-256 cache (non-fatal if absent/corrupt)
            let mf_path = validated_dir.join(SYNC_MANIFEST_FILE_NAME);
            if mf_path.is_file() {
                fs::read(&mf_path)
                    .ok()
                    .and_then(|b| serde_json::from_slice::<FolderSyncManifest>(&b).ok())
                    .map(|mf| {
                        (
                            mf,
                            SyncPayload {
                                schema_version: FOLDER_SYNC_SCHEMA_VERSION,
                                exported_at: String::new(),
                                device_id: String::new(),
                                app_version: String::new(),
                                tables: BTreeMap::new(),
                                tombstones: Vec::new(),
                            },
                        )
                    })
            } else {
                None
            }
        }
    };

    let mut remote_manifest = remote_pkg
        .as_ref()
        .map(|(m, _)| m.clone())
        .unwrap_or_default();
    let had_remote_package = remote_pkg.is_some();

    let mut backup_path_str: Option<String> = None;
    let mut pushed_records = 0usize;
    let mut pulled_records = 0usize;
    let mut deleted_locally = 0usize;
    let mut deleted_remotely = 0usize;
    let mut media_uploaded = 0usize;
    let mut media_downloaded = 0usize;
    let mut media_skipped = 0usize;

    let final_payload: SyncPayload;
    let target_media_paths: BTreeSet<String>;
    let mut should_write_folder_db: bool;

    match mode {
        SyncMode::Push => {
            emit_progress(app, "merge", "正在打包本地数据快照...", 2, 5);
            let (local_payload, media_set) = export_local_sync_payload(conn, data_dir)?;
            pushed_records = local_payload.tables.values().map(Vec::len).sum();
            final_payload = local_payload;
            target_media_paths = media_set;
            should_write_folder_db = true;
        }
        SyncMode::Pull => {
            let Some((_, remote_p)) = remote_pkg else {
                return Err(anyhow!(
                    "同步文件夹中尚未发现同步包（请先在源设备执行一次「立即双向同步」或「推送至文件夹」）"
                ));
            };
            emit_progress(app, "backup", "正在创建同步前本地安全备份...", 2, 5);
            let bp = create_pre_sync_backup(conn, data_dir)?;
            backup_path_str = Some(bp.to_string_lossy().into_owned());

            emit_progress(app, "merge", "正在从同步文件夹恢复数据到本地数据库...", 3, 5);
            let _ = apply_sync_payload_to_local_db(conn, &remote_p, data_dir)?;
            pulled_records = remote_p.tables.values().map(Vec::len).sum();
            target_media_paths = collect_media_paths_from_payload(&remote_p, data_dir);
            final_payload = remote_p;
            should_write_folder_db = false;
        }
        SyncMode::SmartMerge => {
            emit_progress(app, "merge", "正在导出并智能合并双端记录...", 2, 5);
            let (local_payload, local_media) = export_local_sync_payload(conn, data_dir)?;

            if let Some((_, remote_p)) = remote_pkg {
                let (merged, mstats) = merge_sync_payloads(&local_payload, &remote_p, &device_id);
                pushed_records = mstats.pushed_records;
                pulled_records = mstats.pulled_records;
                deleted_locally = mstats.deleted_locally;
                deleted_remotely = mstats.deleted_remotely;

                let local_tombstones_changed = merged.tombstones != local_payload.tombstones;
                let remote_tombstones_changed = merged.tombstones != remote_p.tombstones;

                if pulled_records > 0 || deleted_locally > 0 {
                    emit_progress(app, "backup", "正在创建同步前本地安全备份...", 3, 5);
                    let bp = create_pre_sync_backup(conn, data_dir)?;
                    backup_path_str = Some(bp.to_string_lossy().into_owned());
                    let _ = apply_sync_payload_to_local_db(conn, &merged, data_dir)?;
                } else if local_tombstones_changed {
                    replace_local_tombstones(conn, &merged.tombstones)?;
                }

                target_media_paths = collect_media_paths_from_payload(&merged, data_dir);
                should_write_folder_db =
                    pushed_records > 0 || deleted_remotely > 0 || remote_tombstones_changed;
                final_payload = merged;
            } else {
                // First sync into an empty sync folder
                pushed_records = local_payload.tables.values().map(Vec::len).sum();
                target_media_paths = local_media;
                final_payload = local_payload;
                should_write_folder_db = true;
            }
        }
    }

    // Incremental SHA-256 Media Sync (Local data_dir <-> <sync_dir>/media/)
    let media_total = target_media_paths.len();
    for (idx, rel_path) in target_media_paths.iter().enumerate() {
        let local_path = match resolve_rel_path_to_local_pathbuf(rel_path, data_dir) {
            Ok(p) => p,
            Err(_) => continue,
        };
        let (sync_rel_path, folder_media_path) =
            match resolve_sync_folder_media_path(&validated_dir, rel_path) {
                Ok(pair) => pair,
                Err(_) => continue,
            };

        let local_info = if local_path.is_file() {
            let meta_len = fs::metadata(&local_path).map(|m| m.len()).unwrap_or(0);
            if meta_len > 0 && meta_len <= MAX_MEDIA_FILE_BYTES {
                sha256_file_hex(&local_path)
                    .ok()
                    .map(|(sha, sz)| (sha, sz, fs::metadata(&local_path).ok().and_then(|m| m.modified().ok())))
            } else {
                None
            }
        } else {
            None
        };

        let folder_info = if folder_media_path.is_file() {
            let meta_len = fs::metadata(&folder_media_path).map(|m| m.len()).unwrap_or(0);
            if meta_len > 0 && meta_len <= MAX_MEDIA_FILE_BYTES {
                sha256_file_hex(&folder_media_path).ok().map(|(sha, sz)| {
                    (
                        sha,
                        sz,
                        fs::metadata(&folder_media_path).ok().and_then(|m| m.modified().ok()),
                    )
                })
            } else {
                None
            }
        } else {
            None
        };

        // Ensure manifest reflects real disk hash if file already exists in folder
        let manifest_expected_sha = remote_manifest
            .media
            .get(rel_path)
            .map(|e| e.sha256.clone())
            .filter(|s| !s.is_empty());

        match mode {
            SyncMode::Pull => {
                if let Some((folder_sha, folder_size, _)) = folder_info {
                    // Guard against truncated cloud-drive download if manifest records an expected hash
                    if let Some(ref exp_sha) = manifest_expected_sha {
                        if !exp_sha.eq_ignore_ascii_case(&folder_sha) {
                            continue;
                        }
                    }
                    let same = local_info
                        .as_ref()
                        .map(|(h, _, _)| h == &folder_sha)
                        .unwrap_or(false);
                    if same {
                        media_skipped += 1;
                    } else if folder_size <= MAX_MEDIA_FILE_BYTES {
                        emit_progress(
                            app,
                            "media_download",
                            format!("正在同步附件到本地 ({}/{})...", idx + 1, media_total),
                            idx + 1,
                            media_total.max(1),
                        );
                        let bytes = fs::read(&folder_media_path)?;
                        atomic_write_bytes_same_dir(&local_path, &bytes)?;
                        media_downloaded += 1;
                    }
                }
            }
            SyncMode::Push => {
                if let Some((local_sha, local_size, _)) = local_info {
                    let same = folder_info
                        .as_ref()
                        .map(|(h, _, _)| h == &local_sha)
                        .unwrap_or(false);
                    if same {
                        remote_manifest.media.insert(
                            rel_path.clone(),
                            FolderMediaEntry {
                                sync_rel_path,
                                sha256: local_sha,
                                size_bytes: local_size,
                                updated_at: remote_manifest
                                    .media
                                    .get(rel_path)
                                    .map(|e| e.updated_at.clone())
                                    .filter(|s| !s.is_empty())
                                    .unwrap_or_else(db::now_iso),
                            },
                        );
                        media_skipped += 1;
                    } else {
                        emit_progress(
                            app,
                            "media_upload",
                            format!("正在写入附件到同步目录 ({}/{})...", idx + 1, media_total),
                            idx + 1,
                            media_total.max(1),
                        );
                        let bytes = fs::read(&local_path)?;
                        atomic_write_bytes_same_dir(&folder_media_path, &bytes)?;
                        remote_manifest.media.insert(
                            rel_path.clone(),
                            FolderMediaEntry {
                                sync_rel_path,
                                sha256: local_sha,
                                size_bytes: local_size,
                                updated_at: db::now_iso(),
                            },
                        );
                        media_uploaded += 1;
                    }
                }
            }
            SyncMode::SmartMerge => match (local_info, folder_info) {
                (Some((local_sha, local_size, _)), Some((folder_sha, _, _)))
                    if local_sha == folder_sha =>
                {
                    let need_manifest_refresh = remote_manifest
                        .media
                        .get(rel_path)
                        .map(|e| e.sha256 != local_sha || e.sync_rel_path != sync_rel_path)
                        .unwrap_or(true);
                    if need_manifest_refresh {
                        remote_manifest.media.insert(
                            rel_path.clone(),
                            FolderMediaEntry {
                                sync_rel_path,
                                sha256: local_sha,
                                size_bytes: local_size,
                                updated_at: db::now_iso(),
                            },
                        );
                        should_write_folder_db = true;
                    }
                    media_skipped += 1;
                }
                (None, Some((folder_sha, folder_size, _))) => {
                    if let Some(ref exp_sha) = manifest_expected_sha {
                        if !exp_sha.eq_ignore_ascii_case(&folder_sha) {
                            continue;
                        }
                    }
                    if folder_size <= MAX_MEDIA_FILE_BYTES {
                        emit_progress(
                            app,
                            "media_download",
                            format!("正在补全缺失附件 ({}/{})...", idx + 1, media_total),
                            idx + 1,
                            media_total.max(1),
                        );
                        let bytes = fs::read(&folder_media_path)?;
                        atomic_write_bytes_same_dir(&local_path, &bytes)?;
                        media_downloaded += 1;
                    }
                }
                (Some((local_sha, local_size, _)), None) => {
                    emit_progress(
                        app,
                        "media_upload",
                        format!("正在复制新增附件到同步目录 ({}/{})...", idx + 1, media_total),
                        idx + 1,
                        media_total.max(1),
                    );
                    let bytes = fs::read(&local_path)?;
                    atomic_write_bytes_same_dir(&folder_media_path, &bytes)?;
                    remote_manifest.media.insert(
                        rel_path.clone(),
                        FolderMediaEntry {
                            sync_rel_path,
                            sha256: local_sha,
                            size_bytes: local_size,
                            updated_at: db::now_iso(),
                        },
                    );
                    media_uploaded += 1;
                    should_write_folder_db = true;
                }
                (
                    Some((local_sha, local_size, local_mtime)),
                    Some((folder_sha, folder_size, folder_mtime)),
                ) => {
                    // Both sides have different content for the same relative path: pick newer mtime
                    let folder_is_newer = match (local_mtime, folder_mtime) {
                        (Some(lm), Some(fm)) => fm > lm,
                        (None, Some(_)) => true,
                        _ => false,
                    };
                    if folder_is_newer && folder_size <= MAX_MEDIA_FILE_BYTES {
                        emit_progress(
                            app,
                            "media_download",
                            format!("正在更新变更附件 ({}/{})...", idx + 1, media_total),
                            idx + 1,
                            media_total.max(1),
                        );
                        let bytes = fs::read(&folder_media_path)?;
                        atomic_write_bytes_same_dir(&local_path, &bytes)?;
                        let manifest_stale = manifest_expected_sha
                            .as_deref()
                            .map(|s| !s.eq_ignore_ascii_case(&folder_sha))
                            .unwrap_or(true);
                        remote_manifest.media.insert(
                            rel_path.clone(),
                            FolderMediaEntry {
                                sync_rel_path,
                                sha256: folder_sha,
                                size_bytes: folder_size,
                                updated_at: db::now_iso(),
                            },
                        );
                        if manifest_stale {
                            should_write_folder_db = true;
                        }
                        media_downloaded += 1;
                    } else {
                        emit_progress(
                            app,
                            "media_upload",
                            format!("正在更新同步目录附件 ({}/{})...", idx + 1, media_total),
                            idx + 1,
                            media_total.max(1),
                        );
                        let bytes = fs::read(&local_path)?;
                        atomic_write_bytes_same_dir(&folder_media_path, &bytes)?;
                        remote_manifest.media.insert(
                            rel_path.clone(),
                            FolderMediaEntry {
                                sync_rel_path,
                                sha256: local_sha,
                                size_bytes: local_size,
                                updated_at: db::now_iso(),
                            },
                        );
                        media_uploaded += 1;
                        should_write_folder_db = true;
                    }
                }
                (None, None) => {}
            },
        }
    }

    let total_records: usize = final_payload.tables.values().map(Vec::len).sum();
    let synced_at = db::now_iso();

    // Write `orion-sync-data.json` FIRST, then `manifest.json` LAST via same-dir atomic rename
    if should_write_folder_db || (mode == SyncMode::SmartMerge && !had_remote_package) {
        emit_progress(app, "write", "正在原子写入同步数据与清单...", 4, 5);
        let data_bytes = serde_json::to_vec(&final_payload)
            .context("Failed serializing sync payload JSON")?;
        let data_sha = sha256_bytes_hex(&data_bytes);

        // Keep only referenced media entries in the newly written manifest
        remote_manifest
            .media
            .retain(|k, _| target_media_paths.contains(k));

        let data_path = validated_dir.join(SYNC_DATA_FILE_NAME);
        atomic_write_bytes_same_dir(&data_path, &data_bytes)?;

        remote_manifest.schema_version = FOLDER_SYNC_SCHEMA_VERSION;
        remote_manifest.updated_at = synced_at.clone();
        remote_manifest.last_device_id = final_payload.device_id.clone();
        remote_manifest.last_device_name = current_device_hostname();
        remote_manifest.last_device_os = current_device_os_label().to_string();
        remote_manifest.data_file = SYNC_DATA_FILE_NAME.to_string();
        remote_manifest.data_sha256 = data_sha;
        remote_manifest.total_records = total_records;

        let manifest_bytes = serde_json::to_vec_pretty(&remote_manifest)
            .context("Failed serializing manifest.json")?;
        let manifest_path = validated_dir.join(SYNC_MANIFEST_FILE_NAME);
        atomic_write_bytes_same_dir(&manifest_path, &manifest_bytes)?;
    }

    let conflict_files = detect_sync_conflict_files(&validated_dir);
    let folder_path_str =
        strip_windows_verbatim_prefix(&validated_dir.to_string_lossy()).to_string();

    let message = match mode {
        SyncMode::SmartMerge => format!(
            "双向同步完成：共 {total_records} 条记录（推送 {pushed_records} / 拉取 {pulled_records}），附件写入 {media_uploaded} / 拉取 {media_downloaded} / 跳过 {media_skipped}"
        ),
        SyncMode::Push => format!(
            "已推送至同步文件夹：共 {total_records} 条记录，附件写入 {media_uploaded} / 跳过 {media_skipped}"
        ),
        SyncMode::Pull => format!(
            "已从同步文件夹恢复：共 {total_records} 条记录，附件拉取 {media_downloaded} / 跳过 {media_skipped}"
        ),
    };

    let summary = FolderSyncSummary {
        mode: mode.as_str().to_string(),
        synced_at: synced_at.clone(),
        pushed_records,
        pulled_records,
        deleted_locally,
        deleted_remotely,
        media_uploaded,
        media_downloaded,
        media_skipped,
        total_records,
        backup_path: backup_path_str.clone(),
        message: message.clone(),
    };

    db::set_setting(conn, SETTING_SYNC_LAST_SYNC_AT, &synced_at)?;
    if let Ok(json_str) = serde_json::to_string(&summary) {
        db::set_setting(conn, SETTING_SYNC_LAST_SYNC_SUMMARY, &json_str)?;
    }

    emit_progress(app, "done", &message, 5, 5);

    Ok(FolderSyncResult {
        ok: true,
        mode: mode.as_str().to_string(),
        synced_at,
        pushed_records,
        pulled_records,
        deleted_locally,
        deleted_remotely,
        media_uploaded,
        media_downloaded,
        media_skipped,
        total_records,
        backup_path: backup_path_str,
        folder_path: folder_path_str,
        conflict_files,
        message,
    })
}

/// Top-level async entry point invoked by the Tauri `sync_now` command.
pub async fn sync_now(
    app: &AppHandle,
    state: &AppState,
    mode: SyncMode,
) -> Result<FolderSyncResult> {
    let _sync_guard = sync_operation_lock().lock().await;
    let data_dir = resolve_data_dir_from_db_path(&state.db_path);

    let folder_path = {
        let conn = state.lock_db()?;
        db::get_setting(&conn, SETTING_SYNC_FOLDER_PATH)?
            .unwrap_or_default()
            .trim()
            .to_string()
    };

    if folder_path.is_empty() {
        return Err(anyhow!(
            "尚未选择同步文件夹，请先在设置中指定一个本地同步目录 / Please select a local sync folder first"
        ));
    }

    let sync_dir = PathBuf::from(&folder_path);
    let result = {
        let mut conn = state.lock_db()?;
        sync_folder_with_conn(&mut conn, &data_dir, &sync_dir, mode, Some(app))?
    };
    let remote_sig = read_local_manifest_signature(&sync_dir);
    state
        .auto_sync
        .record_sync_completed_from_state(state, remote_sig);
    let _ = state.auto_sync.emit_runtime_state(app, state);
    Ok(result)
}

// ============================================================
// Comprehensive Unit Tests
// ============================================================

#[cfg(test)]
mod tests {
    use super::*;

    fn make_temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "orion_folder_sync_test_{tag}_{}",
            Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn setup_test_db() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        db::init_db(&conn).unwrap();
        ensure_sync_tombstones_table(&conn).unwrap();
        let cols = table_columns(&conn, "lab_daily_notes").unwrap();
        if !cols.iter().any(|c| c.eq_ignore_ascii_case("images_json")) {
            conn.execute(
                "ALTER TABLE lab_daily_notes ADD COLUMN images_json TEXT NOT NULL DEFAULT '[]'",
                [],
            )
            .unwrap();
        }
        conn
    }

    #[test]
    fn test_validate_sync_folder_rejects_data_dir_self_parent_and_child() {
        let root = make_temp_dir("path_guard");
        let data_dir = root.join("AppData").join("OrionStudio");
        let child_dir = data_dir.join("media");
        let grandchild_dir = data_dir.join("backups").join("nested");
        let sibling_sync_dir = root.join("OneDrive").join("OrionSync");
        let some_file = root.join("not_a_dir.txt");

        fs::create_dir_all(&child_dir).unwrap();
        fs::create_dir_all(&grandchild_dir).unwrap();
        fs::create_dir_all(&sibling_sync_dir).unwrap();
        fs::write(&some_file, b"hello").unwrap();

        // Self -> rejected
        assert!(validate_sync_folder_path(&data_dir, &data_dir).is_err());
        // Direct parent -> rejected
        assert!(validate_sync_folder_path(data_dir.parent().unwrap(), &data_dir).is_err());
        // Grandparent / ancestor -> rejected
        assert!(validate_sync_folder_path(&root, &data_dir).is_err());
        // Child -> rejected
        assert!(validate_sync_folder_path(&child_dir, &data_dir).is_err());
        // Grandchild -> rejected
        assert!(validate_sync_folder_path(&grandchild_dir, &data_dir).is_err());
        // File instead of dir -> rejected
        assert!(validate_sync_folder_path(&some_file, &data_dir).is_err());
        // Missing / unmounted path -> rejected
        assert!(validate_sync_folder_path(&root.join("UnmountedDrive"), &data_dir).is_err());
        // Relative path -> rejected
        assert!(validate_sync_folder_path(Path::new("relative/sync"), &data_dir).is_err());
        // Independent sibling folder -> allowed
        assert!(validate_sync_folder_path(&sibling_sync_dir, &data_dir).is_ok());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn test_cross_os_path_normalization_and_lab_images_json() {
        let win_data_dir = Path::new(r"C:\Users\Alice\AppData\Local\OrionStudio");
        let mac_data_dir = Path::new("/Users/alice/Library/Application Support/OrionStudio");

        // Windows absolute -> POSIX relative
        assert_eq!(
            normalize_path_for_sync(
                r"C:\Users\Alice\AppData\Local\OrionStudio\media\lab_notes\ln_001.png",
                win_data_dir
            )
            .as_deref(),
            Some("media/lab_notes/ln_001.png")
        );
        // Case-insensitive Windows prefix match + verbatim prefix
        assert_eq!(
            normalize_path_for_sync(
                r"\\?\c:\users\alice\appdata\local\orionstudio\media\expenses\dn_01.pdf",
                win_data_dir
            )
            .as_deref(),
            Some("media/expenses/dn_01.pdf")
        );
        // macOS absolute -> POSIX relative
        assert_eq!(
            normalize_path_for_sync(
                "/Users/alice/Library/Application Support/OrionStudio/cache/avatars/scholar_abc.jpg",
                mac_data_dir
            )
            .as_deref(),
            Some("cache/avatars/scholar_abc.jpg")
        );
        // Remote URLs and external paths are ignored
        assert_eq!(
            normalize_path_for_sync("https://example.com/avatar.png", win_data_dir),
            None
        );
        assert_eq!(
            normalize_path_for_sync(r"D:\External\photo.png", win_data_dir),
            None
        );
        // Path traversal is rejected
        assert!(!is_safe_sync_media_rel_path("media/../orion.db"));
        assert!(!is_safe_sync_media_rel_path("../orion.db"));
        assert!(!is_safe_sync_media_rel_path("/etc/passwd"));

        // Sync folder media mapping keeps all media under `media/`
        assert_eq!(
            sync_folder_media_rel_for_local_rel("media/lab_notes/ln_001.png").unwrap(),
            "media/lab_notes/ln_001.png"
        );
        assert_eq!(
            sync_folder_media_rel_for_local_rel("cache/avatars/scholar_abc.jpg").unwrap(),
            "media/avatars/scholar_abc.jpg"
        );

        // Resolve relative -> local OS path
        let resolved_mac = resolve_synced_path_to_local("media/lab_notes/ln_001.png", mac_data_dir);
        assert_eq!(
            PathBuf::from(&resolved_mac),
            mac_data_dir.join("media").join("lab_notes").join("ln_001.png")
        );

        // lab_daily_notes.images_json round-trip Windows -> Relative -> macOS
        let win_images_json = serde_json::json!([
            {
                "id": "img-1",
                "path": r"C:\Users\Alice\AppData\Local\OrionStudio\media\lab_notes\ln_wb.png",
                "caption": "WB band",
                "createdAt": "2026-12-03T10:00:00Z"
            }
        ])
        .to_string();

        let mut collected_export = BTreeSet::new();
        let rel_json =
            transform_lab_images_json(&win_images_json, win_data_dir, true, &mut collected_export);
        assert!(collected_export.contains("media/lab_notes/ln_wb.png"));
        assert!(rel_json.contains("\"media/lab_notes/ln_wb.png\""));
        assert!(!rel_json.contains("AppData"));

        let mut collected_import = BTreeSet::new();
        let mac_json =
            transform_lab_images_json(&rel_json, mac_data_dir, false, &mut collected_import);
        let parsed: Value = serde_json::from_str(&mac_json).unwrap();
        let mac_path = parsed[0]["path"].as_str().unwrap();
        assert_eq!(
            PathBuf::from(mac_path),
            mac_data_dir.join("media").join("lab_notes").join("ln_wb.png")
        );
        assert_eq!(parsed[0]["caption"].as_str(), Some("WB band"));

        // UTF-8 CJK char boundary safety when straddling prefix length
        let cjk_straddling_path =
            r"D:\科研实验记录目录路径测试数据附件图片文件夹名称\receipt.pdf";
        assert_eq!(
            normalize_path_for_sync(
                cjk_straddling_path,
                Path::new(r"C:\Users\admin\AppData\Roaming\OrionStudio")
            ),
            None
        );
        let cjk_data_dir = PathBuf::from(r"D:\科研工作台\OrionStudio");
        let cjk_managed = r"D:\科研工作台\OrionStudio\media\lab_notes\实验凝胶.png";
        assert_eq!(
            normalize_path_for_sync(cjk_managed, &cjk_data_dir).as_deref(),
            Some("media/lab_notes/实验凝胶.png")
        );
    }

    #[test]
    fn test_app_settings_secret_and_machine_local_exclusion_filter() {
        for excluded in [
            "sync_folder_path",
            "sync_folder_auto_sync",
            "sync_folder_last_sync_at",
            "sync_folder_device_id",
            "gdrive_client_id",
            "gdrive_refresh_token",
            "zotero_api_key",
            "ncbi_api_key",
            "semantic_scholar_api_key",
            "openalex_api_key",
            "custom_api_key",
            "zotero_dir",
            "codex_path",
            "agy_path",
            "auto_start",
            "agy_cached_models_json",
            "future_unknown_secret",
            "some_oauth_token",
        ] {
            assert!(
                is_setting_excluded_from_sync(excluded),
                "Setting '{excluded}' MUST be excluded from folder sync"
            );
        }

        for included in [
            "theme",
            "contrast",
            "language",
            "nav_order",
            "user_name",
            "user_affiliation",
            "research_topics_keywords",
            "codex_model",
            "agy_model",
            "custom_api_base_url",
            "custom_api_model",
        ] {
            assert!(
                !is_setting_excluded_from_sync(included),
                "Setting '{included}' should be allowed to sync"
            );
        }
    }

    #[test]
    fn test_two_device_end_to_end_folder_sync_smart_merge_push_pull_and_media() {
        let root = make_temp_dir("e2e_two_dev");
        let dir_a = root.join("device_a_win");
        let dir_b = root.join("device_b_mac");
        let sync_dir = root.join("shared_cloud_folder");
        fs::create_dir_all(&dir_a).unwrap();
        fs::create_dir_all(&dir_b).unwrap();
        fs::create_dir_all(&sync_dir).unwrap();

        let mut conn_a = setup_test_db();
        let mut conn_b = setup_test_db();

        // Seed Device A machine-local paths & API keys (must NEVER be uploaded or overwritten)
        db::set_setting(&conn_a, "zotero_dir", r"D:\LocalA\Zotero").unwrap();
        db::set_setting(&conn_a, "custom_api_key", "sk-secret-device-a").unwrap();
        db::set_setting(&conn_a, SETTING_SYNC_FOLDER_PATH, &sync_dir.to_string_lossy()).unwrap();
        db::set_setting(&conn_a, "theme", "light").unwrap();
        conn_a
            .execute(
                "UPDATE app_settings SET updated_at = '2026-12-03T10:00:00Z' WHERE key = 'theme'",
                [],
            )
            .unwrap();

        // Seed Device A idea + lab daily note with image + scholar paper
        let img_a_path = dir_a.join("media").join("lab_notes").join("ln_from_a.png");
        fs::create_dir_all(img_a_path.parent().unwrap()).unwrap();
        fs::write(&img_a_path, b"\x89PNG-image-from-device-a").unwrap();
        let img_a_json = serde_json::json!([
            {"id": "img-a", "path": img_a_path.to_string_lossy(), "caption": "Gel A", "createdAt": "2026-12-01T10:00:00Z"}
        ])
        .to_string();

        conn_a
            .execute(
                "INSERT INTO ideas (id, title, content, status, research_line, tags_json, source, priority, organized_markdown, image_path, created_at, updated_at)
                 VALUES ('idea-1', 'Old Title A', 'body A', 'inbox', '', '[]', '', 'medium', '', '', '2026-12-01T00:00:00Z', '2026-12-02T08:00:00Z')",
                [],
            )
            .unwrap();
        conn_a
            .execute(
                "INSERT INTO lab_daily_notes (id, date, content, mentions_json, research_line, mood_tag, images_json, created_at, updated_at)
                 VALUES ('note-del', '2026-12-01', 'to be deleted by B', '[]', '', '', ?1, '2026-12-01T00:00:00Z', '2026-12-01T10:00:00Z')",
                params![img_a_json],
            )
            .unwrap();
        conn_a
            .execute(
                "INSERT INTO scholar_papers (id, external_id, title, is_read, is_starred, created_at)
                 VALUES ('p-a', 'W99999', 'Paper X', 1, 0, '2026-12-01T00:00:00Z')",
                [],
            )
            .unwrap();

        // Step 1: Device A performs initial SmartMerge into empty sync folder
        let res_a1 =
            sync_folder_with_conn(&mut conn_a, &dir_a, &sync_dir, SyncMode::SmartMerge, None)
                .unwrap();
        assert!(res_a1.ok);
        assert!(res_a1.pushed_records > 0);
        assert_eq!(res_a1.media_uploaded, 1);
        assert!(sync_dir.join(SYNC_MANIFEST_FILE_NAME).is_file());
        assert!(sync_dir.join(SYNC_DATA_FILE_NAME).is_file());
        assert!(sync_dir
            .join("media")
            .join("lab_notes")
            .join("ln_from_a.png")
            .is_file());
        // Lock must be released & no leftover .orion-tmp-* files
        assert!(!sync_dir.join(SYNC_LOCK_FILE_NAME).exists());
        let leftover_tmps: Vec<_> = fs::read_dir(&sync_dir)
            .unwrap()
            .flatten()
            .filter(|e| {
                e.file_name()
                    .to_string_lossy()
                    .starts_with(".orion-tmp-")
            })
            .collect();
        assert!(leftover_tmps.is_empty());

        // Verify exported JSON contains ZERO secrets or machine-local paths
        let raw_data = fs::read_to_string(sync_dir.join(SYNC_DATA_FILE_NAME)).unwrap();
        assert!(!raw_data.contains("sk-secret-device-a"));
        assert!(!raw_data.contains(r"D:\LocalA\Zotero"));

        // Step 2: Device B has its own local edits, tombstone for note-del, newer idea-1, new note-keep + image, and duplicate external_id paper
        db::set_setting(&conn_b, "zotero_dir", "/Users/bob/Zotero").unwrap();
        db::set_setting(&conn_b, "custom_api_key", "sk-secret-device-b").unwrap();
        db::set_setting(&conn_b, "theme", "dark").unwrap();
        conn_b
            .execute(
                "UPDATE app_settings SET updated_at = '2026-12-03T12:00:00Z' WHERE key = 'theme'",
                [],
            )
            .unwrap();
        conn_b
            .execute(
                "INSERT INTO ideas (id, title, content, status, research_line, tags_json, source, priority, organized_markdown, image_path, created_at, updated_at)
                 VALUES ('idea-1', 'New Title B', 'body B', 'kept', '', '[]', '', 'high', '', '', '2026-12-01T00:00:00Z', '2026-12-03T09:00:00Z')",
                [],
            )
            .unwrap();
        conn_b
            .execute(
                "INSERT INTO sync_tombstones (table_name, record_id, deleted_at)
                 VALUES ('lab_daily_notes', 'note-del', '2026-12-02T12:00:00Z')",
                [],
            )
            .unwrap();

        let img_b_path = dir_b.join("media").join("lab_notes").join("ln_from_b.png");
        fs::create_dir_all(img_b_path.parent().unwrap()).unwrap();
        fs::write(&img_b_path, b"\x89PNG-image-from-device-b").unwrap();
        let img_b_json = serde_json::json!([
            {"id": "img-b", "path": img_b_path.to_string_lossy(), "caption": "Gel B", "createdAt": "2026-12-03T01:00:00Z"}
        ])
        .to_string();
        conn_b
            .execute(
                "INSERT INTO lab_daily_notes (id, date, content, mentions_json, research_line, mood_tag, images_json, created_at, updated_at)
                 VALUES ('note-keep', '2026-12-03', 'from B', '[]', '', '', ?1, '2026-12-03T01:00:00Z', '2026-12-03T01:00:00Z')",
                params![img_b_json],
            )
            .unwrap();
        conn_b
            .execute(
                "INSERT INTO scholar_papers (id, external_id, title, is_read, is_starred, abstract_zh, created_at)
                 VALUES ('p-b', 'W99999', 'Paper X', 0, 1, '中文摘要', '2026-12-02T00:00:00Z')",
                [],
            )
            .unwrap();

        // Device B performs SmartMerge
        let res_b1 =
            sync_folder_with_conn(&mut conn_b, &dir_b, &sync_dir, SyncMode::SmartMerge, None)
                .unwrap();
        assert!(res_b1.ok);
        assert_eq!(res_b1.media_uploaded, 1);
        assert!(sync_dir
            .join("media")
            .join("lab_notes")
            .join("ln_from_b.png")
            .is_file());

        // Step 3: Device A performs SmartMerge again -> pulls B's newer idea-1, note-keep + image, deletes note-del, merges paper flags
        let res_a2 =
            sync_folder_with_conn(&mut conn_a, &dir_a, &sync_dir, SyncMode::SmartMerge, None)
                .unwrap();
        assert!(res_a2.ok);
        assert!(res_a2.pulled_records >= 2);
        assert!(res_a2.deleted_locally >= 1);
        assert_eq!(res_a2.media_downloaded, 1);
        assert!(res_a2.backup_path.is_some());
        assert!(PathBuf::from(res_a2.backup_path.as_ref().unwrap()).is_file());

        // Verify Device A downloaded B's image and remapped JSON path to Device A's data_dir
        assert!(dir_a
            .join("media")
            .join("lab_notes")
            .join("ln_from_b.png")
            .is_file());
        let keep_imgs_raw: String = conn_a
            .query_row(
                "SELECT images_json FROM lab_daily_notes WHERE id = 'note-keep'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        let keep_imgs: Value = serde_json::from_str(&keep_imgs_raw).unwrap();
        assert_eq!(
            PathBuf::from(keep_imgs[0]["path"].as_str().unwrap()),
            dir_a.join("media").join("lab_notes").join("ln_from_b.png")
        );

        // Verify note-del is gone, idea-1 updated, theme updated, local secrets untouched
        let note_del_exists: bool = conn_a
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM lab_daily_notes WHERE id = 'note-del')",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert!(!note_del_exists);
        let idea_title: String = conn_a
            .query_row("SELECT title FROM ideas WHERE id = 'idea-1'", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(idea_title, "New Title B");
        assert_eq!(
            db::get_setting(&conn_a, "theme").unwrap().as_deref(),
            Some("dark")
        );
        assert_eq!(
            db::get_setting(&conn_a, "zotero_dir").unwrap().as_deref(),
            Some(r"D:\LocalA\Zotero")
        );
        assert_eq!(
            db::get_setting(&conn_a, "custom_api_key").unwrap().as_deref(),
            Some("sk-secret-device-a")
        );

        // Verify scholar_papers external_id deduplication preserved BOTH flags + abstract_zh
        let (cnt, is_read, is_starred, abs_zh): (i64, i64, i64, String) = conn_a
            .query_row(
                "SELECT COUNT(*), MAX(is_read), MAX(is_starred), MAX(abstract_zh) FROM scholar_papers WHERE external_id = 'W99999'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .unwrap();
        assert_eq!((cnt, is_read, is_starred, abs_zh.as_str()), (1, 1, 1, "中文摘要"));

        // Step 4: Idempotent SmartMerge on Device A skips unchanged media
        let res_a3 =
            sync_folder_with_conn(&mut conn_a, &dir_a, &sync_dir, SyncMode::SmartMerge, None)
                .unwrap();
        assert_eq!(res_a3.pushed_records, 0);
        assert_eq!(res_a3.pulled_records, 0);
        assert_eq!(res_a3.media_uploaded, 0);
        assert_eq!(res_a3.media_downloaded, 0);
        assert_eq!(res_a3.media_skipped, 1);

        // Step 5: Pull into a brand-new Device C restores everything cleanly while keeping Device C's local secret
        let dir_c = root.join("device_c_fresh");
        fs::create_dir_all(&dir_c).unwrap();
        let mut conn_c = setup_test_db();
        db::set_setting(&conn_c, "custom_api_key", "sk-device-c-only").unwrap();
        let res_c =
            sync_folder_with_conn(&mut conn_c, &dir_c, &sync_dir, SyncMode::Pull, None).unwrap();
        assert!(res_c.ok);
        assert_eq!(res_c.media_downloaded, 1);
        assert!(dir_c
            .join("media")
            .join("lab_notes")
            .join("ln_from_b.png")
            .is_file());
        assert_eq!(
            db::get_setting(&conn_c, "custom_api_key").unwrap().as_deref(),
            Some("sk-device-c-only")
        );

        // Verify inspect_sync_folder reports healthy package
        let (pkg_info, conflicts) = inspect_sync_folder(&sync_dir, &dir_a);
        assert!(pkg_info.exists && pkg_info.accessible && pkg_info.writable);
        assert!(pkg_info.has_sync_package && pkg_info.manifest_valid);
        assert!(pkg_info.integrity_error.is_none());
        assert!(conflicts.is_empty());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn test_unmounted_or_missing_sync_folder_never_clears_local_db() {
        let root = make_temp_dir("unmounted_guard");
        let data_dir = root.join("data");
        let missing_sync_dir = root.join("disconnected_nas_volume");
        fs::create_dir_all(&data_dir).unwrap();

        let mut conn = setup_test_db();
        conn.execute(
            "INSERT INTO ideas (id, title, content, status, research_line, tags_json, source, priority, organized_markdown, image_path, created_at, updated_at)
             VALUES ('keep-me', 'Critical Research Idea', 'never lose this', 'kept', '', '[]', '', 'high', '', '', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z')",
            [],
        )
        .unwrap();

        for mode in [SyncMode::SmartMerge, SyncMode::Push, SyncMode::Pull] {
            let err =
                sync_folder_with_conn(&mut conn, &data_dir, &missing_sync_dir, mode, None)
                    .unwrap_err();
            assert!(
                err.to_string().contains("不存在") || err.to_string().contains("未挂载"),
                "Unexpected error for {mode:?}: {err}"
            );
        }

        // Verify local idea is completely untouched
        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM ideas WHERE id = 'keep-me'", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(count, 1);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn test_partial_or_hash_mismatched_sync_package_aborts_safely() {
        let root = make_temp_dir("integrity_guard");
        let data_dir = root.join("data");
        let sync_dir = root.join("sync");
        fs::create_dir_all(&data_dir).unwrap();
        fs::create_dir_all(&sync_dir).unwrap();

        let mut conn = setup_test_db();
        conn.execute(
            "INSERT INTO ideas (id, title, content, status, research_line, tags_json, source, priority, organized_markdown, image_path, created_at, updated_at)
             VALUES ('local-1', 'Local Idea', 'safe', 'kept', '', '[]', '', 'medium', '', '', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z')",
            [],
        )
        .unwrap();

        // First push valid package
        sync_folder_with_conn(&mut conn, &data_dir, &sync_dir, SyncMode::Push, None).unwrap();

        // Case 1: Cloud drive synced new orion-sync-data.json before manifest.json (SHA mismatch)
        let data_path = sync_dir.join(SYNC_DATA_FILE_NAME);
        let orig_data = fs::read(&data_path).unwrap();
        fs::write(&data_path, b"{\"schemaVersion\":1,\"exportedAt\":\"\",\"deviceId\":\"x\",\"appVersion\":\"1.6.1\",\"tables\":{},\"tombstones\":[]}").unwrap();

        let (pkg_bad_hash, _) = inspect_sync_folder(&sync_dir, &data_dir);
        assert!(pkg_bad_hash.has_sync_package);
        assert!(!pkg_bad_hash.manifest_valid);
        assert!(pkg_bad_hash.integrity_error.is_some());

        assert!(
            sync_folder_with_conn(&mut conn, &data_dir, &sync_dir, SyncMode::SmartMerge, None)
                .is_err()
        );
        assert!(
            sync_folder_with_conn(&mut conn, &data_dir, &sync_dir, SyncMode::Pull, None).is_err()
        );

        // Case 2: Truncated half-synced JSON in manifest.json
        fs::write(&data_path, &orig_data).unwrap();
        let mf_path = sync_dir.join(SYNC_MANIFEST_FILE_NAME);
        let orig_mf = fs::read(&mf_path).unwrap();
        fs::write(&mf_path, b"{\"schemaVersion\": 1, \"updated").unwrap();
        assert!(
            sync_folder_with_conn(&mut conn, &data_dir, &sync_dir, SyncMode::SmartMerge, None)
                .is_err()
        );

        // Case 3: manifest.json exists but orion-sync-data.json not yet downloaded
        fs::write(&mf_path, &orig_mf).unwrap();
        fs::remove_file(&data_path).unwrap();
        assert!(
            sync_folder_with_conn(&mut conn, &data_dir, &sync_dir, SyncMode::SmartMerge, None)
                .is_err()
        );

        // Local record must remain completely intact after all aborted attempts
        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM ideas WHERE id = 'local-1'", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(count, 1);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn test_sync_folder_lock_blocks_active_and_reclaims_stale() {
        let root = make_temp_dir("lock_guard");
        let data_dir = root.join("data");
        let sync_dir = root.join("sync");
        fs::create_dir_all(&data_dir).unwrap();
        fs::create_dir_all(&sync_dir).unwrap();

        let mut conn = setup_test_db();

        // 1. Active lock acquired by another device blocks SmartMerge, Push, and Pull
        let other_guard = SyncFolderLockGuard::acquire(&sync_dir, "other-device").unwrap();
        let (pkg_locked, _) = inspect_sync_folder(&sync_dir, &data_dir);
        assert!(pkg_locked.active_lock.is_some());

        for mode in [SyncMode::SmartMerge, SyncMode::Push, SyncMode::Pull] {
            let err =
                sync_folder_with_conn(&mut conn, &data_dir, &sync_dir, mode, None).unwrap_err();
            assert!(
                err.to_string().contains("锁定"),
                "Expected active lock error for {mode:?}, got: {err}"
            );
        }
        drop(other_guard);
        assert!(!sync_dir.join(SYNC_LOCK_FILE_NAME).exists());

        // 2. Stale lock (> 10 min old) is automatically reclaimed
        let stale_ts = (Utc::now() - chrono::Duration::seconds(STALE_LOCK_TTL_SECS + 120))
            .format("%Y-%m-%dT%H:%M:%SZ")
            .to_string();
        let stale_lock = SyncFolderLockFile {
            lock_id: "crashed-lock".to_string(),
            device_id: "crashed-device".to_string(),
            host_name: "OldLaptop".to_string(),
            pid: 99999,
            acquired_at: stale_ts,
            app_version: "1.6.1".to_string(),
        };
        fs::write(
            sync_dir.join(SYNC_LOCK_FILE_NAME),
            serde_json::to_vec_pretty(&stale_lock).unwrap(),
        )
        .unwrap();

        let res = sync_folder_with_conn(&mut conn, &data_dir, &sync_dir, SyncMode::Push, None)
            .unwrap();
        assert!(res.ok);
        assert!(!sync_dir.join(SYNC_LOCK_FILE_NAME).exists());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn test_conflict_copy_and_icloud_placeholder_detection() {
        let root = make_temp_dir("conflicts");
        let media_dir = root.join("media").join("lab_notes");
        fs::create_dir_all(&media_dir).unwrap();

        // Standard files must NOT trigger conflict warnings
        fs::write(root.join(SYNC_MANIFEST_FILE_NAME), b"{}").unwrap();
        fs::write(root.join(SYNC_DATA_FILE_NAME), b"{}").unwrap();
        fs::write(media_dir.join("ln_normal_001.png"), b"png").unwrap();

        assert!(detect_sync_conflict_files(&root).is_empty());

        // Cloud drive conflict copies & iCloud placeholder
        fs::write(
            root.join("orion-sync-data (Alice's conflicted copy 2026-12-03).json"),
            b"{}",
        )
        .unwrap();
        fs::write(root.join("manifest-DESKTOP-99A.json"), b"{}").unwrap();
        fs::write(
            root.join("orion-sync-data.sync-conflict-20261203-120000-ABCDEFG.json"),
            b"{}",
        )
        .unwrap();
        fs::write(root.join("manifest 2.json"), b"{}").unwrap();
        fs::write(media_dir.join("ln_normal_001 (冲突副本).png"), b"png").unwrap();
        fs::write(media_dir.join(".ln_cloud_only.png.icloud"), b"plist").unwrap();

        let detected = detect_sync_conflict_files(&root);
        assert_eq!(detected.len(), 6);
        assert!(detected
            .iter()
            .any(|f| f.kind == "icloud_placeholder" && f.relative_path.ends_with(".icloud")));
        assert_eq!(
            detected.iter().filter(|f| f.kind == "conflict_copy").count(),
            5
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn test_avatar_media_mapping_atomic_overwrite_and_zotero_session_dedup() {
        let root = make_temp_dir("avatar_and_session");
        let dir_a = root.join("dev_a");
        let dir_b = root.join("dev_b");
        let sync_dir = root.join("sync_folder");
        fs::create_dir_all(&dir_a).unwrap();
        fs::create_dir_all(&dir_b).unwrap();
        fs::create_dir_all(&sync_dir).unwrap();

        let mut conn_a = setup_test_db();
        let mut conn_b = setup_test_db();

        // Device A has a scholar with local cached avatar + zotero session/message
        let avatar_a = dir_a.join("cache").join("avatars").join("scholar_01.jpg");
        fs::create_dir_all(avatar_a.parent().unwrap()).unwrap();
        fs::write(&avatar_a, b"\xFF\xD8\xFF-avatar-bytes").unwrap();

        conn_a
            .execute(
                "INSERT INTO scholars (id, name, affiliation, avatar_url, created_at, updated_at)
                 VALUES ('sch-1', 'Alice', 'MIT', ?1, '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z')",
                params![avatar_a.to_string_lossy().as_ref()],
            )
            .unwrap();
        conn_a
            .execute(
                "INSERT INTO zotero_sessions (id, zotero_item_key, paper_title, created_at, updated_at)
                 VALUES ('sess-a', 'ITEMKEY1', 'Paper 1', '2026-12-01T00:00:00Z', '2026-12-01T08:00:00Z')",
                [],
            )
            .unwrap();
        conn_a
            .execute(
                "INSERT INTO zotero_messages (id, session_id, role, content, created_at)
                 VALUES ('msg-a1', 'sess-a', 'user', 'Question from A', '2026-12-01T08:01:00Z')",
                [],
            )
            .unwrap();

        // Device B has a newer session for the SAME zotero_item_key with a different session UUID
        conn_b
            .execute(
                "INSERT INTO zotero_sessions (id, zotero_item_key, paper_title, created_at, updated_at)
                 VALUES ('sess-b', 'ITEMKEY1', 'Paper 1 Updated', '2026-12-01T00:00:00Z', '2026-12-02T09:00:00Z')",
                [],
            )
            .unwrap();
        conn_b
            .execute(
                "INSERT INTO zotero_messages (id, session_id, role, content, created_at)
                 VALUES ('msg-b1', 'sess-b', 'assistant', 'Answer from B', '2026-12-02T09:01:00Z')",
                [],
            )
            .unwrap();

        // Sync A -> folder -> B
        sync_folder_with_conn(&mut conn_a, &dir_a, &sync_dir, SyncMode::SmartMerge, None).unwrap();
        // Avatar is stored neatly inside `<sync_dir>/media/avatars/scholar_01.jpg`
        assert!(sync_dir
            .join("media")
            .join("avatars")
            .join("scholar_01.jpg")
            .is_file());

        // Atomic overwrite test: manifest & data hash stay consistent after second push
        let res_b =
            sync_folder_with_conn(&mut conn_b, &dir_b, &sync_dir, SyncMode::SmartMerge, None)
                .unwrap();
        assert!(res_b.ok);
        assert_eq!(res_b.media_downloaded, 1);

        // Device B received avatar in `<dir_b>/cache/avatars/scholar_01.jpg`
        let avatar_b = dir_b.join("cache").join("avatars").join("scholar_01.jpg");
        assert!(avatar_b.is_file());
        assert_eq!(fs::read(&avatar_b).unwrap(), b"\xFF\xD8\xFF-avatar-bytes");

        // Verify zotero_sessions deduplicated to 1 and BOTH messages remapped to winning 'sess-b'
        let sess_cnt: i64 = conn_b
            .query_row(
                "SELECT COUNT(*) FROM zotero_sessions WHERE zotero_item_key = 'ITEMKEY1'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(sess_cnt, 1);
        let msg_cnt: i64 = conn_b
            .query_row(
                "SELECT COUNT(*) FROM zotero_messages WHERE session_id = 'sess-b'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(msg_cnt, 2);

        // Verify manifest.data_sha256 strictly matches orion-sync-data.json on disk
        let mf: FolderSyncManifest =
            serde_json::from_slice(&fs::read(sync_dir.join(SYNC_MANIFEST_FILE_NAME)).unwrap())
                .unwrap();
        let (actual_sha, _) = sha256_file_hex(&sync_dir.join(SYNC_DATA_FILE_NAME)).unwrap();
        assert_eq!(mf.data_sha256, actual_sha);

        // Verify lock guard does NOT delete a different lock_id on drop
        {
            let guard = SyncFolderLockGuard::acquire(&sync_dir, "dev-x").unwrap();
            let other_lock = SyncFolderLockFile {
                lock_id: "different-owner".to_string(),
                device_id: "dev-y".to_string(),
                host_name: "OtherHost".to_string(),
                pid: 42,
                acquired_at: db::now_iso(),
                app_version: "1.6.1".to_string(),
            };
            fs::write(
                sync_dir.join(SYNC_LOCK_FILE_NAME),
                serde_json::to_vec(&other_lock).unwrap(),
            )
            .unwrap();
            drop(guard);
            assert!(sync_dir.join(SYNC_LOCK_FILE_NAME).is_file());
        }

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn test_research_lines_full_lifecycle_edit_rename_delete_dedup_and_no_pingpong() {
        use crate::core_commands::{scholars, settings};
        use crate::core_models::ResearchTopicInput;

        let root = make_temp_dir("research_lines_lifecycle");
        let dir_a = root.join("dev_a");
        let dir_b = root.join("dev_b");
        let sync_dir = root.join("sync");
        fs::create_dir_all(&dir_a).unwrap();
        fs::create_dir_all(&dir_b).unwrap();
        fs::create_dir_all(&sync_dir).unwrap();

        let mut conn_a = setup_test_db();
        let mut conn_b = setup_test_db();

        // 1. Device A creates a research line + linked idea/expense/paper
        let line_a = scholars::topic_upsert_inner(
            &conn_a,
            ResearchTopicInput {
                id: None,
                name: "Single-Cell Spatial".into(),
                keywords: vec!["scRNA".into()],
                description: Some("Initial desc".into()),
                color: Some("#6366f1".into()),
                active: Some(true),
            },
        )
        .unwrap();
        assert!(!line_a.updated_at.trim().is_empty());
        conn_a
            .execute(
                "UPDATE research_topics SET created_at = '2026-12-01T08:00:00Z', updated_at = '2026-12-01T08:00:00Z' WHERE id = ?1",
                params![&line_a.id],
            )
            .unwrap();
        conn_a
            .execute(
                "INSERT INTO ideas (id, title, content, status, research_line, tags_json, source, priority, organized_markdown, image_path, created_at, updated_at)
                 VALUES ('idea-rl', 'Spatial Idea', 'notes', 'inbox', 'Single-Cell Spatial', '[]', '', 'high', '', '', '2026-12-01T08:00:00Z', '2026-12-01T08:00:00Z')",
                [],
            )
            .unwrap();
        conn_a
            .execute(
                "INSERT INTO scholar_papers (id, topic_id, external_id, title, created_at, updated_at)
                 VALUES ('paper-rl', ?1, 'W-RL-1', 'Spatial Paper', '2026-12-01T08:00:00Z', '2026-12-01T08:00:00Z')",
                params![&line_a.id],
            )
            .unwrap();

        // Sync A -> B
        sync_folder_with_conn(&mut conn_a, &dir_a, &sync_dir, SyncMode::SmartMerge, None).unwrap();
        let res_b1 =
            sync_folder_with_conn(&mut conn_b, &dir_b, &sync_dir, SyncMode::SmartMerge, None)
                .unwrap();
        assert!(res_b1.pulled_records >= 3);
        let b_topics = scholars::topic_list_inner(&conn_b).unwrap();
        assert_eq!(b_topics.len(), 1);
        assert_eq!(b_topics[0].name, "Single-Cell Spatial");

        // 2. Device B edits the research line (rename + color + keywords + pause + description) & cascades rename
        let edited_b = scholars::topic_upsert_inner(
            &conn_b,
            ResearchTopicInput {
                id: Some(line_a.id.clone()),
                name: "Spatial Multi-Omics".into(),
                keywords: vec!["scRNA".into(), "Visium".into(), "MERFISH".into()],
                description: Some("Expanded spatial multi-omics line".into()),
                color: Some("#10b981".into()),
                active: Some(false),
            },
        )
        .unwrap();
        assert_eq!(edited_b.name, "Spatial Multi-Omics");
        assert!(!edited_b.active);
        settings::topic_rename_references_inner(
            &conn_b,
            "Single-Cell Spatial",
            "Spatial Multi-Omics",
        )
        .unwrap();
        // Ensure strictly later timestamp deterministic across fast test execution
        conn_b
            .execute(
                "UPDATE research_topics SET updated_at = '2026-12-02T10:00:00Z' WHERE id = ?1",
                params![&line_a.id],
            )
            .unwrap();
        conn_b
            .execute(
                "UPDATE ideas SET updated_at = '2026-12-02T10:00:00Z' WHERE id = 'idea-rl'",
                [],
            )
            .unwrap();

        let res_b2 =
            sync_folder_with_conn(&mut conn_b, &dir_b, &sync_dir, SyncMode::SmartMerge, None)
                .unwrap();
        assert!(res_b2.pushed_records >= 2);

        // 3. Device A pulls B's edit — previously broken because research_topics had no updated_at!
        let res_a2 =
            sync_folder_with_conn(&mut conn_a, &dir_a, &sync_dir, SyncMode::SmartMerge, None)
                .unwrap();
        assert!(res_a2.pulled_records >= 2);
        let a_topics = scholars::topic_list_inner(&conn_a).unwrap();
        assert_eq!(a_topics.len(), 1);
        assert_eq!(a_topics[0].id, line_a.id);
        assert_eq!(a_topics[0].name, "Spatial Multi-Omics");
        assert_eq!(a_topics[0].color, "#10b981");
        assert_eq!(a_topics[0].description, "Expanded spatial multi-omics line");
        assert_eq!(a_topics[0].keywords, vec!["scRNA", "Visium", "MERFISH"]);
        assert!(!a_topics[0].active);
        let idea_rl_after: String = conn_a
            .query_row(
                "SELECT research_line FROM ideas WHERE id = 'idea-rl'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(idea_rl_after, "Spatial Multi-Omics");

        // 4. Verify ZERO ping-pong on immediate follow-up SmartMerge on both devices
        let res_a_idle =
            sync_folder_with_conn(&mut conn_a, &dir_a, &sync_dir, SyncMode::SmartMerge, None)
                .unwrap();
        assert_eq!(res_a_idle.pushed_records, 0);
        assert_eq!(res_a_idle.pulled_records, 0);
        assert_eq!(res_a_idle.deleted_locally, 0);
        assert_eq!(res_a_idle.deleted_remotely, 0);

        // 5. Same-second create + delete tombstone propagation (deleted_at == updated_at must NOT resurrect)
        conn_a
            .execute(
                "INSERT INTO research_topics (id, name, keywords_json, description, color, active, created_at, updated_at)
                 VALUES ('topic-ephemeral', 'Ephemeral Line', '[]', '', '#ec4899', 1, '2026-12-03T12:00:00Z', '2026-12-03T12:00:00Z')",
                [],
            )
            .unwrap();
        sync_folder_with_conn(&mut conn_a, &dir_a, &sync_dir, SyncMode::SmartMerge, None).unwrap();
        sync_folder_with_conn(&mut conn_b, &dir_b, &sync_dir, SyncMode::SmartMerge, None).unwrap();
        assert_eq!(scholars::topic_list_inner(&conn_b).unwrap().len(), 2);

        // Device A deletes topic-ephemeral at the exact same second `2026-12-03T12:00:00Z`
        conn_a
            .execute("DELETE FROM research_topics WHERE id = 'topic-ephemeral'", [])
            .unwrap();
        conn_a
            .execute(
                "INSERT OR REPLACE INTO sync_tombstones (table_name, record_id, deleted_at)
                 VALUES ('research_topics', 'topic-ephemeral', '2026-12-03T12:00:00Z')",
                [],
            )
            .unwrap();
        sync_folder_with_conn(&mut conn_a, &dir_a, &sync_dir, SyncMode::SmartMerge, None).unwrap();
        let res_b_del =
            sync_folder_with_conn(&mut conn_b, &dir_b, &sync_dir, SyncMode::SmartMerge, None)
                .unwrap();
        assert_eq!(res_b_del.deleted_locally, 1);
        assert_eq!(scholars::topic_list_inner(&conn_b).unwrap().len(), 1);

        // 6. Offline duplicate-name research line creation on A & B merges cleanly & remaps scholar_papers.topic_id
        conn_a
            .execute(
                "INSERT INTO research_topics (id, name, keywords_json, description, color, active, created_at, updated_at)
                 VALUES ('topic-imm-a', 'Immunotherapy', '[\"PD-1\",\"TIL\"]', '', '#2f81f7', 1, '2026-12-04T08:00:00Z', '2026-12-04T08:00:00Z')",
                [],
            )
            .unwrap();
        conn_a
            .execute(
                "INSERT INTO scholar_papers (id, topic_id, external_id, title, created_at, updated_at)
                 VALUES ('paper-imm-a', 'topic-imm-a', 'W-IMM-1', 'Checkpoint Paper', '2026-12-04T08:05:00Z', '2026-12-04T08:05:00Z')",
                [],
            )
            .unwrap();
        conn_b
            .execute(
                "INSERT INTO research_topics (id, name, keywords_json, description, color, active, created_at, updated_at)
                 VALUES ('topic-imm-b', '  immunotherapy ', '[\"pd-1\",\"CAR-T\"]', 'IO main track', '#a371f7', 1, '2026-12-04T09:00:00Z', '2026-12-04T09:00:00Z')",
                [],
            )
            .unwrap();

        sync_folder_with_conn(&mut conn_a, &dir_a, &sync_dir, SyncMode::SmartMerge, None).unwrap();
        sync_folder_with_conn(&mut conn_b, &dir_b, &sync_dir, SyncMode::SmartMerge, None).unwrap();
        sync_folder_with_conn(&mut conn_a, &dir_a, &sync_dir, SyncMode::SmartMerge, None).unwrap();

        for conn in [&conn_a, &conn_b] {
            let topics = scholars::topic_list_inner(conn).unwrap();
            let imm: Vec<_> = topics
                .iter()
                .filter(|t| t.name.trim().eq_ignore_ascii_case("immunotherapy"))
                .collect();
            assert_eq!(imm.len(), 1, "Duplicate-name research lines must deduplicate to 1");
            assert_eq!(imm[0].id, "topic-imm-b");
            assert_eq!(imm[0].description, "IO main track");
            assert_eq!(imm[0].keywords, vec!["pd-1", "CAR-T", "TIL"]);

            let remapped_tid: Option<String> = conn
                .query_row(
                    "SELECT topic_id FROM scholar_papers WHERE id = 'paper-imm-a'",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(
                remapped_tid.as_deref(),
                Some("topic-imm-b"),
                "scholar_papers.topic_id must be remapped to winning topic ID, never nullified"
            );
        }

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn test_legacy_v166_snapshot_backward_compat_never_wipes_and_backfills_updated_at() {
        let root = make_temp_dir("legacy_v166_compat");
        let data_dir = root.join("data");
        let sync_dir = root.join("sync");
        fs::create_dir_all(&data_dir).unwrap();
        fs::create_dir_all(&sync_dir).unwrap();

        let mut conn = setup_test_db();
        // Local device already has a research line and a linked paper
        conn.execute(
            "INSERT INTO research_topics (id, name, keywords_json, description, color, active, created_at, updated_at)
             VALUES ('local-topic-1', 'Local Line', '[\"CRISPR\"]', 'local', '#2f81f7', 1, '2026-12-01T08:00:00Z', '2026-12-01T08:00:00Z')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO scholar_papers (id, topic_id, external_id, title, is_read, is_starred, abstract_zh, created_at, updated_at)
             VALUES ('same-paper-1', 'local-topic-1', 'W-SAME-1', 'Shared Paper', 1, 0, '', '2026-12-01T09:00:00Z', '2026-12-01T09:00:00Z')",
            [],
        )
        .unwrap();

        // Case 1: Partial legacy snapshot omitting `"research_topics"` key completely.
        // Pulling it MUST NOT wipe local `research_topics` and MUST preserve `scholar_papers.topic_id`!
        let partial_payload_json = serde_json::json!({
            "schemaVersion": 1,
            "exportedAt": "2026-12-02T00:00:00Z",
            "deviceId": "legacy-v166-dev",
            "appVersion": "1.6.6",
            "tables": {
                "ideas": [{
                    "id": "legacy-idea-1",
                    "title": "From v1.6.6",
                    "content": "hello",
                    "status": "inbox",
                    "research_line": "Local Line",
                    "tags_json": "[]",
                    "source": "",
                    "priority": "medium",
                    "organized_markdown": "",
                    "image_path": "",
                    "created_at": "2026-12-02T00:00:00Z",
                    "updated_at": "2026-12-02T00:00:00Z"
                }],
                "scholar_papers": [{
                    "id": "same-paper-1",
                    "scholar_id": null,
                    "topic_id": "local-topic-1",
                    "external_id": "W-SAME-1",
                    "title": "Shared Paper",
                    "authors_json": "[]",
                    "venue": "Nature",
                    "year": 2026,
                    "published_date": "2026-12-01",
                    "doi": "",
                    "url": "",
                    "pdf_url": "",
                    "abstract_text": "",
                    "abstract_zh": "旧版译文",
                    "ai_summary": "",
                    "key_takeaway": "",
                    "relevance_score": 80,
                    "matched_topics_json": "[]",
                    "source": "openalex",
                    "is_read": 0,
                    "is_starred": 1,
                    "imported_to_zotero": 0,
                    "created_at": "2026-12-01T09:00:00Z"
                }]
            }
        });
        let data_bytes = serde_json::to_vec(&partial_payload_json).unwrap();
        let manifest = FolderSyncManifest {
            schema_version: 1,
            updated_at: "2026-12-02T00:00:00Z".into(),
            last_device_id: "legacy-v166-dev".into(),
            last_device_name: "LegacyMac".into(),
            last_device_os: "macOS".into(),
            data_file: SYNC_DATA_FILE_NAME.into(),
            data_sha256: sha256_bytes_hex(&data_bytes),
            total_records: 2,
            media: BTreeMap::new(),
        };
        fs::write(sync_dir.join(SYNC_DATA_FILE_NAME), &data_bytes).unwrap();
        fs::write(
            sync_dir.join(SYNC_MANIFEST_FILE_NAME),
            serde_json::to_vec_pretty(&manifest).unwrap(),
        )
        .unwrap();

        let pull_res =
            sync_folder_with_conn(&mut conn, &data_dir, &sync_dir, SyncMode::Pull, None).unwrap();
        assert!(pull_res.ok);
        let local_topic_cnt: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM research_topics WHERE id = 'local-topic-1'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(
            local_topic_cnt, 1,
            "Pulling a snapshot omitting research_topics MUST NOT wipe existing local research lines"
        );
        let (pulled_tid, pulled_upd): (Option<String>, String) = conn
            .query_row(
                "SELECT topic_id, updated_at FROM scholar_papers WHERE id = 'same-paper-1'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(pulled_tid.as_deref(), Some("local-topic-1"));
        assert_eq!(
            pulled_upd, "2026-12-01T09:00:00Z",
            "Legacy scholar_papers without updated_at must backfill from created_at"
        );

        // Case 2: SmartMerge against a v1.6.6 snapshot containing research_topics & scholar_papers WITHOUT updated_at
        // Set local paper to is_read=1, is_starred=0 (at same timestamp) so tie-merge preserves BOTH flags + abstract_zh
        conn.execute(
            "UPDATE scholar_papers SET is_read = 1, is_starred = 0, abstract_zh = '' WHERE id = 'same-paper-1'",
            [],
        )
        .unwrap();
        let v166_full_json = serde_json::json!({
            "schemaVersion": 1,
            "exportedAt": "2026-12-02T01:00:00Z",
            "deviceId": "legacy-v166-dev",
            "appVersion": "1.6.6",
            "tables": {
                "research_topics": [{
                    "id": "legacy-topic-2",
                    "name": "Legacy v1.6.6 Topic",
                    "keywords_json": "[\"Proteomics\"]",
                    "description": "from 1.6.6",
                    "color": "#f0883e",
                    "active": 1,
                    "created_at": "2026-11-15T08:00:00Z"
                }],
                "scholar_papers": [{
                    "id": "same-paper-1",
                    "scholar_id": null,
                    "topic_id": "local-topic-1",
                    "external_id": "W-SAME-1",
                    "title": "Shared Paper",
                    "authors_json": "[]",
                    "venue": "Nature",
                    "year": 2026,
                    "published_date": "2026-12-01",
                    "doi": "",
                    "url": "",
                    "pdf_url": "https://example.org/p.pdf",
                    "abstract_text": "",
                    "abstract_zh": "旧版译文",
                    "ai_summary": "",
                    "key_takeaway": "",
                    "relevance_score": 88,
                    "matched_topics_json": "[]",
                    "source": "openalex",
                    "is_read": 0,
                    "is_starred": 1,
                    "imported_to_zotero": 0,
                    "created_at": "2026-12-01T09:00:00Z"
                }]
            },
            "tombstones": []
        });
        let data_bytes2 = serde_json::to_vec(&v166_full_json).unwrap();
        let manifest2 = FolderSyncManifest {
            schema_version: 1,
            updated_at: "2026-12-02T01:00:00Z".into(),
            last_device_id: "legacy-v166-dev".into(),
            last_device_name: "LegacyMac".into(),
            last_device_os: "macOS".into(),
            data_file: SYNC_DATA_FILE_NAME.into(),
            data_sha256: sha256_bytes_hex(&data_bytes2),
            total_records: 2,
            media: BTreeMap::new(),
        };
        fs::write(sync_dir.join(SYNC_DATA_FILE_NAME), &data_bytes2).unwrap();
        fs::write(
            sync_dir.join(SYNC_MANIFEST_FILE_NAME),
            serde_json::to_vec_pretty(&manifest2).unwrap(),
        )
        .unwrap();

        let merge_res =
            sync_folder_with_conn(&mut conn, &data_dir, &sync_dir, SyncMode::SmartMerge, None)
                .unwrap();
        assert!(merge_res.ok);

        // Both local and v1.6.6 research lines survive, and v1.6.6 topic has updated_at backfilled
        let t2_upd: String = conn
            .query_row(
                "SELECT updated_at FROM research_topics WHERE id = 'legacy-topic-2'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(t2_upd, "2026-11-15T08:00:00Z");
        let total_topics: i64 = conn
            .query_row("SELECT COUNT(*) FROM research_topics", [], |r| r.get(0))
            .unwrap();
        assert_eq!(total_topics, 2);

        // Same-ID legacy paper tie-merge preserved local is_read=1 AND remote is_starred=1 + abstract_zh + pdf_url
        let (is_read, is_starred, abs_zh, pdf_url): (i64, i64, String, String) = conn
            .query_row(
                "SELECT is_read, is_starred, abstract_zh, pdf_url FROM scholar_papers WHERE id = 'same-paper-1'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .unwrap();
        assert_eq!(
            (is_read, is_starred, abs_zh.as_str(), pdf_url.as_str()),
            (1, 1, "旧版译文", "https://example.org/p.pdf")
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn test_fresh_device_factory_seeds_never_clobber_settings_or_resurrect_builtin_sops() {
        let root = make_temp_dir("factory_seed_safety");
        let dir_a = root.join("dev_a");
        let dir_b = root.join("dev_b_fresh");
        let sync_dir = root.join("sync");
        fs::create_dir_all(&dir_a).unwrap();
        fs::create_dir_all(&dir_b).unwrap();
        fs::create_dir_all(&sync_dir).unwrap();

        // Established Device A: initialized earlier, customized settings & SOPs, deleted one built-in SOP
        let mut conn_a = setup_test_db();
        crate::lab_seed_sops::seed_builtin_lab_sops_once(&conn_a).unwrap();
        db::set_setting(&conn_a, "theme", "light").unwrap();
        db::set_setting(&conn_a, "user_name", "Dr. Lin").unwrap();
        db::set_setting(&conn_a, "onboarding_completed", "true").unwrap();
        conn_a
            .execute(
                "UPDATE app_settings SET updated_at = '2026-06-01T10:00:00Z'
                 WHERE key IN ('theme', 'user_name', 'onboarding_completed')",
                [],
            )
            .unwrap();
        let all_sops: Vec<String> = {
            let mut stmt = conn_a
                .prepare("SELECT id FROM lab_sops ORDER BY id ASC")
                .unwrap();
            stmt.query_map([], |r| r.get(0))
                .unwrap()
                .map(Result::unwrap)
                .collect()
        };
        assert!(all_sops.len() >= 2);
        let edited_sop_id = all_sops[0].clone();
        let deleted_sop_id = all_sops[1].clone();
        conn_a
            .execute(
                "UPDATE lab_sops SET title = 'Custom Edited SOP', updated_at = '2026-06-01T11:00:00Z' WHERE id = ?1",
                params![&edited_sop_id],
            )
            .unwrap();
        conn_a
            .execute("DELETE FROM lab_sops WHERE id = ?1", params![&deleted_sop_id])
            .unwrap();
        conn_a
            .execute(
                "INSERT OR REPLACE INTO sync_tombstones (table_name, record_id, deleted_at)
                 VALUES ('lab_sops', ?1, '2026-06-01T12:00:00Z')",
                params![&deleted_sop_id],
            )
            .unwrap();

        sync_folder_with_conn(&mut conn_a, &dir_a, &sync_dir, SyncMode::SmartMerge, None).unwrap();

        // Brand-new Device B installed months later (uses FACTORY_SEED_TIMESTAMP for default settings & built-in SOPs)
        let mut conn_b = setup_test_db();
        crate::lab_seed_sops::seed_builtin_lab_sops_once(&conn_b).unwrap();

        let res_b =
            sync_folder_with_conn(&mut conn_b, &dir_b, &sync_dir, SyncMode::SmartMerge, None)
                .unwrap();
        assert!(res_b.ok);

        // Device B MUST adopt Device A's real settings, edited SOP, and deleted SOP (never clobbering or resurrecting)
        assert_eq!(
            db::get_setting(&conn_b, "theme").unwrap().as_deref(),
            Some("light")
        );
        assert_eq!(
            db::get_setting(&conn_b, "user_name").unwrap().as_deref(),
            Some("Dr. Lin")
        );
        assert_eq!(
            db::get_setting(&conn_b, "onboarding_completed")
                .unwrap()
                .as_deref(),
            Some("true")
        );
        let b_edited_title: String = conn_b
            .query_row(
                "SELECT title FROM lab_sops WHERE id = ?1",
                params![&edited_sop_id],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(b_edited_title, "Custom Edited SOP");
        let b_deleted_exists: bool = conn_b
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM lab_sops WHERE id = ?1)",
                params![&deleted_sop_id],
                |r| r.get(0),
            )
            .unwrap();
        assert!(
            !b_deleted_exists,
            "Fresh Device B must NOT resurrect a built-in SOP deleted on Device A"
        );

        // If user on Device B explicitly clicks "Import Missing Built-in SOPs", it stamps now_iso() & clears tombstone,
        // so the re-imported SOP legitimately syncs back to Device A and prunes the obsolete tombstone!
        let reimported = crate::lab_seed_sops::import_missing_builtin_sops(&conn_b).unwrap();
        assert_eq!(reimported.inserted, 1);
        sync_folder_with_conn(&mut conn_b, &dir_b, &sync_dir, SyncMode::SmartMerge, None).unwrap();
        sync_folder_with_conn(&mut conn_a, &dir_a, &sync_dir, SyncMode::SmartMerge, None).unwrap();

        let a_restored_exists: bool = conn_a
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM lab_sops WHERE id = ?1)",
                params![&deleted_sop_id],
                |r| r.get(0),
            )
            .unwrap();
        assert!(a_restored_exists);
        let stale_tomb_exists: bool = conn_a
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM sync_tombstones WHERE table_name = 'lab_sops' AND record_id = ?1)",
                params![&deleted_sop_id],
                |r| r.get(0),
            )
            .unwrap();
        assert!(
            !stale_tomb_exists,
            "Obsolete tombstone older than re-imported SOP must be pruned locally and remotely"
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn test_scholar_paper_edits_patrol_tiebreak_legacy_clips_and_schema_guard() {
        use crate::core_commands::scholars;

        let root = make_temp_dir("papers_patrol_clips_schema");
        let dir_a = root.join("dev_a");
        let dir_b = root.join("dev_b");
        let sync_dir = root.join("sync");
        fs::create_dir_all(&dir_a).unwrap();
        fs::create_dir_all(&dir_b).unwrap();
        fs::create_dir_all(&sync_dir).unwrap();

        let mut conn_a = setup_test_db();
        let mut conn_b = setup_test_db();

        // Seed paper + legacy cache/clips image + string-array lab_daily_notes images_json + patrol_run
        let clip_a = dir_a.join("cache").join("clips").join("pdf_crop_1.png");
        fs::create_dir_all(clip_a.parent().unwrap()).unwrap();
        fs::write(&clip_a, b"\x89PNG-legacy-clip").unwrap();
        let note_img_a = dir_a.join("media").join("lab_notes").join("str_note.png");
        fs::create_dir_all(note_img_a.parent().unwrap()).unwrap();
        fs::write(&note_img_a, b"\x89PNG-str-note").unwrap();

        conn_a
            .execute(
                "INSERT INTO scholar_papers (id, external_id, title, is_read, is_starred, abstract_zh, created_at, updated_at)
                 VALUES ('sp-1', 'W-SP-1', 'Syncable Paper', 0, 1, '', '2026-12-01T08:00:00Z', '2026-12-01T08:00:00Z')",
                [],
            )
            .unwrap();
        conn_a
            .execute(
                "INSERT INTO ideas (id, title, content, status, research_line, tags_json, source, priority, organized_markdown, image_path, created_at, updated_at)
                 VALUES ('idea-clip', 'Clipped Fig', 'desc', 'inbox', '', '[]', '', 'medium', '', ?1, '2026-12-01T08:00:00Z', '2026-12-01T08:00:00Z')",
                params![clip_a.to_string_lossy().as_ref()],
            )
            .unwrap();
        let str_imgs_json =
            serde_json::to_string(&vec![note_img_a.to_string_lossy().to_string()]).unwrap();
        conn_a
            .execute(
                "INSERT INTO lab_daily_notes (id, date, content, mentions_json, research_line, mood_tag, images_json, created_at, updated_at)
                 VALUES ('note-str', '2026-12-01', 'str images', '[]', '', '', ?1, '2026-12-01T08:00:00Z', '2026-12-01T08:00:00Z')",
                params![str_imgs_json],
            )
            .unwrap();
        conn_a
            .execute(
                "INSERT INTO patrol_runs (id, mode, status, scholars_checked, new_papers_count, summary_markdown, error_message, started_at, finished_at)
                 VALUES ('pr-1', 'openalex', 'running', 0, 0, '', NULL, '2026-12-01T09:00:00Z', NULL)",
                [],
            )
            .unwrap();

        sync_folder_with_conn(&mut conn_a, &dir_a, &sync_dir, SyncMode::SmartMerge, None).unwrap();
        assert!(sync_dir.join("media").join("clips").join("pdf_crop_1.png").is_file());

        let res_b =
            sync_folder_with_conn(&mut conn_b, &dir_b, &sync_dir, SyncMode::SmartMerge, None)
                .unwrap();
        assert_eq!(res_b.media_downloaded, 2);
        assert!(dir_b.join("cache").join("clips").join("pdf_crop_1.png").is_file());
        assert!(dir_b.join("media").join("lab_notes").join("str_note.png").is_file());

        // Device B edits paper flags (mark read + UN-STAR) and saves Chinese abstract, and finishes patrol_run at same second
        scholars::scholar_update_paper_flags_inner(&conn_b, "sp-1", Some(true), Some(false), None)
            .unwrap();
        scholars::scholar_save_abstract_zh_inner(&conn_b, "sp-1", "这是一段中文翻译摘要。").unwrap();
        conn_b
            .execute(
                "UPDATE scholar_papers SET updated_at = '2026-12-02T10:00:00Z' WHERE id = 'sp-1'",
                [],
            )
            .unwrap();
        conn_b
            .execute(
                "UPDATE patrol_runs SET status = 'completed', scholars_checked = 3, new_papers_count = 5, finished_at = '2026-12-01T09:00:00Z' WHERE id = 'pr-1'",
                [],
            )
            .unwrap();

        sync_folder_with_conn(&mut conn_b, &dir_b, &sync_dir, SyncMode::SmartMerge, None).unwrap();
        sync_folder_with_conn(&mut conn_a, &dir_a, &sync_dir, SyncMode::SmartMerge, None).unwrap();

        let (a_read, a_starred, a_zh): (i64, i64, String) = conn_a
            .query_row(
                "SELECT is_read, is_starred, abstract_zh FROM scholar_papers WHERE id = 'sp-1'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert_eq!(
            (a_read, a_starred, a_zh.as_str()),
            (1, 0, "这是一段中文翻译摘要。"),
            "Newer scholar_papers read/unstar/abstract_zh edits must propagate via LWW"
        );

        let (pr_status, pr_count): (String, i64) = conn_a
            .query_row(
                "SELECT status, new_papers_count FROM patrol_runs WHERE id = 'pr-1'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(pr_status, "completed");
        assert_eq!(pr_count, 5);

        // Future schema_version > FOLDER_SYNC_SCHEMA_VERSION must be rejected by both inspect & sync
        let mf_path = sync_dir.join(SYNC_MANIFEST_FILE_NAME);
        let mut mf: FolderSyncManifest =
            serde_json::from_slice(&fs::read(&mf_path).unwrap()).unwrap();
        mf.schema_version = FOLDER_SYNC_SCHEMA_VERSION + 10;
        fs::write(&mf_path, serde_json::to_vec_pretty(&mf).unwrap()).unwrap();

        let (pkg_info, _) = inspect_sync_folder(&sync_dir, &dir_a);
        assert!(!pkg_info.manifest_valid);
        assert!(pkg_info
            .integrity_error
            .as_deref()
            .unwrap_or("")
            .contains("schemaVersion"));
        let err = sync_folder_with_conn(&mut conn_a, &dir_a, &sync_dir, SyncMode::SmartMerge, None)
            .unwrap_err()
            .to_string();
        assert!(err.contains("schemaVersion"));

        let _ = fs::remove_dir_all(&root);
    }
}
