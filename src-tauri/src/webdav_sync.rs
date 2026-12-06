use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::fs;
use std::path::Path;
use std::sync::Mutex;
use std::time::Duration;

use anyhow::{anyhow, Context, Result};
use base64::Engine as _;
use chrono::{DateTime, Utc};
use reqwest::{Client, Method, StatusCode};
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use tauri::AppHandle;
use uuid::Uuid;

use crate::db;
use crate::folder_sync::{
    apply_sync_payload_to_local_db, atomic_write_bytes_same_dir, build_manifest_signature,
    collect_media_paths_from_payload, compute_syncable_stats, create_pre_sync_backup,
    current_device_hostname, current_device_os_label, emit_progress, ensure_device_id,
    ensure_sync_tombstones_table, export_local_sync_payload, format_active_lock_error,
    is_lock_timestamp_stale, merge_sync_payloads,
    resolve_data_dir_from_db_path, resolve_rel_path_to_local_pathbuf, sha256_bytes_hex,
    sha256_file_hex, sync_folder_media_rel_for_local_rel, sync_operation_lock,
    replace_local_tombstones, FolderMediaEntry, FolderSyncManifest, FolderSyncSummary,
    SyncFolderLockFile, SyncMode, SyncPayload, SyncableStats, FOLDER_SYNC_SCHEMA_VERSION,
    MAX_MEDIA_FILE_BYTES, SYNC_DATA_FILE_NAME, SYNC_LOCK_FILE_NAME, SYNC_MANIFEST_FILE_NAME,
};
use crate::state::AppState;

// ============================================================
// Constants & Local-Only Setting Keys (NEVER synced)
// ============================================================

pub const WEBDAV_REMOTE_SUBDIR: &str = "orion-studio";

pub const SETTING_SYNC_PROVIDER: &str = "sync_provider";
pub const SETTING_WEBDAV_SCHEME: &str = "sync_webdav_scheme";
pub const SETTING_WEBDAV_URL: &str = "sync_webdav_url";
pub const SETTING_WEBDAV_USERNAME: &str = "sync_webdav_username";
pub const SETTING_WEBDAV_PASSWORD: &str = "sync_webdav_password";
pub const SETTING_WEBDAV_MEDIA_MODE: &str = "sync_webdav_media_mode";
pub const SETTING_WEBDAV_AUTO_SYNC: &str = "sync_webdav_auto_sync";
pub const SETTING_WEBDAV_VERIFIED_AT: &str = "sync_webdav_verified_at";
pub const SETTING_WEBDAV_LAST_SYNC_AT: &str = "sync_webdav_last_sync_at";
pub const SETTING_WEBDAV_LAST_SYNC_SUMMARY: &str = "sync_webdav_last_sync_summary";

const LOCAL_SECRET_PREFIX: &str = "obf1:";
const LOCAL_SECRET_XOR_KEY: &[u8] = b"orion-studio-webdav-local-obf-v1";
const MAX_RETRY_ATTEMPTS: usize = 3;

// ============================================================
// Provider & Media Mode Enums
// ============================================================

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WebDavMediaMode {
    DuringSync,
    DatabaseOnly,
}

impl WebDavMediaMode {
    pub fn parse(raw: &str) -> Result<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "" | "during_sync" | "during-sync" | "on_sync" | "sync" => Ok(Self::DuringSync),
            "database_only" | "database-only" | "db_only" | "none" => Ok(Self::DatabaseOnly),
            other => Err(anyhow!(
                "Unsupported WebDAV media mode '{other}' (expected 'during_sync' or 'database_only')"
            )),
        }
    }

    pub fn as_str(&self) -> &'static str {
        match self {
            Self::DuringSync => "during_sync",
            Self::DatabaseOnly => "database_only",
        }
    }
}

pub fn normalize_sync_provider(raw: &str) -> Result<&'static str> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "" | "folder" | "local" | "local_folder" => Ok("folder"),
        "webdav" | "dav" => Ok("webdav"),
        other => Err(anyhow!(
            "Unsupported sync provider '{other}' (expected 'folder' or 'webdav')"
        )),
    }
}

pub fn get_active_sync_provider_inner(state: &AppState) -> Result<String> {
    let conn = state.lock_db()?;
    let raw = db::get_setting(&conn, SETTING_SYNC_PROVIDER)?.unwrap_or_default();
    Ok(normalize_sync_provider(&raw).unwrap_or("folder").to_string())
}

pub fn set_active_sync_provider_inner(state: &AppState, raw: &str) -> Result<String> {
    let normalized = normalize_sync_provider(raw)?;
    {
        let conn = state.lock_db()?;
        db::set_setting(&conn, SETTING_SYNC_PROVIDER, normalized)?;
    }
    state.auto_sync.notify_config_changed();
    Ok(normalized.to_string())
}

// ============================================================
// Local Secret Obfuscation (SQLite-local, never exported)
// ============================================================

pub fn obfuscate_local_secret(plain: &str) -> String {
    if plain.is_empty() {
        return String::new();
    }
    let xored: Vec<u8> = plain
        .as_bytes()
        .iter()
        .enumerate()
        .map(|(i, b)| b ^ LOCAL_SECRET_XOR_KEY[i % LOCAL_SECRET_XOR_KEY.len()])
        .collect();
    let encoded = base64::engine::general_purpose::STANDARD.encode(xored);
    format!("{LOCAL_SECRET_PREFIX}{encoded}")
}

pub fn deobfuscate_local_secret(stored: &str) -> String {
    let trimmed = stored.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    if let Some(rest) = trimmed.strip_prefix(LOCAL_SECRET_PREFIX) {
        let Ok(raw_bytes) = base64::engine::general_purpose::STANDARD.decode(rest) else {
            return String::new();
        };
        let plain_bytes: Vec<u8> = raw_bytes
            .iter()
            .enumerate()
            .map(|(i, b)| b ^ LOCAL_SECRET_XOR_KEY[i % LOCAL_SECRET_XOR_KEY.len()])
            .collect();
        return String::from_utf8(plain_bytes).unwrap_or_default();
    }
    // Legacy plaintext fallback
    stored.to_string()
}

// ============================================================
// Endpoint URL Normalization & Path Joining
// ============================================================

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NormalizedWebDavEndpoint {
    pub scheme: String,
    pub server_url: String,
    pub remote_root_url: String,
}

pub fn normalize_webdav_endpoint(
    raw_scheme: &str,
    raw_server_url: &str,
) -> Result<NormalizedWebDavEndpoint> {
    let trimmed = raw_server_url.trim();
    if trimmed.is_empty() {
        return Err(anyhow!(
            "请输入 WebDAV 服务器地址（例如 dav.jianguoyun.com/dav） / Please enter a WebDAV server URL"
        ));
    }
    if trimmed.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err(anyhow!(
            "WebDAV 服务器地址不能包含空格或控制字符 / WebDAV URL must not contain spaces or control characters"
        ));
    }

    let lower = trimmed.to_ascii_lowercase();
    let (detected_scheme, without_scheme) = if lower.starts_with("https://") {
        ("https".to_string(), &trimmed[8..])
    } else if lower.starts_with("http://") {
        ("http".to_string(), &trimmed[7..])
    } else {
        let s = match raw_scheme.trim().to_ascii_lowercase().as_str() {
            "" | "https" => "https",
            "http" => "http",
            other => {
                return Err(anyhow!(
                    "不支持的协议 '{other}'，仅支持 https 或 http / Unsupported scheme '{other}'"
                ))
            }
        };
        (s.to_string(), trimmed)
    };

    let without_query = without_scheme
        .split(['?', '#'])
        .next()
        .unwrap_or("")
        .trim_start_matches('/')
        .trim_end_matches('/');

    if without_query.is_empty() {
        return Err(anyhow!(
            "WebDAV 服务器主机名不能为空 / WebDAV server host cannot be empty"
        ));
    }

    let (host, rest_path) = match without_query.find('/') {
        Some(idx) => (&without_query[..idx], without_query[idx + 1..].trim_matches('/')),
        None => (without_query, ""),
    };

    if host.is_empty() || host.contains('@') {
        return Err(anyhow!(
            "WebDAV 服务器主机名格式无效（请不要在网址中内嵌用户名或密码） / Invalid WebDAV host"
        ));
    }

    // Strip any trailing `/orion-studio` segments the user may have pasted so we always
    // append exactly one `/orion-studio/` collection suffix.
    let mut clean_segments: Vec<&str> = rest_path
        .split('/')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect();
    while clean_segments
        .last()
        .map(|last| last.eq_ignore_ascii_case(WEBDAV_REMOTE_SUBDIR))
        .unwrap_or(false)
    {
        clean_segments.pop();
    }

    let server_url = if clean_segments.is_empty() {
        host.to_string()
    } else {
        format!("{host}/{}", clean_segments.join("/"))
    };

    let remote_root_url = format!("{detected_scheme}://{server_url}/{WEBDAV_REMOTE_SUBDIR}/");

    Ok(NormalizedWebDavEndpoint {
        scheme: detected_scheme,
        server_url,
        remote_root_url,
    })
}

pub fn join_remote_url(remote_root_url: &str, rel_posix: &str) -> String {
    let base = remote_root_url.trim_end_matches('/');
    let trimmed = rel_posix.trim();
    if trimmed.is_empty() || trimmed == "/" {
        return format!("{base}/");
    }
    let is_dir = trimmed.ends_with('/');
    let encoded_segments: Vec<String> = trimmed
        .trim_matches('/')
        .split('/')
        .filter(|s| !s.is_empty())
        .map(|seg| urlencoding::encode(seg).into_owned())
        .collect();
    if encoded_segments.is_empty() {
        format!("{base}/")
    } else if is_dir {
        format!("{base}/{}/", encoded_segments.join("/"))
    } else {
        format!("{base}/{}", encoded_segments.join("/"))
    }
}

