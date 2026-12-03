use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::OnceLock;
use std::time::Duration;

use anyhow::{anyhow, Context, Result};
use base64::Engine as _;
use chacha20poly1305::aead::{Aead, KeyInit};
use chacha20poly1305::{ChaCha20Poly1305, Key, Nonce};
use chrono::{DateTime, Utc};
use rand::rngs::OsRng;
use rand::RngCore;
use reqwest::header::{AUTHORIZATION, CONTENT_TYPE};
use reqwest::Client;
use rusqlite::types::{Value as SqlValue, ValueRef};
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter};
use tauri_plugin_shell::ShellExt;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::{oneshot, Mutex as AsyncMutex};
use uuid::Uuid;

use crate::db;
use crate::state::AppState;

// ============================================================
// Constants & Setting Keys (ALL strictly local, NEVER synced)
// ============================================================

pub const GDRIVE_SYNC_SCHEMA_VERSION: u32 = 1;
pub const GDRIVE_FOLDER_NAME: &str = "Orion Studio Sync";
pub const GDRIVE_MEDIA_FOLDER_NAME: &str = "media";
pub const GDRIVE_MANIFEST_FILE_NAME: &str = "manifest.json";
pub const GDRIVE_DATA_FILE_NAME: &str = "orion-sync-data.json";
pub const GDRIVE_OAUTH_SCOPES: &str = "https://www.googleapis.com/auth/drive.file openid email";
pub const GDRIVE_EVENT_PROGRESS: &str = "gdrive:sync-progress";
pub const GDRIVE_EVENT_AUTH_STARTED: &str = "gdrive:auth-started";

const GOOGLE_AUTH_ENDPOINT: &str = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN_ENDPOINT: &str = "https://oauth2.googleapis.com/token";
const GOOGLE_REVOKE_ENDPOINT: &str = "https://oauth2.googleapis.com/revoke";
const GOOGLE_USERINFO_ENDPOINT: &str = "https://www.googleapis.com/oauth2/v2/userinfo";
const DRIVE_FILES_API: &str = "https://www.googleapis.com/drive/v3/files";
const DRIVE_UPLOAD_API: &str = "https://www.googleapis.com/upload/drive/v3/files";

const ENC_PREFIX: &str = "enc:v1:";
const LOCAL_KEY_FILENAME: &str = ".local_key";
const OAUTH_TIMEOUT_SECS: u64 = 180;
const HTTP_TIMEOUT_SECS: u64 = 60;
const MAX_LOCAL_PRE_SYNC_BACKUPS: usize = 5;
const MAX_MEDIA_FILE_BYTES: u64 = 50 * 1024 * 1024; // 50 MB safety cap

pub const SETTING_GDRIVE_CLIENT_ID: &str = "gdrive_client_id";
pub const SETTING_GDRIVE_CLIENT_SECRET: &str = "gdrive_client_secret";
pub const SETTING_GDRIVE_ACCESS_TOKEN: &str = "gdrive_access_token";
pub const SETTING_GDRIVE_REFRESH_TOKEN: &str = "gdrive_refresh_token";
pub const SETTING_GDRIVE_TOKEN_EXPIRY: &str = "gdrive_token_expiry";
pub const SETTING_GDRIVE_ACCOUNT_EMAIL: &str = "gdrive_account_email";
pub const SETTING_GDRIVE_SYNC_FOLDER_ID: &str = "gdrive_sync_folder_id";
pub const SETTING_GDRIVE_MEDIA_FOLDER_ID: &str = "gdrive_media_folder_id";
pub const SETTING_GDRIVE_LAST_SYNC_AT: &str = "gdrive_last_sync_at";
pub const SETTING_GDRIVE_LAST_SYNC_SUMMARY: &str = "gdrive_last_sync_summary";
pub const SETTING_GDRIVE_AUTO_SYNC: &str = "gdrive_auto_sync";
pub const SETTING_GDRIVE_DEVICE_ID: &str = "gdrive_device_id";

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
/// Machine-local paths (`zotero_dir`, `codex_path`, `agy_path`, `auto_start`, `agy_cached_models_json`)
/// and ALL API keys / OAuth secrets (`*_api_key`, `gdrive_*`, etc.) are strictly excluded.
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
// Module-Level Concurrency Controls (No AppState edits needed)
// ============================================================

fn active_oauth_cancel_slot() -> &'static AsyncMutex<Option<oneshot::Sender<()>>> {
    static SLOT: OnceLock<AsyncMutex<Option<oneshot::Sender<()>>>> = OnceLock::new();
    SLOT.get_or_init(|| AsyncMutex::new(None))
}

fn sync_operation_lock() -> &'static AsyncMutex<()> {
    static LOCK: OnceLock<AsyncMutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| AsyncMutex::new(()))
}