// ============================================================
// Public DTOs
// ============================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebDavConfigInput {
    pub scheme: String,
    pub server_url: String,
    pub username: String,
    #[serde(default)]
    pub password: Option<String>,
    #[serde(default)]
    pub media_mode: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebDavRemotePackageInfo {
    pub reachable: bool,
    pub remote_dir_exists: bool,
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
pub struct WebDavSyncStatus {
    pub configured: bool,
    pub scheme: String,
    pub server_url: String,
    pub remote_root_url: String,
    pub username: String,
    pub password_set: bool,
    pub media_mode: String,
    pub auto_sync: bool,
    pub verified_at: Option<String>,
    pub device_id: String,
    pub last_sync_at: Option<String>,
    pub last_sync_summary: Option<FolderSyncSummary>,
    pub syncable_stats: SyncableStats,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebDavVerifyResult {
    pub ok: bool,
    pub remote_root_url: String,
    pub created_dir: bool,
    pub package_info: WebDavRemotePackageInfo,
    pub message: String,
    pub status: Option<WebDavSyncStatus>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebDavSyncResult {
    pub ok: bool,
    pub mode: String,
    pub media_mode: String,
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
    pub remote_root_url: String,
    pub message: String,
}

// ============================================================
// WebDAV HTTP Client (reqwest + rustls, rate-limit friendly)
// ============================================================

#[derive(Debug, Clone)]
pub struct WebDavClient {
    http: Client,
    pub remote_root_url: String,
    username: String,
    password: String,
}

impl WebDavClient {
    pub fn new(
        remote_root_url: impl Into<String>,
        username: impl Into<String>,
        password: impl Into<String>,
    ) -> Result<Self> {
        let remote_root_url = remote_root_url.into();
        let mut builder = Client::builder()
            .user_agent(format!("Orion-Studio/{}", env!("CARGO_PKG_VERSION")))
            .connect_timeout(Duration::from_secs(15))
            .timeout(Duration::from_secs(120));
        if remote_root_url.contains("://127.0.0.1")
            || remote_root_url.contains("://localhost")
            || remote_root_url.contains("://[::1]")
        {
            builder = builder.no_proxy();
        }
        let http = builder
            .build()
            .context("Failed to initialize WebDAV HTTP client")?;
        Ok(Self {
            http,
            remote_root_url,
            username: username.into(),
            password: password.into(),
        })
    }

    async fn send_with_retry(
        &self,
        method: Method,
        url: &str,
        headers: &[(&str, &str)],
        body: Option<&[u8]>,
    ) -> Result<reqwest::Response> {
        let mut last_err: Option<anyhow::Error> = None;
        for attempt in 0..MAX_RETRY_ATTEMPTS {
            let mut req = self
                .http
                .request(method.clone(), url)
                .basic_auth(&self.username, Some(&self.password));
            for (k, v) in headers {
                req = req.header(*k, *v);
            }
            if let Some(bytes) = body {
                req = req.body(bytes.to_vec());
            }

            match req.send().await {
                Ok(resp) => {
                    let status = resp.status();
                    if (status == StatusCode::TOO_MANY_REQUESTS
                        || status == StatusCode::SERVICE_UNAVAILABLE)
                        && attempt + 1 < MAX_RETRY_ATTEMPTS
                    {
                        let retry_secs = resp
                            .headers()
                            .get(reqwest::header::RETRY_AFTER)
                            .and_then(|v| v.to_str().ok())
                            .and_then(|s| s.trim().parse::<u64>().ok())
                            .unwrap_or(1u64 << attempt)
                            .clamp(1, 8);
                        tokio::time::sleep(Duration::from_secs(retry_secs)).await;
                        continue;
                    }
                    return Ok(resp);
                }
                Err(err) => {
                    last_err = Some(anyhow!("WebDAV 网络请求失败 ({url}): {err}"));
                    if attempt + 1 < MAX_RETRY_ATTEMPTS {
                        tokio::time::sleep(Duration::from_secs(1u64 << attempt)).await;
                        continue;
                    }
                }
            }
        }
        Err(last_err.unwrap_or_else(|| anyhow!("WebDAV 请求失败: {url}")))
    }

    fn auth_error(status: StatusCode, url: &str) -> anyhow::Error {
        anyhow!(
            "WebDAV 认证或权限被拒绝 (HTTP {} · {})。请检查用户名与密码；若使用坚果云 (Nutstore)，请在坚果云网页端「账户信息 → 安全选项 → 第三方应用管理」生成专用应用密码，而非登录密码。",
            status.as_u16(),
            url
        )
    }

    pub async fn propfind_depth_0(&self, url: &str) -> Result<StatusCode> {
        let method = Method::from_bytes(b"PROPFIND").context("Invalid PROPFIND method")?;
        let resp = self
            .send_with_retry(method, url, &[("Depth", "0")], None)
            .await?;
        Ok(resp.status())
    }

    pub async fn mkcol(&self, url: &str) -> Result<StatusCode> {
        let method = Method::from_bytes(b"MKCOL").context("Invalid MKCOL method")?;
        let resp = self.send_with_retry(method, url, &[], None).await?;
        Ok(resp.status())
    }

    pub async fn get_bytes_opt(&self, rel_path: &str) -> Result<Option<Vec<u8>>> {
        let url = join_remote_url(&self.remote_root_url, rel_path);
        let resp = self.send_with_retry(Method::GET, &url, &[], None).await?;
        let status = resp.status();
        if status == StatusCode::NOT_FOUND || status == StatusCode::GONE {
            return Ok(None);
        }
        if status == StatusCode::UNAUTHORIZED || status == StatusCode::FORBIDDEN {
            return Err(Self::auth_error(status, &url));
        }
        if !status.is_success() {
            return Err(anyhow!(
                "WebDAV 下载失败 (HTTP {}): {}",
                status.as_u16(),
                rel_path
            ));
        }
        let bytes = resp
            .bytes()
            .await
            .with_context(|| format!("读取 WebDAV 响应体失败: {rel_path}"))?;
        Ok(Some(bytes.to_vec()))
    }

    pub async fn put_bytes(
        &self,
        rel_path: &str,
        bytes: &[u8],
        content_type: &str,
    ) -> Result<()> {
        let url = join_remote_url(&self.remote_root_url, rel_path);
        let resp = self
            .send_with_retry(
                Method::PUT,
                &url,
                &[("Content-Type", content_type)],
                Some(bytes),
            )
            .await?;
        let status = resp.status();
        if status == StatusCode::UNAUTHORIZED || status == StatusCode::FORBIDDEN {
            return Err(Self::auth_error(status, &url));
        }
        if status.is_success() {
            return Ok(());
        }
        Err(anyhow!(
            "WebDAV 上传失败 (HTTP {}): {}",
            status.as_u16(),
            rel_path
        ))
    }

    pub async fn delete_opt(&self, rel_path: &str) -> Result<()> {
        let url = join_remote_url(&self.remote_root_url, rel_path);
        let resp = self
            .send_with_retry(Method::DELETE, &url, &[], None)
            .await?;
        let status = resp.status();
        if status == StatusCode::UNAUTHORIZED || status == StatusCode::FORBIDDEN {
            return Err(Self::auth_error(status, &url));
        }
        if status.is_success() || status == StatusCode::NOT_FOUND || status == StatusCode::GONE {
            return Ok(());
        }
        Err(anyhow!(
            "WebDAV 删除失败 (HTTP {}): {}",
            status.as_u16(),
            rel_path
        ))
    }

    async fn mkcol_idempotent(&self, dir_url: &str) -> Result<bool> {
        let status = self.mkcol(dir_url).await?;
        if status == StatusCode::UNAUTHORIZED || status == StatusCode::FORBIDDEN {
            return Err(Self::auth_error(status, dir_url));
        }
        match status.as_u16() {
            200 | 201 | 204 => Ok(true),
            301 | 302 | 405 => Ok(false), // Collection already exists (Nutstore returns 405)
            409 => Err(anyhow!(
                "WebDAV 父目录不存在，无法创建目录 ({dir_url})。请确认基础路径是否正确（例如坚果云需填写 dav.jianguoyun.com/dav）。"
            )),
            other => Err(anyhow!("WebDAV 创建目录失败 (HTTP {other}): {dir_url}")),
        }
    }

    pub async fn ensure_remote_dir(
        &self,
        rel_dir: &str,
        ensured_dirs: &mut HashSet<String>,
    ) -> Result<()> {
        if !ensured_dirs.contains("") {
            self.mkcol_idempotent(&self.remote_root_url).await?;
            ensured_dirs.insert(String::new());
        }

        let clean = rel_dir.trim_matches('/');
        if clean.is_empty() {
            return Ok(());
        }

        let mut acc = String::new();
        for seg in clean.split('/').filter(|s| !s.is_empty()) {
            if !acc.is_empty() {
                acc.push('/');
            }
            acc.push_str(seg);
            if ensured_dirs.contains(&acc) {
                continue;
            }
            let dir_url = join_remote_url(&self.remote_root_url, &format!("{acc}/"));
            self.mkcol_idempotent(&dir_url).await?;
            ensured_dirs.insert(acc.clone());
        }
        Ok(())
    }

    pub async fn put_bytes_ensuring_parents(
        &self,
        rel_path: &str,
        bytes: &[u8],
        content_type: &str,
        ensured_dirs: &mut HashSet<String>,
    ) -> Result<()> {
        let parent_rel = rel_path
            .rsplit_once('/')
            .map(|(p, _)| p)
            .unwrap_or("");
        self.ensure_remote_dir(parent_rel, ensured_dirs).await?;

        let url = join_remote_url(&self.remote_root_url, rel_path);
        let resp = self
            .send_with_retry(
                Method::PUT,
                &url,
                &[("Content-Type", content_type)],
                Some(bytes),
            )
            .await?;
        let status = resp.status();
        if status == StatusCode::CONFLICT {
            // Remote directory cache might be stale; invalidate and retry once.
            ensured_dirs.remove("");
            if !parent_rel.is_empty() {
                let mut acc = String::new();
                for seg in parent_rel.split('/').filter(|s| !s.is_empty()) {
                    if !acc.is_empty() {
                        acc.push('/');
                    }
                    acc.push_str(seg);
                    ensured_dirs.remove(&acc);
                }
            }
            self.ensure_remote_dir(parent_rel, ensured_dirs).await?;
            return self.put_bytes(rel_path, bytes, content_type).await;
        }
        if status == StatusCode::UNAUTHORIZED || status == StatusCode::FORBIDDEN {
            return Err(Self::auth_error(status, &url));
        }
        if status.is_success() {
            return Ok(());
        }
        Err(anyhow!(
            "WebDAV 上传失败 (HTTP {}): {}",
            status.as_u16(),
            rel_path
        ))
    }
}

// ============================================================
// Manifest Validation, Remote Inspection & Verification
// ============================================================

fn is_safe_root_filename(name: &str) -> bool {
    let trimmed = name.trim();
    !trimmed.is_empty()
        && !trimmed.contains('/')
        && !trimmed.contains('\\')
        && !trimmed.contains('\0')
        && !trimmed.contains(':')
        && trimmed != "."
        && trimmed != ".."
}

fn validate_manifest_metadata(manifest: &FolderSyncManifest) -> Result<()> {
    if manifest.schema_version == 0 || manifest.schema_version > FOLDER_SYNC_SCHEMA_VERSION {
        return Err(anyhow!(
            "远端同步清单版本不受支持 (schemaVersion={})，请先升级 Orion Studio",
            manifest.schema_version
        ));
    }
    if !is_safe_root_filename(&manifest.data_file) {
        return Err(anyhow!(
            "远端同步清单中的 dataFile 字段不合法: {}",
            manifest.data_file
        ));
    }
    let sha = manifest.data_sha256.trim();
    if sha.len() != 64 || !sha.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err(anyhow!(
            "远端同步清单中的 dataSha256 校验值无效（文件可能未上传完成）"
        ));
    }
    Ok(())
}

pub async fn inspect_remote_with_client(client: &WebDavClient) -> Result<WebDavRemotePackageInfo> {
    let mut info = WebDavRemotePackageInfo {
        reachable: true,
        remote_dir_exists: true,
        ..Default::default()
    };

    if let Ok(Some(lock_bytes)) = client.get_bytes_opt(SYNC_LOCK_FILE_NAME).await {
        if let Ok(lock) = serde_json::from_slice::<SyncFolderLockFile>(&lock_bytes) {
            if !is_lock_timestamp_stale(&lock) {
                info.active_lock = Some(lock);
            }
        }
    }

    match client.get_bytes_opt(SYNC_MANIFEST_FILE_NAME).await? {
        None => {
            // Check whether orphaned data file exists without manifest
            if let Ok(Some(_)) = client.get_bytes_opt(SYNC_DATA_FILE_NAME).await {
                info.has_sync_package = true;
                info.manifest_valid = false;
                info.integrity_error = Some(format!(
                    "远端存在 {SYNC_DATA_FILE_NAME} 但缺少 {SYNC_MANIFEST_FILE_NAME}（可能上次上传未完成），请重试同步或由源设备推送覆盖"
                ));
            }
            Ok(info)
        }
        Some(mf_bytes) => {
            info.has_sync_package = true;
            match serde_json::from_slice::<FolderSyncManifest>(&mf_bytes) {
                Ok(mf) => {
                    if let Err(err) = validate_manifest_metadata(&mf) {
                        info.manifest_valid = false;
                        info.integrity_error = Some(err.to_string());
                    } else {
                        info.manifest_valid = true;
                        info.schema_version = Some(mf.schema_version);
                        info.updated_at = Some(mf.updated_at);
                        info.last_device_id = Some(mf.last_device_id);
                        info.last_device_name = Some(mf.last_device_name);
                        info.last_device_os = Some(mf.last_device_os);
                        info.total_records = Some(mf.total_records);
                        info.media_count = Some(mf.media.len());
                    }
                }
                Err(e) => {
                    info.manifest_valid = false;
                    info.integrity_error = Some(format!(
                        "远端同步清单 {SYNC_MANIFEST_FILE_NAME} 解析失败: {e}"
                    ));
                }
            }
            Ok(info)
        }
    }
}

pub async fn verify_endpoint(client: &WebDavClient) -> Result<(bool, WebDavRemotePackageInfo)> {
    let mut created_dir = false;
    let status = client.propfind_depth_0(&client.remote_root_url).await?;

    if status == StatusCode::UNAUTHORIZED || status == StatusCode::FORBIDDEN {
        return Err(WebDavClient::auth_error(status, &client.remote_root_url));
    }

    if status == StatusCode::NOT_FOUND {
        created_dir = client.mkcol_idempotent(&client.remote_root_url).await?;
    } else if status == StatusCode::METHOD_NOT_ALLOWED || status == StatusCode::NOT_IMPLEMENTED {
        // Some minimalist WebDAV servers reject PROPFIND; fallback to MKCOL idempotent check
        created_dir = client.mkcol_idempotent(&client.remote_root_url).await?;
    } else if !status.is_success() && status.as_u16() != 207 {
        return Err(anyhow!(
            "WebDAV 服务器探测失败 (HTTP {}): {}",
            status.as_u16(),
            client.remote_root_url
        ));
    }

    // Non-destructive write + delete capability check
    let probe_name = format!(".orion-verify-{}.tmp", Uuid::new_v4());
    client.put_bytes(&probe_name, b"ok", "text/plain").await?;
    let _ = client.delete_opt(&probe_name).await;

    let package_info = inspect_remote_with_client(client).await?;
    Ok((created_dir, package_info))
}

async fn read_verified_remote_package_webdav(
    client: &WebDavClient,
) -> Result<Option<(FolderSyncManifest, SyncPayload)>> {
    let manifest_bytes = client.get_bytes_opt(SYNC_MANIFEST_FILE_NAME).await?;
    let Some(mf_bytes) = manifest_bytes else {
        if client.get_bytes_opt(SYNC_DATA_FILE_NAME).await?.is_some() {
            return Err(anyhow!(
                "WebDAV 远端存在 {SYNC_DATA_FILE_NAME} 但缺少 {SYNC_MANIFEST_FILE_NAME}（上传可能未完成），已中止以保护本地数据"
            ));
        }
        return Ok(None);
    };

    let manifest: FolderSyncManifest = serde_json::from_slice(&mf_bytes).map_err(|e| {
        anyhow!(
            "WebDAV 远端同步清单 {SYNC_MANIFEST_FILE_NAME} 解析失败，已中止以保护本地数据：{e}"
        )
    })?;
    validate_manifest_metadata(&manifest)?;

    let data_bytes = client
        .get_bytes_opt(&manifest.data_file)
        .await?
        .ok_or_else(|| {
            anyhow!(
                "WebDAV 远端存在 {SYNC_MANIFEST_FILE_NAME} 但缺少 {}，已中止以保护本地数据",
                manifest.data_file
            )
        })?;

    let actual_sha = sha256_bytes_hex(&data_bytes);
    if !actual_sha.eq_ignore_ascii_case(manifest.data_sha256.trim()) {
        return Err(anyhow!(
            "WebDAV 远端清单与数据文件 SHA-256 不一致（远端文件可能尚未完整同步），已中止以保护本地数据"
        ));
    }

    let payload: SyncPayload = serde_json::from_slice(&data_bytes).map_err(|e| {
        anyhow!(
            "WebDAV 远端同步数据 {} 解析失败，已中止以保护本地数据：{e}",
            manifest.data_file
        )
    })?;

    Ok(Some((manifest, payload)))
}

// ============================================================
// Core WebDAV Sync Routine (short DB locks, NEVER held across .await)
// ============================================================

enum PreSyncDecision {
    Ready {
        final_payload: SyncPayload,
        target_media_paths: BTreeSet<String>,
        should_write_remote_db: bool,
        pushed_records: usize,
        pulled_records: usize,
        deleted_locally: usize,
        deleted_remotely: usize,
        backup_path_str: Option<String>,
    },
}

fn parse_rfc3339_utc(raw: &str) -> Option<DateTime<Utc>> {
    DateTime::parse_from_rfc3339(raw.trim())
        .ok()
        .map(|dt| dt.with_timezone(&Utc))
}

pub async fn sync_webdav_core(
    db_mutex: &Mutex<Connection>,
    data_dir: &Path,
    client: &WebDavClient,
    mode: SyncMode,
    media_mode: WebDavMediaMode,
    app: Option<&AppHandle>,
) -> Result<WebDavSyncResult> {
    sync_webdav_core_with_sig(db_mutex, data_dir, client, mode, media_mode, app)
        .await
        .map(|(res, _)| res)
}

async fn sync_webdav_core_with_sig(
    db_mutex: &Mutex<Connection>,
    data_dir: &Path,
    client: &WebDavClient,
    mode: SyncMode,
    media_mode: WebDavMediaMode,
    app: Option<&AppHandle>,
) -> Result<(WebDavSyncResult, Option<String>)> {
    emit_progress(app, "folder", "正在连接 WebDAV 服务器并检查同步锁...", 0, 5);

    let device_id = {
        let conn = db_mutex
            .lock()
            .map_err(|_| anyhow!("Orion Studio SQLite connection mutex was poisoned"))?;
        ensure_sync_tombstones_table(&conn)?;
        ensure_device_id(&conn)?
    };

    let mut ensured_dirs: HashSet<String> = HashSet::new();
    if matches!(mode, SyncMode::SmartMerge | SyncMode::Push) {
        client.ensure_remote_dir("", &mut ensured_dirs).await?;
    } else {
        // Pull still checks reachability/auth via lock check below
        let status = client.propfind_depth_0(&client.remote_root_url).await?;
        if status == StatusCode::UNAUTHORIZED || status == StatusCode::FORBIDDEN {
            return Err(WebDavClient::auth_error(status, &client.remote_root_url));
        }
        if status == StatusCode::NOT_FOUND {
            return Err(anyhow!(
                "WebDAV 远端尚未创建 /{WEBDAV_REMOTE_SUBDIR}/ 目录，请先在源设备执行一次同步或点击「验证服务器」"
            ));
        }
    }

    // Check existing remote lock
    if let Some(lock_bytes) = client.get_bytes_opt(SYNC_LOCK_FILE_NAME).await? {
        if let Ok(existing_lock) = serde_json::from_slice::<SyncFolderLockFile>(&lock_bytes) {
            if !is_lock_timestamp_stale(&existing_lock) {
                return Err(format_active_lock_error(&existing_lock));
            }
        }
    }

    // Acquire remote lock for write modes
    let acquired_lock = if matches!(mode, SyncMode::SmartMerge | SyncMode::Push) {
        let lock_info = SyncFolderLockFile {
            lock_id: Uuid::new_v4().to_string(),
            device_id: device_id.clone(),
            host_name: current_device_hostname(),
            pid: std::process::id(),
            acquired_at: db::now_iso(),
            app_version: env!("CARGO_PKG_VERSION").to_string(),
        };
        let lock_bytes = serde_json::to_vec_pretty(&lock_info)?;
        client
            .put_bytes_ensuring_parents(
                SYNC_LOCK_FILE_NAME,
                &lock_bytes,
                "application/json",
                &mut ensured_dirs,
            )
            .await?;
        true
    } else {
        false
    };

    let body_result = run_webdav_sync_body(
        db_mutex,
        data_dir,
        client,
        mode,
        media_mode,
        &device_id,
        &mut ensured_dirs,
        app,
    )
    .await;

    // Always release remote lock on exit
    if acquired_lock {
        let _ = client.delete_opt(SYNC_LOCK_FILE_NAME).await;
    }

    body_result
}

#[allow(clippy::too_many_arguments)]
async fn run_webdav_sync_body(
    db_mutex: &Mutex<Connection>,
    data_dir: &Path,
    client: &WebDavClient,
    mode: SyncMode,
    media_mode: WebDavMediaMode,
    device_id: &str,
    ensured_dirs: &mut HashSet<String>,
    app: Option<&AppHandle>,
) -> Result<(WebDavSyncResult, Option<String>)> {
    emit_progress(app, "read", "正在读取 WebDAV 远端同步清单与数据...", 1, 5);

    let remote_pkg = match mode {
        SyncMode::SmartMerge | SyncMode::Pull => {
            read_verified_remote_package_webdav(client).await?
        }
        SyncMode::Push => {
            // Reuse remote manifest media SHA-256 cache if present and valid
            match client.get_bytes_opt(SYNC_MANIFEST_FILE_NAME).await {
                Ok(Some(bytes)) => serde_json::from_slice::<FolderSyncManifest>(&bytes)
                    .ok()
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
                    }),
                _ => None,
            }
        }
    };

    let mut remote_manifest = remote_pkg
        .as_ref()
        .map(|(m, _)| m.clone())
        .unwrap_or_default();
    let had_remote_package = remote_pkg.is_some();

    // Perform SQLite export/backup/merge/apply synchronously without holding lock across .await
    let decision = {
        let mut conn = db_mutex
            .lock()
            .map_err(|_| anyhow!("Orion Studio SQLite connection mutex was poisoned"))?;

        match mode {
            SyncMode::Push => {
                emit_progress(app, "merge", "正在打包本地数据快照...", 2, 5);
                let (local_payload, media_set) = export_local_sync_payload(&conn, data_dir)?;
                let pushed_records = local_payload.tables.values().map(Vec::len).sum();
                PreSyncDecision::Ready {
                    final_payload: local_payload,
                    target_media_paths: media_set,
                    should_write_remote_db: true,
                    pushed_records,
                    pulled_records: 0,
                    deleted_locally: 0,
                    deleted_remotely: 0,
                    backup_path_str: None,
                }
            }
            SyncMode::Pull => {
                let Some((_, remote_p)) = remote_pkg else {
                    return Err(anyhow!(
                        "WebDAV 远端尚未发现同步包（请先在源设备执行一次「立即双向同步」或「推送覆盖远端」）"
                    ));
                };
                emit_progress(app, "backup", "正在创建同步前本地安全备份...", 2, 5);
                let bp = create_pre_sync_backup(&conn, data_dir)?;
                let backup_path_str = Some(bp.to_string_lossy().into_owned());

                emit_progress(app, "merge", "正在从 WebDAV 恢复数据到本地数据库...", 3, 5);
                let _ = apply_sync_payload_to_local_db(&mut conn, &remote_p, data_dir)?;
                let pulled_records = remote_p.tables.values().map(Vec::len).sum();
                let target_media_paths = collect_media_paths_from_payload(&remote_p, data_dir);

                PreSyncDecision::Ready {
                    final_payload: remote_p,
                    target_media_paths,
                    should_write_remote_db: false,
                    pushed_records: 0,
                    pulled_records,
                    deleted_locally: 0,
                    deleted_remotely: 0,
                    backup_path_str,
                }
            }
            SyncMode::SmartMerge => {
                emit_progress(app, "merge", "正在导出并智能合并双端记录...", 2, 5);
                let (local_payload, local_media) = export_local_sync_payload(&conn, data_dir)?;

                if let Some((_, remote_p)) = remote_pkg {
                    let (merged, mstats) =
                        merge_sync_payloads(&local_payload, &remote_p, device_id);
                    let pushed_records = mstats.pushed_records;
                    let pulled_records = mstats.pulled_records;
                    let deleted_locally = mstats.deleted_locally;
                    let deleted_remotely = mstats.deleted_remotely;

                    let local_tombstones_changed = merged.tombstones != local_payload.tombstones;
                    let remote_tombstones_changed = merged.tombstones != remote_p.tombstones;

                    let mut backup_path_str = None;
                    if pulled_records > 0 || deleted_locally > 0 {
                        emit_progress(app, "backup", "正在创建同步前本地安全备份...", 3, 5);
                        let bp = create_pre_sync_backup(&conn, data_dir)?;
                        backup_path_str = Some(bp.to_string_lossy().into_owned());
                        let _ = apply_sync_payload_to_local_db(&mut conn, &merged, data_dir)?;
                    } else if local_tombstones_changed {
                        replace_local_tombstones(&mut conn, &merged.tombstones)?;
                    }

                    let target_media_paths = collect_media_paths_from_payload(&merged, data_dir);
                    let should_write_remote_db =
                        pushed_records > 0 || deleted_remotely > 0 || remote_tombstones_changed;

                    PreSyncDecision::Ready {
                        final_payload: merged,
                        target_media_paths,
                        should_write_remote_db,
                        pushed_records,
                        pulled_records,
                        deleted_locally,
                        deleted_remotely,
                        backup_path_str,
                    }
                } else {
                    let pushed_records = local_payload.tables.values().map(Vec::len).sum();
                    PreSyncDecision::Ready {
                        final_payload: local_payload,
                        target_media_paths: local_media,
                        should_write_remote_db: true,
                        pushed_records,
                        pulled_records: 0,
                        deleted_locally: 0,
                        deleted_remotely: 0,
                        backup_path_str: None,
                    }
                }
            }
        }
    };

    let PreSyncDecision::Ready {
        final_payload,
        target_media_paths,
        mut should_write_remote_db,
        pushed_records,
        pulled_records,
        deleted_locally,
        deleted_remotely,
        backup_path_str,
    } = decision;

    let mut media_uploaded = 0usize;
    let mut media_downloaded = 0usize;
    let mut media_skipped = 0usize;

    // Incremental SHA-256 Media Sync over WebDAV
    let media_total = target_media_paths.len();
    if media_mode == WebDavMediaMode::DatabaseOnly {
        media_skipped = media_total;
    } else {
        for (idx, rel_path) in target_media_paths.iter().enumerate() {
            let local_path = match resolve_rel_path_to_local_pathbuf(rel_path, data_dir) {
                Ok(p) => p,
                Err(_) => continue,
            };
            let sync_rel_path = match sync_folder_media_rel_for_local_rel(rel_path) {
                Ok(p) => p,
                Err(_) => continue,
            };

            let local_info = if local_path.is_file() {
                let meta_len = fs::metadata(&local_path).map(|m| m.len()).unwrap_or(0);
                if meta_len > 0 && meta_len <= MAX_MEDIA_FILE_BYTES {
                    sha256_file_hex(&local_path).ok().map(|(sha, sz)| {
                        let mtime = fs::metadata(&local_path)
                            .ok()
                            .and_then(|m| m.modified().ok())
                            .map(DateTime::<Utc>::from);
                        (sha, sz, mtime)
                    })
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
                            .map(|(h, _, _)| h.eq_ignore_ascii_case(&entry.sha256))
                            .unwrap_or(false);
                        if same {
                            media_skipped += 1;
                            continue;
                        }
                        if entry.size_bytes > MAX_MEDIA_FILE_BYTES {
                            continue;
                        }
                        emit_progress(
                            app,
                            "media_download",
                            format!("正在从 WebDAV 下载附件 ({}/{})...", idx + 1, media_total),
                            idx + 1,
                            media_total.max(1),
                        );
                        if let Some(bytes) = client.get_bytes_opt(&sync_rel_path).await? {
                            if bytes.len() as u64 <= MAX_MEDIA_FILE_BYTES {
                                if !entry.sha256.trim().is_empty() {
                                    let got_sha = sha256_bytes_hex(&bytes);
                                    if !got_sha.eq_ignore_ascii_case(&entry.sha256) {
                                        continue;
                                    }
                                }
                                atomic_write_bytes_same_dir(&local_path, &bytes)?;
                                media_downloaded += 1;
                            }
                        }
                    }
                }
                SyncMode::Push => {
                    if let Some((local_sha, local_size, _)) = local_info {
                        let same = remote_entry
                            .as_ref()
                            .map(|e| e.sha256.eq_ignore_ascii_case(&local_sha))
                            .unwrap_or(false);
                        if same {
                            media_skipped += 1;
                        } else {
                            emit_progress(
                                app,
                                "media_upload",
                                format!("正在上传附件到 WebDAV ({}/{})...", idx + 1, media_total),
                                idx + 1,
                                media_total.max(1),
                            );
                            let bytes = fs::read(&local_path)?;
                            client
                                .put_bytes_ensuring_parents(
                                    &sync_rel_path,
                                    &bytes,
                                    "application/octet-stream",
                                    ensured_dirs,
                                )
                                .await?;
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
                SyncMode::SmartMerge => match (local_info, remote_entry) {
                    (Some((local_sha, _, _)), Some(entry))
                        if local_sha.eq_ignore_ascii_case(&entry.sha256) =>
                    {
                        media_skipped += 1;
                    }
                    (None, Some(entry)) => {
                        if entry.size_bytes <= MAX_MEDIA_FILE_BYTES {
                            emit_progress(
                                app,
                                "media_download",
                                format!("正在补全缺失附件 ({}/{})...", idx + 1, media_total),
                                idx + 1,
                                media_total.max(1),
                            );
                            if let Some(bytes) = client.get_bytes_opt(&sync_rel_path).await? {
                                if bytes.len() as u64 <= MAX_MEDIA_FILE_BYTES {
                                    if !entry.sha256.trim().is_empty() {
                                        let got_sha = sha256_bytes_hex(&bytes);
                                        if !got_sha.eq_ignore_ascii_case(&entry.sha256) {
                                            continue;
                                        }
                                    }
                                    atomic_write_bytes_same_dir(&local_path, &bytes)?;
                                    media_downloaded += 1;
                                }
                            }
                        }
                    }
                    (Some((local_sha, local_size, _)), None) => {
                        emit_progress(
                            app,
                            "media_upload",
                            format!("正在上传新增附件到 WebDAV ({}/{})...", idx + 1, media_total),
                            idx + 1,
                            media_total.max(1),
                        );
                        let bytes = fs::read(&local_path)?;
                        client
                            .put_bytes_ensuring_parents(
                                &sync_rel_path,
                                &bytes,
                                "application/octet-stream",
                                ensured_dirs,
                            )
                            .await?;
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
                        should_write_remote_db = true;
                    }
                    (Some((local_sha, local_size, local_mtime)), Some(entry)) => {
                        let remote_mtime = parse_rfc3339_utc(&entry.updated_at);
                        let remote_is_newer = match (local_mtime, remote_mtime) {
                            (Some(lm), Some(rm)) => rm > lm,
                            (None, Some(_)) => true,
                            _ => false,
                        };
                        if remote_is_newer && entry.size_bytes <= MAX_MEDIA_FILE_BYTES {
                            emit_progress(
                                app,
                                "media_download",
                                format!("正在更新变更附件 ({}/{})...", idx + 1, media_total),
                                idx + 1,
                                media_total.max(1),
                            );
                            if let Some(bytes) = client.get_bytes_opt(&sync_rel_path).await? {
                                if bytes.len() as u64 <= MAX_MEDIA_FILE_BYTES {
                                    let valid_hash = entry.sha256.trim().is_empty()
                                        || sha256_bytes_hex(&bytes)
                                            .eq_ignore_ascii_case(&entry.sha256);
                                    if valid_hash {
                                        atomic_write_bytes_same_dir(&local_path, &bytes)?;
                                        media_downloaded += 1;
                                        continue;
                                    }
                                }
                            }
                        }

                        emit_progress(
                            app,
                            "media_upload",
                            format!("正在上传更新附件 ({}/{})...", idx + 1, media_total),
                            idx + 1,
                            media_total.max(1),
                        );
                        let bytes = fs::read(&local_path)?;
                        client
                            .put_bytes_ensuring_parents(
                                &sync_rel_path,
                                &bytes,
                                "application/octet-stream",
                                ensured_dirs,
                            )
                            .await?;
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
                        should_write_remote_db = true;
                    }
                    (None, None) => {}
                },
            }
        }
    }

    let total_records: usize = final_payload.tables.values().map(Vec::len).sum();
    let synced_at = db::now_iso();

    // Write `orion-sync-data.json` FIRST, then `manifest.json` LAST
    if should_write_remote_db || (mode == SyncMode::SmartMerge && !had_remote_package) {
        emit_progress(app, "write", "正在上传同步数据与清单到 WebDAV...", 4, 5);
        let data_bytes = serde_json::to_vec(&final_payload)
            .context("Failed serializing sync payload JSON")?;
        let data_sha = sha256_bytes_hex(&data_bytes);

        // Preserve referenced media entries even when running in database_only mode
        remote_manifest
            .media
            .retain(|k, _| target_media_paths.contains(k));

        client
            .put_bytes_ensuring_parents(
                SYNC_DATA_FILE_NAME,
                &data_bytes,
                "application/json",
                ensured_dirs,
            )
            .await?;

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
        client
            .put_bytes_ensuring_parents(
                SYNC_MANIFEST_FILE_NAME,
                &manifest_bytes,
                "application/json",
                ensured_dirs,
            )
            .await?;
    }

    let message = match mode {
        SyncMode::SmartMerge => format!(
            "WebDAV 双向同步完成：共 {total_records} 条记录（推送 {pushed_records} / 拉取 {pulled_records}），附件上传 {media_uploaded} / 下载 {media_downloaded} / 跳过 {media_skipped}"
        ),
        SyncMode::Push => format!(
            "已推送至 WebDAV：共 {total_records} 条记录，附件上传 {media_uploaded} / 跳过 {media_skipped}"
        ),
        SyncMode::Pull => format!(
            "已从 WebDAV 恢复：共 {total_records} 条记录，附件下载 {media_downloaded} / 跳过 {media_skipped}"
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

    {
        let conn = db_mutex
            .lock()
            .map_err(|_| anyhow!("Orion Studio SQLite connection mutex was poisoned"))?;
        db::set_setting(&conn, SETTING_WEBDAV_LAST_SYNC_AT, &synced_at)?;
        if let Ok(json_str) = serde_json::to_string(&summary) {
            db::set_setting(&conn, SETTING_WEBDAV_LAST_SYNC_SUMMARY, &json_str)?;
        }
    }

    emit_progress(app, "done", &message, 5, 5);

    let remote_sig = if remote_manifest.data_sha256.trim().len() == 64 {
        Some(build_manifest_signature(&remote_manifest))
    } else {
        None
    };

    Ok((
        WebDavSyncResult {
            ok: true,
            mode: mode.as_str().to_string(),
            media_mode: media_mode.as_str().to_string(),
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
            remote_root_url: client.remote_root_url.clone(),
            message,
        },
        remote_sig,
    ))
}

// ============================================================
// Public Service Operations (Tauri Command Inner Handlers)
// ============================================================

fn build_status_from_conn(conn: &Connection, data_dir: &Path) -> Result<WebDavSyncStatus> {
    ensure_sync_tombstones_table(conn)?;

    let raw_scheme = db::get_setting(conn, SETTING_WEBDAV_SCHEME)?
        .unwrap_or_else(|| "https".to_string());
    let raw_url = db::get_setting(conn, SETTING_WEBDAV_URL)?
        .unwrap_or_default()
        .trim()
        .to_string();
    let username = db::get_setting(conn, SETTING_WEBDAV_USERNAME)?
        .unwrap_or_default()
        .trim()
        .to_string();
    let stored_pw = db::get_setting(conn, SETTING_WEBDAV_PASSWORD)?.unwrap_or_default();
    let password_set = !deobfuscate_local_secret(&stored_pw).is_empty();

    let media_mode = db::get_setting(conn, SETTING_WEBDAV_MEDIA_MODE)?
        .and_then(|s| WebDavMediaMode::parse(&s).ok())
        .unwrap_or(WebDavMediaMode::DuringSync);

    let auto_sync = db::get_setting(conn, SETTING_WEBDAV_AUTO_SYNC)?
        .map(|s| matches!(s.trim().to_ascii_lowercase().as_str(), "true" | "1"))
        .unwrap_or(false);

    let verified_at = db::get_setting(conn, SETTING_WEBDAV_VERIFIED_AT)?
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    let last_sync_at = db::get_setting(conn, SETTING_WEBDAV_LAST_SYNC_AT)?
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let last_sync_summary = db::get_setting(conn, SETTING_WEBDAV_LAST_SYNC_SUMMARY)?
        .and_then(|raw| serde_json::from_str::<FolderSyncSummary>(&raw).ok());

    let device_id = ensure_device_id(conn)?;
    let syncable_stats = compute_syncable_stats(conn, data_dir).unwrap_or_default();

    let normalized = if raw_url.is_empty() {
        None
    } else {
        normalize_webdav_endpoint(&raw_scheme, &raw_url).ok()
    };

    let (scheme, server_url, remote_root_url) = match normalized {
        Some(ep) => (ep.scheme, ep.server_url, ep.remote_root_url),
        None => (
            if raw_scheme.eq_ignore_ascii_case("http") {
                "http".to_string()
            } else {
                "https".to_string()
            },
            raw_url.clone(),
            String::new(),
        ),
    };

    let configured = !remote_root_url.is_empty() && !username.is_empty() && password_set;

    Ok(WebDavSyncStatus {
        configured,
        scheme,
        server_url,
        remote_root_url,
        username,
        password_set,
        media_mode: media_mode.as_str().to_string(),
        auto_sync,
        verified_at,
        device_id,
        last_sync_at,
        last_sync_summary,
        syncable_stats,
    })
}

pub fn webdav_get_status_inner(state: &AppState) -> Result<WebDavSyncStatus> {
    let data_dir = resolve_data_dir_from_db_path(&state.db_path);
    let conn = state.lock_db()?;
    build_status_from_conn(&conn, &data_dir)
}

fn save_config_to_conn(
    conn: &Connection,
    input: &WebDavConfigInput,
    verified_at: Option<&str>,
) -> Result<(NormalizedWebDavEndpoint, String, String, WebDavMediaMode)> {
    let endpoint = normalize_webdav_endpoint(&input.scheme, &input.server_url)?;
    let username = input.username.trim().to_string();
    if username.is_empty() {
        return Err(anyhow!(
            "请输入 WebDAV 用户名 / Please enter your WebDAV username"
        ));
    }

    let provided_pw = input
        .password
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let resolved_pw = match provided_pw {
        Some(pw) => pw.to_string(),
        None => {
            let stored = db::get_setting(conn, SETTING_WEBDAV_PASSWORD)?.unwrap_or_default();
            let plain = deobfuscate_local_secret(&stored);
            if plain.is_empty() {
                return Err(anyhow!(
                    "请输入 WebDAV 密码（坚果云请使用应用密码） / Please enter your WebDAV password"
                ));
            }
            plain
        }
    };

    let media_mode = match input.media_mode.as_deref() {
        Some(raw) => WebDavMediaMode::parse(raw)?,
        None => db::get_setting(conn, SETTING_WEBDAV_MEDIA_MODE)?
            .and_then(|s| WebDavMediaMode::parse(&s).ok())
            .unwrap_or(WebDavMediaMode::DuringSync),
    };

    db::set_setting(conn, SETTING_WEBDAV_SCHEME, &endpoint.scheme)?;
    db::set_setting(conn, SETTING_WEBDAV_URL, &endpoint.server_url)?;
    db::set_setting(conn, SETTING_WEBDAV_USERNAME, &username)?;
    if provided_pw.is_some() {
        db::set_setting(
            conn,
            SETTING_WEBDAV_PASSWORD,
            &obfuscate_local_secret(&resolved_pw),
        )?;
    }
    db::set_setting(conn, SETTING_WEBDAV_MEDIA_MODE, media_mode.as_str())?;
    if let Some(ts) = verified_at {
        db::set_setting(conn, SETTING_WEBDAV_VERIFIED_AT, ts)?;
    }

    Ok((endpoint, username, resolved_pw, media_mode))
}

pub fn webdav_save_config_inner(
    state: &AppState,
    input: WebDavConfigInput,
) -> Result<WebDavSyncStatus> {
    let data_dir = resolve_data_dir_from_db_path(&state.db_path);
    let status = {
        let conn = state.lock_db()?;
        let _ = save_config_to_conn(&conn, &input, None)?;
        build_status_from_conn(&conn, &data_dir)?
    };
    state.auto_sync.notify_config_changed();
    Ok(status)
}

pub fn webdav_clear_config_inner(state: &AppState) -> Result<WebDavSyncStatus> {
    let data_dir = resolve_data_dir_from_db_path(&state.db_path);
    let status = {
        let conn = state.lock_db()?;
        for key in [
            SETTING_WEBDAV_URL,
            SETTING_WEBDAV_USERNAME,
            SETTING_WEBDAV_PASSWORD,
            SETTING_WEBDAV_VERIFIED_AT,
        ] {
            db::set_setting(&conn, key, "")?;
        }
        db::set_setting(&conn, SETTING_WEBDAV_SCHEME, "https")?;
        db::set_setting(&conn, SETTING_WEBDAV_AUTO_SYNC, "false")?;
        build_status_from_conn(&conn, &data_dir)?
    };
    state.auto_sync.notify_config_changed();
    Ok(status)
}

pub fn webdav_set_auto_sync_inner(state: &AppState, enabled: bool) -> Result<WebDavSyncStatus> {
    let data_dir = resolve_data_dir_from_db_path(&state.db_path);
    let status = {
        let conn = state.lock_db()?;
        db::set_setting(
            &conn,
            SETTING_WEBDAV_AUTO_SYNC,
            if enabled { "true" } else { "false" },
        )?;
        build_status_from_conn(&conn, &data_dir)?
    };
    state.auto_sync.notify_config_changed();
    Ok(status)
}

fn resolve_client_from_input_or_db(
    conn: &Connection,
    input: &WebDavConfigInput,
) -> Result<(NormalizedWebDavEndpoint, String, String, WebDavMediaMode)> {
    let endpoint = normalize_webdav_endpoint(&input.scheme, &input.server_url)?;
    let username = input.username.trim().to_string();
    if username.is_empty() {
        return Err(anyhow!(
            "请输入 WebDAV 用户名 / Please enter your WebDAV username"
        ));
    }
    let provided_pw = input
        .password
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let password = match provided_pw {
        Some(pw) => pw.to_string(),
        None => {
            let stored = db::get_setting(conn, SETTING_WEBDAV_PASSWORD)?.unwrap_or_default();
            let plain = deobfuscate_local_secret(&stored);
            if plain.is_empty() {
                return Err(anyhow!(
                    "请输入 WebDAV 密码（坚果云请使用应用密码） / Please enter your WebDAV password"
                ));
            }
            plain
        }
    };
    let media_mode = match input.media_mode.as_deref() {
        Some(raw) => WebDavMediaMode::parse(raw)?,
        None => db::get_setting(conn, SETTING_WEBDAV_MEDIA_MODE)?
            .and_then(|s| WebDavMediaMode::parse(&s).ok())
            .unwrap_or(WebDavMediaMode::DuringSync),
    };
    Ok((endpoint, username, password, media_mode))
}

fn load_saved_client(state: &AppState) -> Result<(WebDavClient, WebDavMediaMode)> {
    let conn = state.lock_db()?;
    let scheme = db::get_setting(&conn, SETTING_WEBDAV_SCHEME)?
        .unwrap_or_else(|| "https".to_string());
    let server_url = db::get_setting(&conn, SETTING_WEBDAV_URL)?.unwrap_or_default();
    let username = db::get_setting(&conn, SETTING_WEBDAV_USERNAME)?
        .unwrap_or_default()
        .trim()
        .to_string();
    let stored_pw = db::get_setting(&conn, SETTING_WEBDAV_PASSWORD)?.unwrap_or_default();
    let password = deobfuscate_local_secret(&stored_pw);
    let media_mode = db::get_setting(&conn, SETTING_WEBDAV_MEDIA_MODE)?
        .and_then(|s| WebDavMediaMode::parse(&s).ok())
        .unwrap_or(WebDavMediaMode::DuringSync);

    if server_url.trim().is_empty() || username.is_empty() || password.is_empty() {
        return Err(anyhow!(
            "尚未完成 WebDAV 服务器配置，请先填写服务器地址、用户名与密码并验证 / Please configure and verify WebDAV first"
        ));
    }

    let endpoint = normalize_webdav_endpoint(&scheme, &server_url)?;
    let client = WebDavClient::new(endpoint.remote_root_url, username, password)?;
    Ok((client, media_mode))
}

pub async fn webdav_verify_inner(
    state: &AppState,
    input: WebDavConfigInput,
    save_on_success: bool,
) -> Result<WebDavVerifyResult> {
    let (endpoint, username, password, _media_mode) = {
        let conn = state.lock_db()?;
        resolve_client_from_input_or_db(&conn, &input)?
    };

    let client = WebDavClient::new(endpoint.remote_root_url.clone(), username, password)?;
    let (created_dir, package_info) = verify_endpoint(&client).await?;

    let status = if save_on_success {
        let data_dir = resolve_data_dir_from_db_path(&state.db_path);
        let saved = {
            let conn = state.lock_db()?;
            let verified_at = db::now_iso();
            let _ = save_config_to_conn(&conn, &input, Some(&verified_at))?;
            build_status_from_conn(&conn, &data_dir)?
        };
        state.auto_sync.notify_config_changed();
        Some(saved)
    } else {
        None
    };

    let message = if created_dir {
        format!(
            "WebDAV 验证成功，已自动创建远端目录 {}",
            endpoint.remote_root_url
        )
    } else if package_info.has_sync_package && package_info.manifest_valid {
        format!(
            "WebDAV 验证成功，已检测到同步包（{} 条记录 · {} 个附件）",
            package_info.total_records.unwrap_or(0),
            package_info.media_count.unwrap_or(0)
        )
    } else {
        format!(
            "WebDAV 验证成功，目录可读写（{}）",
            endpoint.remote_root_url
        )
    };

    Ok(WebDavVerifyResult {
        ok: true,
        remote_root_url: endpoint.remote_root_url,
        created_dir,
        package_info,
        message,
        status,
    })
}

pub async fn webdav_inspect_remote_inner(state: &AppState) -> Result<WebDavRemotePackageInfo> {
    let (client, _) = load_saved_client(state)?;
    let status = client.propfind_depth_0(&client.remote_root_url).await?;
    if status == StatusCode::UNAUTHORIZED || status == StatusCode::FORBIDDEN {
        return Err(WebDavClient::auth_error(status, &client.remote_root_url));
    }
    if status == StatusCode::NOT_FOUND {
        return Ok(WebDavRemotePackageInfo {
            reachable: true,
            remote_dir_exists: false,
            ..Default::default()
        });
    }
    inspect_remote_with_client(&client).await
}

/// Executes ONLY a single lightweight `GET manifest.json` request (zero PROPFIND, zero data
/// payload download) and returns the compact manifest signature if valid, or `Ok(None)` on 404.
pub(crate) async fn fetch_remote_manifest_signature_with_client(
    client: &WebDavClient,
) -> Result<Option<String>> {
    let Some(mf_bytes) = client.get_bytes_opt(SYNC_MANIFEST_FILE_NAME).await? else {
        return Ok(None);
    };
    let manifest: FolderSyncManifest = serde_json::from_slice(&mf_bytes).map_err(|e| {
        anyhow!("WebDAV 远端同步清单 {SYNC_MANIFEST_FILE_NAME} 解析失败: {e}")
    })?;
    let sha = manifest.data_sha256.trim();
    if sha.len() != 64 || !sha.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err(anyhow!(
            "WebDAV 远端同步清单中的 dataSha256 校验值无效（文件可能未上传完成）"
        ));
    }
    Ok(Some(build_manifest_signature(&manifest)))
}

/// Loads saved WebDAV credentials under a short SQLite lock (dropped strictly BEFORE `.await`),
/// then fetches ONLY `manifest.json` to compute the compact remote manifest signature.
pub(crate) async fn fetch_remote_manifest_signature(state: &AppState) -> Result<Option<String>> {
    let (client, _) = load_saved_client(state)?;
    fetch_remote_manifest_signature_with_client(&client).await
}

pub async fn sync_webdav_now(
    app: &AppHandle,
    state: &AppState,
    mode: SyncMode,
) -> Result<WebDavSyncResult> {
    let _sync_guard = sync_operation_lock().lock().await;
    let data_dir = resolve_data_dir_from_db_path(&state.db_path);
    let (client, media_mode) = load_saved_client(state)?;
    let (result, remote_sig) =
        sync_webdav_core_with_sig(&state.db, &data_dir, &client, mode, media_mode, Some(app))
            .await?;
    state
        .auto_sync
        .record_sync_completed_from_state(state, remote_sig);
    let _ = state.auto_sync.emit_runtime_state(app, state);
    Ok(result)
}

// ============================================================
// Comprehensive Unit & Mock WebDAV Integration Tests
// ============================================================

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;
    use std::path::PathBuf;
    use std::sync::Arc;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;
    use tokio::sync::Mutex as TokioMutex;

    use crate::folder_sync::{
        is_setting_excluded_from_sync, SYNCABLE_TABLES, SYNC_MANIFEST_FILE_NAME,
    };

    struct TestTempDir(PathBuf);

    impl TestTempDir {
        fn new(tag: &str) -> Self {
            let dir = std::env::temp_dir().join(format!(
                "orion_webdav_test_{tag}_{}",
                Uuid::new_v4().simple()
            ));
            fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }

        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for TestTempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[derive(Default)]
    struct MockDavStore {
        dirs: HashSet<String>,
        files: HashMap<String, Vec<u8>>,
        expected_auth: Option<String>,
        propfind_calls: usize,
        put_calls: usize,
        get_calls: usize,
    }

    async fn start_mock_webdav_server(
        store: Arc<TokioMutex<MockDavStore>>,
    ) -> (String, tokio::task::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let handle = tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                let store = store.clone();
                tokio::spawn(async move {
                    let mut buf = Vec::with_capacity(8192);
                    let mut tmp = [0u8; 4096];
                    let header_end = loop {
                        let Ok(n) = socket.read(&mut tmp).await else {
                            return;
                        };
                        if n == 0 {
                            return;
                        }
                        buf.extend_from_slice(&tmp[..n]);
                        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                            break pos + 4;
                        }
                    };

                    let header_text = String::from_utf8_lossy(&buf[..header_end]).to_string();
                    let mut lines = header_text.split("\r\n");
                    let req_line = lines.next().unwrap_or("");
                    let mut parts = req_line.split_whitespace();
                    let method = parts.next().unwrap_or("").to_string();
                    let raw_path = parts.next().unwrap_or("/").to_string();
                    let path = raw_path.split('?').next().unwrap_or("/").to_string();

                    let mut content_len = 0usize;
                    let mut auth_header = String::new();
                    for line in lines {
                        if let Some((k, v)) = line.split_once(':') {
                            if k.eq_ignore_ascii_case("content-length") {
                                content_len = v.trim().parse().unwrap_or(0);
                            } else if k.eq_ignore_ascii_case("authorization") {
                                auth_header = v.trim().to_string();
                            }
                        }
                    }

                    let mut body = buf[header_end..].to_vec();
                    while body.len() < content_len {
                        let Ok(n) = socket.read(&mut tmp).await else {
                            return;
                        };
                        if n == 0 {
                            break;
                        }
                        body.extend_from_slice(&tmp[..n]);
                    }
                    body.truncate(content_len);

                    let (status_line, resp_body) = {
                        let mut st = store.lock().await;
                        if let Some(ref expected) = st.expected_auth {
                            if &auth_header != expected {
                                (
                                    "401 Unauthorized",
                                    b"Unauthorized".to_vec(),
                                )
                            } else {
                                handle_dav_request(&mut st, &method, &path, body)
                            }
                        } else {
                            handle_dav_request(&mut st, &method, &path, body)
                        }
                    };

                    let resp_header = format!(
                        "HTTP/1.1 {status_line}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        resp_body.len()
                    );
                    let _ = socket.write_all(resp_header.as_bytes()).await;
                    let _ = socket.write_all(&resp_body).await;
                });
            }
        });
        (format!("127.0.0.1:{}", addr.port()), handle)
    }

    fn handle_dav_request(
        st: &mut MockDavStore,
        method: &str,
        path: &str,
        body: Vec<u8>,
    ) -> (&'static str, Vec<u8>) {
        let norm = path.trim_end_matches('/').to_string();
        let norm_key = if norm.is_empty() { "/".to_string() } else { norm };
        match method {
            "PROPFIND" => {
                st.propfind_calls += 1;
                if st.dirs.contains(&norm_key) {
                    ("207 Multi-Status", b"<multistatus/>".to_vec())
                } else {
                    ("404 Not Found", Vec::new())
                }
            }
            "MKCOL" => {
                if st.dirs.contains(&norm_key) {
                    ("405 Method Not Allowed", Vec::new())
                } else {
                    let parent = norm_key
                        .rsplit_once('/')
                        .map(|(p, _)| if p.is_empty() { "/" } else { p })
                        .unwrap_or("/");
                    if parent == "/" || st.dirs.contains(parent) {
                        st.dirs.insert(norm_key);
                        ("201 Created", Vec::new())
                    } else {
                        ("409 Conflict", Vec::new())
                    }
                }
            }
            "PUT" => {
                st.put_calls += 1;
                let parent = norm_key
                    .rsplit_once('/')
                    .map(|(p, _)| if p.is_empty() { "/" } else { p })
                    .unwrap_or("/");
                if parent != "/" && !st.dirs.contains(parent) {
                    ("409 Conflict", Vec::new())
                } else {
                    st.files.insert(norm_key, body);
                    ("201 Created", Vec::new())
                }
            }
            "GET" => {
                st.get_calls += 1;
                if let Some(data) = st.files.get(&norm_key) {
                    ("200 OK", data.clone())
                } else {
                    ("404 Not Found", Vec::new())
                }
            }
            "DELETE" => {
                st.files.remove(&norm_key);
                st.dirs.remove(&norm_key);
                ("204 No Content", Vec::new())
            }
            _ => ("405 Method Not Allowed", Vec::new()),
        }
    }

    fn init_test_device(tmp: &TestTempDir) -> (PathBuf, Mutex<Connection>) {
        let data_dir = tmp.path().to_path_buf();
        let db_path = data_dir.join("orion.db");
        let conn = Connection::open(&db_path).unwrap();
        db::init_db(&conn).unwrap();
        let _ = conn.execute(
            "ALTER TABLE lab_daily_notes ADD COLUMN images_json TEXT NOT NULL DEFAULT '[]'",
            [],
        );
        (data_dir, Mutex::new(conn))
    }

    fn basic_auth_header(user: &str, pass: &str) -> String {
        let token = base64::engine::general_purpose::STANDARD.encode(format!("{user}:{pass}"));
        format!("Basic {token}")
    }

    #[test]
    fn normalize_webdav_endpoint_handles_zotero_and_nutstore_inputs() {
        let ep1 = normalize_webdav_endpoint("https", "dav.jianguoyun.com/dav").unwrap();
        assert_eq!(ep1.scheme, "https");
        assert_eq!(ep1.server_url, "dav.jianguoyun.com/dav");
        assert_eq!(ep1.remote_root_url, "https://dav.jianguoyun.com/dav/orion-studio/");

        // Pasted full URL with http:// and trailing /orion-studio/
        let ep2 =
            normalize_webdav_endpoint("https", "http://nas.local:5005/webdav/orion-studio/")
                .unwrap();
        assert_eq!(ep2.scheme, "http");
        assert_eq!(ep2.server_url, "nas.local:5005/webdav");
        assert_eq!(ep2.remote_root_url, "http://nas.local:5005/webdav/orion-studio/");

        // Double /orion-studio stripped safely
        let ep3 =
            normalize_webdav_endpoint("https", "https://dav.example.com/orion-studio/orion-studio")
                .unwrap();
        assert_eq!(ep3.server_url, "dav.example.com");
        assert_eq!(ep3.remote_root_url, "https://dav.example.com/orion-studio/");

        assert!(normalize_webdav_endpoint("https", "   ").is_err());
        assert!(normalize_webdav_endpoint("https", "user:pass@dav.example.com").is_err());
    }

    #[test]
    fn secret_obfuscation_roundtrip_and_sync_exclusion() {
        let raw = "nutstore-app-pw-9981!@#";
        let obf = obfuscate_local_secret(raw);
        assert!(obf.starts_with(LOCAL_SECRET_PREFIX));
        assert_ne!(obf, raw);
        assert_eq!(deobfuscate_local_secret(&obf), raw);
        assert_eq!(deobfuscate_local_secret(""), "");

        for key in [
            SETTING_SYNC_PROVIDER,
            SETTING_WEBDAV_SCHEME,
            SETTING_WEBDAV_URL,
            SETTING_WEBDAV_USERNAME,
            SETTING_WEBDAV_PASSWORD,
            SETTING_WEBDAV_MEDIA_MODE,
            SETTING_WEBDAV_AUTO_SYNC,
            SETTING_WEBDAV_VERIFIED_AT,
            SETTING_WEBDAV_LAST_SYNC_AT,
            SETTING_WEBDAV_LAST_SYNC_SUMMARY,
        ] {
            assert!(
                is_setting_excluded_from_sync(key),
                "WebDAV setting {key} MUST be excluded from sync export"
            );
        }
    }

    #[tokio::test]
    async fn verify_server_handles_auth_error_auto_mkcol_and_existing_manifest() {
        let mut store_init = MockDavStore::default();
        store_init.dirs.insert("/dav".to_string());
        store_init.expected_auth = Some(basic_auth_header("user@qq.com", "app-secret"));
        let store = Arc::new(TokioMutex::new(store_init));
        let (host, handle) = start_mock_webdav_server(store.clone()).await;

        let ep = normalize_webdav_endpoint("http", &format!("{host}/dav")).unwrap();

        // Wrong password -> clear auth error
        let bad_client = WebDavClient::new(ep.remote_root_url.clone(), "user@qq.com", "wrong").unwrap();
        let err = verify_endpoint(&bad_client).await.unwrap_err().to_string();
        assert!(err.contains("401"), "unexpected auth error: {err}");

        // Correct password -> creates /dav/orion-studio/ automatically
        let good_client =
            WebDavClient::new(ep.remote_root_url.clone(), "user@qq.com", "app-secret").unwrap();
        let (created_dir, info) = verify_endpoint(&good_client).await.unwrap();
        assert!(created_dir);
        assert!(info.reachable);
        assert!(!info.has_sync_package);

        // Second verify -> directory already exists
        let (created_again, _) = verify_endpoint(&good_client).await.unwrap();
        assert!(!created_again);

        handle.abort();
    }

    #[tokio::test]
    async fn two_device_webdav_smart_sync_media_dedup_and_tombstones() {
        let mut store_init = MockDavStore::default();
        store_init.dirs.insert("/dav".to_string());
        store_init.expected_auth = Some(basic_auth_header("alice", "pw123"));
        let store = Arc::new(TokioMutex::new(store_init));
        let (host, handle) = start_mock_webdav_server(store.clone()).await;
        let ep = normalize_webdav_endpoint("http", &format!("{host}/dav")).unwrap();
        let client = WebDavClient::new(ep.remote_root_url.clone(), "alice", "pw123").unwrap();

        let tmp_a = TestTempDir::new("dev_a");
        let tmp_b = TestTempDir::new("dev_b");
        let (dir_a, db_a) = init_test_device(&tmp_a);
        let (dir_b, db_b) = init_test_device(&tmp_b);

        // Device A inserts a lab daily note with an image + an idea + a local WebDAV password (must stay isolated)
        let img_abs_a = dir_a.join("media").join("lab_notes").join("gel.png");
        fs::create_dir_all(img_abs_a.parent().unwrap()).unwrap();
        fs::write(&img_abs_a, b"fake-png-bytes-12345").unwrap();

        {
            let conn = db_a.lock().unwrap();
            let created_ts = "2026-12-01T10:00:00Z";
            db::set_setting(&conn, SETTING_WEBDAV_PASSWORD, &obfuscate_local_secret("pw123")).unwrap();
            conn.execute(
                "INSERT INTO ideas (id, title, content, tags_json, status, priority, created_at, updated_at)
                 VALUES (?1, ?2, ?3, '[]', 'draft', 'medium', ?4, ?4)",
                rusqlite::params!["idea-1", "WebDAV Idea", "Synced via WebDAV", created_ts],
            )
            .unwrap();
            let images_json = serde_json::json!([
                {
                    "id": "img-gel",
                    "path": img_abs_a.to_string_lossy().to_string(),
                    "caption": "Gel",
                    "createdAt": created_ts
                }
            ])
            .to_string();
            conn.execute(
                "INSERT INTO lab_daily_notes (id, date, content, mentions_json, research_line, mood_tag, images_json, created_at, updated_at)
                 VALUES (?1, '2026-12-03', 'Band looks clean', '[]', '', '', ?2, ?3, ?3)",
                rusqlite::params!["note-1", images_json, created_ts],
            )
            .unwrap();
        }

        // Device A pushes via SmartMerge
        let res_a = sync_webdav_core(
            &db_a,
            &dir_a,
            &client,
            SyncMode::SmartMerge,
            WebDavMediaMode::DuringSync,
            None,
        )
        .await
        .unwrap();
        assert_eq!(res_a.media_uploaded, 1);
        assert!(res_a.pushed_records >= 2);

        // Verify password was NOT exported to WebDAV orion-sync-data.json
        {
            let st = store.lock().await;
            let remote_json = String::from_utf8(
                st.files.get("/dav/orion-studio/orion-sync-data.json").unwrap().clone(),
            )
            .unwrap();
            assert!(!remote_json.contains("sync_webdav_password"));
            assert!(!remote_json.contains("pw123"));
        }

        // Device B pulls via SmartMerge
        let res_b = sync_webdav_core(
            &db_b,
            &dir_b,
            &client,
            SyncMode::SmartMerge,
            WebDavMediaMode::DuringSync,
            None,
        )
        .await
        .unwrap();
        assert!(res_b.pulled_records >= 2);
        assert_eq!(res_b.media_downloaded, 1);
        assert!(dir_b.join("media").join("lab_notes").join("gel.png").is_file());

        // Second sync on Device B should skip media with 0 uploads/downloads
        let puts_before = store.lock().await.put_calls;
        let res_b2 = sync_webdav_core(
            &db_b,
            &dir_b,
            &client,
            SyncMode::SmartMerge,
            WebDavMediaMode::DuringSync,
            None,
        )
        .await
        .unwrap();
        assert_eq!(res_b2.media_uploaded, 0);
        assert_eq!(res_b2.media_downloaded, 0);
        assert_eq!(res_b2.media_skipped, 1);
        // Only lock PUT+DELETE occurred (1 PUT for lock), no data/media re-upload
        assert_eq!(store.lock().await.put_calls, puts_before + 1);

        // Device B deletes idea-1 and syncs -> tombstone propagates to Device A
        {
            let conn = db_b.lock().unwrap();
            conn.execute("DELETE FROM ideas WHERE id = 'idea-1'", []).unwrap();
            conn.execute(
                "INSERT INTO sync_tombstones (table_name, record_id, deleted_at) VALUES ('ideas', 'idea-1', '2026-12-02T12:00:00Z')",
                [],
            )
            .unwrap();
        }
        let res_b_del = sync_webdav_core(
            &db_b,
            &dir_b,
            &client,
            SyncMode::SmartMerge,
            WebDavMediaMode::DuringSync,
            None,
        )
        .await
        .unwrap();
        assert_eq!(res_b_del.deleted_remotely, 1);

        let res_a_sync = sync_webdav_core(
            &db_a,
            &dir_a,
            &client,
            SyncMode::SmartMerge,
            WebDavMediaMode::DuringSync,
            None,
        )
        .await
        .unwrap();
        assert_eq!(res_a_sync.deleted_locally, 1);
        let remaining_ideas: i64 = db_a
            .lock()
            .unwrap()
            .query_row("SELECT COUNT(*) FROM ideas WHERE id = 'idea-1'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(remaining_ideas, 0);

        let _ = SYNCABLE_TABLES;
        handle.abort();
    }

    #[tokio::test]
    async fn webdav_database_only_mode_preserves_remote_media_manifest() {
        let mut store_init = MockDavStore::default();
        store_init.dirs.insert("/dav".to_string());
        let store = Arc::new(TokioMutex::new(store_init));
        let (host, handle) = start_mock_webdav_server(store.clone()).await;
        let ep = normalize_webdav_endpoint("http", &format!("{host}/dav")).unwrap();
        let client = WebDavClient::new(ep.remote_root_url.clone(), "u", "p").unwrap();

        let tmp_a = TestTempDir::new("dev_a");
        let tmp_b = TestTempDir::new("dev_b");
        let (dir_a, db_a) = init_test_device(&tmp_a);
        let (dir_b, db_b) = init_test_device(&tmp_b);

        let img_abs_a = dir_a.join("media").join("lab_notes").join("blot.png");
        fs::create_dir_all(img_abs_a.parent().unwrap()).unwrap();
        fs::write(&img_abs_a, b"blot-image-bytes").unwrap();
        {
            let conn = db_a.lock().unwrap();
            let now = db::now_iso();
            let images_json = serde_json::json!([
                {
                    "id": "img-blot",
                    "path": img_abs_a.to_string_lossy().to_string(),
                    "caption": "Blot",
                    "createdAt": &now
                }
            ])
            .to_string();
            conn.execute(
                "INSERT INTO lab_daily_notes (id, date, content, mentions_json, research_line, mood_tag, images_json, created_at, updated_at)
                 VALUES ('note-blot', '2026-12-03', 'Content', '[]', '', '', ?1, ?2, ?2)",
                rusqlite::params![images_json, &now],
            )
            .unwrap();
        }

        // Device A uploads DB + media
        sync_webdav_core(
            &db_a,
            &dir_a,
            &client,
            SyncMode::SmartMerge,
            WebDavMediaMode::DuringSync,
            None,
        )
        .await
        .unwrap();

        // Device B syncs in DatabaseOnly mode and adds a new idea
        {
            let conn = db_b.lock().unwrap();
            let now = db::now_iso();
            conn.execute(
                "INSERT INTO ideas (id, title, content, tags_json, status, priority, created_at, updated_at)
                 VALUES ('idea-dbonly', 'DB Only Idea', 'Text', '[]', 'draft', 'low', ?1, ?1)",
                rusqlite::params![&now],
            )
            .unwrap();
        }
        let res_b = sync_webdav_core(
            &db_b,
            &dir_b,
            &client,
            SyncMode::SmartMerge,
            WebDavMediaMode::DatabaseOnly,
            None,
        )
        .await
        .unwrap();
        assert_eq!(res_b.media_downloaded, 0);
        assert_eq!(res_b.media_uploaded, 0);
        assert_eq!(res_b.media_skipped, 1);
        assert!(!dir_b.join("media").join("lab_notes").join("blot.png").exists());

        // Remote manifest MUST still retain the media entry for blot.png
        let mf_bytes = store
            .lock()
            .await
            .files
            .get("/dav/orion-studio/manifest.json")
            .unwrap()
            .clone();
        let mf: FolderSyncManifest = serde_json::from_slice(&mf_bytes).unwrap();
        assert_eq!(mf.media.len(), 1);

        handle.abort();
    }

    #[tokio::test]
    async fn webdav_integrity_mismatch_and_lock_protection() {
        let mut store_init = MockDavStore::default();
        store_init.dirs.insert("/dav".to_string());
        store_init.dirs.insert("/dav/orion-studio".to_string());

        let bad_manifest = FolderSyncManifest {
            schema_version: FOLDER_SYNC_SCHEMA_VERSION,
            updated_at: db::now_iso(),
            last_device_id: "other-dev".to_string(),
            last_device_name: "OtherMac".to_string(),
            last_device_os: "macOS".to_string(),
            data_file: SYNC_DATA_FILE_NAME.to_string(),
            data_sha256: "0".repeat(64),
            total_records: 1,
            media: BTreeMap::new(),
        };
        store_init.files.insert(
            format!("/dav/orion-studio/{SYNC_MANIFEST_FILE_NAME}"),
            serde_json::to_vec(&bad_manifest).unwrap(),
        );
        store_init.files.insert(
            format!("/dav/orion-studio/{SYNC_DATA_FILE_NAME}"),
            b"{}".to_vec(),
        );

        let store = Arc::new(TokioMutex::new(store_init));
        let (host, handle) = start_mock_webdav_server(store.clone()).await;
        let ep = normalize_webdav_endpoint("http", &format!("{host}/dav")).unwrap();
        let client = WebDavClient::new(ep.remote_root_url.clone(), "u", "p").unwrap();

        let tmp = TestTempDir::new("integrity");
        let (data_dir, db_mutex) = init_test_device(&tmp);

        // SHA-256 mismatch aborts and leaves remote lock cleaned up
        let err = sync_webdav_core(
            &db_mutex,
            &data_dir,
            &client,
            SyncMode::SmartMerge,
            WebDavMediaMode::DuringSync,
            None,
        )
        .await
        .unwrap_err()
        .to_string();
        assert!(err.contains("SHA-256"), "unexpected integrity error: {err}");
        assert!(!store
            .lock()
            .await
            .files
            .contains_key(&format!("/dav/orion-studio/{SYNC_LOCK_FILE_NAME}")));

        // Fresh active lock blocks sync
        let active_lock = SyncFolderLockFile {
            lock_id: "lock-1".to_string(),
            device_id: "other-dev".to_string(),
            host_name: "LabMacBook".to_string(),
            pid: 99,
            acquired_at: db::now_iso(),
            app_version: "1.6.3".to_string(),
        };
        store.lock().await.files.insert(
            format!("/dav/orion-studio/{SYNC_LOCK_FILE_NAME}"),
            serde_json::to_vec(&active_lock).unwrap(),
        );
        let lock_err = sync_webdav_core(
            &db_mutex,
            &data_dir,
            &client,
            SyncMode::SmartMerge,
            WebDavMediaMode::DuringSync,
            None,
        )
        .await
        .unwrap_err()
        .to_string();
        assert!(lock_err.contains("LabMacBook"));

        handle.abort();
    }

    #[tokio::test]
    async fn fetch_remote_manifest_signature_is_single_get_and_validates_sha() {
        let mut store_init = MockDavStore::default();
        store_init.dirs.insert("/dav".to_string());
        store_init.dirs.insert("/dav/orion-studio".to_string());
        let store = Arc::new(TokioMutex::new(store_init));
        let (host, handle) = start_mock_webdav_server(store.clone()).await;
        let ep = normalize_webdav_endpoint("http", &format!("{host}/dav")).unwrap();
        let client = WebDavClient::new(ep.remote_root_url.clone(), "u", "p").unwrap();

        // 404 -> Ok(None) with exactly 1 GET and 0 PROPFIND
        let sig_missing = fetch_remote_manifest_signature_with_client(&client)
            .await
            .unwrap();
        assert_eq!(sig_missing, None);
        {
            let st = store.lock().await;
            assert_eq!(st.get_calls, 1);
            assert_eq!(st.propfind_calls, 0);
        }

        // Valid 64-hex manifest -> Ok(Some(signature)) with exactly 1 additional GET
        let mf = FolderSyncManifest {
            schema_version: FOLDER_SYNC_SCHEMA_VERSION,
            updated_at: "2026-12-04T08:00:00Z".to_string(),
            last_device_id: "dev-1".to_string(),
            last_device_name: "Mac".to_string(),
            last_device_os: "macOS".to_string(),
            data_file: SYNC_DATA_FILE_NAME.to_string(),
            data_sha256: "f".repeat(64),
            total_records: 3,
            media: BTreeMap::new(),
        };
        store.lock().await.files.insert(
            format!("/dav/orion-studio/{SYNC_MANIFEST_FILE_NAME}"),
            serde_json::to_vec(&mf).unwrap(),
        );
        let sig_ok = fetch_remote_manifest_signature_with_client(&client)
            .await
            .unwrap();
        assert_eq!(sig_ok, Some(build_manifest_signature(&mf)));
        {
            let st = store.lock().await;
            assert_eq!(st.get_calls, 2);
            assert_eq!(st.propfind_calls, 0);
        }

        // Short/partial data_sha256 -> Err
        let mut bad_mf = mf;
        bad_mf.data_sha256 = "abcd1234".to_string();
        store.lock().await.files.insert(
            format!("/dav/orion-studio/{SYNC_MANIFEST_FILE_NAME}"),
            serde_json::to_vec(&bad_mf).unwrap(),
        );
        assert!(fetch_remote_manifest_signature_with_client(&client)
            .await
            .is_err());

        handle.abort();
    }

    #[tokio::test]
    async fn webdav_research_lines_scholar_papers_and_legacy_v166_compat() {
        use crate::core_commands::scholars;
        use crate::core_models::ResearchTopicInput;

        let mut store_init = MockDavStore::default();
        store_init.dirs.insert("/dav".to_string());
        let store = Arc::new(TokioMutex::new(store_init));
        let (host, handle) = start_mock_webdav_server(store.clone()).await;

        let ep = normalize_webdav_endpoint("http", &format!("{host}/dav")).unwrap();
        let client = WebDavClient::new(ep.remote_root_url.clone(), "u", "p").unwrap();

        let tmp_a = TestTempDir::new("dav_rl_a");
        let tmp_b = TestTempDir::new("dav_rl_b");
        let (dir_a, db_a) = init_test_device(&tmp_a);
        let (dir_b, db_b) = init_test_device(&tmp_b);

        // 1. Device A creates a research line + linked paper
        let line_id = {
            let conn = db_a.lock().unwrap();
            let topic = scholars::topic_upsert_inner(
                &conn,
                ResearchTopicInput {
                    id: None,
                    name: "Tumor Atlas".into(),
                    keywords: vec!["scRNA".into()],
                    description: Some("v1".into()),
                    color: Some("#2f81f7".into()),
                    active: Some(true),
                },
            )
            .unwrap();
            conn.execute(
                "UPDATE research_topics SET created_at = '2026-12-01T08:00:00Z', updated_at = '2026-12-01T08:00:00Z' WHERE id = ?1",
                rusqlite::params![&topic.id],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO scholar_papers (id, topic_id, external_id, title, is_read, is_starred, created_at, updated_at)
                 VALUES ('dav-p1', ?1, 'W-DAV-1', 'Tumor Paper', 0, 0, '2026-12-01T08:00:00Z', '2026-12-01T08:00:00Z')",
                rusqlite::params![&topic.id],
            )
            .unwrap();
            topic.id
        };

        sync_webdav_core(
            &db_a,
            &dir_a,
            &client,
            SyncMode::SmartMerge,
            WebDavMediaMode::DuringSync,
            None,
        )
        .await
        .unwrap();
        sync_webdav_core(
            &db_b,
            &dir_b,
            &client,
            SyncMode::SmartMerge,
            WebDavMediaMode::DuringSync,
            None,
        )
        .await
        .unwrap();

        // 2. Device B edits research line + updates paper flags/translation, then syncs via WebDAV
        {
            let conn = db_b.lock().unwrap();
            scholars::topic_upsert_inner(
                &conn,
                ResearchTopicInput {
                    id: Some(line_id.clone()),
                    name: "Pan-Cancer Atlas".into(),
                    keywords: vec!["scRNA".into(), "Spatial".into()],
                    description: Some("v2 via WebDAV".into()),
                    color: Some("#10b981".into()),
                    active: Some(false),
                },
            )
            .unwrap();
            conn.execute(
                "UPDATE research_topics SET updated_at = '2026-12-02T10:00:00Z' WHERE id = ?1",
                rusqlite::params![&line_id],
            )
            .unwrap();
            scholars::scholar_update_paper_flags_inner(&conn, "dav-p1", Some(true), Some(true), None)
                .unwrap();
            scholars::scholar_save_abstract_zh_inner(&conn, "dav-p1", "WebDAV 中文摘要").unwrap();
            conn.execute(
                "UPDATE scholar_papers SET updated_at = '2026-12-02T10:00:00Z' WHERE id = 'dav-p1'",
                [],
            )
            .unwrap();
        }
        sync_webdav_core(
            &db_b,
            &dir_b,
            &client,
            SyncMode::SmartMerge,
            WebDavMediaMode::DuringSync,
            None,
        )
        .await
        .unwrap();
        sync_webdav_core(
            &db_a,
            &dir_a,
            &client,
            SyncMode::SmartMerge,
            WebDavMediaMode::DuringSync,
            None,
        )
        .await
        .unwrap();

        {
            let conn = db_a.lock().unwrap();
            let topics = scholars::topic_list_inner(&conn).unwrap();
            assert_eq!(topics.len(), 1);
            assert_eq!(topics[0].name, "Pan-Cancer Atlas");
            assert_eq!(topics[0].color, "#10b981");
            assert_eq!(topics[0].keywords, vec!["scRNA", "Spatial"]);
            assert!(!topics[0].active);

            let (r, s, zh): (i64, i64, String) = conn
                .query_row(
                    "SELECT is_read, is_starred, abstract_zh FROM scholar_papers WHERE id = 'dav-p1'",
                    [],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
                )
                .unwrap();
            assert_eq!((r, s, zh.as_str()), (1, 1, "WebDAV 中文摘要"));
        }

        // 3. Delete research line on A -> propagates to B over WebDAV
        {
            let conn = db_a.lock().unwrap();
            scholars::topic_delete_inner(&conn, &line_id).unwrap();
            conn.execute(
                "UPDATE sync_tombstones SET deleted_at = '2026-12-03T12:00:00Z' WHERE table_name = 'research_topics' AND record_id = ?1",
                rusqlite::params![&line_id],
            )
            .unwrap();
        }
        sync_webdav_core(
            &db_a,
            &dir_a,
            &client,
            SyncMode::SmartMerge,
            WebDavMediaMode::DuringSync,
            None,
        )
        .await
        .unwrap();
        let res_b_del = sync_webdav_core(
            &db_b,
            &dir_b,
            &client,
            SyncMode::SmartMerge,
            WebDavMediaMode::DuringSync,
            None,
        )
        .await
        .unwrap();
        assert_eq!(res_b_del.deleted_locally, 1);
        assert!(scholars::topic_list_inner(&db_b.lock().unwrap())
            .unwrap()
            .is_empty());

        // 4. Legacy v1.6.6 WebDAV snapshot (no updated_at on research_topics) pulls cleanly without wiping
        {
            let conn = db_a.lock().unwrap();
            conn.execute(
                "INSERT INTO research_topics (id, name, keywords_json, description, color, active, created_at, updated_at)
                 VALUES ('local-keep', 'Keep Local', '[]', '', '#6366f1', 1, '2026-12-04T08:00:00Z', '2026-12-04T08:00:00Z')",
                [],
            )
            .unwrap();
        }
        let legacy_json = serde_json::json!({
            "schemaVersion": 1,
            "exportedAt": "2026-12-04T09:00:00Z",
            "deviceId": "legacy-dav-dev",
            "appVersion": "1.6.6",
            "tables": {
                "research_topics": [{
                    "id": "dav-legacy-topic",
                    "name": "Legacy WebDAV Topic",
                    "keywords_json": "[\"NGS\"]",
                    "description": "",
                    "color": "#f0883e",
                    "active": 1,
                    "created_at": "2026-12-04T07:00:00Z"
                }]
            },
            "tombstones": []
        });
        let legacy_bytes = serde_json::to_vec(&legacy_json).unwrap();
        let legacy_mf = FolderSyncManifest {
            schema_version: 1,
            updated_at: "2026-12-04T09:00:00Z".into(),
            last_device_id: "legacy-dav-dev".into(),
            last_device_name: "OldWin".into(),
            last_device_os: "Windows".into(),
            data_file: SYNC_DATA_FILE_NAME.into(),
            data_sha256: sha256_bytes_hex(&legacy_bytes),
            total_records: 1,
            media: BTreeMap::new(),
        };
        {
            let mut st = store.lock().await;
            st.files.insert(
                format!("/dav/orion-studio/{SYNC_DATA_FILE_NAME}"),
                legacy_bytes,
            );
            st.files.insert(
                format!("/dav/orion-studio/{SYNC_MANIFEST_FILE_NAME}"),
                serde_json::to_vec(&legacy_mf).unwrap(),
            );
        }

        sync_webdav_core(
            &db_a,
            &dir_a,
            &client,
            SyncMode::SmartMerge,
            WebDavMediaMode::DuringSync,
            None,
        )
        .await
        .unwrap();
        {
            let conn = db_a.lock().unwrap();
            let topics = scholars::topic_list_inner(&conn).unwrap();
            assert_eq!(topics.len(), 2);
            let leg = topics.iter().find(|t| t.id == "dav-legacy-topic").unwrap();
            assert_eq!(leg.updated_at, "2026-12-04T07:00:00Z");
        }

        handle.abort();
    }
}