// ============================================================
// Public DTOs
// ============================================================

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GDriveSyncableStats {
    pub total_records: usize,
    pub table_counts: BTreeMap<String, usize>,
    pub media_files_count: usize,
    pub media_total_bytes: u64,
    pub backups_count: usize,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GDriveSyncSummary {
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
pub struct GDriveStatus {
    pub configured: bool,
    pub connected: bool,
    pub client_id: String,
    pub client_id_masked: String,
    pub client_secret_set: bool,
    pub account_email: String,
    pub sync_folder_id: String,
    pub drive_folder_url: Option<String>,
    pub auto_sync: bool,
    pub device_id: String,
    pub last_sync_at: Option<String>,
    pub last_sync_summary: Option<GDriveSyncSummary>,
    pub syncable_stats: GDriveSyncableStats,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GDriveCredentialsInput {
    pub client_id: String,
    #[serde(default)]
    pub client_secret: Option<String>,
    #[serde(default)]
    pub auto_sync: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GDriveSyncResult {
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
    pub drive_folder_url: Option<String>,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GDriveProgressEvent {
    pub stage: String,
    pub message: String,
    pub current: usize,
    pub total: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GDriveAuthStartedEvent {
    pub auth_url: String,
    pub redirect_uri: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GDriveBackupInfo {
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

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncPayload {
    pub schema_version: u32,
    pub exported_at: String,
    pub device_id: String,
    pub app_version: String,
    pub tables: BTreeMap<String, Vec<Map<String, Value>>>,
    #[serde(default)]
    pub tombstones: Vec<SyncTombstone>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DriveMediaEntry {
    pub drive_file_id: String,
    pub drive_file_name: String,
    pub sha256: String,
    pub size_bytes: u64,
    pub updated_at: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DriveSyncManifest {
    pub schema_version: u32,
    pub updated_at: String,
    pub last_device_id: String,
    pub data_file_id: String,
    pub data_sha256: String,
    pub total_records: usize,
    #[serde(default)]
    pub media: BTreeMap<String, DriveMediaEntry>,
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
            "push" | "local_to_cloud" => Ok(SyncMode::Push),
            "pull" | "cloud_to_local" => Ok(SyncMode::Pull),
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
// Data Dir & Local At-Rest Encryption (ChaCha20-Poly1305)
// ============================================================

pub fn resolve_data_dir_from_db_path(db_path: &Path) -> PathBuf {
    db_path
        .parent()
        .map(Path::to_path_buf)
        .unwrap_or_else(|| PathBuf::from("."))
}

pub fn load_or_create_local_key(data_dir: &Path) -> Result<[u8; 32]> {
    fs::create_dir_all(data_dir)
        .with_context(|| format!("Failed to create data dir: {}", data_dir.display()))?;
    let key_path = data_dir.join(LOCAL_KEY_FILENAME);

    if key_path.is_file() {
        let bytes = fs::read(&key_path)
            .with_context(|| format!("Failed to read local encryption key: {}", key_path.display()))?;
        if bytes.len() == 32 {
            let mut key = [0u8; 32];
            key.copy_from_slice(&bytes);
            return Ok(key);
        }
        // Also support 64-byte hex key if written manually
        if bytes.len() == 64 {
            if let Ok(hex_str) = std::str::from_utf8(&bytes) {
                if let Ok(decoded) = hex::decode(hex_str.trim()) {
                    if decoded.len() == 32 {
                        let mut key = [0u8; 32];
                        key.copy_from_slice(&decoded);
                        return Ok(key);
                    }
                }
            }
        }
        return Err(anyhow!(
            "Local encryption key file {} is corrupted (unexpected length {})",
            key_path.display(),
            bytes.len()
        ));
    }

    let mut key = [0u8; 32];
    OsRng.fill_bytes(&mut key);

    #[cfg(unix)]
    {
        use std::io::Write;
        use std::os::unix::fs::OpenOptionsExt;

        let mut file = fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .mode(0o600)
            .open(&key_path)
            .with_context(|| format!("Failed to create local key file: {}", key_path.display()))?;
        file.write_all(&key)?;
        file.sync_all()?;
    }

    #[cfg(not(unix))]
    {
        fs::write(&key_path, key)
            .with_context(|| format!("Failed to write local key file: {}", key_path.display()))?;
    }

    Ok(key)
}

pub fn encrypt_local_secret(data_dir: &Path, plaintext: &str) -> Result<String> {
    if plaintext.is_empty() {
        return Ok(String::new());
    }
    let key_bytes = load_or_create_local_key(data_dir)?;
    let cipher = ChaCha20Poly1305::new(Key::from_slice(&key_bytes));

    let mut nonce_bytes = [0u8; 12];
    OsRng.fill_bytes(&mut nonce_bytes);
    let nonce = Nonce::from_slice(&nonce_bytes);

    let ciphertext = cipher
        .encrypt(nonce, plaintext.as_bytes())
        .map_err(|_| anyhow!("Failed to encrypt local secret"))?;

    let mut combined = Vec::with_capacity(12 + ciphertext.len());
    combined.extend_from_slice(&nonce_bytes);
    combined.extend_from_slice(&ciphertext);

    let b64 = base64::engine::general_purpose::STANDARD.encode(&combined);
    Ok(format!("{ENC_PREFIX}{b64}"))
}

pub fn decrypt_local_secret(data_dir: &Path, stored: &str) -> Result<String> {
    let trimmed = stored.trim();
    if trimmed.is_empty() {
        return Ok(String::new());
    }
    let Some(b64_part) = trimmed.strip_prefix(ENC_PREFIX) else {
        // Legacy/plain fallback if ever stored unencrypted
        return Ok(trimmed.to_string());
    };
    let combined = base64::engine::general_purpose::STANDARD
        .decode(b64_part.as_bytes())
        .context("Failed to base64-decode encrypted secret")?;
    if combined.len() <= 12 {
        return Err(anyhow!("Encrypted secret payload is truncated"));
    }
    let key_bytes = load_or_create_local_key(data_dir)?;
    let cipher = ChaCha20Poly1305::new(Key::from_slice(&key_bytes));
    let nonce = Nonce::from_slice(&combined[..12]);
    let plaintext = cipher
        .decrypt(nonce, &combined[12..])
        .map_err(|_| {
            anyhow!(
                "Unable to decrypt stored Google Drive credential (local key may have changed; please re-save Client Secret and reconnect)"
            )
        })?;
    String::from_utf8(plaintext).context("Decrypted secret is not valid UTF-8")
}

fn get_encrypted_setting(conn: &Connection, data_dir: &Path, key: &str) -> Result<Option<String>> {
    let Some(raw) = db::get_setting(conn, key)? else {
        return Ok(None);
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    let plain = decrypt_local_secret(data_dir, trimmed)?;
    if plain.trim().is_empty() {
        Ok(None)
    } else {
        Ok(Some(plain))
    }
}

fn set_encrypted_setting(
    conn: &Connection,
    data_dir: &Path,
    key: &str,
    plaintext: &str,
) -> Result<()> {
    let trimmed = plaintext.trim();
    if trimmed.is_empty() {
        db::set_setting(conn, key, "")?;
    } else {
        let encrypted = encrypt_local_secret(data_dir, trimmed)?;
        db::set_setting(conn, key, &encrypted)?;
    }
    Ok(())
}

pub fn ensure_device_id(conn: &Connection) -> Result<String> {
    if let Some(existing) = db::get_setting(conn, SETTING_GDRIVE_DEVICE_ID)? {
        let clean = existing.trim().to_string();
        if !clean.is_empty() {
            return Ok(clean);
        }
    }
    let id = Uuid::new_v4().to_string();
    db::set_setting(conn, SETTING_GDRIVE_DEVICE_ID, &id)?;
    Ok(id)
}

pub fn mask_client_id(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let chars: Vec<char> = trimmed.chars().collect();
    if chars.len() <= 14 {
        return format!("{}***", chars.iter().take(4).collect::<String>());
    }
    let head: String = chars.iter().take(8).collect();
    let tail: String = chars
        .iter()
        .skip(chars.len().saturating_sub(14))
        .collect();
    format!("{head}...{tail}")
}

fn build_drive_folder_url(folder_id: &str) -> Option<String> {
    let clean = folder_id.trim();
    if clean.is_empty() {
        None
    } else {
        Some(format!("https://drive.google.com/drive/folders/{clean}"))
    }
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
    if lower.starts_with("gdrive_") {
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
    let allowed_root = trimmed.starts_with("media/") || trimmed.starts_with("cache/avatars/");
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

fn strip_windows_verbatim_prefix(raw: &str) -> &str {
    raw.strip_prefix(r"\\?\")
        .or_else(|| raw.strip_prefix("//?/"))
        .unwrap_or(raw)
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
    let data_dir_clean = strip_windows_verbatim_prefix(&data_dir.to_string_lossy()).replace('\\', "/");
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

    // 3. Cross-OS fallback: extract managed subpath after `/OrionStudio/` (or any known managed marker)
    let posix_lower = posix.to_ascii_lowercase();
    for marker in [
        "/orionstudio/media/",
        "/orionstudio/cache/avatars/",
    ] {
        if let Some(idx) = posix_lower.rfind(marker) {
            // Skip "/orionstudio/" (13 ASCII bytes)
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

    // Also rewrite foreign-OS absolute OrionStudio paths if encountered directly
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
        return Err(anyhow!("Unsafe sync media relative path rejected: '{rel_path}'"));
    }
    let mut out = data_dir.to_path_buf();
    for seg in rel_path.split('/') {
        out.push(seg);
    }
    Ok(out)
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
            normalize_row_paths_for_export(table, &mut obj, data_dir, &mut referenced_media);
            rows_out.push(obj);
        }
        tables.insert(table.to_string(), rows_out);
    }

    let tombstones = load_local_tombstones(conn)?;
    let payload = SyncPayload {
        schema_version: GDRIVE_SYNC_SCHEMA_VERSION,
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

#[derive(Debug, Clone, Default)]
pub struct MergeStats {
    pub pushed_records: usize,
    pub pulled_records: usize,
    pub deleted_locally: usize,
    pub deleted_remotely: usize,
    pub total_records: usize,
}

/// Pure, deterministic bidirectional smart-merge of local and remote `SyncPayload`s:
/// - Last-Write-Wins (LWW) per record using ISO-8601 UTC timestamps (`updated_at`/`created_at`).
/// - Honors `sync_tombstones` so a deletion newer than the other side's edit propagates cleanly.
/// - Deduplicates `UNIQUE` secondary keys (`scholar_papers.external_id`, `zotero_sessions.zotero_item_key`)
///   and remaps `zotero_messages.session_id` accordingly.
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
        let key = (t.table_name.trim().to_string(), t.record_id.trim().to_string());
        if key.0.is_empty() || key.1.is_empty() {
            continue;
        }
        let entry = tombstone_map.entry(key).or_default();
        if t.deleted_at > *entry {
            *entry = t.deleted_at.clone();
        }
    }

    let mut merged_tables: BTreeMap<String, Vec<Map<String, Value>>> = BTreeMap::new();

    for &table in SYNCABLE_TABLES {
        let local_rows = local
            .tables
            .get(table)
            .map(Vec::as_slice)
            .unwrap_or(&[]);
        let remote_rows = remote
            .tables
            .get(table)
            .map(Vec::as_slice)
            .unwrap_or(&[]);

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
            let tomb_ts = tombstone_map
                .get(&(table.to_string(), pk.clone()))
                .map(String::as_str);

            match (local_by_pk.get(&pk), remote_by_pk.get(&pk)) {
                (Some(&l), None) => {
                    let l_ts = row_timestamp(l);
                    if let Some(del_ts) = tomb_ts {
                        if del_ts > l_ts.as_str() {
                            stats.deleted_locally += 1;
                            continue;
                        }
                    }
                    out_rows.push(l.clone());
                    stats.pushed_records += 1;
                }
                (None, Some(&r)) => {
                    let r_ts = row_timestamp(r);
                    if let Some(del_ts) = tomb_ts {
                        if del_ts > r_ts.as_str() {
                            stats.deleted_remotely += 1;
                            continue;
                        }
                    }
                    out_rows.push(r.clone());
                    stats.pulled_records += 1;
                }
                (Some(&l), Some(&r)) => {
                    let l_ts = row_timestamp(l);
                    let r_ts = row_timestamp(r);
                    let remote_wins = r_ts > l_ts;
                    let (winner, win_ts) = if remote_wins { (r, r_ts) } else { (l, l_ts) };

                    if let Some(del_ts) = tomb_ts {
                        if del_ts > win_ts.as_str() {
                            stats.deleted_locally += 1;
                            continue;
                        }
                    }

                    if l != r {
                        if remote_wins {
                            stats.pulled_records += 1;
                        } else {
                            stats.pushed_records += 1;
                        }
                    }
                    out_rows.push(winner.clone());
                }
                (None, None) => {}
            }
        }

        merged_tables.insert(table.to_string(), out_rows);
    }

    // 2. Deduplicate secondary UNIQUE constraint on `scholar_papers.external_id`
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
                let keep_new = row_timestamp(&paper) > row_timestamp(existing);
                let (mut primary, secondary) = if keep_new {
                    (paper, existing.clone())
                } else {
                    (existing.clone(), paper)
                };
                // Merge boolean user flags non-destructively (OR) and keep non-empty translations/summaries
                for flag in ["is_read", "is_starred", "imported_to_zotero"] {
                    let merged_flag =
                        if int_field(&primary, flag) != 0 || int_field(&secondary, flag) != 0 {
                            1
                        } else {
                            0
                        };
                    primary.insert(flag.to_string(), Value::Number(merged_flag.into()));
                }
                for text_col in ["abstract_zh", "ai_summary", "key_takeaway"] {
                    if str_field(&primary, text_col).is_empty()
                        && !str_field(&secondary, text_col).is_empty()
                    {
                        if let Some(v) = secondary.get(text_col).cloned() {
                            primary.insert(text_col.to_string(), v);
                        }
                    }
                }
                *existing = primary;
            } else {
                by_ext.insert(ext_id, paper);
            }
        }
        *papers = by_ext.into_values().chain(no_ext).collect();
    }

    // 3. Deduplicate secondary UNIQUE constraint on `zotero_sessions.zotero_item_key`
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
                if row_timestamp(&sess) > row_timestamp(existing) {
                    if !old_id.is_empty() && !new_id.is_empty() {
                        session_id_remap.insert(old_id, new_id);
                    }
                    *existing = sess;
                } else if !new_id.is_empty() && !old_id.is_empty() {
                    session_id_remap.insert(new_id, old_id);
                }
            } else {
                by_item_key.insert(item_key, sess);
            }
        }
        *sessions = by_item_key.into_values().chain(no_key).collect();
    }
    if !session_id_remap.is_empty() {
        if let Some(messages) = merged_tables.get_mut("zotero_messages") {
            for msg in messages.iter_mut() {
                let sid = str_field(msg, "session_id");
                if let Some(mapped) = session_id_remap.get(&sid) {
                    msg.insert("session_id".to_string(), Value::String(mapped.clone()));
                }
            }
        }
    }

    // 4. Sanitize foreign keys so SQLite import is guaranteed FK-consistent
    sanitize_foreign_keys(&mut merged_tables);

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
        schema_version: GDRIVE_SYNC_SCHEMA_VERSION,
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

fn nullify_dangling_fk(row: &mut Map<String, Value>, fk_col: &str, valid_ids: &HashSet<String>) {
    if let Some(Value::String(ref target)) = row.get(fk_col) {
        let trimmed = target.trim();
        if !trimmed.is_empty() && !valid_ids.contains(trimmed) {
            row.insert(fk_col.to_string(), Value::Null);
        }
    }
}

fn sanitize_foreign_keys(tables: &mut BTreeMap<String, Vec<Map<String, Value>>>) {
    let topic_ids = collect_ids(tables, "research_topics");
    let scholar_ids = collect_ids(tables, "scholars");
    let idea_ids = collect_ids(tables, "ideas");
    let timeline_ids = collect_ids(tables, "timeline_events");
    let session_ids = collect_ids(tables, "zotero_sessions");
    let sop_ids = collect_ids(tables, "lab_sops");
    let log_ids = collect_ids(tables, "lab_logs");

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
/// - Preserves ALL machine-local & secret `app_settings` (`gdrive_*`, `*_api_key`, `zotero_dir`, etc.)
/// - Preserves local-only tables (`zotero_pending_writes`, `journal_metrics_cache`)
/// - Resolves normalized relative media paths back to local OS `<data_dir>` paths
/// - Persists merged `sync_tombstones`
pub fn apply_sync_payload_to_local_db(
    conn: &mut Connection,
    payload: &SyncPayload,
    data_dir: &Path,
) -> Result<BTreeSet<String>> {
    ensure_sync_tombstones_table(conn)?;

    // Work on a sanitized clone with local paths resolved
    let mut sanitized_tables = payload.tables.clone();
    sanitize_foreign_keys(&mut sanitized_tables);
    let mut referenced_media = BTreeSet::new();

    for &table in SYNCABLE_TABLES {
        if let Some(rows) = sanitized_tables.get_mut(table) {
            for row in rows.iter_mut() {
                resolve_row_paths_for_import(table, row, data_dir, &mut referenced_media);
            }
        }
    }

    // Read local table column sets before opening transaction
    let mut table_col_sets: HashMap<&str, Vec<String>> = HashMap::new();
    for &table in SYNCABLE_TABLES {
        table_col_sets.insert(table, table_columns(conn, table)?);
    }

    let tx = conn.transaction()?;

    // 1. Delete existing syncable rows in reverse FK order (child -> parent)
    for &table in SYNCABLE_TABLES.iter().rev() {
        if table == "app_settings" {
            // ONLY delete syncable setting keys; preserve ALL secrets, gdrive_*, and machine-local paths!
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
        .with_context(|| format!("VACUUM INTO pre-sync backup failed: {}", backup_path.display()))?;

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
    files.sort(); // Timestamped lexicographically ascending
    if files.len() > keep_latest {
        let remove_count = files.len() - keep_latest;
        for old in files.into_iter().take(remove_count) {
            let _ = fs::remove_file(old);
        }
    }
}

pub fn list_local_pre_sync_backups(data_dir: &Path) -> Result<Vec<GDriveBackupInfo>> {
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
            .map(|t| {
                let dt: DateTime<Utc> = t.into();
                dt.format("%Y-%m-%dT%H:%M:%SZ").to_string()
            })
            .unwrap_or_default();
        out.push(GDriveBackupInfo {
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
// SHA-256 & Syncable Stats Helpers
// ============================================================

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

pub fn compute_syncable_stats(conn: &Connection, data_dir: &Path) -> Result<GDriveSyncableStats> {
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

    Ok(GDriveSyncableStats {
        total_records,
        table_counts,
        media_files_count,
        media_total_bytes,
        backups_count,
    })
}

// ============================================================
// OAuth 2.0 PKCE + RFC 8252 Loopback Flow
// ============================================================

fn build_http_client(timeout_secs: u64) -> Result<Client> {
    Client::builder()
        .user_agent(format!("OrionStudio/{}", env!("CARGO_PKG_VERSION")))
        .connect_timeout(Duration::from_secs(15))
        .timeout(Duration::from_secs(timeout_secs))
        .build()
        .context("Failed to initialize HTTP client for Google Drive")
}

fn generate_pkce_pair() -> (String, String) {
    let mut bytes = [0u8; 48];
    OsRng.fill_bytes(&mut bytes);
    let verifier = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes);
    let digest = Sha256::digest(verifier.as_bytes());
    let challenge = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(digest);
    (verifier, challenge)
}

fn generate_oauth_state() -> String {
    let mut bytes = [0u8; 16];
    OsRng.fill_bytes(&mut bytes);
    hex::encode(bytes)
}

fn encode_form_body(pairs: &[(&str, &str)]) -> String {
    pairs
        .iter()
        .map(|(k, v)| format!("{}={}", urlencoding::encode(k), urlencoding::encode(v)))
        .collect::<Vec<_>>()
        .join("&")
}

pub fn build_google_auth_url(
    client_id: &str,
    redirect_uri: &str,
    code_challenge: &str,
    state: &str,
) -> String {
    let qs = encode_form_body(&[
        ("client_id", client_id),
        ("redirect_uri", redirect_uri),
        ("response_type", "code"),
        ("scope", GDRIVE_OAUTH_SCOPES),
        ("access_type", "offline"),
        ("prompt", "consent"),
        ("code_challenge", code_challenge),
        ("code_challenge_method", "S256"),
        ("state", state),
    ]);
    format!("{GOOGLE_AUTH_ENDPOINT}?{qs}")
}

fn parse_query_params(query: &str) -> HashMap<String, String> {
    let mut map = HashMap::new();
    for pair in query.split('&') {
        if pair.is_empty() {
            continue;
        }
        let (raw_k, raw_v) = pair.split_once('=').unwrap_or((pair, ""));
        let k = urlencoding::decode(&raw_k.replace('+', " "))
            .map(|c| c.into_owned())
            .unwrap_or_else(|_| raw_k.to_string());
        let v = urlencoding::decode(&raw_v.replace('+', " "))
            .map(|c| c.into_owned())
            .unwrap_or_else(|_| raw_v.to_string());
        map.insert(k, v);
    }
    map
}

fn build_oauth_html_response(success: bool, detail: &str) -> String {
    let (status_line, title_zh, title_en, accent, body_zh, body_en) = if success {
        (
            "HTTP/1.1 200 OK",
            "授权成功",
            "Authorization Complete",
            "#10b981",
            "Orion Studio 已成功连接您的 Google Drive。您现在可以关闭此标签页并返回应用。",
            "Orion Studio is now connected to your Google Drive. You can close this tab and return to the app.",
        )
    } else {
        (
            "HTTP/1.1 400 Bad Request",
            "授权未完成",
            "Authorization Failed",
            "#ef4444",
            "Google Drive 授权未完成，请返回 Orion Studio 重试。",
            "Google Drive authorization did not complete. Please return to Orion Studio and try again.",
        )
    };
    let safe_detail = detail
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;");
    let detail_block = if safe_detail.is_empty() {
        String::new()
    } else {
        format!(
            "<p style=\"margin-top:12px;font-size:12px;color:#94a3b8;font-family:monospace;\">{safe_detail}</p>"
        )
    };
    let body = format!(
        r#"<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <title>Orion Studio — {title_en}</title>
  <style>
    body {{ margin:0; font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif; background:#0f172a; color:#f8fafc; display:flex; align-items:center; justify-content:center; min-height:100vh; }}
    .card {{ max-width:440px; padding:32px; border-radius:16px; background:#1e293b; border:1px solid #334155; text-align:center; box-shadow:0 20px 50px rgba(0,0,0,0.4); }}
    .dot {{ width:48px; height:48px; border-radius:999px; margin:0 auto 16px; background:{accent}22; border:2px solid {accent}; display:flex; align-items:center; justify-content:center; font-size:22px; color:{accent}; }}
    h1 {{ margin:0 0 8px; font-size:20px; }}
    p {{ margin:6px 0; font-size:14px; line-height:1.6; color:#cbd5e1; }}
  </style>
</head>
<body>
  <div class="card">
    <div class="dot">{icon}</div>
    <h1>{title_zh} · {title_en}</h1>
    <p>{body_zh}</p>
    <p style="font-size:12.5px;color:#94a3b8;">{body_en}</p>
    {detail_block}
  </div>
</body>
</html>"#,
        icon = if success { "✓" } else { "!" }
    );
    format!(
        "{status_line}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    )
}

#[derive(Debug, Deserialize)]
struct GoogleTokenResponse {
    access_token: String,
    #[serde(default)]
    expires_in: i64,
    #[serde(default)]
    refresh_token: Option<String>,
    #[serde(default)]
    id_token: Option<String>,
}

fn decode_email_from_id_token(id_token: &str) -> Option<String> {
    let payload_b64 = id_token.split('.').nth(1)?;
    let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(payload_b64)
        .or_else(|_| base64::engine::general_purpose::URL_SAFE.decode(payload_b64))
        .ok()?;
    let val: Value = serde_json::from_slice(&bytes).ok()?;
    val.get("email")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
}

async fn fetch_google_account_email(
    client: &Client,
    access_token: &str,
    id_token: Option<&str>,
) -> String {
    if let Ok(resp) = client
        .get(GOOGLE_USERINFO_ENDPOINT)
        .header(AUTHORIZATION, format!("Bearer {access_token}"))
        .send()
        .await
    {
        if resp.status().is_success() {
            if let Ok(val) = resp.json::<Value>().await {
                if let Some(email) = val
                    .get("email")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    return email.to_string();
                }
            }
        }
    }
    if let Some(jwt) = id_token {
        if let Some(email) = decode_email_from_id_token(jwt) {
            return email;
        }
    }
    String::new()
}

pub async fn cancel_active_oauth_connect() {
    let mut slot = active_oauth_cancel_slot().lock().await;
    if let Some(tx) = slot.take() {
        let _ = tx.send(());
    }
}

pub async fn connect_google_drive(app: &AppHandle, state: &AppState) -> Result<GDriveStatus> {
    let data_dir = resolve_data_dir_from_db_path(&state.db_path);
    let (client_id, client_secret) = {
        let conn = state.lock_db()?;
        let cid = db::get_setting(&conn, SETTING_GDRIVE_CLIENT_ID)?
            .unwrap_or_default()
            .trim()
            .to_string();
        let csec = get_encrypted_setting(&conn, &data_dir, SETTING_GDRIVE_CLIENT_SECRET)?
            .unwrap_or_default();
        (cid, csec)
    };

    if client_id.is_empty() || client_secret.is_empty() {
        return Err(anyhow!(
            "请先保存 Google OAuth Client ID 和 Client Secret / Please save your Google OAuth Client ID and Client Secret first"
        ));
    }

    // Cancel any previous lingering loopback listener
    cancel_active_oauth_connect().await;

    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .context("Failed to bind local loopback callback port on 127.0.0.1")?;
    let port = listener.local_addr()?.port();
    let redirect_uri = format!("http://127.0.0.1:{port}/callback");

    let (code_verifier, code_challenge) = generate_pkce_pair();
    let expected_state = generate_oauth_state();
    let auth_url = build_google_auth_url(&client_id, &redirect_uri, &code_challenge, &expected_state);

    let (cancel_tx, mut cancel_rx) = oneshot::channel::<()>();
    {
        let mut slot = active_oauth_cancel_slot().lock().await;
        *slot = Some(cancel_tx);
    }

    let _ = app.emit(
        GDRIVE_EVENT_AUTH_STARTED,
        GDriveAuthStartedEvent {
            auth_url: auth_url.clone(),
            redirect_uri: redirect_uri.clone(),
        },
    );

    // Open system browser (non-fatal if shell open fails; user can still click/copy emitted URL)
    #[allow(deprecated)]
    let _ = app.shell().open(auth_url.clone(), None);

    // Wait for loopback OAuth callback
    let deadline = tokio::time::sleep(Duration::from_secs(OAUTH_TIMEOUT_SECS));
    tokio::pin!(deadline);

    let auth_code: String = loop {
        tokio::select! {
            _ = &mut cancel_rx => {
                return Err(anyhow!("已取消 Google Drive 授权 / Google Drive authorization cancelled"));
            }
            _ = &mut deadline => {
                let mut slot = active_oauth_cancel_slot().lock().await;
                slot.take();
                return Err(anyhow!("Google Drive 授权超时（{OAUTH_TIMEOUT_SECS}s），请重试 / Authorization timed out"));
            }
            accepted = listener.accept() => {
                let (mut stream, _) = accepted.context("Failed accepting local OAuth callback connection")?;
                let mut buf = vec![0u8; 16384];
                let read_res = tokio::time::timeout(Duration::from_secs(5), stream.read(&mut buf)).await;
                let n = match read_res {
                    Ok(Ok(n)) if n > 0 => n,
                    _ => continue,
                };
                let req_str = String::from_utf8_lossy(&buf[..n]);
                let first_line = req_str.lines().next().unwrap_or("");
                let mut parts = first_line.split_whitespace();
                let _method = parts.next().unwrap_or("");
                let raw_target = parts.next().unwrap_or("/");

                let (path, query) = raw_target.split_once('?').unwrap_or((raw_target, ""));
                if path != "/callback" {
                    let resp = "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
                    let _ = stream.write_all(resp.as_bytes()).await;
                    let _ = stream.shutdown().await;
                    continue;
                }

                let params = parse_query_params(query);
                if let Some(err_code) = params.get("error") {
                    let err_desc = params
                        .get("error_description")
                        .cloned()
                        .unwrap_or_else(|| err_code.clone());
                    let html = build_oauth_html_response(false, &err_desc);
                    let _ = stream.write_all(html.as_bytes()).await;
                    let _ = stream.shutdown().await;
                    let mut slot = active_oauth_cancel_slot().lock().await;
                    slot.take();
                    return Err(anyhow!("Google 拒绝授权: {err_desc}"));
                }

                let recv_state = params.get("state").map(String::as_str).unwrap_or("");
                if recv_state != expected_state {
                    let html = build_oauth_html_response(false, "State verification mismatch (CSRF guard)");
                    let _ = stream.write_all(html.as_bytes()).await;
                    let _ = stream.shutdown().await;
                    continue;
                }

                let Some(code) = params.get("code").filter(|c| !c.trim().is_empty()).cloned() else {
                    let html = build_oauth_html_response(false, "Missing authorization code");
                    let _ = stream.write_all(html.as_bytes()).await;
                    let _ = stream.shutdown().await;
                    let mut slot = active_oauth_cancel_slot().lock().await;
                    slot.take();
                    return Err(anyhow!("未收到 Google 授权码 (missing code parameter)"));
                };

                let html = build_oauth_html_response(true, "");
                let _ = stream.write_all(html.as_bytes()).await;
                let _ = stream.flush().await;
                let _ = stream.shutdown().await;
                break code;
            }
        }
    };

    {
        let mut slot = active_oauth_cancel_slot().lock().await;
        slot.take();
    }

    // Exchange authorization code for tokens
    let client = build_http_client(HTTP_TIMEOUT_SECS)?;
    let form_body = encode_form_body(&[
        ("code", &auth_code),
        ("client_id", &client_id),
        ("client_secret", &client_secret),
        ("redirect_uri", &redirect_uri),
        ("code_verifier", &code_verifier),
        ("grant_type", "authorization_code"),
    ]);

    let resp = client
        .post(GOOGLE_TOKEN_ENDPOINT)
        .header(CONTENT_TYPE, "application/x-www-form-urlencoded")
        .body(form_body)
        .send()
        .await
        .context("Failed contacting Google OAuth token endpoint")?;

    let status = resp.status();
    let resp_text = resp.text().await.unwrap_or_default();
    if !status.is_success() {
        return Err(anyhow!(
            "Google Token 交换失败 (HTTP {status}): {}",
            extract_google_error_message(&resp_text)
        ));
    }

    let tok: GoogleTokenResponse = serde_json::from_str(&resp_text)
        .context("Failed parsing Google OAuth token response")?;
    let email = fetch_google_account_email(&client, &tok.access_token, tok.id_token.as_deref()).await;
    let expiry_iso = (Utc::now() + chrono::Duration::seconds(tok.expires_in.max(60)))
        .format("%Y-%m-%dT%H:%M:%SZ")
        .to_string();

    {
        let conn = state.lock_db()?;
        set_encrypted_setting(&conn, &data_dir, SETTING_GDRIVE_ACCESS_TOKEN, &tok.access_token)?;
        if let Some(ref rt) = tok.refresh_token {
            if !rt.trim().is_empty() {
                set_encrypted_setting(&conn, &data_dir, SETTING_GDRIVE_REFRESH_TOKEN, rt)?;
            }
        }
        db::set_setting(&conn, SETTING_GDRIVE_TOKEN_EXPIRY, &expiry_iso)?;
        db::set_setting(&conn, SETTING_GDRIVE_ACCOUNT_EMAIL, &email)?;
    }

    // Best-effort ensure `Orion Studio Sync` folder exists right after connect so Drive link works immediately
    let _ = ensure_sync_folders(&client, &tok.access_token, state).await;

    get_status_inner(state)
}

fn extract_google_error_message(body: &str) -> String {
    if let Ok(val) = serde_json::from_str::<Value>(body) {
        if let Some(desc) = val.get("error_description").and_then(Value::as_str) {
            return desc.to_string();
        }
        if let Some(msg) = val
            .get("error")
            .and_then(|e| e.get("message"))
            .and_then(Value::as_str)
        {
            return msg.to_string();
        }
        if let Some(err) = val.get("error").and_then(Value::as_str) {
            return err.to_string();
        }
    }
    let trimmed = body.trim();
    if trimmed.chars().count() > 240 {
        let prefix: String = trimmed.chars().take(240).collect();
        format!("{prefix}...")
    } else {
        trimmed.to_string()
    }
}

/// Returns a valid Google OAuth access token, refreshing automatically via `refresh_token`
/// whenever expiry is within 60 seconds.
async fn ensure_valid_access_token(client: &Client, state: &AppState) -> Result<String> {
    let data_dir = resolve_data_dir_from_db_path(&state.db_path);
    let (access_opt, expiry_opt, refresh_opt, client_id, client_secret) = {
        let conn = state.lock_db()?;
        let access = get_encrypted_setting(&conn, &data_dir, SETTING_GDRIVE_ACCESS_TOKEN)?;
        let expiry = db::get_setting(&conn, SETTING_GDRIVE_TOKEN_EXPIRY)?;
        let refresh = get_encrypted_setting(&conn, &data_dir, SETTING_GDRIVE_REFRESH_TOKEN)?;
        let cid = db::get_setting(&conn, SETTING_GDRIVE_CLIENT_ID)?
            .unwrap_or_default()
            .trim()
            .to_string();
        let csec = get_encrypted_setting(&conn, &data_dir, SETTING_GDRIVE_CLIENT_SECRET)?
            .unwrap_or_default();
        (access, expiry, refresh, cid, csec)
    };

    if let (Some(access), Some(expiry_str)) = (&access_opt, &expiry_opt) {
        if let Ok(exp_dt) = DateTime::parse_from_rfc3339(expiry_str.trim()) {
            if exp_dt.with_timezone(&Utc) > Utc::now() + chrono::Duration::seconds(60) {
                return Ok(access.clone());
            }
        }
    }

    let Some(refresh_token) = refresh_opt else {
        return Err(anyhow!(
            "Google Drive 尚未授权或缺少 Refresh Token，请重新连接 / Not connected or missing refresh token"
        ));
    };
    if client_id.is_empty() || client_secret.is_empty() {
        return Err(anyhow!(
            "缺少 Google OAuth Client ID 或 Client Secret / Missing OAuth credentials"
        ));
    }

    let form_body = encode_form_body(&[
        ("client_id", &client_id),
        ("client_secret", &client_secret),
        ("refresh_token", &refresh_token),
        ("grant_type", "refresh_token"),
    ]);

    let resp = client
        .post(GOOGLE_TOKEN_ENDPOINT)
        .header(CONTENT_TYPE, "application/x-www-form-urlencoded")
        .body(form_body)
        .send()
        .await
        .context("Failed refreshing Google OAuth access token")?;

    let status = resp.status();
    let resp_text = resp.text().await.unwrap_or_default();
    if !status.is_success() {
        let err_msg = extract_google_error_message(&resp_text);
        if resp_text.contains("invalid_grant") {
            return Err(anyhow!(
                "Google Drive 授权已过期或被撤销，请点击「连接 Google Drive」重新授权 ({err_msg})"
            ));
        }
        return Err(anyhow!("刷新 Google Token 失败 (HTTP {status}): {err_msg}"));
    }

    let tok: GoogleTokenResponse = serde_json::from_str(&resp_text)
        .context("Failed parsing refreshed Google OAuth token response")?;
    let expiry_iso = (Utc::now() + chrono::Duration::seconds(tok.expires_in.max(60)))
        .format("%Y-%m-%dT%H:%M:%SZ")
        .to_string();

    {
        let conn = state.lock_db()?;
        set_encrypted_setting(&conn, &data_dir, SETTING_GDRIVE_ACCESS_TOKEN, &tok.access_token)?;
        if let Some(ref new_rt) = tok.refresh_token {
            if !new_rt.trim().is_empty() {
                set_encrypted_setting(&conn, &data_dir, SETTING_GDRIVE_REFRESH_TOKEN, new_rt)?;
            }
        }
        db::set_setting(&conn, SETTING_GDRIVE_TOKEN_EXPIRY, &expiry_iso)?;
    }

    Ok(tok.access_token)
}

pub async fn disconnect_google_drive(
    state: &AppState,
    clear_credentials: bool,
) -> Result<GDriveStatus> {
    cancel_active_oauth_connect().await;
    let data_dir = resolve_data_dir_from_db_path(&state.db_path);

    let token_to_revoke = {
        let conn = state.lock_db()?;
        get_encrypted_setting(&conn, &data_dir, SETTING_GDRIVE_REFRESH_TOKEN)
            .ok()
            .flatten()
            .or_else(|| {
                get_encrypted_setting(&conn, &data_dir, SETTING_GDRIVE_ACCESS_TOKEN)
                    .ok()
                    .flatten()
            })
    };

    // Best-effort token revocation on Google's servers
    if let Some(tok) = token_to_revoke {
        if let Ok(client) = build_http_client(8) {
            let body = encode_form_body(&[("token", &tok)]);
            let _ = client
                .post(GOOGLE_REVOKE_ENDPOINT)
                .header(CONTENT_TYPE, "application/x-www-form-urlencoded")
                .body(body)
                .send()
                .await;
        }
    }

    {
        let conn = state.lock_db()?;
        for key in [
            SETTING_GDRIVE_ACCESS_TOKEN,
            SETTING_GDRIVE_REFRESH_TOKEN,
            SETTING_GDRIVE_TOKEN_EXPIRY,
            SETTING_GDRIVE_ACCOUNT_EMAIL,
            SETTING_GDRIVE_SYNC_FOLDER_ID,
            SETTING_GDRIVE_MEDIA_FOLDER_ID,
        ] {
            db::set_setting(&conn, key, "")?;
        }
        if clear_credentials {
            db::set_setting(&conn, SETTING_GDRIVE_CLIENT_ID, "")?;
            db::set_setting(&conn, SETTING_GDRIVE_CLIENT_SECRET, "")?;
            db::set_setting(&conn, SETTING_GDRIVE_AUTO_SYNC, "false")?;
        }
    }

    get_status_inner(state)
}

// ============================================================
// Google Drive v3 REST Client (Folder, Multipart Upload, Download)
// ============================================================

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DriveFileMeta {
    id: String,
    #[serde(default)]
    name: String,
    #[serde(default)]
    trashed: Option<bool>,
    #[serde(default)]
    app_properties: Option<HashMap<String, String>>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DriveFileListResponse {
    #[serde(default)]
    files: Vec<DriveFileMeta>,
    #[serde(default)]
    next_page_token: Option<String>,
}

async fn verify_drive_folder_exists(
    client: &Client,
    token: &str,
    folder_id: &str,
) -> Result<bool> {
    if folder_id.trim().is_empty() {
        return Ok(false);
    }
    let url = format!("{DRIVE_FILES_API}/{}?fields=id,name,trashed", urlencoding::encode(folder_id));
    let resp = client
        .get(&url)
        .header(AUTHORIZATION, format!("Bearer {token}"))
        .send()
        .await?;
    if resp.status().as_u16() == 404 {
        return Ok(false);
    }
    if !resp.status().is_success() {
        return Ok(false);
    }
    let meta: DriveFileMeta = resp.json().await?;
    Ok(!meta.trashed.unwrap_or(false))
}

async fn find_or_create_folder(
    client: &Client,
    token: &str,
    folder_name: &str,
    parent_id: Option<&str>,
) -> Result<String> {
    let escaped_name = folder_name.replace('\'', "\\'");
    let parent_clause = match parent_id {
        Some(pid) => format!("'{}' in parents", pid.replace('\'', "\\'")),
        None => "'root' in parents".to_string(),
    };
    let q = format!(
        "name = '{escaped_name}' and mimeType = 'application/vnd.google-apps.folder' and {parent_clause} and trashed = false"
    );
    let url = format!(
        "{DRIVE_FILES_API}?q={}&fields=files(id,name,trashed)&spaces=drive&pageSize=10",
        urlencoding::encode(&q)
    );
    let resp = client
        .get(&url)
        .header(AUTHORIZATION, format!("Bearer {token}"))
        .send()
        .await
        .context("Failed querying Google Drive folders")?;

    let status = resp.status();
    let text = resp.text().await.unwrap_or_default();
    if !status.is_success() {
        return Err(anyhow!(
            "查询 Google Drive 目录失败 (HTTP {status}): {}",
            extract_google_error_message(&text)
        ));
    }

    let list: DriveFileListResponse = serde_json::from_str(&text)?;
    if let Some(existing) = list.files.into_iter().find(|f| !f.trashed.unwrap_or(false)) {
        return Ok(existing.id);
    }

    // Create folder
    let mut meta = serde_json::json!({
        "name": folder_name,
        "mimeType": "application/vnd.google-apps.folder"
    });
    if let Some(pid) = parent_id {
        meta["parents"] = serde_json::json!([pid]);
    }
    let create_resp = client
        .post(format!("{DRIVE_FILES_API}?fields=id,name"))
        .header(AUTHORIZATION, format!("Bearer {token}"))
        .json(&meta)
        .send()
        .await
        .context("Failed creating Google Drive folder")?;

    let cstatus = create_resp.status();
    let ctext = create_resp.text().await.unwrap_or_default();
    if !cstatus.is_success() {
        return Err(anyhow!(
            "创建 Google Drive 目录 '{folder_name}' 失败 (HTTP {cstatus}): {}",
            extract_google_error_message(&ctext)
        ));
    }
    let created: DriveFileMeta = serde_json::from_str(&ctext)?;
    Ok(created.id)
}

async fn ensure_sync_folders(
    client: &Client,
    token: &str,
    state: &AppState,
) -> Result<(String, String)> {
    let (cached_root, cached_media) = {
        let conn = state.lock_db()?;
        (
            db::get_setting(&conn, SETTING_GDRIVE_SYNC_FOLDER_ID)?.unwrap_or_default(),
            db::get_setting(&conn, SETTING_GDRIVE_MEDIA_FOLDER_ID)?.unwrap_or_default(),
        )
    };

    let root_id = if verify_drive_folder_exists(client, token, &cached_root).await.unwrap_or(false) {
        cached_root
    } else {
        find_or_create_folder(client, token, GDRIVE_FOLDER_NAME, None).await?
    };

    let media_id = if verify_drive_folder_exists(client, token, &cached_media).await.unwrap_or(false)
    {
        cached_media
    } else {
        find_or_create_folder(client, token, GDRIVE_MEDIA_FOLDER_NAME, Some(&root_id)).await?
    };

    {
        let conn = state.lock_db()?;
        db::set_setting(&conn, SETTING_GDRIVE_SYNC_FOLDER_ID, &root_id)?;
        db::set_setting(&conn, SETTING_GDRIVE_MEDIA_FOLDER_ID, &media_id)?;
    }

    Ok((root_id, media_id))
}

async fn list_drive_files_in_folder(
    client: &Client,
    token: &str,
    folder_id: &str,
) -> Result<Vec<DriveFileMeta>> {
    let mut all = Vec::new();
    let mut page_token: Option<String> = None;
    let q = format!("'{}' in parents and trashed = false", folder_id.replace('\'', "\\'"));

    loop {
        let mut url = format!(
            "{DRIVE_FILES_API}?q={}&fields=nextPageToken,files(id,name,trashed,appProperties)&spaces=drive&pageSize=1000",
            urlencoding::encode(&q)
        );
        if let Some(ref pt) = page_token {
            url.push_str("&pageToken=");
            url.push_str(&urlencoding::encode(pt));
        }

        let resp = client
            .get(&url)
            .header(AUTHORIZATION, format!("Bearer {token}"))
            .send()
            .await
            .context("Failed listing files in Google Drive folder")?;

        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        if !status.is_success() {
            return Err(anyhow!(
                "列出 Google Drive 文件失败 (HTTP {status}): {}",
                extract_google_error_message(&text)
            ));
        }

        let page: DriveFileListResponse = serde_json::from_str(&text)?;
        all.extend(page.files.into_iter().filter(|f| !f.trashed.unwrap_or(false)));
        match page.next_page_token {
            Some(next) if !next.is_empty() => page_token = Some(next),
            _ => break,
        }
    }

    Ok(all)
}

async fn download_drive_file_bytes(
    client: &Client,
    token: &str,
    file_id: &str,
) -> Result<Vec<u8>> {
    let url = format!("{DRIVE_FILES_API}/{}?alt=media", urlencoding::encode(file_id));
    let resp = client
        .get(&url)
        .header(AUTHORIZATION, format!("Bearer {token}"))
        .send()
        .await
        .context("Failed downloading file from Google Drive")?;

    let status = resp.status();
    if !status.is_success() {
        let err_text = resp.text().await.unwrap_or_default();
        return Err(anyhow!(
            "从 Google Drive 下载文件失败 (HTTP {status}): {}",
            extract_google_error_message(&err_text)
        ));
    }
    let bytes = resp.bytes().await.context("Failed reading Drive download body")?;
    Ok(bytes.to_vec())
}

fn build_multipart_related_body(
    boundary: &str,
    metadata_json: &str,
    content_type: &str,
    file_bytes: &[u8],
) -> Vec<u8> {
    let mut body = Vec::with_capacity(metadata_json.len() + file_bytes.len() + 256);
    body.extend_from_slice(format!("--{boundary}\r\n").as_bytes());
    body.extend_from_slice(b"Content-Type: application/json; charset=UTF-8\r\n\r\n");
    body.extend_from_slice(metadata_json.as_bytes());
    body.extend_from_slice(format!("\r\n--{boundary}\r\n").as_bytes());
    body.extend_from_slice(format!("Content-Type: {content_type}\r\n\r\n").as_bytes());
    body.extend_from_slice(file_bytes);
    body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
    body
}

async fn upload_drive_file_multipart(
    client: &Client,
    token: &str,
    existing_file_id: Option<&str>,
    parent_folder_id: &str,
    file_name: &str,
    content_type: &str,
    file_bytes: &[u8],
    app_properties: Option<HashMap<String, String>>,
) -> Result<String> {
    let mut meta = Map::new();
    meta.insert("name".to_string(), Value::String(file_name.to_string()));
    if existing_file_id.is_none() {
        meta.insert(
            "parents".to_string(),
            Value::Array(vec![Value::String(parent_folder_id.to_string())]),
        );
    }
    if let Some(ref props) = app_properties {
        let mut prop_map = Map::new();
        for (k, v) in props {
            prop_map.insert(k.clone(), Value::String(v.clone()));
        }
        meta.insert("appProperties".to_string(), Value::Object(prop_map));
    }

    let metadata_json = serde_json::to_string(&Value::Object(meta))?;
    let boundary = format!("orion_drive_{}", Uuid::new_v4().simple());
    let body = build_multipart_related_body(&boundary, &metadata_json, content_type, file_bytes);

    let (req, is_update) = match existing_file_id {
        Some(fid) if !fid.trim().is_empty() => (
            client.patch(format!(
                "{DRIVE_UPLOAD_API}/{}?uploadType=multipart&fields=id,name",
                urlencoding::encode(fid)
            )),
            true,
        ),
        _ => (
            client.post(format!("{DRIVE_UPLOAD_API}?uploadType=multipart&fields=id,name")),
            false,
        ),
    };

    let resp = req
        .header(AUTHORIZATION, format!("Bearer {token}"))
        .header(
            CONTENT_TYPE,
            format!("multipart/related; boundary={boundary}"),
        )
        .body(body)
        .send()
        .await
        .with_context(|| format!("Failed uploading '{file_name}' to Google Drive"))?;

    let status = resp.status();
    let text = resp.text().await.unwrap_or_default();
    if !status.is_success() {
        // If updating a stale/deleted file ID returned 404, retry as fresh create
        if is_update && status.as_u16() == 404 {
            return Box::pin(upload_drive_file_multipart(
                client,
                token,
                None,
                parent_folder_id,
                file_name,
                content_type,
                file_bytes,
                app_properties,
            ))
            .await;
        }
        return Err(anyhow!(
            "上传 '{file_name}' 到 Google Drive 失败 (HTTP {status}): {}",
            extract_google_error_message(&text)
        ));
    }

    let uploaded: DriveFileMeta = serde_json::from_str(&text)?;
    Ok(uploaded.id)
}

fn guess_mime_type(rel_path: &str) -> &'static str {
    let lower = rel_path.to_ascii_lowercase();
    if lower.ends_with(".png") {
        "image/png"
    } else if lower.ends_with(".jpg") || lower.ends_with(".jpeg") {
        "image/jpeg"
    } else if lower.ends_with(".webp") {
        "image/webp"
    } else if lower.ends_with(".gif") {
        "image/gif"
    } else if lower.ends_with(".pdf") {
        "application/pdf"
    } else if lower.ends_with(".json") {
        "application/json"
    } else {
        "application/octet-stream"
    }
}

fn drive_media_filename_for_rel(rel_path: &str) -> String {
    rel_path.replace('/', "__")
}

// ============================================================
// Public Service Operations (Status, Credentials, Full Sync)
// ============================================================

pub fn get_status_inner(state: &AppState) -> Result<GDriveStatus> {
    let data_dir = resolve_data_dir_from_db_path(&state.db_path);
    let conn = state.lock_db()?;
    ensure_sync_tombstones_table(&conn)?;

    let client_id = db::get_setting(&conn, SETTING_GDRIVE_CLIENT_ID)?
        .unwrap_or_default()
        .trim()
        .to_string();
    let client_secret_set = db::get_setting(&conn, SETTING_GDRIVE_CLIENT_SECRET)?
        .map(|s| !s.trim().is_empty())
        .unwrap_or(false);
    let refresh_set = db::get_setting(&conn, SETTING_GDRIVE_REFRESH_TOKEN)?
        .map(|s| !s.trim().is_empty())
        .unwrap_or(false);
    let access_set = db::get_setting(&conn, SETTING_GDRIVE_ACCESS_TOKEN)?
        .map(|s| !s.trim().is_empty())
        .unwrap_or(false);
    let account_email = db::get_setting(&conn, SETTING_GDRIVE_ACCOUNT_EMAIL)?
        .unwrap_or_default()
        .trim()
        .to_string();
    let sync_folder_id = db::get_setting(&conn, SETTING_GDRIVE_SYNC_FOLDER_ID)?
        .unwrap_or_default()
        .trim()
        .to_string();
    let auto_sync = db::get_setting(&conn, SETTING_GDRIVE_AUTO_SYNC)?
        .map(|s| matches!(s.trim().to_ascii_lowercase().as_str(), "true" | "1"))
        .unwrap_or(false);
    let last_sync_at = db::get_setting(&conn, SETTING_GDRIVE_LAST_SYNC_AT)?
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let last_sync_summary = db::get_setting(&conn, SETTING_GDRIVE_LAST_SYNC_SUMMARY)?
        .and_then(|raw| serde_json::from_str::<GDriveSyncSummary>(&raw).ok());
    let device_id = ensure_device_id(&conn)?;
    let syncable_stats = compute_syncable_stats(&conn, &data_dir).unwrap_or_default();

    let configured = !client_id.is_empty() && client_secret_set;
    let connected = configured && (refresh_set || access_set);

    Ok(GDriveStatus {
        configured,
        connected,
        client_id_masked: mask_client_id(&client_id),
        client_id,
        client_secret_set,
        account_email,
        drive_folder_url: build_drive_folder_url(&sync_folder_id),
        sync_folder_id,
        auto_sync,
        device_id,
        last_sync_at,
        last_sync_summary,
        syncable_stats,
    })
}

pub fn save_credentials_inner(
    state: &AppState,
    input: GDriveCredentialsInput,
) -> Result<GDriveStatus> {
    let data_dir = resolve_data_dir_from_db_path(&state.db_path);
    {
        let conn = state.lock_db()?;
        let cid = input.client_id.trim();
        db::set_setting(&conn, SETTING_GDRIVE_CLIENT_ID, cid)?;

        if let Some(ref raw_secret) = input.client_secret {
            let trimmed = raw_secret.trim();
            if trimmed == "__CLEAR__" {
                db::set_setting(&conn, SETTING_GDRIVE_CLIENT_SECRET, "")?;
            } else if !trimmed.is_empty() {
                set_encrypted_setting(&conn, &data_dir, SETTING_GDRIVE_CLIENT_SECRET, trimmed)?;
            }
        }

        if let Some(auto) = input.auto_sync {
            db::set_setting(
                &conn,
                SETTING_GDRIVE_AUTO_SYNC,
                if auto { "true" } else { "false" },
            )?;
        }
    }

    get_status_inner(state)
}

fn emit_progress(app: &AppHandle, stage: &str, message: impl Into<String>, current: usize, total: usize) {
    let _ = app.emit(
        GDRIVE_EVENT_PROGRESS,
        GDriveProgressEvent {
            stage: stage.to_string(),
            message: message.into(),
            current,
            total,
        },
    );
}

fn atomic_write_bytes(dest: &Path, bytes: &[u8]) -> Result<()> {
    if let Some(parent) = dest.parent() {
        fs::create_dir_all(parent)
            .with_context(|| format!("Failed creating parent directory: {}", parent.display()))?;
    }
    let tmp = dest.with_extension(format!("tmp.{}", Uuid::new_v4().simple()));
    fs::write(&tmp, bytes)
        .with_context(|| format!("Failed writing temp file: {}", tmp.display()))?;
    if fs::rename(&tmp, dest).is_err() {
        fs::copy(&tmp, dest)
            .with_context(|| format!("Failed copying synced file into place: {}", dest.display()))?;
        let _ = fs::remove_file(&tmp);
    }
    Ok(())
}

/// Executes full Google Drive sync in one of three modes:
/// - `smart_merge`: downloads remote data, creates pre-sync local backup, LWW + tombstone merges,
///   applies merged DB transactionally, incrementally downloads/uploads referenced media, uploads merged data & manifest.
/// - `push`: exports local snapshot, uploads missing/changed media, uploads data & manifest to Drive.
/// - `pull`: downloads remote data, creates pre-sync local backup, restores remote tables (preserving
///   local-only `app_settings` & secrets), downloads missing/changed media.
pub async fn sync_now(app: &AppHandle, state: &AppState, mode: SyncMode) -> Result<GDriveSyncResult> {
    let _sync_guard = sync_operation_lock().lock().await;
    let data_dir = resolve_data_dir_from_db_path(&state.db_path);
    let client = build_http_client(HTTP_TIMEOUT_SECS)?;

    emit_progress(app, "auth", "正在验证 Google Drive 授权...", 0, 5);
    let token = ensure_valid_access_token(&client, state).await?;

    emit_progress(app, "folder", "正在定位云端同步目录 Orion Studio Sync...", 1, 5);
    let (root_folder_id, media_folder_id) = ensure_sync_folders(&client, &token, state).await?;
    let drive_folder_url = build_drive_folder_url(&root_folder_id);

    // Inspect existing files in root sync folder & media subfolder
    let root_files = list_drive_files_in_folder(&client, &token, &root_folder_id).await?;
    let remote_media_files = list_drive_files_in_folder(&client, &token, &media_folder_id).await?;

    let existing_manifest_file = root_files
        .iter()
        .find(|f| f.name == GDRIVE_MANIFEST_FILE_NAME);
    let existing_data_file = root_files.iter().find(|f| f.name == GDRIVE_DATA_FILE_NAME);

    let mut remote_manifest: DriveSyncManifest = match existing_manifest_file {
        Some(mf) => {
            let bytes = download_drive_file_bytes(&client, &token, &mf.id).await?;
            serde_json::from_slice(&bytes).unwrap_or_default()
        }
        None => DriveSyncManifest::default(),
    };

    // Index existing remote media file IDs by name & recover manifest entries from appProperties if manifest lagged
    let mut remote_media_id_by_name: HashMap<String, String> = HashMap::new();
    for f in &remote_media_files {
        remote_media_id_by_name.insert(f.name.clone(), f.id.clone());
        if let Some(ref props) = f.app_properties {
            if let Some(rel_path) = props.get("orionRelPath") {
                if !rel_path.is_empty() && !remote_manifest.media.contains_key(rel_path) {
                    remote_manifest.media.insert(
                        rel_path.clone(),
                        DriveMediaEntry {
                            drive_file_id: f.id.clone(),
                            drive_file_name: f.name.clone(),
                            sha256: props.get("sha256").cloned().unwrap_or_default(),
                            size_bytes: 0,
                            updated_at: String::new(),
                        },
                    );
                }
            }
        }
    }

    // Download remote data payload if needed (smart_merge or pull)
    let remote_data_file_id = existing_data_file
        .map(|f| f.id.clone())
        .or_else(|| {
            if !remote_manifest.data_file_id.trim().is_empty() {
                Some(remote_manifest.data_file_id.clone())
            } else {
                None
            }
        });

    let remote_payload: Option<SyncPayload> = if matches!(mode, SyncMode::SmartMerge | SyncMode::Pull) {
        if let Some(ref fid) = remote_data_file_id {
            emit_progress(app, "download", "正在下载云端同步数据...", 2, 5);
            let bytes = download_drive_file_bytes(&client, &token, fid).await?;
            let parsed: SyncPayload = serde_json::from_slice(&bytes)
                .context("云端同步数据 orion-sync-data.json 解析失败")?;
            Some(parsed)
        } else {
            None
        }
    } else {
        None
    };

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
    let should_upload_db: bool;

    match mode {
        SyncMode::Push => {
            emit_progress(app, "merge", "正在打包本地数据快照...", 2, 5);
            let conn = state.lock_db()?;
            let (local_payload, media_set) = export_local_sync_payload(&conn, &data_dir)?;
            pushed_records = local_payload.tables.values().map(Vec::len).sum();
            final_payload = local_payload;
            target_media_paths = media_set;
            should_upload_db = true;
        }
        SyncMode::Pull => {
            let Some(remote_p) = remote_payload else {
                return Err(anyhow!(
                    "云端尚未发现同步数据（请先在源设备执行一次「同步」或「推送至云端」）"
                ));
            };
            emit_progress(app, "backup", "正在创建同步前本地安全备份...", 2, 5);
            {
                let mut conn = state.lock_db()?;
                let bp = create_pre_sync_backup(&conn, &data_dir)?;
                backup_path_str = Some(bp.to_string_lossy().into_owned());

                emit_progress(app, "merge", "正在恢复云端数据到本地数据库...", 3, 5);
                let _ = apply_sync_payload_to_local_db(&mut conn, &remote_p, &data_dir)?;
            }
            pulled_records = remote_p.tables.values().map(Vec::len).sum();
            target_media_paths = collect_media_paths_from_payload(&remote_p, &data_dir);
            final_payload = remote_p;
            should_upload_db = false;
        }
        SyncMode::SmartMerge => {
            emit_progress(app, "backup", "正在创建同步前本地安全备份...", 2, 5);
            let (local_payload, local_media, device_id) = {
                let conn = state.lock_db()?;
                let (lp, lm) = export_local_sync_payload(&conn, &data_dir)?;
                let dev_id = lp.device_id.clone();
                (lp, lm, dev_id)
            };

            if let Some(remote_p) = remote_payload {
                emit_progress(app, "merge", "正在智能合并本地与云端记录...", 3, 5);
                let (merged, mstats) = merge_sync_payloads(&local_payload, &remote_p, &device_id);
                pushed_records = mstats.pushed_records;
                pulled_records = mstats.pulled_records;
                deleted_locally = mstats.deleted_locally;
                deleted_remotely = mstats.deleted_remotely;

                // Only backup & write local DB if remote actually brought changes or deletions
                if pulled_records > 0 || deleted_locally > 0 {
                    let mut conn = state.lock_db()?;
                    let bp = create_pre_sync_backup(&conn, &data_dir)?;
                    backup_path_str = Some(bp.to_string_lossy().into_owned());
                    let _ = apply_sync_payload_to_local_db(&mut conn, &merged, &data_dir)?;
                }

                target_media_paths = collect_media_paths_from_payload(&merged, &data_dir);
                final_payload = merged;
            } else {
                // First sync to an empty cloud folder
                pushed_records = local_payload.tables.values().map(Vec::len).sum();
                target_media_paths = local_media;
                final_payload = local_payload;
            }
            should_upload_db = true;
        }
    }

    // Incremental Media Sync (Download missing/changed + Upload missing/changed)
    let media_total = target_media_paths.len();
    for (idx, rel_path) in target_media_paths.iter().enumerate() {
        let local_path = match resolve_rel_path_to_local_pathbuf(rel_path, &data_dir) {
            Ok(p) => p,
            Err(_) => continue,
        };
        let local_info = if local_path.is_file() {
            let meta_len = fs::metadata(&local_path).map(|m| m.len()).unwrap_or(0);
            if meta_len > 0 && meta_len <= MAX_MEDIA_FILE_BYTES {
                sha256_file_hex(&local_path).ok()
            } else {
                None
            }
        } else {
            None
        };

        let remote_entry = remote_manifest.media.get(rel_path).cloned();

        match mode {
            SyncMode::Pull => {
                if let Some(entry) = remote_entry {
                    let same = local_info
                        .as_ref()
                        .map(|(h, _)| h == &entry.sha256)
                        .unwrap_or(false);
                    if same {
                        media_skipped += 1;
                    } else {
                        emit_progress(
                            app,
                            "media_download",
                            format!("正在下载附件 ({}/{})...", idx + 1, media_total),
                            idx + 1,
                            media_total.max(1),
                        );
                        if let Ok(bytes) =
                            download_drive_file_bytes(&client, &token, &entry.drive_file_id).await
                        {
                            if bytes.len() as u64 <= MAX_MEDIA_FILE_BYTES {
                                atomic_write_bytes(&local_path, &bytes)?;
                                media_downloaded += 1;
                            }
                        }
                    }
                }
            }
            SyncMode::Push => {
                if let Some((local_sha, local_size)) = local_info {
                    let same = remote_entry
                        .as_ref()
                        .map(|e| e.sha256 == local_sha)
                        .unwrap_or(false);
                    if same {
                        media_skipped += 1;
                    } else {
                        emit_progress(
                            app,
                            "media_upload",
                            format!("正在上传附件 ({}/{})...", idx + 1, media_total),
                            idx + 1,
                            media_total.max(1),
                        );
                        let drive_name = drive_media_filename_for_rel(rel_path);
                        let existing_id = remote_entry
                            .as_ref()
                            .map(|e| e.drive_file_id.as_str())
                            .or_else(|| remote_media_id_by_name.get(&drive_name).map(String::as_str));
                        let bytes = fs::read(&local_path)?;
                        let mut props = HashMap::new();
                        props.insert("orionRelPath".to_string(), rel_path.clone());
                        props.insert("sha256".to_string(), local_sha.clone());
                        let fid = upload_drive_file_multipart(
                            &client,
                            &token,
                            existing_id,
                            &media_folder_id,
                            &drive_name,
                            guess_mime_type(rel_path),
                            &bytes,
                            Some(props),
                        )
                        .await?;
                        remote_manifest.media.insert(
                            rel_path.clone(),
                            DriveMediaEntry {
                                drive_file_id: fid,
                                drive_file_name: drive_name,
                                sha256: local_sha,
                                size_bytes: local_size,
                                updated_at: db::now_iso(),
                            },
                        );
                        media_uploaded += 1;
                    }
                }
            }
            SyncMode::SmartMerge => {
                match (local_info, remote_entry) {
                    (Some((local_sha, _)), Some(ref entry)) if local_sha == entry.sha256 => {
                        media_skipped += 1;
                    }
                    (None, Some(entry)) => {
                        emit_progress(
                            app,
                            "media_download",
                            format!("正在下载缺失附件 ({}/{})...", idx + 1, media_total),
                            idx + 1,
                            media_total.max(1),
                        );
                        if let Ok(bytes) =
                            download_drive_file_bytes(&client, &token, &entry.drive_file_id).await
                        {
                            if bytes.len() as u64 <= MAX_MEDIA_FILE_BYTES {
                                atomic_write_bytes(&local_path, &bytes)?;
                                media_downloaded += 1;
                            }
                        }
                    }
                    (Some((local_sha, local_size)), existing_entry) => {
                        emit_progress(
                            app,
                            "media_upload",
                            format!("正在上传新增/变更附件 ({}/{})...", idx + 1, media_total),
                            idx + 1,
                            media_total.max(1),
                        );
                        let drive_name = drive_media_filename_for_rel(rel_path);
                        let existing_id = existing_entry
                            .as_ref()
                            .map(|e| e.drive_file_id.as_str())
                            .or_else(|| remote_media_id_by_name.get(&drive_name).map(String::as_str));
                        let bytes = fs::read(&local_path)?;
                        let mut props = HashMap::new();
                        props.insert("orionRelPath".to_string(), rel_path.clone());
                        props.insert("sha256".to_string(), local_sha.clone());
                        let fid = upload_drive_file_multipart(
                            &client,
                            &token,
                            existing_id,
                            &media_folder_id,
                            &drive_name,
                            guess_mime_type(rel_path),
                            &bytes,
                            Some(props),
                        )
                        .await?;
                        remote_manifest.media.insert(
                            rel_path.clone(),
                            DriveMediaEntry {
                                drive_file_id: fid,
                                drive_file_name: drive_name,
                                sha256: local_sha,
                                size_bytes: local_size,
                                updated_at: db::now_iso(),
                            },
                        );
                        media_uploaded += 1;
                    }
                    (None, None) => {}
                }
            }
        }
    }

    let total_records: usize = final_payload.tables.values().map(Vec::len).sum();
    let synced_at = db::now_iso();

    // Upload updated `orion-sync-data.json` & `manifest.json` on SmartMerge / Push
    if should_upload_db {
        emit_progress(app, "upload", "正在上传同步数据到 Google Drive...", 4, 5);
        let data_bytes = serde_json::to_vec(&final_payload)
            .context("Failed serializing sync payload JSON")?;
        let data_sha = sha256_bytes_hex(&data_bytes);

        let uploaded_data_id = upload_drive_file_multipart(
            &client,
            &token,
            remote_data_file_id.as_deref(),
            &root_folder_id,
            GDRIVE_DATA_FILE_NAME,
            "application/json",
            &data_bytes,
            None,
        )
        .await?;

        remote_manifest.schema_version = GDRIVE_SYNC_SCHEMA_VERSION;
        remote_manifest.updated_at = synced_at.clone();
        remote_manifest.last_device_id = final_payload.device_id.clone();
        remote_manifest.data_file_id = uploaded_data_id;
        remote_manifest.data_sha256 = data_sha;
        remote_manifest.total_records = total_records;

        let manifest_bytes = serde_json::to_vec_pretty(&remote_manifest)
            .context("Failed serializing manifest.json")?;
        let existing_mf_id = existing_manifest_file.map(|f| f.id.as_str());
        let _ = upload_drive_file_multipart(
            &client,
            &token,
            existing_mf_id,
            &root_folder_id,
            GDRIVE_MANIFEST_FILE_NAME,
            "application/json",
            &manifest_bytes,
            None,
        )
        .await?;
    }

    let message = match mode {
        SyncMode::SmartMerge => format!(
            "双向同步完成：共 {total_records} 条记录（上传 {pushed_records} / 拉取 {pulled_records}），附件上传 {media_uploaded} / 下载 {media_downloaded} / 跳过 {media_skipped}"
        ),
        SyncMode::Push => format!(
            "已推送至云端：共 {total_records} 条记录，附件上传 {media_uploaded} / 跳过 {media_skipped}"
        ),
        SyncMode::Pull => format!(
            "已从云端恢复：共 {total_records} 条记录，附件下载 {media_downloaded} / 跳过 {media_skipped}"
        ),
    };

    let summary = GDriveSyncSummary {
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

    {
        let conn = state.lock_db()?;
        db::set_setting(&conn, SETTING_GDRIVE_LAST_SYNC_AT, &synced_at)?;
        if let Ok(json_str) = serde_json::to_string(&summary) {
            db::set_setting(&conn, SETTING_GDRIVE_LAST_SYNC_SUMMARY, &json_str)?;
        }
    }

    emit_progress(app, "done", &message, 5, 5);

    Ok(GDriveSyncResult {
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
        drive_folder_url,
        message,
    })
}

pub fn open_drive_folder_in_browser(app: &AppHandle, state: &AppState) -> Result<String> {
    let folder_id = {
        let conn = state.lock_db()?;
        db::get_setting(&conn, SETTING_GDRIVE_SYNC_FOLDER_ID)?
            .unwrap_or_default()
            .trim()
            .to_string()
    };
    let url = build_drive_folder_url(&folder_id)
        .unwrap_or_else(|| "https://drive.google.com/drive/my-drive".to_string());
    #[allow(deprecated)]
    app.shell()
        .open(url.clone(), None)
        .map_err(|e| anyhow!("无法在浏览器打开 Google Drive 目录: {e}"))?;
    Ok(url)
}

// Suppress unused import warning on platforms where Component isn't explicitly referenced
#[allow(dead_code)]
fn _check_no_parent_component(p: &Path) -> bool {
    !p.components().any(|c| matches!(c, Component::ParentDir))
}

// ============================================================
// Comprehensive Unit Tests
// ============================================================

#[cfg(test)]
mod tests {
    use super::*;

    fn make_temp_data_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "orion_gdrive_test_{tag}_{}",
            Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn setup_test_db() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        db::init_db(&conn).unwrap();
        ensure_sync_tombstones_table(&conn).unwrap();
        // Ensure lab_daily_notes.images_json exists even if testing before db migration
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
    fn test_local_secret_encryption_roundtrip_and_nonce_uniqueness() {
        let dir = make_temp_data_dir("crypto");
        let secret = "GOCSPX-test-secret-value-1234567890-中文";

        let enc1 = encrypt_local_secret(&dir, secret).unwrap();
        let enc2 = encrypt_local_secret(&dir, secret).unwrap();

        assert!(enc1.starts_with(ENC_PREFIX));
        assert!(enc2.starts_with(ENC_PREFIX));
        // Random nonce ensures identical plaintext encrypts to distinct ciphertexts
        assert_ne!(enc1, enc2);
        assert!(!enc1.contains(secret));

        assert_eq!(decrypt_local_secret(&dir, &enc1).unwrap(), secret);
        assert_eq!(decrypt_local_secret(&dir, &enc2).unwrap(), secret);

        // Empty string stays empty
        assert_eq!(encrypt_local_secret(&dir, "").unwrap(), "");
        assert_eq!(decrypt_local_secret(&dir, "").unwrap(), "");

        // Key file exists and is 32 bytes
        let key_path = dir.join(LOCAL_KEY_FILENAME);
        assert_eq!(fs::metadata(&key_path).unwrap().len(), 32);

        // Tampered ciphertext must fail authentication tag check
        let mut bad = enc1.clone();
        bad.push('A');
        assert!(decrypt_local_secret(&dir, &bad).is_err());

        let _ = fs::remove_dir_all(&dir);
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
        assert!(!is_safe_sync_media_rel_path("media/../.local_key"));
        assert!(!is_safe_sync_media_rel_path("../orion.db"));
        assert!(!is_safe_sync_media_rel_path("/etc/passwd"));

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
    }

    #[test]
    fn test_app_settings_secret_and_machine_local_exclusion_filter() {
        // Must NEVER be synced
        for excluded in [
            "gdrive_client_id",
            "gdrive_client_secret",
            "gdrive_access_token",
            "gdrive_refresh_token",
            "gdrive_account_email",
            "gdrive_device_id",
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
                "Setting '{excluded}' MUST be excluded from cloud sync"
            );
        }

        // Must be synced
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
    fn test_smart_merge_lww_tombstones_and_unique_dedup_and_secret_preservation() {
        let dir_a = make_temp_data_dir("dev_a");
        let dir_b = make_temp_data_dir("dev_b");

        let mut conn_a = setup_test_db();
        let conn_b = setup_test_db();

        // Seed Device A secrets & machine-local paths (must survive import!)
        db::set_setting(&conn_a, "zotero_dir", r"D:\LocalA\Zotero").unwrap();
        db::set_setting(&conn_a, "custom_api_key", "sk-secret-device-a").unwrap();
        db::set_setting(&conn_a, SETTING_GDRIVE_CLIENT_ID, "cid-a").unwrap();
        db::set_setting(&conn_a, "theme", "light").unwrap();

        // Seed Device B settings
        db::set_setting(&conn_b, "zotero_dir", "/Users/bob/Zotero").unwrap();
        db::set_setting(&conn_b, "custom_api_key", "sk-secret-device-b").unwrap();
        db::set_setting(&conn_b, "theme", "dark").unwrap();
        conn_b
            .execute(
                "UPDATE app_settings SET updated_at = '2026-12-03T12:00:00Z' WHERE key = 'theme'",
                [],
            )
            .unwrap();
        conn_a
            .execute(
                "UPDATE app_settings SET updated_at = '2026-12-03T10:00:00Z' WHERE key = 'theme'",
                [],
            )
            .unwrap();

        // Idea 1: edited more recently on Device B -> B wins
        conn_a
            .execute(
                "INSERT INTO ideas (id, title, content, status, research_line, tags_json, source, priority, organized_markdown, image_path, created_at, updated_at)
                 VALUES ('idea-1', 'Old Title A', 'body A', 'inbox', '', '[]', '', 'medium', '', '', '2026-12-01T00:00:00Z', '2026-12-02T08:00:00Z')",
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

        // Lab note 1 on Device A with image, tombstoned on Device B with NEWER timestamp -> deleted!
        let img_a = dir_a.join("media").join("lab_notes").join("ln_deleted.png");
        let img_a_json = serde_json::json!([{"id":"i1","path":img_a.to_string_lossy(),"createdAt":"2026-12-01T00:00:00Z"}]).to_string();
        conn_a
            .execute(
                "INSERT INTO lab_daily_notes (id, date, content, mentions_json, research_line, mood_tag, images_json, created_at, updated_at)
                 VALUES ('note-del', '2026-12-01', 'to be deleted', '[]', '', '', ?1, '2026-12-01T00:00:00Z', '2026-12-01T10:00:00Z')",
                params![img_a_json],
            )
            .unwrap();
        conn_b
            .execute(
                "INSERT INTO sync_tombstones (table_name, record_id, deleted_at)
                 VALUES ('lab_daily_notes', 'note-del', '2026-12-02T12:00:00Z')",
                [],
            )
            .unwrap();

        // Lab note 2 only on Device B with image -> pulled to Device A & path remapped to dir_a!
        let img_b = dir_b.join("media").join("lab_notes").join("ln_keep.png");
        let img_b_json = serde_json::json!([{"id":"i2","path":img_b.to_string_lossy(),"createdAt":"2026-12-03T00:00:00Z"}]).to_string();
        conn_b
            .execute(
                "INSERT INTO lab_daily_notes (id, date, content, mentions_json, research_line, mood_tag, images_json, created_at, updated_at)
                 VALUES ('note-keep', '2026-12-03', 'from B', '[]', '', '', ?1, '2026-12-03T01:00:00Z', '2026-12-03T01:00:00Z')",
                params![img_b_json],
            )
            .unwrap();

        // Duplicate scholar_papers with SAME external_id on A and B (different UUIDs)
        conn_a
            .execute(
                "INSERT INTO scholar_papers (id, external_id, title, is_read, is_starred, created_at)
                 VALUES ('p-a', 'W99999', 'Paper X', 1, 0, '2026-12-01T00:00:00Z')",
                [],
            )
            .unwrap();
        conn_b
            .execute(
                "INSERT INTO scholar_papers (id, external_id, title, is_read, is_starred, abstract_zh, created_at)
                 VALUES ('p-b', 'W99999', 'Paper X', 0, 1, '中文摘要', '2026-12-02T00:00:00Z')",
                [],
            )
            .unwrap();

        let (payload_a, _) = export_local_sync_payload(&conn_a, &dir_a).unwrap();
        let (payload_b, _) = export_local_sync_payload(&conn_b, &dir_b).unwrap();

        // Verify exported payloads contain ZERO secrets or machine-local paths
        let json_a = serde_json::to_string(&payload_a).unwrap();
        assert!(!json_a.contains("sk-secret-device-a"));
        assert!(!json_a.contains("cid-a"));
        assert!(!json_a.contains(r"D:\LocalA\Zotero"));

        let (merged, stats) = merge_sync_payloads(&payload_a, &payload_b, "device-a");
        assert!(stats.pulled_records >= 2);
        assert!(stats.deleted_locally >= 1);

        // Apply merged payload back to Device A
        let backup = create_pre_sync_backup(&conn_a, &dir_a).unwrap();
        assert!(backup.is_file());
        let media_refs = apply_sync_payload_to_local_db(&mut conn_a, &merged, &dir_a).unwrap();
        assert!(media_refs.contains("media/lab_notes/ln_keep.png"));
        assert!(!media_refs.contains("media/lab_notes/ln_deleted.png"));

        // Verify Device A local secrets & paths were NEVER clobbered
        assert_eq!(
            db::get_setting(&conn_a, "zotero_dir").unwrap().as_deref(),
            Some(r"D:\LocalA\Zotero")
        );
        assert_eq!(
            db::get_setting(&conn_a, "custom_api_key").unwrap().as_deref(),
            Some("sk-secret-device-a")
        );
        assert_eq!(
            db::get_setting(&conn_a, SETTING_GDRIVE_CLIENT_ID).unwrap().as_deref(),
            Some("cid-a")
        );
        // Synced setting updated via LWW (B was newer -> dark)
        assert_eq!(
            db::get_setting(&conn_a, "theme").unwrap().as_deref(),
            Some("dark")
        );

        // Verify Idea 1 got B's newer title
        let idea_title: String = conn_a
            .query_row("SELECT title FROM ideas WHERE id = 'idea-1'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(idea_title, "New Title B");

        // Verify tombstoned note-del is gone, note-keep is present with Device A's local path
        let note_del_exists: bool = conn_a
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM lab_daily_notes WHERE id = 'note-del')",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert!(!note_del_exists);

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
            dir_a.join("media").join("lab_notes").join("ln_keep.png")
        );

        // Verify scholar_papers external_id deduplication preserved BOTH is_read=1 AND is_starred=1 + abstract_zh
        let (cnt, is_read, is_starred, abs_zh): (i64, i64, i64, String) = conn_a
            .query_row(
                "SELECT COUNT(*), MAX(is_read), MAX(is_starred), MAX(abstract_zh) FROM scholar_papers WHERE external_id = 'W99999'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .unwrap();
        assert_eq!(cnt, 1);
        assert_eq!(is_read, 1);
        assert_eq!(is_starred, 1);
        assert_eq!(abs_zh, "中文摘要");

        // Verify backup listing works
        let backups = list_local_pre_sync_backups(&dir_a).unwrap();
        assert_eq!(backups.len(), 1);

        let _ = fs::remove_dir_all(&dir_a);
        let _ = fs::remove_dir_all(&dir_b);
    }

    #[test]
    fn test_oauth_url_and_pkce_format() {
        let (verifier, challenge) = generate_pkce_pair();
        assert!(verifier.len() >= 43 && verifier.len() <= 128);
        assert!(!challenge.contains('='));
        let url = build_google_auth_url(
            "123.apps.googleusercontent.com",
            "http://127.0.0.1:54321/callback",
            &challenge,
            "state123",
        );
        assert!(url.starts_with(GOOGLE_AUTH_ENDPOINT));
        assert!(url.contains("code_challenge_method=S256"));
        assert!(url.contains("access_type=offline"));
        assert!(url.contains("drive.file"));
        assert!(url.contains("state=state123"));
    }

    #[test]
    fn test_utf8_boundary_safety_in_path_normalization_and_error_truncation() {
        // 1. CJK path whose multi-byte UTF-8 character straddles prefix_with_slash.len()
        let data_dir = PathBuf::from(r"C:\Users\admin\AppData\Roaming\OrionStudio");
        let prefix_len = "C:/Users/admin/AppData/Roaming/OrionStudio/".len(); // 43 bytes
        // "D:/" is 3 ASCII bytes (3 % 3 == 0), so subsequent 3-byte CJK chars start at 3,6,...,42,45.
        // Therefore byte index 43 falls strictly inside the char at bytes 42..45!
        let cjk_straddling_path =
            r"D:\科研实验记录目录路径测试数据附件图片文件夹名称\receipt.pdf";
        let posix_check = cjk_straddling_path.replace('\\', "/");
        assert!(posix_check.len() > prefix_len);
        assert!(
            !posix_check.is_char_boundary(prefix_len),
            "Test fixture must straddle a UTF-8 char boundary at prefix_len={prefix_len}"
        );
        // Must return None cleanly without panicking
        assert_eq!(normalize_path_for_sync(cjk_straddling_path, &data_dir), None);

        // Also verify a CJK-rooted data_dir normalizes managed media cleanly
        let cjk_data_dir = PathBuf::from(r"D:\科研工作台\OrionStudio");
        let cjk_managed = r"D:\科研工作台\OrionStudio\media\lab_notes\实验凝胶.png";
        assert_eq!(
            normalize_path_for_sync(cjk_managed, &cjk_data_dir).as_deref(),
            Some("media/lab_notes/实验凝胶.png")
        );

        // 2. Non-ASCII error body crossing byte index 240 mid-character
        let mut raw_err = String::from("x"); // 1 byte offset so 1 + 80*3 = 241 straddles byte 240
        for _ in 0..250 {
            raw_err.push('错');
        }
        assert!(!raw_err.is_char_boundary(240));
        let msg = extract_google_error_message(&raw_err);
        assert!(msg.ends_with("..."));
        assert_eq!(msg.chars().count(), 243);
    }
}
