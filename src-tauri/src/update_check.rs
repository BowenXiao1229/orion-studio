use std::cmp::Ordering;
use std::error::Error as StdError;
use std::fs;
use std::io::{BufWriter, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering as AtomicOrdering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter, Manager, State};

use crate::state::AppState;

const GITHUB_LATEST_RELEASE_URL: &str =
    "https://api.github.com/repos/BowenXiao1229/orion-studio/releases/latest";
const GITHUB_LATEST_RELEASE_WEB_URL: &str =
    "https://github.com/BowenXiao1229/orion-studio/releases/latest";
const GITHUB_REPO_BASE_URL: &str = "https://github.com/BowenXiao1229/orion-studio";
const GITHUB_RELEASES_FALLBACK_URL: &str =
    "https://github.com/BowenXiao1229/orion-studio/releases";
const CACHE_TTL: Duration = Duration::from_secs(6 * 60 * 60);
const INCOMPLETE_ASSET_CACHE_TTL: Duration = Duration::from_secs(120);
const REQUEST_CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(15);
const DOWNLOAD_CONNECT_TIMEOUT: Duration = Duration::from_secs(20);
const DOWNLOAD_RESPONSE_TIMEOUT: Duration = Duration::from_secs(35);
const DOWNLOAD_CHUNK_TIMEOUT: Duration = Duration::from_secs(45);
const TCP_KEEPALIVE_INTERVAL: Duration = Duration::from_secs(30);
const MAX_DOWNLOAD_ATTEMPTS_PER_ROUTE: usize = 3;
const MAX_INSTALLER_BYTES: u64 = 512 * 1024 * 1024;
const MIN_MACOS_DMG_BYTES: u64 = 1_048_576;
const PROGRESS_EMIT_INTERVAL: Duration = Duration::from_millis(80);
const PROGRESS_EMIT_BYTES_STEP: u64 = 256 * 1024;

pub const UPDATE_PROGRESS_EVENT: &str = "orion:update-progress";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GithubUpdateInfo {
    pub has_update: bool,
    pub current_version: String,
    pub latest_version: String,
    pub release_name: String,
    pub release_notes: String,
    pub release_url: String,
    pub download_url: String,
    pub published_at: String,
    pub asset_name: String,
    pub asset_size: u64,
    pub asset_sha256: Option<String>,
    pub can_direct_install: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StartUpdateInput {
    pub target_version: String,
    pub download_url: String,
    pub asset_name: String,
    pub expected_size: u64,
    pub expected_sha256: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateProgressEvent {
    pub phase: String,
    pub current_version: String,
    pub target_version: String,
    pub asset_name: String,
    pub downloaded_bytes: u64,
    pub total_bytes: u64,
    pub percent: f64,
    pub speed_bytes_per_sec: u64,
    pub message: String,
    pub local_path: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
struct GithubReleaseAsset {
    #[serde(default)]
    name: String,
    #[serde(default)]
    browser_download_url: String,
    #[serde(default)]
    size: u64,
    #[serde(default)]
    digest: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct SelectedReleaseAsset {
    download_url: String,
    asset_name: String,
    asset_size: u64,
    asset_sha256: Option<String>,
    can_direct_install: bool,
}

#[derive(Debug, Clone, Deserialize)]
struct GithubReleaseResponse {
    #[serde(default)]
    tag_name: String,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    body: Option<String>,
    #[serde(default)]
    html_url: String,
    #[serde(default)]
    published_at: Option<String>,
    #[serde(default)]
    draft: bool,
    #[serde(default)]
    prerelease: bool,
    #[serde(default)]
    assets: Vec<GithubReleaseAsset>,
}

#[derive(Debug, Clone)]
struct CachedUpdate {
    fetched_at: Instant,
    info: GithubUpdateInfo,
}

static UPDATE_CACHE: OnceLock<Mutex<Option<CachedUpdate>>> = OnceLock::new();
static UPDATE_CANCEL_NOTIFY: OnceLock<Arc<tokio::sync::Notify>> = OnceLock::new();

fn update_cache() -> &'static Mutex<Option<CachedUpdate>> {
    UPDATE_CACHE.get_or_init(|| Mutex::new(None))
}

fn update_cancel_notify() -> &'static Arc<tokio::sync::Notify> {
    UPDATE_CANCEL_NOTIFY.get_or_init(|| Arc::new(tokio::sync::Notify::new()))
}

fn effective_cache_ttl(info: &GithubUpdateInfo, normal_ttl: Duration) -> Duration {
    if info.has_update && !info.can_direct_install {
        normal_ttl.min(INCOMPLETE_ASSET_CACHE_TTL)
    } else {
        normal_ttl
    }
}

fn read_cached_update(now: Instant, ttl: Duration) -> Option<GithubUpdateInfo> {
    let guard = update_cache().lock().ok()?;
    let cached = guard.as_ref()?;
    let effective_ttl = effective_cache_ttl(&cached.info, ttl);
    if now.saturating_duration_since(cached.fetched_at) < effective_ttl {
        Some(cached.info.clone())
    } else {
        None
    }
}

fn write_cached_update(info: GithubUpdateInfo, now: Instant) {
    if let Ok(mut guard) = update_cache().lock() {
        *guard = Some(CachedUpdate {
            fetched_at: now,
            info,
        });
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum PreReleaseId {
    Numeric(u64),
    AlphaNum(String),
}

impl Ord for PreReleaseId {
    fn cmp(&self, other: &Self) -> Ordering {
        match (self, other) {
            (Self::Numeric(a), Self::Numeric(b)) => a.cmp(b),
            (Self::Numeric(_), Self::AlphaNum(_)) => Ordering::Less,
            (Self::AlphaNum(_), Self::Numeric(_)) => Ordering::Greater,
            (Self::AlphaNum(a), Self::AlphaNum(b)) => a.cmp(b),
        }
    }
}

impl PartialOrd for PreReleaseId {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct SemVer {
    major: u64,
    minor: u64,
    patch: u64,
    prerelease: Vec<PreReleaseId>,
}

impl Ord for SemVer {
    fn cmp(&self, other: &Self) -> Ordering {
        (self.major, self.minor, self.patch)
            .cmp(&(other.major, other.minor, other.patch))
            .then_with(|| match (self.prerelease.is_empty(), other.prerelease.is_empty()) {
                (true, true) => Ordering::Equal,
                (true, false) => Ordering::Greater,
                (false, true) => Ordering::Less,
                (false, false) => self.prerelease.cmp(&other.prerelease),
            })
    }
}

impl PartialOrd for SemVer {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

fn normalize_version_tag(raw: &str) -> String {
    let trimmed = raw.trim();
    trimmed
        .strip_prefix('v')
        .or_else(|| trimmed.strip_prefix('V'))
        .unwrap_or(trimmed)
        .trim()
        .to_string()
}

fn parse_semver(raw: &str) -> Option<SemVer> {
    let stripped = normalize_version_tag(raw);
    if stripped.is_empty() {
        return None;
    }

    // Ignore SemVer build metadata (+build.123)
    let without_build = stripped.split('+').next()?.trim();
    if without_build.is_empty() {
        return None;
    }

    let (core_str, pre_str) = match without_build.split_once('-') {
        Some((core, pre)) => (core, Some(pre)),
        None => (without_build, None),
    };

    let parts: Vec<&str> = core_str.split('.').collect();
    if parts.len() < 2 || parts.len() > 3 {
        return None;
    }

    let major = parts[0].parse::<u64>().ok()?;
    let minor = parts[1].parse::<u64>().ok()?;
    let patch = if parts.len() == 3 {
        parts[2].parse::<u64>().ok()?
    } else {
        0
    };

    let mut prerelease = Vec::new();
    if let Some(pre) = pre_str {
        if pre.is_empty() {
            return None;
        }
        for seg in pre.split('.') {
            if seg.is_empty() {
                return None;
            }
            if seg.bytes().all(|b| b.is_ascii_digit()) {
                prerelease.push(PreReleaseId::Numeric(seg.parse::<u64>().ok()?));
            } else {
                prerelease.push(PreReleaseId::AlphaNum(seg.to_string()));
            }
        }
    }

    Some(SemVer {
        major,
        minor,
        patch,
        prerelease,
    })
}

pub fn is_newer_version(current: &str, latest: &str) -> bool {
    match (parse_semver(current), parse_semver(latest)) {
        (Some(cur), Some(lat)) => lat > cur,
        _ => false,
    }
}

pub fn parse_sha256_digest(raw: Option<&str>) -> Option<String> {
    let trimmed = raw?.trim();
    if trimmed.is_empty() {
        return None;
    }
    let hex_part = if trimmed.len() >= 7 && trimmed[..7].eq_ignore_ascii_case("sha256:") {
        trimmed[7..].trim()
    } else {
        trimmed
    };
    if hex_part.len() == 64 && hex_part.bytes().all(|b| b.is_ascii_hexdigit()) {
        Some(hex_part.to_ascii_lowercase())
    } else {
        None
    }
}

pub fn is_trusted_download_url(raw: &str) -> bool {
    let Ok(url) = reqwest::Url::parse(raw.trim()) else {
        return false;
    };
    if !url.scheme().eq_ignore_ascii_case("https") {
        return false;
    }
    if !url.username().is_empty() || url.password().is_some() {
        return false;
    }
    let Some(host) = url.host_str() else {
        return false;
    };
    let host_lower = host.to_ascii_lowercase();
    host_lower == "github.com"
        || host_lower == "githubusercontent.com"
        || host_lower.ends_with(".github.com")
        || host_lower.ends_with(".githubusercontent.com")
}

/// Validates HTTP 30x redirect targets initiated from a trusted GitHub download URL.
/// In addition to GitHub-owned domains, GitHub release downloads may redirect to GitHub's
/// Azure Blob Storage or AWS S3 release-asset buckets.
pub fn is_trusted_redirect_url(raw: &str) -> bool {
    if is_trusted_download_url(raw) {
        return true;
    }
    let Ok(url) = reqwest::Url::parse(raw.trim()) else {
        return false;
    };
    if !url.scheme().eq_ignore_ascii_case("https") {
        return false;
    }
    if !url.username().is_empty() || url.password().is_some() {
        return false;
    }
    let Some(host) = url.host_str() else {
        return false;
    };
    let host_lower = host.to_ascii_lowercase();
    host_lower.ends_with(".blob.core.windows.net")
        || host_lower == "github-cloud.s3.amazonaws.com"
        || (host_lower.starts_with("github-production-release-asset-")
            && host_lower.ends_with(".amazonaws.com"))
}

pub fn is_rejected_installer_content_type(raw: &str) -> bool {
    let mime = raw
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    matches!(
        mime.as_str(),
        "text/html"
            | "application/xhtml+xml"
            | "application/json"
            | "application/problem+json"
            | "application/xml"
            | "text/xml"
            | "text/plain"
    )
}

/// Parses an HTTP `Content-Range` header such as `bytes 1024-2047/4096` or `bytes 1024-2047/*`.
pub fn parse_content_range_header(raw: &str) -> Option<(u64, u64, Option<u64>)> {
    let trimmed = raw.trim();
    let rest = if trimmed.len() >= 6 && trimmed[..6].eq_ignore_ascii_case("bytes ") {
        trimmed[6..].trim()
    } else {
        return None;
    };
    let (range_part, total_part) = rest.split_once('/')?;
    let (start_str, end_str) = range_part.trim().split_once('-')?;
    let start = start_str.trim().parse::<u64>().ok()?;
    let end = end_str.trim().parse::<u64>().ok()?;
    if end < start {
        return None;
    }
    let total = match total_part.trim() {
        "*" => None,
        s => {
            let t = s.parse::<u64>().ok()?;
            if t <= end {
                return None;
            }
            Some(t)
        }
    };
    Some((start, end, total))
}

/// Parses an HTTP 416 `Content-Range: bytes */<total>` header into `<total>`.
pub fn parse_content_range_unsatisfied_total(raw: &str) -> Option<u64> {
    let trimmed = raw.trim();
    let rest = if trimmed.len() >= 6 && trimmed[..6].eq_ignore_ascii_case("bytes ") {
        trimmed[6..].trim()
    } else {
        return None;
    };
    let (range_part, total_part) = rest.split_once('/')?;
    if range_part.trim() != "*" {
        return None;
    }
    let total = total_part.trim().parse::<u64>().ok()?;
    if total == 0 {
        None
    } else {
        Some(total)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProxyRoute {
    pub proxy_url: String,
    pub no_proxy: Option<String>,
    pub source: &'static str,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum NetworkRoute {
    Proxy(ProxyRoute),
    Direct,
}

impl NetworkRoute {
    fn label(&self) -> &'static str {
        match self {
            Self::Proxy(p) => p.source,
            Self::Direct => "direct",
        }
    }
}

/// Normalizes a proxy URL into an HTTP/HTTPS proxy URL supported by `reqwest` (built without
/// the optional `socks` feature). Explicitly returns `None` for `socks*://` URLs so that
/// `ALL_PROXY=socks5://...` never crashes `reqwest`'s HTTP CONNECT tunnel.
pub fn normalize_http_proxy_url(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("socks://")
        || lower.starts_with("socks4://")
        || lower.starts_with("socks4a://")
        || lower.starts_with("socks5://")
        || lower.starts_with("socks5h://")
    {
        return None;
    }

    let candidate = if trimmed.contains("://") {
        trimmed.to_string()
    } else {
        format!("http://{trimmed}")
    };

    let parsed = reqwest::Url::parse(&candidate).ok()?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return None;
    }
    let host = parsed.host_str()?;
    if host.is_empty() {
        return None;
    }
    Some(parsed.to_string().trim_end_matches('/').to_string())
}

fn ipv4_wildcard_to_cidr(entry: &str) -> Option<String> {
    let parts: Vec<&str> = entry.split('.').collect();
    let wildcard_idx = parts.iter().position(|part| *part == "*")?;
    if wildcard_idx == 0
        || wildcard_idx > 3
        || parts[wildcard_idx..].iter().any(|part| *part != "*")
    {
        return None;
    }
    let mut octets = [0u8; 4];
    for (idx, part) in parts[..wildcard_idx].iter().enumerate() {
        octets[idx] = part.parse::<u8>().ok()?;
    }
    Some(format!(
        "{}.{}.{}.{}/{}",
        octets[0],
        octets[1],
        octets[2],
        octets[3],
        wildcard_idx * 8
    ))
}

/// Converts Windows `ProxyOverride` (`;`-delimited) into a comma-delimited `NoProxy` list.
pub fn normalize_windows_proxy_override(raw: &str) -> Option<String> {
    let mut entries = Vec::new();
    for item in raw.split(';') {
        let trimmed = item.trim();
        if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("<local>") {
            continue;
        }
        let converted = ipv4_wildcard_to_cidr(trimmed).unwrap_or_else(|| {
            if let Some(rest) = trimmed.strip_prefix("*.") {
                format!(".{rest}")
            } else {
                trimmed.to_string()
            }
        });
        if !converted.is_empty() {
            entries.push(converted);
        }
    }
    if entries.is_empty() {
        None
    } else {
        Some(entries.join(","))
    }
}

/// Parses Windows Registry `ProxyServer` or WinHTTP PAC proxy list strings:
/// - `"127.0.0.1:7897"`
/// - `"http://127.0.0.1:7897"`
/// - `"http=127.0.0.1:7897;https=127.0.0.1:7898;socks=127.0.0.1:7899"`
/// - `"PROXY 127.0.0.1:7897; DIRECT"`
pub fn parse_windows_proxy_server(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }

    let mut https_proxy: Option<String> = None;
    let mut http_proxy: Option<String> = None;
    let mut generic_proxy: Option<String> = None;

    for segment in trimmed.split(';') {
        let seg = segment.trim();
        if seg.is_empty() || seg.eq_ignore_ascii_case("DIRECT") {
            continue;
        }

        // WinHTTP PAC format: "PROXY host:port", "HTTPS host:port", "SOCKS host:port"
        let upper = seg.to_ascii_uppercase();
        if let Some(rest) = seg
            .strip_prefix("PROXY ")
            .or_else(|| seg.strip_prefix("proxy "))
            .or_else(|| {
                if upper.starts_with("PROXY ") {
                    Some(&seg[6..])
                } else {
                    None
                }
            })
        {
            if generic_proxy.is_none() {
                generic_proxy = normalize_http_proxy_url(rest);
            }
            continue;
        }
        if upper.starts_with("HTTPS ") {
            if https_proxy.is_none() {
                let host_port = seg[6..].trim();
                let candidate = if host_port.contains("://") {
                    host_port.to_string()
                } else {
                    format!("https://{host_port}")
                };
                https_proxy = normalize_http_proxy_url(&candidate);
            }
            continue;
        }
        if upper.starts_with("SOCKS") {
            continue;
        }

        // Windows Internet Settings per-protocol format: "https=127.0.0.1:7897"
        if let Some((proto, addr)) = seg.split_once('=') {
            let proto_lower = proto.trim().to_ascii_lowercase();
            let addr_trimmed = addr.trim();
            match proto_lower.as_str() {
                "https" => {
                    if https_proxy.is_none() {
                        https_proxy = normalize_http_proxy_url(addr_trimmed);
                    }
                }
                "http" => {
                    if http_proxy.is_none() {
                        http_proxy = normalize_http_proxy_url(addr_trimmed);
                    }
                }
                _ => {}
            }
        } else if generic_proxy.is_none() {
            generic_proxy = normalize_http_proxy_url(seg);
        }
    }

    https_proxy.or(http_proxy).or(generic_proxy)
}

/// Parses `scutil --proxy` output on macOS into an HTTP/HTTPS `ProxyRoute`.
pub fn parse_macos_scutil_proxy_output(output: &str) -> Option<ProxyRoute> {
    let mut https_enable = false;
    let mut https_host: Option<String> = None;
    let mut https_port: Option<u16> = None;
    let mut http_enable = false;
    let mut http_host: Option<String> = None;
    let mut http_port: Option<u16> = None;
    let mut exceptions: Vec<String> = Vec::new();
    let mut in_exceptions = false;

    for raw_line in output.lines() {
        let line = raw_line.trim();
        if in_exceptions {
            if line == "}" {
                in_exceptions = false;
                continue;
            }
            if let Some((_, val)) = line.split_once(':') {
                let entry = val.trim();
                if !entry.is_empty() {
                    let normalized = if let Some(rest) = entry.strip_prefix("*.") {
                        format!(".{rest}")
                    } else {
                        entry.to_string()
                    };
                    exceptions.push(normalized);
                }
            }
            continue;
        }

        if line.starts_with("ExceptionsList") && line.contains("<array>") {
            in_exceptions = true;
            continue;
        }

        let Some((key, val)) = line.split_once(':') else {
            continue;
        };
        let key = key.trim();
        let val = val.trim();
        match key {
            "HTTPSEnable" => https_enable = val == "1",
            "HTTPSProxy" if !val.is_empty() => https_host = Some(val.to_string()),
            "HTTPSPort" => https_port = val.parse::<u16>().ok(),
            "HTTPEnable" => http_enable = val == "1",
            "HTTPProxy" if !val.is_empty() => http_host = Some(val.to_string()),
            "HTTPPort" => http_port = val.parse::<u16>().ok(),
            _ => {}
        }
    }

    let make_host_port = |host: Option<String>, port: Option<u16>| -> Option<String> {
        let host = host?;
        let candidate = match port {
            Some(p) if p > 0 => format!("http://{host}:{p}"),
            _ => format!("http://{host}"),
        };
        normalize_http_proxy_url(&candidate)
    };

    let proxy_url = if https_enable {
        make_host_port(https_host, https_port)
    } else {
        None
    }
    .or_else(|| {
        if http_enable {
            make_host_port(http_host, http_port)
        } else {
            None
        }
    })?;

    let no_proxy = if exceptions.is_empty() {
        None
    } else {
        Some(exceptions.join(","))
    };

    Some(ProxyRoute {
        proxy_url,
        no_proxy,
        source: "system-proxy",
    })
}

/// Resolves an HTTP/HTTPS proxy from environment variable `(key, value)` pairs.
pub fn resolve_env_proxy_from_pairs(pairs: &[(&str, &str)]) -> Option<ProxyRoute> {
    let find_var = |names: &[&str]| -> Option<String> {
        for wanted in names {
            if let Some((_, val)) = pairs.iter().find(|(k, _)| k == wanted) {
                let trimmed = val.trim();
                if !trimmed.is_empty() {
                    return Some(trimmed.to_string());
                }
            }
        }
        None
    };

    let no_proxy = find_var(&["NO_PROXY", "no_proxy"]);
    for group in [
        &["HTTPS_PROXY", "https_proxy"][..],
        &["HTTP_PROXY", "http_proxy"][..],
        &["ALL_PROXY", "all_proxy"][..],
    ] {
        if let Some(raw) = find_var(group) {
            if let Some(proxy_url) = normalize_http_proxy_url(&raw) {
                return Some(ProxyRoute {
                    proxy_url,
                    no_proxy,
                    source: "env-proxy",
                });
            }
        }
    }
    None
}

fn read_env_proxy_route() -> Option<ProxyRoute> {
    const KEYS: [&str; 8] = [
        "HTTPS_PROXY",
        "https_proxy",
        "HTTP_PROXY",
        "http_proxy",
        "ALL_PROXY",
        "all_proxy",
        "NO_PROXY",
        "no_proxy",
    ];
    let owned: Vec<(&str, String)> = KEYS
        .iter()
        .filter_map(|&k| std::env::var(k).ok().map(|v| (k, v)))
        .collect();
    let pairs: Vec<(&str, &str)> = owned.iter().map(|(k, v)| (*k, v.as_str())).collect();
    resolve_env_proxy_from_pairs(&pairs)
}

#[cfg(target_os = "windows")]
fn resolve_windows_pac_proxy(auto_config_url: &str, target_url: &str) -> Option<ProxyRoute> {
    use std::ffi::{c_void, OsStr};
    use std::os::windows::ffi::OsStrExt;

    const WINHTTP_ACCESS_TYPE_NO_PROXY: u32 = 1;
    const WINHTTP_ACCESS_TYPE_NAMED_PROXY: u32 = 3;
    const WINHTTP_AUTOPROXY_CONFIG_URL: u32 = 0x0000_0002;

    #[repr(C)]
    struct WinHttpAutoproxyOptions {
        dw_flags: u32,
        dw_auto_detect_flags: u32,
        lpsz_auto_config_url: *const u16,
        lpv_reserved: *mut c_void,
        dw_reserved: u32,
        f_auto_logon_if_challenged: i32,
    }

    #[repr(C)]
    struct WinHttpProxyInfo {
        dw_access_type: u32,
        lpsz_proxy: *mut u16,
        lpsz_proxy_bypass: *mut u16,
    }

    #[link(name = "winhttp")]
    extern "system" {
        fn WinHttpOpen(
            psz_agent_w: *const u16,
            dw_access_type: u32,
            psz_proxy_w: *const u16,
            psz_proxy_bypass_w: *const u16,
            dw_flags: u32,
        ) -> *mut c_void;
        fn WinHttpSetTimeouts(
            h_internet: *mut c_void,
            n_resolve_timeout: i32,
            n_connect_timeout: i32,
            n_send_timeout: i32,
            n_receive_timeout: i32,
        ) -> i32;
        fn WinHttpGetProxyForUrl(
            h_session: *mut c_void,
            lpcwsz_url: *const u16,
            p_auto_proxy_options: *const WinHttpAutoproxyOptions,
            p_proxy_info: *mut WinHttpProxyInfo,
        ) -> i32;
        fn WinHttpCloseHandle(h_internet: *mut c_void) -> i32;
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn GlobalFree(h_mem: *mut c_void) -> *mut c_void;
    }

    fn to_wide_null(s: &str) -> Vec<u16> {
        OsStr::new(s)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect()
    }

    unsafe fn from_wide_ptr(ptr: *const u16) -> Option<String> {
        if ptr.is_null() {
            return None;
        }
        let mut len = 0usize;
        while len < 4096 && *ptr.add(len) != 0 {
            len += 1;
        }
        let slice = std::slice::from_raw_parts(ptr, len);
        Some(String::from_utf16_lossy(slice))
    }

    let pac_trimmed = auto_config_url.trim();
    if pac_trimmed.is_empty() {
        return None;
    }

    let ua_wide = to_wide_null("OrionStudio-Updater");
    let pac_wide = to_wide_null(pac_trimmed);
    let url_wide = to_wide_null(target_url);

    unsafe {
        let session = WinHttpOpen(
            ua_wide.as_ptr(),
            WINHTTP_ACCESS_TYPE_NO_PROXY,
            std::ptr::null(),
            std::ptr::null(),
            0,
        );
        if session.is_null() {
            return None;
        }
        let _ = WinHttpSetTimeouts(session, 2000, 2000, 2000, 2000);

        let options = WinHttpAutoproxyOptions {
            dw_flags: WINHTTP_AUTOPROXY_CONFIG_URL,
            dw_auto_detect_flags: 0,
            lpsz_auto_config_url: pac_wide.as_ptr(),
            lpv_reserved: std::ptr::null_mut(),
            dw_reserved: 0,
            f_auto_logon_if_challenged: 0,
        };
        let mut proxy_info = WinHttpProxyInfo {
            dw_access_type: 0,
            lpsz_proxy: std::ptr::null_mut(),
            lpsz_proxy_bypass: std::ptr::null_mut(),
        };

        let ok = WinHttpGetProxyForUrl(session, url_wide.as_ptr(), &options, &mut proxy_info);
        let result = if ok != 0 && proxy_info.dw_access_type == WINHTTP_ACCESS_TYPE_NAMED_PROXY {
            let proxy_str = from_wide_ptr(proxy_info.lpsz_proxy);
            let bypass_str = from_wide_ptr(proxy_info.lpsz_proxy_bypass);
            proxy_str
                .as_deref()
                .and_then(parse_windows_proxy_server)
                .map(|proxy_url| ProxyRoute {
                    proxy_url,
                    no_proxy: bypass_str
                        .as_deref()
                        .and_then(normalize_windows_proxy_override),
                    source: "system-pac-proxy",
                })
        } else {
            None
        };

        if !proxy_info.lpsz_proxy.is_null() {
            let _ = GlobalFree(proxy_info.lpsz_proxy as *mut c_void);
        }
        if !proxy_info.lpsz_proxy_bypass.is_null() {
            let _ = GlobalFree(proxy_info.lpsz_proxy_bypass as *mut c_void);
        }
        let _ = WinHttpCloseHandle(session);
        result
    }
}

#[cfg(target_os = "windows")]
fn read_os_system_proxy_route_blocking(target_url: &str) -> Option<ProxyRoute> {
    use winreg::enums::{HKEY_CURRENT_USER, KEY_READ};
    use winreg::RegKey;

    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let settings = hkcu
        .open_subkey_with_flags(
            r"Software\Microsoft\Windows\CurrentVersion\Internet Settings",
            KEY_READ,
        )
        .ok()?;

    let proxy_enable = settings.get_value::<u32, _>("ProxyEnable").unwrap_or(0);
    if proxy_enable != 0 {
        if let Ok(raw_server) = settings.get_value::<String, _>("ProxyServer") {
            if let Some(proxy_url) = parse_windows_proxy_server(&raw_server) {
                let no_proxy = settings
                    .get_value::<String, _>("ProxyOverride")
                    .ok()
                    .and_then(|raw| normalize_windows_proxy_override(&raw));
                return Some(ProxyRoute {
                    proxy_url,
                    no_proxy,
                    source: "system-proxy",
                });
            }
        }
    }

    if let Ok(pac_url) = settings.get_value::<String, _>("AutoConfigURL") {
        let pac_trimmed = pac_url.trim();
        if !pac_trimmed.is_empty() {
            return resolve_windows_pac_proxy(pac_trimmed, target_url);
        }
    }

    None
}

#[cfg(target_os = "macos")]
fn read_os_system_proxy_route_blocking(_target_url: &str) -> Option<ProxyRoute> {
    let output = std::process::Command::new("scutil")
        .arg("--proxy")
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    parse_macos_scutil_proxy_output(&stdout)
}

#[cfg(not(any(target_os = "windows", target_os = "macos")))]
fn read_os_system_proxy_route_blocking(_target_url: &str) -> Option<ProxyRoute> {
    None
}

async fn resolve_network_routes(target_url: &str) -> Vec<NetworkRoute> {
    let env_proxy = read_env_proxy_route();
    let target_owned = target_url.to_string();
    let os_proxy = tokio::task::spawn_blocking(move || {
        read_os_system_proxy_route_blocking(&target_owned)
    })
    .await
    .ok()
    .flatten();

    let mut routes: Vec<NetworkRoute> = Vec::new();
    if let Some(env_route) = env_proxy {
        routes.push(NetworkRoute::Proxy(env_route));
    }
    if let Some(sys_route) = os_proxy {
        let duplicate = routes.iter().any(|existing| match existing {
            NetworkRoute::Proxy(p) => p.proxy_url.eq_ignore_ascii_case(&sys_route.proxy_url),
            NetworkRoute::Direct => false,
        });
        if !duplicate {
            routes.push(NetworkRoute::Proxy(sys_route));
        }
    }
    routes.push(NetworkRoute::Direct);
    routes
}

fn build_http_client_for_route(
    route: &NetworkRoute,
    user_agent: &str,
    connect_timeout: Duration,
    total_timeout: Option<Duration>,
    redirect_policy: reqwest::redirect::Policy,
) -> Result<reqwest::Client, String> {
    // Always call `.no_proxy()` first so reqwest's built-in env matcher never tries to
    // tunnel HTTPS over an unsupported `ALL_PROXY=socks5://...` variable.
    let mut builder = reqwest::Client::builder()
        .no_proxy()
        .connect_timeout(connect_timeout)
        .tcp_keepalive(Some(TCP_KEEPALIVE_INTERVAL))
        .redirect(redirect_policy)
        .user_agent(user_agent);

    if let Some(timeout) = total_timeout {
        builder = builder.timeout(timeout);
    }

    if let NetworkRoute::Proxy(proxy_route) = route {
        let mut proxy = reqwest::Proxy::all(&proxy_route.proxy_url)
            .map_err(|e| format!("代理地址无效 ({}): {e}", proxy_route.proxy_url))?;
        if let Some(no_proxy_raw) = proxy_route.no_proxy.as_deref() {
            proxy = proxy.no_proxy(reqwest::NoProxy::from_string(no_proxy_raw));
        }
        builder = builder.proxy(proxy);
    }

    builder
        .build()
        .map_err(|e| format!("初始化 HTTP 客户端失败: {e}"))
}

fn collect_error_chain(err: &dyn StdError) -> String {
    let mut parts = vec![err.to_string()];
    let mut current = err.source();
    let mut depth = 0usize;
    while let Some(src) = current {
        let text = src.to_string();
        if !text.is_empty() && !parts.iter().any(|p| p == &text) {
            parts.push(text);
        }
        current = src.source();
        depth += 1;
        if depth >= 6 {
            break;
        }
    }
    parts.join(" -> ")
}

/// Formats a `reqwest::Error` with its full root-cause chain into an actionable message.
pub fn format_download_error_summary(chain: &str, is_proxy_route: bool, has_partial: bool) -> String {
    let lower = chain.to_ascii_lowercase();
    let resume_hint = if has_partial {
        "（已保留断点进度，点击重试可断点续传）"
    } else {
        ""
    };

    if lower.contains("untrusted redirect") {
        return format!("下载重定向到不受信任的地址，已拦截：{chain}");
    }
    if lower.contains("too many redirects") {
        return format!("下载重定向次数过多：{chain}");
    }
    if is_proxy_route
        && (lower.contains("connection refused")
            || lower.contains("actively refused")
            || lower.contains("proxy")
            || lower.contains("tunnel")
            || lower.contains("407"))
    {
        return format!(
            "系统代理连接失败，请检查代理软件是否正常运行后重试{resume_hint}：{chain}"
        );
    }
    if lower.contains("timed out") || lower.contains("timeout") {
        return format!("连接或下载超时，请检查网络连接或代理设置后重试{resume_hint}：{chain}");
    }
    if lower.contains("dns")
        || lower.contains("failed to lookup")
        || lower.contains("no such host")
    {
        return format!("域名解析失败，请检查网络或代理设置后重试{resume_hint}：{chain}");
    }
    if lower.contains("tls")
        || lower.contains("certificate")
        || lower.contains("handshake")
        || lower.contains("unexpected eof")
    {
        return format!(
            "HTTPS 安全连接中断或握手失败，请检查网络/代理设置后重试{resume_hint}：{chain}"
        );
    }
    if lower.contains("connection reset")
        || lower.contains("broken pipe")
        || lower.contains("connection closed")
        || lower.contains("forcibly closed")
    {
        return format!("网络连接被重置{resume_hint}：{chain}");
    }
    format!("下载失败{resume_hint}：{chain}")
}

fn format_reqwest_download_error(
    err: &reqwest::Error,
    route: &NetworkRoute,
    has_partial: bool,
) -> String {
    let chain = collect_error_chain(err);
    format_download_error_summary(&chain, matches!(route, NetworkRoute::Proxy(_)), has_partial)
}

pub fn sanitize_asset_filename(raw: &str, target_os: &str) -> String {
    let fallback = if target_os.eq_ignore_ascii_case("macos") {
        "orion-studio-update.dmg"
    } else {
        "orion-studio-update-setup.exe"
    };

    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.contains('/') || trimmed.contains('\\') || trimmed.contains("..") {
        return fallback.to_string();
    }

    let cleaned: String = trimmed
        .chars()
        .filter(|&c| {
            !c.is_control() && !matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*')
        })
        .collect();
    let cleaned = cleaned.trim().trim_matches('.');
    if cleaned.is_empty() || cleaned == "." || cleaned == ".." {
        fallback.to_string()
    } else {
        cleaned.to_string()
    }
}

pub fn verify_installer_header(prefix: &[u8], target_os: &str) -> Result<(), String> {
    if prefix.is_empty() {
        return Err("下载的安装包为空".to_string());
    }

    let sample_len = prefix.len().min(64);
    let head_lower = String::from_utf8_lossy(&prefix[..sample_len])
        .trim_start()
        .to_ascii_lowercase();
    if head_lower.starts_with("<!doctype")
        || head_lower.starts_with("<html")
        || head_lower.starts_with("<?xml")
        || head_lower.starts_with("{\"")
    {
        return Err("下载返回了网页或错误响应而非安装包文件".to_string());
    }

    if target_os.eq_ignore_ascii_case("windows") {
        if prefix.len() < 2 || &prefix[..2] != b"MZ" {
            return Err("安装包文件头无效，不是有效的 Windows 可执行安装程序".to_string());
        }
    }

    Ok(())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WindowsInstallScope {
    CurrentUser,
    AllUsers,
}

impl WindowsInstallScope {
    pub fn nsis_flag(self) -> &'static str {
        match self {
            Self::CurrentUser => "/CURRENTUSER",
            Self::AllUsers => "/ALLUSERS",
        }
    }

    pub fn shell_execute_verb(self) -> &'static str {
        match self {
            // AllUsers writes to Program Files / HKLM; using "runas" ensures even standard
            // (non-admin) Windows accounts receive an Over-The-Shoulder UAC prompt instead of
            // MultiUser.nsh silently aborting under RequestExecutionLevel highest + /S.
            Self::AllUsers => "runas",
            // CurrentUser writes to the active user's profile / HKCU; avoid forcing elevation
            // into a different administrator account's %LOCALAPPDATA%.
            Self::CurrentUser => "open",
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct WindowsInstallRecord {
    pub install_dir: Option<PathBuf>,
    pub has_uninstall_entry: bool,
}

impl WindowsInstallRecord {
    pub fn is_installed(&self) -> bool {
        self.install_dir.is_some() || self.has_uninstall_entry
    }

    /// Build a record from raw Windows registry string values.
    /// Intentionally ignores `"Installer Language"` written by `MUI_LANGDLL_DISPLAY` under
    /// `HKCU\Software\orionstudio\Orion Studio` even on pure per-machine installations.
    pub fn from_registry_values(
        default_install_dir: Option<&str>,
        uninstall_install_location: Option<&str>,
        uninstall_string: Option<&str>,
        display_version: Option<&str>,
    ) -> Self {
        let dir_from_default = default_install_dir.and_then(normalize_windows_dir_path);
        let dir_from_location = uninstall_install_location.and_then(normalize_windows_dir_path);
        let dir_from_uninstall = uninstall_string.and_then(extract_install_dir_from_uninstall_string);

        let has_uninstall_entry = uninstall_string.is_some_and(|s| !s.trim().is_empty())
            || uninstall_install_location.is_some_and(|s| !s.trim().is_empty())
            || display_version.is_some_and(|s| !s.trim().is_empty());

        Self {
            install_dir: dir_from_default
                .or(dir_from_location)
                .or(dir_from_uninstall),
            has_uninstall_entry,
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct WindowsRegistryProbe {
    pub hkcu: WindowsInstallRecord,
    pub hklm: WindowsInstallRecord,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WindowsNsisLaunchPlan {
    pub scope: WindowsInstallScope,
    pub target_dir: Option<PathBuf>,
    pub verb: &'static str,
    pub args: String,
    pub dual_install_detected: bool,
}

fn normalize_windows_dir_string(raw: &str) -> Option<String> {
    let mut s = raw.trim();
    if s.len() >= 2 && s.starts_with('"') && s.ends_with('"') {
        s = s[1..s.len() - 1].trim();
    }
    let s = s.strip_prefix(r"\\?\").unwrap_or(s).trim();
    if s.is_empty() || s.contains('"') || s.chars().any(|c| c.is_control()) {
        return None;
    }

    let mut normalized = s.replace('/', r"\");
    while normalized.len() > 3 && normalized.ends_with('\\') {
        normalized.pop();
    }
    if normalized.is_empty() {
        None
    } else {
        Some(normalized)
    }
}

pub fn normalize_windows_dir_path(raw: &str) -> Option<PathBuf> {
    normalize_windows_dir_string(raw).map(PathBuf::from)
}

fn windows_parent_dir_string(exe_raw: &str) -> Option<String> {
    let clean = normalize_windows_dir_string(exe_raw)?;
    let (parent, _) = clean.rsplit_once('\\')?;
    let parent_str = if parent.len() == 2 && parent.ends_with(':') {
        format!(r"{parent}\")
    } else {
        parent.to_string()
    };
    normalize_windows_dir_string(&parent_str)
}

pub fn extract_install_dir_from_uninstall_string(raw: &str) -> Option<PathBuf> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }

    let exe_candidate = if let Some(rest) = trimmed.strip_prefix('"') {
        let end_quote = rest.find('"')?;
        &rest[..end_quote]
    } else {
        let lower = trimmed.to_ascii_lowercase();
        let bytes = lower.as_bytes();
        let mut offset = 0;
        let mut found = trimmed;
        while let Some(rel) = lower[offset..].find(".exe") {
            let end = offset + rel + 4;
            if end == bytes.len() || bytes[end].is_ascii_whitespace() {
                found = &trimmed[..end];
                break;
            }
            offset = end;
        }
        found
    };

    if !exe_candidate.trim().to_ascii_lowercase().ends_with(".exe") {
        return None;
    }

    windows_parent_dir_string(exe_candidate).map(PathBuf::from)
}

pub fn windows_paths_eq(a: &Path, b: &Path) -> bool {
    match (
        normalize_windows_dir_string(&a.to_string_lossy()),
        normalize_windows_dir_string(&b.to_string_lossy()),
    ) {
        (Some(na), Some(nb)) => na.eq_ignore_ascii_case(&nb),
        _ => false,
    }
}

fn is_windows_machine_protected_dir(dir: &Path) -> bool {
    let Some(norm) = normalize_windows_dir_string(&dir.to_string_lossy()) else {
        return false;
    };
    let padded = format!(r"\{}\", norm.to_ascii_lowercase());
    padded.contains(r"\program files\")
        || padded.contains(r"\program files (x86)\")
        || padded.contains(r"\programdata\")
        || padded.contains(r"\windows\")
}

fn is_windows_per_user_appdata_dir(dir: &Path) -> bool {
    let Some(norm) = normalize_windows_dir_string(&dir.to_string_lossy()) else {
        return false;
    };
    let padded = format!(r"\{}\", norm.to_ascii_lowercase());
    padded.contains(r"\appdata\local\") || padded.contains(r"\appdata\roaming\")
}

fn is_windows_under_user_profile(dir: &Path) -> bool {
    let Some(norm) = normalize_windows_dir_string(&dir.to_string_lossy()) else {
        return false;
    };
    let padded = format!(r"\{}\", norm.to_ascii_lowercase());
    padded.contains(r"\users\") && !padded.contains(r"\users\public\")
}

/// Build silent NSIS command-line arguments for an in-app update.
///
/// Key NSIS requirements verified against Tauri v2 `installer.nsi` + `MultiUser.nsh`:
/// - `/S` is case-sensitive and enables silent installation.
/// - `/ALLUSERS` or `/CURRENTUSER` is parsed by `MultiUser.nsh` (`StrStr`, case-insensitive).
/// - `/UPDATE` skips WebView2 re-install and reinstall prompts.
/// - `/ORIONDIR="<dir>"` is consumed by `src-tauri/nsis/hooks.nsh` (`NSIS_HOOK_PREINSTALL`)
///   because `MULTIUSER_INIT` overwrites `$INSTDIR` and NSIS strips `/D=` from `$CMDLINE`.
/// - `/R` instructs `.onInstSuccess` to relaunch `$INSTDIR\orion-studio.exe` via `RunAsUser`.
/// - `/D=<dir>` MUST be the very last argument and MUST NOT be quoted even when containing spaces.
pub fn build_windows_nsis_args(scope: WindowsInstallScope, target_dir: Option<&Path>) -> String {
    let mode_flag = scope.nsis_flag();
    if let Some(dir) = target_dir.and_then(|p| normalize_windows_dir_string(&p.to_string_lossy())) {
        format!("/S {mode_flag} /UPDATE /ORIONDIR=\"{dir}\" /R /D={dir}")
    } else {
        format!("/S {mode_flag} /UPDATE /R")
    }
}

pub fn plan_windows_nsis_update(
    current_exe: Option<&Path>,
    probe: &WindowsRegistryProbe,
) -> WindowsNsisLaunchPlan {
    let current_dir = current_exe
        .and_then(|exe| windows_parent_dir_string(&exe.to_string_lossy()))
        .map(PathBuf::from);

    let matches_hklm = current_dir
        .as_deref()
        .zip(probe.hklm.install_dir.as_deref())
        .is_some_and(|(cur, reg)| windows_paths_eq(cur, reg));
    let matches_hkcu = current_dir
        .as_deref()
        .zip(probe.hkcu.install_dir.as_deref())
        .is_some_and(|(cur, reg)| windows_paths_eq(cur, reg));

    let scope = if let Some(dir) = current_dir.as_deref() {
        if is_windows_machine_protected_dir(dir) {
            WindowsInstallScope::AllUsers
        } else if is_windows_per_user_appdata_dir(dir) {
            WindowsInstallScope::CurrentUser
        } else if matches_hklm && !matches_hkcu {
            WindowsInstallScope::AllUsers
        } else if matches_hkcu && !matches_hklm {
            WindowsInstallScope::CurrentUser
        } else if matches_hklm && matches_hkcu {
            if is_windows_under_user_profile(dir) {
                WindowsInstallScope::CurrentUser
            } else {
                WindowsInstallScope::AllUsers
            }
        } else {
            match (probe.hkcu.is_installed(), probe.hklm.is_installed()) {
                (false, true) => WindowsInstallScope::AllUsers,
                (true, false) => WindowsInstallScope::CurrentUser,
                (true, true) => {
                    if is_windows_under_user_profile(dir) {
                        WindowsInstallScope::CurrentUser
                    } else {
                        WindowsInstallScope::AllUsers
                    }
                }
                (false, false) => WindowsInstallScope::CurrentUser,
            }
        }
    } else {
        match (probe.hkcu.is_installed(), probe.hklm.is_installed()) {
            (false, true) => WindowsInstallScope::AllUsers,
            _ => WindowsInstallScope::CurrentUser,
        }
    };

    let target_dir = current_dir.clone().or_else(|| match scope {
        WindowsInstallScope::AllUsers => probe.hklm.install_dir.clone(),
        WindowsInstallScope::CurrentUser => probe.hkcu.install_dir.clone(),
    });

    let dual_install_detected = (probe.hkcu.is_installed() && probe.hklm.is_installed())
        || current_dir.as_deref().is_some_and(|cur| {
            probe
                .hkcu
                .install_dir
                .as_deref()
                .is_some_and(|reg| !windows_paths_eq(cur, reg))
                || probe
                    .hklm
                    .install_dir
                    .as_deref()
                    .is_some_and(|reg| !windows_paths_eq(cur, reg))
        });

    let verb = scope.shell_execute_verb();
    let args = build_windows_nsis_args(scope, target_dir.as_deref());

    WindowsNsisLaunchPlan {
        scope,
        target_dir,
        verb,
        args,
        dual_install_detected,
    }
}

pub fn resolve_windows_nsis_install_flag(
    current_exe: Option<&Path>,
    has_hkcu_install: bool,
    has_hklm_install: bool,
) -> &'static str {
    let probe = WindowsRegistryProbe {
        hkcu: WindowsInstallRecord {
            install_dir: None,
            has_uninstall_entry: has_hkcu_install,
        },
        hklm: WindowsInstallRecord {
            install_dir: None,
            has_uninstall_entry: has_hklm_install,
        },
    };
    plan_windows_nsis_update(current_exe, &probe)
        .scope
        .nsis_flag()
}

pub fn find_macos_app_bundle(exe_path: &Path) -> Option<PathBuf> {
    let raw = exe_path.to_string_lossy();
    if raw.contains("/AppTranslocation/")
        || raw.starts_with("/Volumes/")
        || raw.contains("/.Trash/")
    {
        return None;
    }

    // Walk outermost-to-innermost so a nested helper `.app` never shadows the main app bundle.
    let ancestors: Vec<&Path> = exe_path.ancestors().collect();
    for ancestor in ancestors.into_iter().rev() {
        let is_app = ancestor
            .extension()
            .and_then(|ext| ext.to_str())
            .map(|ext| ext.eq_ignore_ascii_case("app"))
            .unwrap_or(false);
        if is_app {
            return Some(ancestor.to_path_buf());
        }
    }
    None
}

/// Shell script executed detached after exiting Orion Studio on macOS to swap the `.app` bundle
/// in place without leaving visible duplicate backup bundles or racing `single-instance`.
pub fn build_macos_apply_update_script() -> &'static str {
    r#"#!/bin/sh
OLD_PID="$1"
MOUNTED_APP="$2"
TARGET_APP="$3"
MOUNT_DIR="$4"
DMG_PATH="$5"
SCRIPT_PATH="$6"
TARGET_PARENT="$(dirname "$TARGET_APP")"
BACKUP_APP="${TARGET_PARENT}/.orion-studio-update-backup-$$"

# Wait up to 15s for the old process to exit cleanly so the single-instance lock is released.
i=0
while kill -0 "$OLD_PID" 2>/dev/null && [ "$i" -lt 60 ]; do
  sleep 0.25
  i=$((i + 1))
done

# Ensure the old process cannot remain alive and intercept relaunch via single-instance IPC.
if kill -0 "$OLD_PID" 2>/dev/null; then
  kill -TERM "$OLD_PID" >/dev/null 2>&1 || true
  j=0
  while kill -0 "$OLD_PID" 2>/dev/null && [ "$j" -lt 20 ]; do
    sleep 0.25
    j=$((j + 1))
  done
fi

if kill -0 "$OLD_PID" 2>/dev/null; then
  kill -KILL "$OLD_PID" >/dev/null 2>&1 || true
  sleep 0.25
fi

rm -rf "$BACKUP_APP" >/dev/null 2>&1 || true

if [ -e "$TARGET_APP" ]; then
  mv "$TARGET_APP" "$BACKUP_APP" || {
    hdiutil detach "$MOUNT_DIR" -force >/dev/null 2>&1
    rmdir "$MOUNT_DIR" >/dev/null 2>&1
    rm -f "$SCRIPT_PATH" >/dev/null 2>&1 || true
    exit 1
  }
fi

if ditto "$MOUNTED_APP" "$TARGET_APP"; then
  rm -rf "$BACKUP_APP" >/dev/null 2>&1 || true
  xattr -cr "$TARGET_APP" >/dev/null 2>&1 || true
  /System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f "$TARGET_APP" >/dev/null 2>&1 || true
else
  rm -rf "$TARGET_APP" >/dev/null 2>&1 || true
  if [ -e "$BACKUP_APP" ]; then
    mv "$BACKUP_APP" "$TARGET_APP" >/dev/null 2>&1 || true
  fi
  hdiutil detach "$MOUNT_DIR" -force >/dev/null 2>&1
  rmdir "$MOUNT_DIR" >/dev/null 2>&1
  rm -f "$SCRIPT_PATH" >/dev/null 2>&1 || true
  exit 1
fi

hdiutil detach "$MOUNT_DIR" -force >/dev/null 2>&1 || true
rmdir "$MOUNT_DIR" >/dev/null 2>&1 || true
rm -f "$DMG_PATH" >/dev/null 2>&1 || true
rm -f "$SCRIPT_PATH" >/dev/null 2>&1 || true
open -n "$TARGET_APP" >/dev/null 2>&1 || open "$TARGET_APP" >/dev/null 2>&1 || true
"#
}

fn asset_matches_x64(lower_name: &str) -> bool {
    lower_name.contains("x64")
        || lower_name.contains("x86_64")
        || lower_name.contains("amd64")
        || lower_name.contains("win64")
}

fn asset_matches_arm64(lower_name: &str) -> bool {
    lower_name.contains("aarch64") || lower_name.contains("arm64")
}

fn asset_matches_windows_setup(lower_name: &str) -> bool {
    lower_name.contains("setup")
        || lower_name.contains("installer")
        || lower_name.contains("nsis")
}

fn select_preferred_asset_for_os_and_arch(
    assets: &[GithubReleaseAsset],
    release_url: &str,
    target_os: &str,
    target_arch: &str,
) -> SelectedReleaseAsset {
    let make_selected = |asset: &GithubReleaseAsset| SelectedReleaseAsset {
        download_url: asset.browser_download_url.trim().to_string(),
        asset_name: asset.name.trim().to_string(),
        asset_size: asset.size,
        asset_sha256: parse_sha256_digest(asset.digest.as_deref()),
        can_direct_install: true,
    };

    let arch_lower = target_arch.trim().to_ascii_lowercase();
    let is_arm64_host = arch_lower == "aarch64" || arch_lower == "arm64";
    let is_x64_host = arch_lower == "x86_64" || arch_lower == "x64" || arch_lower == "amd64";

    if target_os.eq_ignore_ascii_case("macos") {
        let valid_dmg_assets: Vec<&GithubReleaseAsset> = assets
            .iter()
            .filter(|asset| {
                let name = asset.name.trim().to_ascii_lowercase();
                let url = asset.browser_download_url.trim();
                name.ends_with(".dmg") && !url.is_empty()
            })
            .collect();

        if is_x64_host {
            if let Some(x64_dmg) = valid_dmg_assets.iter().find(|asset| {
                let lower = asset.name.to_ascii_lowercase();
                asset_matches_x64(&lower) || lower.contains("intel")
            }) {
                return make_selected(x64_dmg);
            }
            if let Some(universal_dmg) = valid_dmg_assets
                .iter()
                .find(|asset| asset.name.to_ascii_lowercase().contains("universal"))
            {
                return make_selected(universal_dmg);
            }
            if let Some(generic_dmg) = valid_dmg_assets.iter().find(|asset| {
                let lower = asset.name.to_ascii_lowercase();
                !asset_matches_arm64(&lower)
            }) {
                return make_selected(generic_dmg);
            }
            // Do not hand an Apple Silicon-only DMG to an Intel Mac for silent in-place overwrite.
        } else {
            if let Some(arm_dmg) = valid_dmg_assets
                .iter()
                .find(|asset| asset_matches_arm64(&asset.name.to_ascii_lowercase()))
            {
                return make_selected(arm_dmg);
            }

            if let Some(universal_dmg) = valid_dmg_assets
                .iter()
                .find(|asset| asset.name.to_ascii_lowercase().contains("universal"))
            {
                return make_selected(universal_dmg);
            }

            if let Some(first_dmg) = valid_dmg_assets.first() {
                return make_selected(first_dmg);
            }
        }
    } else if target_os.eq_ignore_ascii_case("windows") {
        let valid_exe_assets: Vec<&GithubReleaseAsset> = assets
            .iter()
            .filter(|asset| {
                let name = asset.name.trim().to_ascii_lowercase();
                let url = asset.browser_download_url.trim();
                name.ends_with(".exe") && !name.contains("uninstall") && !url.is_empty()
            })
            .collect();

        if is_arm64_host {
            if let Some(setup_arm64) = valid_exe_assets.iter().find(|asset| {
                let lower = asset.name.to_ascii_lowercase();
                asset_matches_windows_setup(&lower) && asset_matches_arm64(&lower)
            }) {
                return make_selected(setup_arm64);
            }
        }

        if let Some(setup_x64) = valid_exe_assets.iter().find(|asset| {
            let lower = asset.name.to_ascii_lowercase();
            asset_matches_windows_setup(&lower) && asset_matches_x64(&lower)
        }) {
            return make_selected(setup_x64);
        }

        if let Some(setup_non_arm64) = valid_exe_assets.iter().find(|asset| {
            let lower = asset.name.to_ascii_lowercase();
            asset_matches_windows_setup(&lower) && !asset_matches_arm64(&lower)
        }) {
            return make_selected(setup_non_arm64);
        }

        if let Some(setup_exe) = valid_exe_assets
            .iter()
            .find(|asset| asset_matches_windows_setup(&asset.name.to_ascii_lowercase()))
        {
            return make_selected(setup_exe);
        }

        if !is_arm64_host {
            if let Some(non_arm_exe) = valid_exe_assets
                .iter()
                .find(|asset| !asset_matches_arm64(&asset.name.to_ascii_lowercase()))
            {
                return make_selected(non_arm_exe);
            }
        }

        if let Some(first_exe) = valid_exe_assets.first() {
            return make_selected(first_exe);
        }
    }

    let fallback_url = if !release_url.trim().is_empty() {
        release_url.trim().to_string()
    } else {
        GITHUB_RELEASES_FALLBACK_URL.to_string()
    };

    SelectedReleaseAsset {
        download_url: fallback_url,
        asset_name: String::new(),
        asset_size: 0,
        asset_sha256: None,
        can_direct_install: false,
    }
}

#[cfg_attr(not(test), allow(dead_code))]
fn select_preferred_asset_for_os(
    assets: &[GithubReleaseAsset],
    release_url: &str,
    target_os: &str,
) -> SelectedReleaseAsset {
    let default_arch = if target_os.eq_ignore_ascii_case("macos") {
        "aarch64"
    } else {
        "x86_64"
    };
    select_preferred_asset_for_os_and_arch(assets, release_url, target_os, default_arch)
}

fn select_preferred_asset(assets: &[GithubReleaseAsset], release_url: &str) -> SelectedReleaseAsset {
    select_preferred_asset_for_os_and_arch(
        assets,
        release_url,
        std::env::consts::OS,
        std::env::consts::ARCH,
    )
}

fn build_update_info(current_version: &str, release: &GithubReleaseResponse) -> GithubUpdateInfo {
    let current = normalize_version_tag(current_version);
    let latest = normalize_version_tag(&release.tag_name);
    let has_update = !release.draft
        && !release.prerelease
        && !latest.is_empty()
        && is_newer_version(&current, &latest);

    let release_url = if release.html_url.trim().is_empty() {
        GITHUB_RELEASES_FALLBACK_URL.to_string()
    } else {
        release.html_url.trim().to_string()
    };

    let selected = select_preferred_asset(&release.assets, &release_url);

    let release_name = release
        .name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .unwrap_or_else(|| {
            if latest.is_empty() {
                "Orion Studio".to_string()
            } else {
                format!("Orion Studio v{latest}")
            }
        });

    let release_notes = release
        .body
        .as_deref()
        .map(str::trim)
        .unwrap_or_default()
        .to_string();

    let published_at = release
        .published_at
        .as_deref()
        .map(str::trim)
        .unwrap_or_default()
        .to_string();

    GithubUpdateInfo {
        has_update,
        current_version: current,
        latest_version: latest,
        release_name,
        release_notes,
        release_url,
        download_url: selected.download_url,
        published_at,
        asset_name: selected.asset_name,
        asset_size: selected.asset_size,
        asset_sha256: selected.asset_sha256,
        can_direct_install: selected.can_direct_install,
    }
}

fn cleanup_updates_dir(updates_dir: &Path, keep_filenames: &[&str]) {
    let Ok(entries) = fs::read_dir(updates_dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        if keep_filenames.iter().any(|keep| *keep == name_str) {
            continue;
        }
        if path.is_dir() {
            let _ = fs::remove_dir_all(&path);
        } else {
            let _ = fs::remove_file(&path);
        }
    }
}

fn cleanup_stale_updates_if_idle(app: &AppHandle) {
    let Some(state) = app.try_state::<AppState>() else {
        return;
    };
    let is_active = state
        .active_update_cancel
        .lock()
        .map(|guard| guard.is_some())
        .unwrap_or(true);
    if is_active {
        return;
    }
    let updates_dir = state.cache_dir.join("updates");
    if updates_dir.exists() {
        cleanup_updates_dir(&updates_dir, &[]);
    }
}

fn extract_tag_from_release_url(raw_url: &str) -> Option<String> {
    let parsed = reqwest::Url::parse(raw_url.trim()).ok()?;
    let path = parsed.path().trim_end_matches('/');
    let (_, tag) = path.rsplit_once("/releases/tag/")?;
    let trimmed = tag.trim();
    if trimmed.is_empty() || trimmed.contains('/') {
        None
    } else {
        Some(trimmed.to_string())
    }
}

fn parse_github_expanded_assets_html(tag: &str, html: &str) -> Vec<GithubReleaseAsset> {
    let needle = format!("/releases/download/{tag}/");
    let mut assets = Vec::new();

    for block in html.split("<li").skip(1) {
        let Some(href_pos) = block.find("href=\"") else {
            continue;
        };
        let after_href = &block[href_pos + 6..];
        let Some(href_end) = after_href.find('"') else {
            continue;
        };
        let href = &after_href[..href_end];
        let Some(rel_idx) = href.find(&needle) else {
            continue;
        };
        let raw_name = &href[rel_idx + needle.len()..];
        if raw_name.is_empty() || raw_name.contains('/') {
            continue;
        }
        let decoded_name = urlencoding::decode(raw_name)
            .map(|c| c.into_owned())
            .unwrap_or_else(|_| raw_name.to_string());

        let browser_download_url = if href.starts_with("https://") {
            href.to_string()
        } else if href.starts_with('/') {
            format!("https://github.com{href}")
        } else {
            format!("{GITHUB_REPO_BASE_URL}/releases/download/{tag}/{raw_name}")
        };

        let digest = block.find("sha256:").and_then(|pos| {
            let candidate = &block[pos..];
            let end = candidate
                .find(|c: char| !c.is_ascii_alphanumeric() && c != ':')
                .unwrap_or(candidate.len());
            parse_sha256_digest(Some(&candidate[..end])).map(|hex64| format!("sha256:{hex64}"))
        });

        assets.push(GithubReleaseAsset {
            name: decoded_name,
            browser_download_url,
            size: 0,
            digest,
        });
    }

    assets
}

async fn fetch_latest_release_via_api(
    route: &NetworkRoute,
    user_agent: &str,
) -> Result<GithubReleaseResponse, String> {
    let client = build_http_client_for_route(
        route,
        user_agent,
        REQUEST_CONNECT_TIMEOUT,
        Some(REQUEST_TIMEOUT),
        reqwest::redirect::Policy::limited(5),
    )?;

    let response = client
        .get(GITHUB_LATEST_RELEASE_URL)
        .header(reqwest::header::ACCEPT, "application/vnd.github+json")
        .send()
        .await
        .map_err(|e| {
            format!(
                "GitHub update check request failed ({}): {}",
                route.label(),
                collect_error_chain(&e)
            )
        })?;

    let status = response.status();
    if !status.is_success() {
        return Err(format!(
            "GitHub Releases API returned HTTP {} ({})",
            status.as_u16(),
            route.label()
        ));
    }

    response
        .json::<GithubReleaseResponse>()
        .await
        .map_err(|e| format!("Failed to parse GitHub release metadata: {e}"))
}

/// Rate-limit-free web fallback when `api.github.com` returns HTTP 403/429 or fails.
/// Resolves `/releases/latest` -> `/releases/tag/<tag>`, then fetches `/releases/expanded_assets/<tag>`.
async fn fetch_latest_release_via_web_fallback(
    route: &NetworkRoute,
    user_agent: &str,
) -> Result<GithubReleaseResponse, String> {
    let no_redirect_client = build_http_client_for_route(
        route,
        user_agent,
        REQUEST_CONNECT_TIMEOUT,
        Some(REQUEST_TIMEOUT),
        reqwest::redirect::Policy::none(),
    )?;

    let head_resp = no_redirect_client
        .get(GITHUB_LATEST_RELEASE_WEB_URL)
        .header(reqwest::header::ACCEPT, "text/html")
        .send()
        .await
        .map_err(|e| {
            format!(
                "GitHub web latest release request failed ({}): {}",
                route.label(),
                collect_error_chain(&e)
            )
        })?;

    let tag = head_resp
        .headers()
        .get(reqwest::header::LOCATION)
        .and_then(|v| v.to_str().ok())
        .and_then(extract_tag_from_release_url)
        .or_else(|| extract_tag_from_release_url(head_resp.url().as_str()))
        .ok_or_else(|| {
            format!(
                "GitHub web fallback could not resolve latest release tag (HTTP {})",
                head_resp.status().as_u16()
            )
        })?;

    let assets_url = format!("{GITHUB_REPO_BASE_URL}/releases/expanded_assets/{tag}");
    let follow_client = build_http_client_for_route(
        route,
        user_agent,
        REQUEST_CONNECT_TIMEOUT,
        Some(REQUEST_TIMEOUT),
        reqwest::redirect::Policy::limited(5),
    )?;
    let assets_resp = follow_client
        .get(&assets_url)
        .header(reqwest::header::ACCEPT, "text/html")
        .send()
        .await
        .map_err(|e| {
            format!(
                "GitHub expanded assets request failed ({}): {}",
                route.label(),
                collect_error_chain(&e)
            )
        })?;

    if !assets_resp.status().is_success() {
        return Err(format!(
            "GitHub expanded assets returned HTTP {}",
            assets_resp.status().as_u16()
        ));
    }

    let html = assets_resp
        .text()
        .await
        .map_err(|e| format!("Failed to read GitHub expanded assets HTML: {e}"))?;

    let assets = parse_github_expanded_assets_html(&tag, &html);
    let published_at = html.find("datetime=\"").and_then(|pos| {
        let rest = &html[pos + 10..];
        let end = rest.find('"')?;
        let val = rest[..end].trim();
        if val.is_empty() {
            None
        } else {
            Some(val.to_string())
        }
    });

    Ok(GithubReleaseResponse {
        tag_name: tag.clone(),
        name: Some(format!("Orion Studio {tag}")),
        body: None,
        html_url: format!("{GITHUB_REPO_BASE_URL}/releases/tag/{tag}"),
        published_at,
        draft: false,
        prerelease: false,
        assets,
    })
}

/// Check GitHub Releases for a newer version of Orion Studio (Open-Source Edition).
/// Caches successful checks in memory for 6 hours (or 2 minutes when an update lacks platform
/// assets yet) unless `force == Some(true)`.
#[tauri::command]
pub async fn app_check_github_update(
    app: AppHandle,
    force: Option<bool>,
) -> Result<GithubUpdateInfo, String> {
    Box::pin(app_check_github_update_inner(app, force)).await
}

async fn app_check_github_update_inner(
    app: AppHandle,
    force: Option<bool>,
) -> Result<GithubUpdateInfo, String> {
    let force_refresh = force.unwrap_or(false);
    let now = Instant::now();

    if !force_refresh {
        if let Some(cached) = read_cached_update(now, CACHE_TTL) {
            if !cached.has_update {
                cleanup_stale_updates_if_idle(&app);
            }
            return Ok(cached);
        }
    }

    let current_version = env!("CARGO_PKG_VERSION");
    let user_agent = format!("OrionStudio/{current_version}");
    let routes = resolve_network_routes(GITHUB_LATEST_RELEASE_URL).await;

    let mut last_error = String::new();
    let mut fetched_release: Option<GithubReleaseResponse> = None;

    for route in &routes {
        match fetch_latest_release_via_api(route, &user_agent).await {
            Ok(release) => {
                fetched_release = Some(release);
                break;
            }
            Err(err) => {
                last_error = err;
            }
        }
    }

    if fetched_release.is_none() {
        for route in &routes {
            match fetch_latest_release_via_web_fallback(route, &user_agent).await {
                Ok(release) => {
                    fetched_release = Some(release);
                    break;
                }
                Err(err) => {
                    if last_error.is_empty() {
                        last_error = err;
                    }
                }
            }
        }
    }

    let release = fetched_release.ok_or_else(|| {
        if last_error.is_empty() {
            "GitHub update check failed".to_string()
        } else {
            last_error
        }
    })?;

    let info = build_update_info(current_version, &release);
    write_cached_update(info.clone(), Instant::now());
    if !info.has_update {
        cleanup_stale_updates_if_idle(&app);
    }
    Ok(info)
}

struct UpdateSlotGuard {
    slot: Arc<Mutex<Option<Arc<AtomicBool>>>>,
}

impl Drop for UpdateSlotGuard {
    fn drop(&mut self) {
        if let Ok(mut guard) = self.slot.lock() {
            *guard = None;
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn emit_update_progress(
    app: &AppHandle,
    phase: &str,
    current_version: &str,
    target_version: &str,
    asset_name: &str,
    downloaded_bytes: u64,
    total_bytes: u64,
    percent: f64,
    speed_bytes_per_sec: u64,
    message: &str,
    local_path: Option<String>,
) {
    let payload = UpdateProgressEvent {
        phase: phase.to_string(),
        current_version: current_version.to_string(),
        target_version: target_version.to_string(),
        asset_name: asset_name.to_string(),
        downloaded_bytes,
        total_bytes,
        percent: percent.clamp(0.0, 100.0),
        speed_bytes_per_sec,
        message: message.to_string(),
        local_path,
    };
    let _ = app.emit(UPDATE_PROGRESS_EVENT, payload);
}

fn verify_installer_file(
    path: &Path,
    expected_size: u64,
    expected_sha256: Option<&str>,
    target_os: &str,
) -> Result<u64, String> {
    let meta = fs::metadata(path).map_err(|e| format!("无法读取安装包文件: {e}"))?;
    let file_size = meta.len();
    if file_size == 0 || file_size > MAX_INSTALLER_BYTES {
        return Err("安装包大小异常".to_string());
    }
    if expected_size > 0 && file_size != expected_size {
        return Err(format!(
            "安装包大小校验失败（期望 {expected_size} 字节，实际 {file_size} 字节）"
        ));
    }
    if target_os.eq_ignore_ascii_case("macos") && file_size < MIN_MACOS_DMG_BYTES {
        return Err("DMG 安装镜像体积过小，可能已损坏".to_string());
    }

    let mut file = fs::File::open(path).map_err(|e| format!("无法打开安装包进行校验: {e}"))?;
    let mut prefix = [0u8; 128];
    let prefix_len = file
        .read(&mut prefix)
        .map_err(|e| format!("读取安装包文件头失败: {e}"))?;
    verify_installer_header(&prefix[..prefix_len], target_os)?;

    if let Some(expected_hash) = expected_sha256 {
        let mut hasher = Sha256::new();
        hasher.update(&prefix[..prefix_len]);
        let mut buf = vec![0u8; 64 * 1024];
        loop {
            let n = file
                .read(&mut buf)
                .map_err(|e| format!("校验安装包 SHA-256 时读取失败: {e}"))?;
            if n == 0 {
                break;
            }
            hasher.update(&buf[..n]);
        }
        let actual_hash = hex::encode(hasher.finalize());
        if !actual_hash.eq_ignore_ascii_case(expected_hash) {
            return Err("安装包 SHA-256 校验不匹配，文件可能已损坏".to_string());
        }
    }

    Ok(file_size)
}

#[cfg(target_os = "windows")]
fn read_windows_install_record_for_view(
    root: &winreg::RegKey,
    view_flags: u32,
) -> WindowsInstallRecord {
    use winreg::enums::KEY_READ;

    let flags = KEY_READ | view_flags;
    // Read ONLY the unnamed default value "" (which holds $INSTDIR) so that
    // MUI_LANGDLL_DISPLAY's "Installer Language" value under HKCU is never mistaken
    // for a per-user installation.
    let default_dir = root
        .open_subkey_with_flags(r"Software\orionstudio\Orion Studio", flags)
        .ok()
        .and_then(|key| key.get_value::<String, _>("").ok());

    let uninstall_key = root
        .open_subkey_with_flags(
            r"Software\Microsoft\Windows\CurrentVersion\Uninstall\Orion Studio",
            flags,
        )
        .ok();
    let install_location = uninstall_key
        .as_ref()
        .and_then(|key| key.get_value::<String, _>("InstallLocation").ok());
    let uninstall_string = uninstall_key
        .as_ref()
        .and_then(|key| key.get_value::<String, _>("UninstallString").ok());
    let display_version = uninstall_key
        .as_ref()
        .and_then(|key| key.get_value::<String, _>("DisplayVersion").ok());

    WindowsInstallRecord::from_registry_values(
        default_dir.as_deref(),
        install_location.as_deref(),
        uninstall_string.as_deref(),
        display_version.as_deref(),
    )
}

#[cfg(target_os = "windows")]
fn read_windows_install_record(root: &winreg::RegKey) -> WindowsInstallRecord {
    use winreg::enums::{KEY_WOW64_32KEY, KEY_WOW64_64KEY};

    let rec64 = read_windows_install_record_for_view(root, KEY_WOW64_64KEY);
    let rec32 = read_windows_install_record_for_view(root, KEY_WOW64_32KEY);
    WindowsInstallRecord {
        install_dir: rec64.install_dir.or(rec32.install_dir),
        has_uninstall_entry: rec64.has_uninstall_entry || rec32.has_uninstall_entry,
    }
}

#[cfg(target_os = "windows")]
fn detect_windows_nsis_launch_plan() -> WindowsNsisLaunchPlan {
    use winreg::enums::{HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE};
    use winreg::RegKey;

    let current_exe = std::env::current_exe().ok();
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let hklm = RegKey::predef(HKEY_LOCAL_MACHINE);

    let probe = WindowsRegistryProbe {
        hkcu: read_windows_install_record(&hkcu),
        hklm: read_windows_install_record(&hklm),
    };

    plan_windows_nsis_update(current_exe.as_deref(), &probe)
}

#[cfg(target_os = "windows")]
fn launch_windows_nsis_installer(
    installer_path: &Path,
    plan: &WindowsNsisLaunchPlan,
) -> Result<(), String> {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;

    #[link(name = "shell32")]
    extern "system" {
        fn ShellExecuteW(
            hwnd: *mut std::ffi::c_void,
            lp_operation: *const u16,
            lp_file: *const u16,
            lp_parameters: *const u16,
            lp_directory: *const u16,
            n_show_cmd: i32,
        ) -> isize;
    }

    fn to_wide_null(raw: &OsStr) -> Vec<u16> {
        raw.encode_wide().chain(std::iter::once(0)).collect()
    }

    let raw_path = installer_path.to_string_lossy();
    let clean_path = raw_path.strip_prefix(r"\\?\").unwrap_or(&raw_path);

    let op_wide = to_wide_null(OsStr::new(plan.verb));
    let file_wide = to_wide_null(OsStr::new(clean_path));
    let args_wide = to_wide_null(OsStr::new(&plan.args));
    let dir_wide = installer_path
        .parent()
        .map(|p| {
            let s = p.to_string_lossy();
            let clean_dir = s.strip_prefix(r"\\?\").unwrap_or(&s);
            to_wide_null(OsStr::new(clean_dir))
        });

    let dir_ptr = dir_wide
        .as_ref()
        .map_or(std::ptr::null(), |buf| buf.as_ptr());

    // ShellExecuteW handles UAC elevation ("runas" for AllUsers, "open" for CurrentUser),
    // unlike CreateProcessW which fails with ERROR_ELEVATION_REQUIRED (740).
    let code = unsafe {
        ShellExecuteW(
            std::ptr::null_mut(),
            op_wide.as_ptr(),
            file_wide.as_ptr(),
            args_wide.as_ptr(),
            dir_ptr,
            1, // SW_SHOWNORMAL
        )
    };

    if code <= 32 {
        if code == 5 {
            return Err("系统授权已取消，未执行安装，点击重试可直接安装已下载的安装包".to_string());
        }
        return Err(format!("启动安装程序失败（ShellExecute 错误码 {code}）"));
    }

    Ok(())
}

#[cfg(target_os = "macos")]
fn is_directory_writable(dir: &Path) -> bool {
    let probe = dir.join(format!(".orion-update-probe-{}", std::process::id()));
    match fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&probe)
    {
        Ok(_) => {
            let _ = fs::remove_file(&probe);
            true
        }
        Err(_) => false,
    }
}

#[cfg(target_os = "macos")]
enum MacosInstallOutcome {
    Restarting,
    ManualRequired(String),
}

#[cfg(target_os = "macos")]
fn install_macos_dmg_and_prepare_restart(
    dmg_path: &Path,
    updates_dir: &Path,
) -> Result<MacosInstallOutcome, String> {
    use std::os::unix::fs::PermissionsExt;
    use std::process::{Command, Stdio};

    let current_exe = std::env::current_exe().ok();
    let target_app = current_exe.as_deref().and_then(find_macos_app_bundle);
    let can_replace_in_place = target_app
        .as_ref()
        .map(|app_dir| {
            app_dir
                .parent()
                .map(is_directory_writable)
                .unwrap_or(false)
                && is_directory_writable(app_dir)
        })
        .unwrap_or(false);

    if !can_replace_in_place {
        let _ = Command::new("open")
            .arg(dmg_path)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn();
        return Ok(MacosInstallOutcome::ManualRequired(
            "当前应用目录无写入权限或处于只读位置，已为你打开 DMG 镜像，请将 Orion Studio.app 拖入「应用程序」完成更新。".to_string(),
        ));
    }

    let target_app = target_app.expect("checked above");
    let pid = std::process::id();
    let mount_dir = updates_dir.join(format!("mnt-{pid}"));
    let _ = fs::remove_dir_all(&mount_dir);
    fs::create_dir_all(&mount_dir).map_err(|e| format!("创建临时挂载目录失败: {e}"))?;

    let attach_out = Command::new("hdiutil")
        .arg("attach")
        .arg(dmg_path)
        .arg("-nobrowse")
        .arg("-readonly")
        .arg("-mountpoint")
        .arg(&mount_dir)
        .output()
        .map_err(|e| format!("挂载 DMG 镜像失败: {e}"))?;

    if !attach_out.status.success() {
        let _ = fs::remove_dir_all(&mount_dir);
        let stderr = String::from_utf8_lossy(&attach_out.stderr);
        return Err(format!("挂载 DMG 镜像失败: {}", stderr.trim()));
    }

    let preferred_app = mount_dir.join("Orion Studio.app");
    let mounted_app = if preferred_app.is_dir() {
        Some(preferred_app)
    } else {
        fs::read_dir(&mount_dir).ok().and_then(|entries| {
            entries.flatten().map(|e| e.path()).find(|p| {
                p.is_dir()
                    && p.extension()
                        .and_then(|ext| ext.to_str())
                        .map(|ext| ext.eq_ignore_ascii_case("app"))
                        .unwrap_or(false)
            })
        })
    };

    let Some(mounted_app) = mounted_app else {
        let _ = Command::new("hdiutil")
            .arg("detach")
            .arg(&mount_dir)
            .arg("-force")
            .output();
        let _ = fs::remove_dir_all(&mount_dir);
        return Err("DMG 镜像中未找到 Orion Studio.app".to_string());
    };

    let script_path = updates_dir.join("apply-update.sh");
    let script_body = build_macos_apply_update_script();

    if let Err(e) = fs::write(&script_path, script_body) {
        let _ = Command::new("hdiutil")
            .arg("detach")
            .arg(&mount_dir)
            .arg("-force")
            .output();
        let _ = fs::remove_dir_all(&mount_dir);
        return Err(format!("写入更新脚本失败: {e}"));
    }

    if let Ok(meta) = fs::metadata(&script_path) {
        let mut perms = meta.permissions();
        perms.set_mode(0o755);
        let _ = fs::set_permissions(&script_path, perms);
    }

    Command::new("/bin/sh")
        .arg(&script_path)
        .arg(pid.to_string())
        .arg(&mounted_app)
        .arg(&target_app)
        .arg(&mount_dir)
        .arg(dmg_path)
        .arg(&script_path)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("启动更新替换脚本失败: {e}"))?;

    Ok(MacosInstallOutcome::Restarting)
}

fn checkpoint_sqlite_best_effort(app: &AppHandle) {
    if let Some(state) = app.try_state::<AppState>() {
        if let Ok(conn) = state.db.try_lock() {
            let _ = conn.execute_batch("PRAGMA wal_checkpoint(PASSIVE);");
        }
    }
}

/// Immediately exit the current process for an in-progress self-update without blocking
/// on multi-second background auto-sync flushes, so file handles and the single-instance
/// mutex are released before the installer overwrites and relaunches the new version.
#[cfg(any(target_os = "windows", target_os = "macos"))]
fn exit_app_for_update(app: &AppHandle) {
    if let Some(state) = app.try_state::<AppState>() {
        state.allow_exit.store(true, AtomicOrdering::SeqCst);
        state.exiting.store(true, AtomicOrdering::SeqCst);
        state.auto_sync.notify_config_changed();
    }
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.hide();
    }
    checkpoint_sqlite_best_effort(app);
    crate::tray::cleanup_tray(app);
    app.exit(0);
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
struct PartialDownloadMeta {
    target_version: String,
    download_url: String,
    asset_name: String,
    expected_size: u64,
    expected_sha256: Option<String>,
}

async fn wait_for_cancel(cancel_flag: &AtomicBool, notify: &tokio::sync::Notify) {
    loop {
        let notified = notify.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();
        if cancel_flag.load(AtomicOrdering::SeqCst) {
            return;
        }
        notified.await;
    }
}

fn cleanup_partial_files(part_path: &Path, meta_path: &Path) {
    let _ = fs::remove_file(part_path);
    let _ = fs::remove_file(meta_path);
}

fn save_partial_meta(meta_path: &Path, meta: &PartialDownloadMeta) {
    if let Ok(json) = serde_json::to_vec(meta) {
        let _ = fs::write(meta_path, json);
    }
}

fn load_resumable_part_offset(
    part_path: &Path,
    meta_path: &Path,
    expected_meta: &PartialDownloadMeta,
    target_os: &str,
) -> u64 {
    if !part_path.is_file() || !meta_path.is_file() {
        cleanup_partial_files(part_path, meta_path);
        return 0;
    }
    let stored_meta = fs::read(meta_path)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<PartialDownloadMeta>(&bytes).ok());
    if stored_meta.as_ref() != Some(expected_meta) {
        cleanup_partial_files(part_path, meta_path);
        return 0;
    }
    let Ok(file_meta) = fs::metadata(part_path) else {
        cleanup_partial_files(part_path, meta_path);
        return 0;
    };
    let len = file_meta.len();
    if len == 0 || len > MAX_INSTALLER_BYTES {
        cleanup_partial_files(part_path, meta_path);
        return 0;
    }
    if expected_meta.expected_size > 0 && len > expected_meta.expected_size {
        cleanup_partial_files(part_path, meta_path);
        return 0;
    }
    let Ok(mut f) = fs::File::open(part_path) else {
        cleanup_partial_files(part_path, meta_path);
        return 0;
    };
    let mut prefix = [0u8; 128];
    let Ok(n) = f.read(&mut prefix) else {
        cleanup_partial_files(part_path, meta_path);
        return 0;
    };
    if n >= 2 && verify_installer_header(&prefix[..n], target_os).is_err() {
        cleanup_partial_files(part_path, meta_path);
        return 0;
    }
    len
}

async fn rename_part_to_final_with_retry(part_path: &Path, final_path: &Path) -> Result<(), String> {
    let mut last_err = String::new();
    for attempt in 0..6 {
        #[cfg(target_os = "windows")]
        if final_path.exists() {
            let _ = fs::remove_file(final_path);
        }
        match fs::rename(part_path, final_path) {
            Ok(()) => return Ok(()),
            Err(e) => {
                last_err = e.to_string();
                if attempt < 5 {
                    tokio::time::sleep(Duration::from_millis(150)).await;
                }
            }
        }
    }
    Err(last_err)
}

fn format_mb_short(bytes: u64) -> String {
    let mb = bytes as f64 / (1024.0 * 1024.0);
    if mb >= 0.1 {
        format!("{mb:.1} MB")
    } else {
        format!("{:.0} KB", bytes as f64 / 1024.0)
    }
}

fn is_retryable_http_status(status: reqwest::StatusCode) -> bool {
    matches!(status.as_u16(), 408 | 425 | 429 | 500 | 502 | 503 | 504)
}

fn is_proxy_transport_failure(err: &reqwest::Error, route: &NetworkRoute) -> bool {
    if !matches!(route, NetworkRoute::Proxy(_)) {
        return false;
    }
    let chain = collect_error_chain(err).to_ascii_lowercase();
    err.is_connect()
        || chain.contains("proxy")
        || chain.contains("tunnel")
        || chain.contains("connection refused")
        || chain.contains("actively refused")
        || chain.contains("407")
}

async fn run_update_pipeline(
    app: AppHandle,
    cache_dir: PathBuf,
    cancel_slot: Arc<Mutex<Option<Arc<AtomicBool>>>>,
    cancel_flag: Arc<AtomicBool>,
    input: StartUpdateInput,
) {
    let _slot_guard = UpdateSlotGuard { slot: cancel_slot };
    let cancel_notify = update_cancel_notify().clone();
    let current_version = normalize_version_tag(env!("CARGO_PKG_VERSION"));
    let target_version = normalize_version_tag(&input.target_version);
    let safe_filename = sanitize_asset_filename(&input.asset_name, std::env::consts::OS);
    let expected_sha256 = parse_sha256_digest(input.expected_sha256.as_deref());

    let updates_dir = cache_dir.join("updates");
    if let Err(e) = fs::create_dir_all(&updates_dir) {
        emit_update_progress(
            &app,
            "error",
            &current_version,
            &target_version,
            &safe_filename,
            0,
            input.expected_size,
            0.0,
            0,
            &format!("创建更新缓存目录失败: {e}"),
            None,
        );
        return;
    }

    let part_filename = format!("{safe_filename}.part");
    let part_meta_filename = format!("{safe_filename}.part.json");
    let final_path = updates_dir.join(&safe_filename);
    let part_path = updates_dir.join(&part_filename);
    let part_meta_path = updates_dir.join(&part_meta_filename);
    cleanup_updates_dir(
        &updates_dir,
        &[&safe_filename, &part_filename, &part_meta_filename],
    );

    // Reuse an already-downloaded verified installer if present (e.g. after UAC cancel + retry).
    let mut need_download = true;
    if final_path.is_file() {
        match verify_installer_file(
            &final_path,
            input.expected_size,
            expected_sha256.as_deref(),
            std::env::consts::OS,
        ) {
            Ok(verified_size) => {
                need_download = false;
                cleanup_partial_files(&part_path, &part_meta_path);
                emit_update_progress(
                    &app,
                    "downloading",
                    &current_version,
                    &target_version,
                    &safe_filename,
                    verified_size,
                    verified_size,
                    90.0,
                    0,
                    "已找到已验证的更新安装包",
                    None,
                );
                emit_update_progress(
                    &app,
                    "verifying",
                    &current_version,
                    &target_version,
                    &safe_filename,
                    verified_size,
                    verified_size,
                    92.0,
                    0,
                    "安装包完整性校验通过",
                    None,
                );
            }
            Err(_) => {
                let _ = fs::remove_file(&final_path);
            }
        }
    }

    if need_download {
        let download_url = input.download_url.trim().to_string();
        let part_meta = PartialDownloadMeta {
            target_version: target_version.clone(),
            download_url: download_url.clone(),
            asset_name: safe_filename.clone(),
            expected_size: input.expected_size,
            expected_sha256: expected_sha256.clone(),
        };

        let mut downloaded_bytes = load_resumable_part_offset(
            &part_path,
            &part_meta_path,
            &part_meta,
            std::env::consts::OS,
        );
        let mut total_bytes: u64 = input.expected_size;
        let mut server_total_bytes: Option<u64> = None;
        let mut smoothed_speed: f64 = 0.0;
        let mut download_completed =
            input.expected_size > 0 && downloaded_bytes == input.expected_size;

        let initial_pct = if total_bytes > 0 && downloaded_bytes > 0 {
            ((downloaded_bytes as f64 / total_bytes as f64) * 90.0).min(90.0)
        } else {
            0.0
        };
        let initial_msg = if download_completed {
            "已找到完整下载缓存，准备校验安装包…".to_string()
        } else if downloaded_bytes > 0 {
            format!(
                "已找到断点缓存（{}），正在恢复下载…",
                format_mb_short(downloaded_bytes)
            )
        } else {
            "正在连接 GitHub Release 下载源…".to_string()
        };
        emit_update_progress(
            &app,
            "downloading",
            &current_version,
            &target_version,
            &safe_filename,
            downloaded_bytes,
            total_bytes,
            initial_pct,
            0,
            &initial_msg,
            None,
        );

        let user_agent = format!("OrionStudio/{current_version}");
        let routes = resolve_network_routes(&download_url).await;
        let mut last_error = String::new();

        'routes: for (route_idx, route) in routes.iter().enumerate() {
            if download_completed {
                break;
            }
            if cancel_flag.load(AtomicOrdering::SeqCst) {
                cleanup_partial_files(&part_path, &part_meta_path);
                emit_update_progress(
                    &app,
                    "cancelled",
                    &current_version,
                    &target_version,
                    &safe_filename,
                    downloaded_bytes,
                    total_bytes,
                    0.0,
                    0,
                    "已取消更新下载",
                    None,
                );
                return;
            }

            let redirect_policy = reqwest::redirect::Policy::custom(|attempt| {
                if attempt.previous().len() >= 10 {
                    attempt.error("Too many redirects while downloading update")
                } else if !is_trusted_redirect_url(attempt.url().as_str()) {
                    let host = attempt.url().host_str().unwrap_or("unknown").to_string();
                    attempt.error(format!(
                        "Blocked untrusted redirect host '{host}' during update download"
                    ))
                } else {
                    attempt.follow()
                }
            });

            let client = match build_http_client_for_route(
                route,
                &user_agent,
                DOWNLOAD_CONNECT_TIMEOUT,
                None,
                redirect_policy,
            ) {
                Ok(c) => c,
                Err(e) => {
                    last_error = e;
                    continue 'routes;
                }
            };

            let route_display = match route {
                NetworkRoute::Proxy(p) => {
                    if p.source == "env-proxy" {
                        "代理"
                    } else {
                        "系统代理"
                    }
                }
                NetworkRoute::Direct => "直连",
            };

            for attempt in 1..=MAX_DOWNLOAD_ATTEMPTS_PER_ROUTE {
                if cancel_flag.load(AtomicOrdering::SeqCst) {
                    cleanup_partial_files(&part_path, &part_meta_path);
                    emit_update_progress(
                        &app,
                        "cancelled",
                        &current_version,
                        &target_version,
                        &safe_filename,
                        downloaded_bytes,
                        total_bytes,
                        0.0,
                        0,
                        "已取消更新下载",
                        None,
                    );
                    return;
                }

                let connect_msg = if downloaded_bytes > 0 {
                    if attempt > 1 {
                        format!(
                            "正在通过{route_display}断点续传重试（{attempt}/{MAX_DOWNLOAD_ATTEMPTS_PER_ROUTE}，已下载 {}）…",
                            format_mb_short(downloaded_bytes)
                        )
                    } else {
                        format!(
                            "正在通过{route_display}断点续传（已下载 {}）…",
                            format_mb_short(downloaded_bytes)
                        )
                    }
                } else if route_idx > 0 && attempt == 1 {
                    format!("代理不可用，正在切换{route_display}模式连接 GitHub Release…")
                } else if attempt > 1 {
                    format!(
                        "正在通过{route_display}重新连接下载源（{attempt}/{MAX_DOWNLOAD_ATTEMPTS_PER_ROUTE}）…"
                    )
                } else {
                    format!("正在通过{route_display}连接 GitHub Release 下载源…")
                };

                let connect_pct = if total_bytes > 0 && downloaded_bytes > 0 {
                    ((downloaded_bytes as f64 / total_bytes as f64) * 90.0).min(90.0)
                } else {
                    0.0
                };
                emit_update_progress(
                    &app,
                    "downloading",
                    &current_version,
                    &target_version,
                    &safe_filename,
                    downloaded_bytes,
                    total_bytes,
                    connect_pct,
                    0,
                    &connect_msg,
                    None,
                );

                let mut req = client
                    .get(&download_url)
                    .header(reqwest::header::ACCEPT, "application/octet-stream, */*;q=0.8");
                let requested_resume_offset = downloaded_bytes;
                if requested_resume_offset > 0 {
                    req = req.header(
                        reqwest::header::RANGE,
                        format!("bytes={requested_resume_offset}-"),
                    );
                }

                let send_outcome = tokio::select! {
                    _ = wait_for_cancel(&cancel_flag, &cancel_notify) => None,
                    res = tokio::time::timeout(DOWNLOAD_RESPONSE_TIMEOUT, req.send()) => Some(res),
                };

                let Some(send_timed) = send_outcome else {
                    cleanup_partial_files(&part_path, &part_meta_path);
                    emit_update_progress(
                        &app,
                        "cancelled",
                        &current_version,
                        &target_version,
                        &safe_filename,
                        downloaded_bytes,
                        total_bytes,
                        0.0,
                        0,
                        "已取消更新下载",
                        None,
                    );
                    return;
                };

                let mut response = match send_timed {
                    Ok(Ok(resp)) => resp,
                    Ok(Err(e)) => {
                        let proxy_fail = is_proxy_transport_failure(&e, route);
                        last_error =
                            format_reqwest_download_error(&e, route, downloaded_bytes > 0);
                        if proxy_fail && route_idx + 1 < routes.len() {
                            continue 'routes;
                        }
                        if attempt < MAX_DOWNLOAD_ATTEMPTS_PER_ROUTE {
                            let delay = Duration::from_secs(1u64 << (attempt - 1));
                            let cancelled = tokio::select! {
                                _ = wait_for_cancel(&cancel_flag, &cancel_notify) => true,
                                _ = tokio::time::sleep(delay) => false,
                            };
                            if cancelled {
                                cleanup_partial_files(&part_path, &part_meta_path);
                                emit_update_progress(
                                    &app,
                                    "cancelled",
                                    &current_version,
                                    &target_version,
                                    &safe_filename,
                                    downloaded_bytes,
                                    total_bytes,
                                    0.0,
                                    0,
                                    "已取消更新下载",
                                    None,
                                );
                                return;
                            }
                            continue;
                        }
                        continue 'routes;
                    }
                    Err(_) => {
                        last_error = if downloaded_bytes > 0 {
                            format!(
                                "连接下载源响应超时（{route_display}，已保留断点进度，点击重试可继续下载）"
                            )
                        } else {
                            format!("连接 GitHub Release 下载源超时（{route_display}）")
                        };
                        if matches!(route, NetworkRoute::Proxy(_)) && route_idx + 1 < routes.len() {
                            continue 'routes;
                        }
                        if attempt < MAX_DOWNLOAD_ATTEMPTS_PER_ROUTE {
                            let delay = Duration::from_secs(1u64 << (attempt - 1));
                            let cancelled = tokio::select! {
                                _ = wait_for_cancel(&cancel_flag, &cancel_notify) => true,
                                _ = tokio::time::sleep(delay) => false,
                            };
                            if cancelled {
                                cleanup_partial_files(&part_path, &part_meta_path);
                                emit_update_progress(
                                    &app,
                                    "cancelled",
                                    &current_version,
                                    &target_version,
                                    &safe_filename,
                                    downloaded_bytes,
                                    total_bytes,
                                    0.0,
                                    0,
                                    "已取消更新下载",
                                    None,
                                );
                                return;
                            }
                            continue;
                        }
                        continue 'routes;
                    }
                };

                let status = response.status();
                if status == reqwest::StatusCode::RANGE_NOT_SATISFIABLE {
                    let unsatisfied_total = response
                        .headers()
                        .get(reqwest::header::CONTENT_RANGE)
                        .and_then(|v| v.to_str().ok())
                        .and_then(parse_content_range_unsatisfied_total);
                    let already_complete = (input.expected_size > 0
                        && downloaded_bytes == input.expected_size)
                        || unsatisfied_total.is_some_and(|t| t == downloaded_bytes);
                    if already_complete {
                        if let Some(t) = unsatisfied_total {
                            server_total_bytes = Some(t);
                            total_bytes = t;
                        }
                        download_completed = true;
                        break 'routes;
                    }
                    last_error = format!(
                        "断点续传偏移无效（HTTP 416，已重置下载缓存；{route_display}）"
                    );
                    cleanup_partial_files(&part_path, &part_meta_path);
                    downloaded_bytes = 0;
                    server_total_bytes = None;
                    continue;
                }

                if status == reqwest::StatusCode::PROXY_AUTHENTICATION_REQUIRED {
                    last_error = format!("系统代理需要身份验证（HTTP 407）");
                    if route_idx + 1 < routes.len() {
                        continue 'routes;
                    }
                    break 'routes;
                }

                if !status.is_success() {
                    last_error = format!("下载服务器返回 HTTP {}（{route_display}）", status.as_u16());
                    if is_retryable_http_status(status) && attempt < MAX_DOWNLOAD_ATTEMPTS_PER_ROUTE
                    {
                        let delay = Duration::from_secs(1u64 << (attempt - 1));
                        let cancelled = tokio::select! {
                            _ = wait_for_cancel(&cancel_flag, &cancel_notify) => true,
                            _ = tokio::time::sleep(delay) => false,
                        };
                        if cancelled {
                            cleanup_partial_files(&part_path, &part_meta_path);
                            emit_update_progress(
                                &app,
                                "cancelled",
                                &current_version,
                                &target_version,
                                &safe_filename,
                                downloaded_bytes,
                                total_bytes,
                                0.0,
                                0,
                                "已取消更新下载",
                                None,
                            );
                            return;
                        }
                        continue;
                    }
                    if matches!(route, NetworkRoute::Proxy(_)) && route_idx + 1 < routes.len() {
                        continue 'routes;
                    }
                    if !is_retryable_http_status(status) {
                        break 'routes;
                    }
                    continue 'routes;
                }

                if let Some(content_type) = response
                    .headers()
                    .get(reqwest::header::CONTENT_TYPE)
                    .and_then(|v| v.to_str().ok())
                {
                    if is_rejected_installer_content_type(content_type) {
                        last_error = format!(
                            "下载链接返回了非安装包内容（Content-Type: {content_type}）"
                        );
                        if matches!(route, NetworkRoute::Proxy(_)) && route_idx + 1 < routes.len() {
                            continue 'routes;
                        }
                        break 'routes;
                    }
                }

                let response_content_len = response.content_length();
                let resuming_from_offset = if status == reqwest::StatusCode::PARTIAL_CONTENT {
                    let parsed_range = response
                        .headers()
                        .get(reqwest::header::CONTENT_RANGE)
                        .and_then(|v| v.to_str().ok())
                        .and_then(parse_content_range_header);
                    match parsed_range {
                        Some((start, _end, maybe_total))
                            if requested_resume_offset > 0 && start == requested_resume_offset =>
                        {
                            if let Some(rt) = maybe_total {
                                server_total_bytes = Some(rt);
                                total_bytes = rt;
                            } else if let Some(cl) = response_content_len {
                                let inferred = requested_resume_offset.saturating_add(cl);
                                server_total_bytes = Some(inferred);
                                total_bytes = inferred;
                            }
                            true
                        }
                        _ => {
                            // Server sent unexpected Content-Range; reset cleanly and retry from 0.
                            last_error = format!(
                                "服务器返回的断点续传范围异常（Content-Range 校验失败，已重置缓存；{route_display}）"
                            );
                            cleanup_partial_files(&part_path, &part_meta_path);
                            downloaded_bytes = 0;
                            server_total_bytes = None;
                            continue;
                        }
                    }
                } else {
                    // HTTP 200 OK: full stream from byte 0.
                    downloaded_bytes = 0;
                    if let Some(cl) = response_content_len {
                        server_total_bytes = Some(cl);
                        total_bytes = cl;
                    }
                    false
                };

                if total_bytes > MAX_INSTALLER_BYTES {
                    cleanup_partial_files(&part_path, &part_meta_path);
                    emit_update_progress(
                        &app,
                        "error",
                        &current_version,
                        &target_version,
                        &safe_filename,
                        0,
                        total_bytes,
                        0.0,
                        0,
                        "安装包体积超出安全限制（512 MB）",
                        None,
                    );
                    return;
                }

                let file_res = if resuming_from_offset {
                    fs::OpenOptions::new()
                        .write(true)
                        .open(&part_path)
                        .and_then(|mut f| {
                            f.set_len(downloaded_bytes)?;
                            f.seek(SeekFrom::Start(downloaded_bytes))?;
                            Ok(f)
                        })
                } else {
                    fs::File::create(&part_path)
                };

                let file = match file_res {
                    Ok(f) => f,
                    Err(e) => {
                        emit_update_progress(
                            &app,
                            "error",
                            &current_version,
                            &target_version,
                            &safe_filename,
                            downloaded_bytes,
                            total_bytes,
                            0.0,
                            0,
                            &format!("打开临时下载文件失败: {e}"),
                            None,
                        );
                        return;
                    }
                };
                save_partial_meta(&part_meta_path, &part_meta);

                let mut writer = BufWriter::with_capacity(64 * 1024, file);
                let mut header_prefix = Vec::with_capacity(128);
                let check_header_on_stream = !resuming_from_offset;
                let mut header_checked = !check_header_on_stream;

                let attempt_started_at = Instant::now();
                let attempt_start_bytes = downloaded_bytes;
                let mut last_emit_at = Instant::now();
                let mut last_emit_bytes = downloaded_bytes;
                let mut stream_err: Option<String> = None;

                loop {
                    if cancel_flag.load(AtomicOrdering::SeqCst) {
                        drop(writer);
                        cleanup_partial_files(&part_path, &part_meta_path);
                        emit_update_progress(
                            &app,
                            "cancelled",
                            &current_version,
                            &target_version,
                            &safe_filename,
                            downloaded_bytes,
                            total_bytes,
                            0.0,
                            0,
                            "已取消更新下载",
                            None,
                        );
                        return;
                    }

                    let chunk_outcome = tokio::select! {
                        _ = wait_for_cancel(&cancel_flag, &cancel_notify) => None,
                        res = tokio::time::timeout(DOWNLOAD_CHUNK_TIMEOUT, response.chunk()) => Some(res),
                    };

                    let Some(chunk_timed) = chunk_outcome else {
                        drop(writer);
                        cleanup_partial_files(&part_path, &part_meta_path);
                        emit_update_progress(
                            &app,
                            "cancelled",
                            &current_version,
                            &target_version,
                            &safe_filename,
                            downloaded_bytes,
                            total_bytes,
                            0.0,
                            0,
                            "已取消更新下载",
                            None,
                        );
                        return;
                    };

                    let chunk = match chunk_timed {
                        Ok(Ok(Some(bytes))) => bytes,
                        Ok(Ok(None)) => break,
                        Ok(Err(e)) => {
                            stream_err = Some(format_reqwest_download_error(
                                &e,
                                route,
                                downloaded_bytes > 0,
                            ));
                            break;
                        }
                        Err(_) => {
                            stream_err = Some(if downloaded_bytes > 0 {
                                format!(
                                    "下载流读取超时（{route_display}，已保留 {} 断点进度）",
                                    format_mb_short(downloaded_bytes)
                                )
                            } else {
                                format!("下载流读取超时（{route_display}）")
                            });
                            break;
                        }
                    };

                    if downloaded_bytes.saturating_add(chunk.len() as u64) > MAX_INSTALLER_BYTES {
                        drop(writer);
                        cleanup_partial_files(&part_path, &part_meta_path);
                        emit_update_progress(
                            &app,
                            "error",
                            &current_version,
                            &target_version,
                            &safe_filename,
                            downloaded_bytes,
                            total_bytes,
                            0.0,
                            0,
                            "安装包体积超出安全限制（512 MB）",
                            None,
                        );
                        return;
                    }

                    if check_header_on_stream && header_prefix.len() < 128 {
                        let take = (128 - header_prefix.len()).min(chunk.len());
                        header_prefix.extend_from_slice(&chunk[..take]);
                        if !header_checked && header_prefix.len() >= 16 {
                            if let Err(header_err) =
                                verify_installer_header(&header_prefix, std::env::consts::OS)
                            {
                                drop(writer);
                                cleanup_partial_files(&part_path, &part_meta_path);
                                downloaded_bytes = 0;
                                last_error = header_err;
                                if matches!(route, NetworkRoute::Proxy(_))
                                    && route_idx + 1 < routes.len()
                                {
                                    continue 'routes;
                                }
                                break 'routes;
                            }
                            header_checked = true;
                        }
                    }

                    if let Err(e) = writer.write_all(&chunk) {
                        drop(writer);
                        cleanup_partial_files(&part_path, &part_meta_path);
                        emit_update_progress(
                            &app,
                            "error",
                            &current_version,
                            &target_version,
                            &safe_filename,
                            downloaded_bytes,
                            total_bytes,
                            0.0,
                            0,
                            &format!("写入安装包文件失败: {e}"),
                            None,
                        );
                        return;
                    }

                    downloaded_bytes += chunk.len() as u64;

                    let now = Instant::now();
                    let elapsed_since_emit = now.saturating_duration_since(last_emit_at);
                    let bytes_since_emit = downloaded_bytes.saturating_sub(last_emit_bytes);
                    if elapsed_since_emit >= PROGRESS_EMIT_INTERVAL
                        || bytes_since_emit >= PROGRESS_EMIT_BYTES_STEP
                    {
                        let attempt_elapsed =
                            now.saturating_duration_since(attempt_started_at).as_secs_f64();
                        let attempt_bytes = downloaded_bytes.saturating_sub(attempt_start_bytes);
                        let inst_speed = if elapsed_since_emit.as_secs_f64() > 0.02 {
                            bytes_since_emit as f64 / elapsed_since_emit.as_secs_f64()
                        } else if attempt_elapsed > 0.01 {
                            attempt_bytes as f64 / attempt_elapsed
                        } else {
                            0.0
                        };
                        smoothed_speed = if smoothed_speed <= 0.0 {
                            inst_speed
                        } else {
                            smoothed_speed * 0.65 + inst_speed * 0.35
                        };
                        let pct = if total_bytes > 0 {
                            ((downloaded_bytes as f64 / total_bytes as f64) * 90.0).min(90.0)
                        } else {
                            0.0
                        };
                        emit_update_progress(
                            &app,
                            "downloading",
                            &current_version,
                            &target_version,
                            &safe_filename,
                            downloaded_bytes,
                            total_bytes,
                            pct,
                            smoothed_speed.round() as u64,
                            "正在下载更新安装包…",
                            None,
                        );
                        last_emit_at = now;
                        last_emit_bytes = downloaded_bytes;
                    }
                }

                if cancel_flag.load(AtomicOrdering::SeqCst) {
                    drop(writer);
                    cleanup_partial_files(&part_path, &part_meta_path);
                    emit_update_progress(
                        &app,
                        "cancelled",
                        &current_version,
                        &target_version,
                        &safe_filename,
                        downloaded_bytes,
                        total_bytes,
                        0.0,
                        0,
                        "已取消更新下载",
                        None,
                    );
                    return;
                }

                let flush_res = writer
                    .flush()
                    .and_then(|_| writer.into_inner().map_err(|e| e.into_error()))
                    .and_then(|f| f.sync_all());
                if let Err(e) = flush_res {
                    cleanup_partial_files(&part_path, &part_meta_path);
                    emit_update_progress(
                        &app,
                        "error",
                        &current_version,
                        &target_version,
                        &safe_filename,
                        downloaded_bytes,
                        total_bytes,
                        0.0,
                        0,
                        &format!("落盘保存安装包失败: {e}"),
                        None,
                    );
                    return;
                }

                if let Some(err_msg) = stream_err {
                    last_error = err_msg;
                    if attempt < MAX_DOWNLOAD_ATTEMPTS_PER_ROUTE {
                        let delay = Duration::from_secs(1u64 << (attempt - 1));
                        let pct = if total_bytes > 0 {
                            ((downloaded_bytes as f64 / total_bytes as f64) * 90.0).min(90.0)
                        } else {
                            0.0
                        };
                        emit_update_progress(
                            &app,
                            "downloading",
                            &current_version,
                            &target_version,
                            &safe_filename,
                            downloaded_bytes,
                            total_bytes,
                            pct,
                            0,
                            &format!(
                                "下载连接中断，{} 秒后自动断点续传重试（{}/{MAX_DOWNLOAD_ATTEMPTS_PER_ROUTE}）…",
                                delay.as_secs(),
                                attempt + 1
                            ),
                            None,
                        );
                        let cancelled = tokio::select! {
                            _ = wait_for_cancel(&cancel_flag, &cancel_notify) => true,
                            _ = tokio::time::sleep(delay) => false,
                        };
                        if cancelled {
                            cleanup_partial_files(&part_path, &part_meta_path);
                            emit_update_progress(
                                &app,
                                "cancelled",
                                &current_version,
                                &target_version,
                                &safe_filename,
                                downloaded_bytes,
                                total_bytes,
                                0.0,
                                0,
                                "已取消更新下载",
                                None,
                            );
                            return;
                        }
                        continue;
                    }
                    continue 'routes;
                }

                // Stream ended cleanly; verify we did not suffer a silent mid-stream truncation.
                let expected_target_size = server_total_bytes.or_else(|| {
                    if input.expected_size > 0 {
                        Some(input.expected_size)
                    } else {
                        None
                    }
                });
                if let Some(target_len) = expected_target_size {
                    if downloaded_bytes < target_len {
                        last_error = format!(
                            "安装包下载中断（期望 {target_len} 字节，已接收 {downloaded_bytes} 字节）"
                        );
                        if attempt < MAX_DOWNLOAD_ATTEMPTS_PER_ROUTE {
                            let delay = Duration::from_secs(1u64 << (attempt - 1));
                            let cancelled = tokio::select! {
                                _ = wait_for_cancel(&cancel_flag, &cancel_notify) => true,
                                _ = tokio::time::sleep(delay) => false,
                            };
                            if cancelled {
                                cleanup_partial_files(&part_path, &part_meta_path);
                                emit_update_progress(
                                    &app,
                                    "cancelled",
                                    &current_version,
                                    &target_version,
                                    &safe_filename,
                                    downloaded_bytes,
                                    total_bytes,
                                    0.0,
                                    0,
                                    "已取消更新下载",
                                    None,
                                );
                                return;
                            }
                            continue;
                        }
                        continue 'routes;
                    }
                }

                download_completed = true;
                break 'routes;
            }
        }

        if !download_completed {
            let effective_total = if total_bytes > 0 {
                total_bytes
            } else {
                input.expected_size
            };
            let pct = if effective_total > 0 && downloaded_bytes > 0 {
                ((downloaded_bytes as f64 / effective_total as f64) * 90.0).min(90.0)
            } else {
                0.0
            };
            emit_update_progress(
                &app,
                "error",
                &current_version,
                &target_version,
                &safe_filename,
                downloaded_bytes,
                effective_total,
                pct,
                0,
                if last_error.is_empty() {
                    "下载安装包失败，请检查网络连接后重试或改用浏览器下载"
                } else {
                    &last_error
                },
                None,
            );
            return;
        }

        let effective_total = if total_bytes > 0 {
            total_bytes
        } else {
            downloaded_bytes
        };

        emit_update_progress(
            &app,
            "downloading",
            &current_version,
            &target_version,
            &safe_filename,
            downloaded_bytes,
            effective_total,
            90.0,
            smoothed_speed.round() as u64,
            "下载完成，准备校验安装包…",
            None,
        );

        // Verification phase (locked UI from here forward)
        emit_update_progress(
            &app,
            "verifying",
            &current_version,
            &target_version,
            &safe_filename,
            downloaded_bytes,
            effective_total,
            92.0,
            0,
            "正在校验安装包完整性…",
            None,
        );

        let expected_verify_size = if input.expected_size > 0
            && server_total_bytes.map_or(true, |st| st == input.expected_size)
        {
            input.expected_size
        } else {
            server_total_bytes.unwrap_or(0)
        };

        let verify_part_path = part_path.clone();
        let verify_sha = expected_sha256.clone();
        let verify_result = tokio::task::spawn_blocking(move || {
            verify_installer_file(
                &verify_part_path,
                expected_verify_size,
                verify_sha.as_deref(),
                std::env::consts::OS,
            )
        })
        .await;

        let verify_err = match verify_result {
            Ok(Ok(_verified_len)) => None,
            Ok(Err(e)) => Some(e),
            Err(join_err) => Some(format!("校验安装包任务失败: {join_err}")),
        };

        if let Some(err_msg) = verify_err {
            cleanup_partial_files(&part_path, &part_meta_path);
            emit_update_progress(
                &app,
                "error",
                &current_version,
                &target_version,
                &safe_filename,
                downloaded_bytes,
                effective_total,
                0.0,
                0,
                &err_msg,
                None,
            );
            return;
        }

        if let Err(e) = rename_part_to_final_with_retry(&part_path, &final_path).await {
            cleanup_partial_files(&part_path, &part_meta_path);
            emit_update_progress(
                &app,
                "error",
                &current_version,
                &target_version,
                &safe_filename,
                downloaded_bytes,
                effective_total,
                0.0,
                0,
                &format!("保存已校验安装包失败: {e}"),
                None,
            );
            return;
        }
        let _ = fs::remove_file(&part_meta_path);
    }

    // One final cancellation check before launching the installer.
    if cancel_flag.load(AtomicOrdering::SeqCst) {
        emit_update_progress(
            &app,
            "cancelled",
            &current_version,
            &target_version,
            &safe_filename,
            0,
            input.expected_size,
            0.0,
            0,
            "已取消更新安装",
            None,
        );
        return;
    }

    let final_size = fs::metadata(&final_path)
        .map(|m| m.len())
        .unwrap_or(input.expected_size);

    emit_update_progress(
        &app,
        "installing",
        &current_version,
        &target_version,
        &safe_filename,
        final_size,
        final_size,
        96.0,
        0,
        "正在启动静默安装程序并准备重启…",
        Some(final_path.to_string_lossy().to_string()),
    );

    #[cfg(target_os = "windows")]
    {
        checkpoint_sqlite_best_effort(&app);
        let launch_plan = detect_windows_nsis_launch_plan();
        let installer_for_spawn = final_path.clone();
        let plan_for_spawn = launch_plan.clone();
        let spawn_result = tokio::task::spawn_blocking(move || {
            launch_windows_nsis_installer(&installer_for_spawn, &plan_for_spawn)
        })
        .await;

        match spawn_result {
            Ok(Ok(())) => {
                let restart_msg = if launch_plan.dual_install_detected {
                    "正在覆盖更新、清理重复旧版本并重启 Orion Studio…"
                } else {
                    "正在安装更新并重启 Orion Studio…"
                };
                emit_update_progress(
                    &app,
                    "restarting",
                    &current_version,
                    &target_version,
                    &safe_filename,
                    final_size,
                    final_size,
                    100.0,
                    0,
                    restart_msg,
                    Some(final_path.to_string_lossy().to_string()),
                );
                tokio::time::sleep(Duration::from_millis(250)).await;
                exit_app_for_update(&app);
            }
            Ok(Err(err_msg)) => {
                emit_update_progress(
                    &app,
                    "error",
                    &current_version,
                    &target_version,
                    &safe_filename,
                    final_size,
                    final_size,
                    96.0,
                    0,
                    &err_msg,
                    Some(final_path.to_string_lossy().to_string()),
                );
            }
            Err(join_err) => {
                emit_update_progress(
                    &app,
                    "error",
                    &current_version,
                    &target_version,
                    &safe_filename,
                    final_size,
                    final_size,
                    96.0,
                    0,
                    &format!("启动安装任务失败: {join_err}"),
                    Some(final_path.to_string_lossy().to_string()),
                );
            }
        }
    }

    #[cfg(target_os = "macos")]
    {
        checkpoint_sqlite_best_effort(&app);
        let dmg_for_install = final_path.clone();
        let updates_dir_for_install = updates_dir.clone();
        let install_res = tokio::task::spawn_blocking(move || {
            install_macos_dmg_and_prepare_restart(&dmg_for_install, &updates_dir_for_install)
        })
        .await;

        match install_res {
            Ok(Ok(MacosInstallOutcome::Restarting)) => {
                emit_update_progress(
                    &app,
                    "restarting",
                    &current_version,
                    &target_version,
                    &safe_filename,
                    final_size,
                    final_size,
                    100.0,
                    0,
                    "正在替换应用并重启 Orion Studio…",
                    Some(final_path.to_string_lossy().to_string()),
                );
                tokio::time::sleep(Duration::from_millis(250)).await;
                exit_app_for_update(&app);
            }
            Ok(Ok(MacosInstallOutcome::ManualRequired(msg))) => {
                emit_update_progress(
                    &app,
                    "manual_required",
                    &current_version,
                    &target_version,
                    &safe_filename,
                    final_size,
                    final_size,
                    100.0,
                    0,
                    &msg,
                    Some(final_path.to_string_lossy().to_string()),
                );
            }
            Ok(Err(err_msg)) => {
                emit_update_progress(
                    &app,
                    "error",
                    &current_version,
                    &target_version,
                    &safe_filename,
                    final_size,
                    final_size,
                    96.0,
                    0,
                    &err_msg,
                    Some(final_path.to_string_lossy().to_string()),
                );
            }
            Err(join_err) => {
                emit_update_progress(
                    &app,
                    "error",
                    &current_version,
                    &target_version,
                    &safe_filename,
                    final_size,
                    final_size,
                    96.0,
                    0,
                    &format!("执行 macOS 安装流程失败: {join_err}"),
                    Some(final_path.to_string_lossy().to_string()),
                );
            }
        }
    }

    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        emit_update_progress(
            &app,
            "manual_required",
            &current_version,
            &target_version,
            &safe_filename,
            final_size,
            final_size,
            100.0,
            0,
            "安装包已下载完成，请手动安装。",
            Some(final_path.to_string_lossy().to_string()),
        );
    }
}

/// Start an in-app direct download, integrity check, silent install & auto-restart.
#[tauri::command]
pub async fn app_start_update(
    app: AppHandle,
    state: State<'_, AppState>,
    input: StartUpdateInput,
) -> Result<(), String> {
    if !is_trusted_download_url(&input.download_url) {
        return Err("更新下载地址不受信任，已拒绝下载".to_string());
    }

    let cancel_flag = Arc::new(AtomicBool::new(false));
    {
        let mut guard = state
            .active_update_cancel
            .lock()
            .map_err(|_| "无法获取更新状态锁".to_string())?;
        if guard.is_some() {
            return Ok(());
        }
        *guard = Some(cancel_flag.clone());
    }

    let cache_dir = state.cache_dir.clone();
    let cancel_slot = state.active_update_cancel.clone();

    tauri::async_runtime::spawn(async move {
        run_update_pipeline(app, cache_dir, cancel_slot, cancel_flag, input).await;
    });

    Ok(())
}

/// Cancel an in-progress update download (before installer launch).
#[tauri::command]
pub fn app_cancel_update(state: State<'_, AppState>) -> Result<bool, String> {
    let guard = state
        .active_update_cancel
        .lock()
        .map_err(|_| "无法获取更新状态锁".to_string())?;
    if let Some(flag) = guard.as_ref() {
        flag.store(true, AtomicOrdering::SeqCst);
        update_cancel_notify().notify_waiters();
        Ok(true)
    } else {
        Ok(false)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn semver_compares_patch_minor_major_numerically() {
        assert!(is_newer_version("1.5.3", "1.5.4"));
        assert!(is_newer_version("1.5.3", "1.5.10"));
        assert!(is_newer_version("1.5.3", "1.6.0"));
        assert!(is_newer_version("1.5.3", "2.0.0"));

        assert!(!is_newer_version("1.5.3", "1.5.3"));
        assert!(!is_newer_version("1.5.4", "1.5.3"));
        assert!(!is_newer_version("1.5.10", "1.5.3"));
        assert!(!is_newer_version("1.6.0", "1.5.3"));
    }

    #[test]
    fn semver_handles_v_prefix_build_metadata_and_prereleases() {
        assert!(is_newer_version("v1.5.3", "v1.5.4"));
        assert!(is_newer_version("1.5.3", "V1.5.10+build.42"));
        assert!(!is_newer_version("v1.5.3", "1.5.3+meta"));

        // Stable release outranks prerelease of the same version
        assert!(is_newer_version("1.5.3-rc.1", "1.5.3"));
        assert!(!is_newer_version("1.5.3", "1.5.3-rc.1"));

        // Prerelease ordering (numeric vs alphanumeric identifiers)
        assert!(is_newer_version("1.5.4-alpha.1", "1.5.4-beta.1"));
        assert!(is_newer_version("1.5.4-beta.2", "1.5.4-beta.10"));
        assert!(is_newer_version("1.5.4-beta.10", "1.5.4"));
        assert!(!is_newer_version("1.5.4", "1.5.4-beta.10"));

        // Invalid versions fail closed
        assert!(!is_newer_version("1.5.3", ""));
        assert!(!is_newer_version("1.5.3", "invalid"));
        assert!(!is_newer_version("not-a-version", "1.5.4"));
    }

    #[test]
    fn select_download_url_prefers_platform_installer() {
        let release_url = "https://github.com/BowenXiao1229/orion-studio/releases/tag/v1.6.2";
        let assets = vec![
            GithubReleaseAsset {
                name: "Orion Studio_1.6.2_x64.msi".to_string(),
                browser_download_url: "https://example.com/app.msi".to_string(),
                size: 1000,
                digest: None,
            },
            GithubReleaseAsset {
                name: "Orion Studio_1.6.2_x64-setup.exe".to_string(),
                browser_download_url: "https://example.com/setup-x64.exe".to_string(),
                size: 20_000_000,
                digest: Some("sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef".to_string()),
            },
            GithubReleaseAsset {
                name: "Orion Studio_1.6.2_x64.dmg".to_string(),
                browser_download_url: "https://example.com/app-x64.dmg".to_string(),
                size: 18_000_000,
                digest: None,
            },
            GithubReleaseAsset {
                name: "Orion Studio_1.6.2_aarch64.dmg".to_string(),
                browser_download_url: "https://example.com/app-aarch64.dmg".to_string(),
                size: 19_000_000,
                digest: Some("fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210".to_string()),
            },
            GithubReleaseAsset {
                name: "checksums.txt".to_string(),
                browser_download_url: "https://example.com/checksums.txt".to_string(),
                size: 200,
                digest: None,
            },
        ];

        let win_asset = select_preferred_asset_for_os(&assets, release_url, "windows");
        assert_eq!(win_asset.download_url, "https://example.com/setup-x64.exe");
        assert_eq!(win_asset.asset_name, "Orion Studio_1.6.2_x64-setup.exe");
        assert_eq!(win_asset.asset_size, 20_000_000);
        assert_eq!(
            win_asset.asset_sha256.as_deref(),
            Some("0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef")
        );
        assert!(win_asset.can_direct_install);

        let mac_asset = select_preferred_asset_for_os(&assets, release_url, "macos");
        assert_eq!(mac_asset.download_url, "https://example.com/app-aarch64.dmg");
        assert_eq!(mac_asset.asset_name, "Orion Studio_1.6.2_aarch64.dmg");
        assert_eq!(mac_asset.asset_size, 19_000_000);
        assert_eq!(
            mac_asset.asset_sha256.as_deref(),
            Some("fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210")
        );
        assert!(mac_asset.can_direct_install);

        let no_installer = vec![GithubReleaseAsset {
            name: "source.tar.gz".to_string(),
            browser_download_url: "https://example.com/source.tar.gz".to_string(),
            size: 500,
            digest: None,
        }];
        let win_fallback = select_preferred_asset_for_os(&no_installer, release_url, "windows");
        assert_eq!(win_fallback.download_url, release_url);
        assert!(!win_fallback.can_direct_install);
        assert_eq!(win_fallback.asset_name, "");
        assert_eq!(win_fallback.asset_size, 0);
        assert_eq!(win_fallback.asset_sha256, None);

        let mac_fallback = select_preferred_asset_for_os(&no_installer, release_url, "macos");
        assert_eq!(mac_fallback.download_url, release_url);
        assert!(!mac_fallback.can_direct_install);
    }

    #[test]
    fn build_update_info_handles_release_flags_and_fields() {
        let release = GithubReleaseResponse {
            tag_name: "v1.6.2".to_string(),
            name: Some("Orion Studio v1.6.2".to_string()),
            body: Some("- Direct in-app update".to_string()),
            html_url: "https://github.com/BowenXiao1229/orion-studio/releases/tag/v1.6.2".to_string(),
            published_at: Some("2026-12-03T12:00:00Z".to_string()),
            draft: false,
            prerelease: false,
            assets: vec![
                GithubReleaseAsset {
                    name: "Orion Studio_1.6.2_x64-setup.exe".to_string(),
                    browser_download_url: "https://github.com/BowenXiao1229/orion-studio/releases/download/v1.6.2/Orion.Studio_1.6.2_x64-setup.exe".to_string(),
                    size: 18_500_000,
                    digest: Some("sha256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA".to_string()),
                },
                GithubReleaseAsset {
                    name: "Orion Studio_1.6.2_aarch64.dmg".to_string(),
                    browser_download_url: "https://github.com/BowenXiao1229/orion-studio/releases/download/v1.6.2/Orion.Studio_1.6.2_aarch64.dmg".to_string(),
                    size: 17_200_000,
                    digest: Some("sha256:BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB".to_string()),
                },
            ],
        };

        let info = build_update_info("1.6.1", &release);
        assert!(info.has_update);
        assert_eq!(info.current_version, "1.6.1");
        assert_eq!(info.latest_version, "1.6.2");
        assert_eq!(info.release_name, "Orion Studio v1.6.2");
        assert_eq!(info.release_notes, "- Direct in-app update");
        #[cfg(target_os = "windows")]
        {
            assert!(info.download_url.ends_with("-setup.exe"));
            assert_eq!(info.asset_name, "Orion Studio_1.6.2_x64-setup.exe");
            assert_eq!(info.asset_size, 18_500_000);
            assert!(info.can_direct_install);
        }
        #[cfg(target_os = "macos")]
        {
            assert!(info.download_url.ends_with("_aarch64.dmg"));
            assert_eq!(info.asset_name, "Orion Studio_1.6.2_aarch64.dmg");
            assert_eq!(info.asset_size, 17_200_000);
            assert!(info.can_direct_install);
        }

        // Draft or prerelease flagged releases must never trigger auto-update banner
        let mut prerelease = release.clone();
        prerelease.prerelease = true;
        assert!(!build_update_info("1.6.1", &prerelease).has_update);

        let mut draft = release;
        draft.draft = true;
        assert!(!build_update_info("1.6.1", &draft).has_update);
    }

    #[test]
    fn trusted_download_url_allows_github_and_rejects_untrusted() {
        assert!(is_trusted_download_url(
            "https://github.com/BowenXiao1229/orion-studio/releases/download/v1.6.2/app.exe"
        ));
        assert!(is_trusted_download_url(
            "https://objects.githubusercontent.com/github-production-release-asset-2e65be/app.exe"
        ));
        assert!(is_trusted_download_url(
            "https://release-assets.githubusercontent.com/some/path"
        ));

        assert!(!is_trusted_download_url(
            "http://github.com/BowenXiao1229/orion-studio/releases/download/v1.6.2/app.exe"
        ));
        assert!(!is_trusted_download_url(
            "https://evil-github.com/app.exe"
        ));
        assert!(!is_trusted_download_url(
            "https://user:pass@github.com/app.exe"
        ));
        assert!(!is_trusted_download_url("file:///C:/temp/app.exe"));
        assert!(!is_trusted_download_url("not-a-url"));
    }

    #[test]
    fn parse_sha256_digest_handles_prefixed_bare_and_invalid() {
        let hex64 = "AbCdEf0123456789AbCdEf0123456789AbCdEf0123456789AbCdEf0123456789";
        let lower64 = hex64.to_ascii_lowercase();
        assert_eq!(
            parse_sha256_digest(Some(&format!("sha256:{hex64}"))).as_deref(),
            Some(lower64.as_str())
        );
        assert_eq!(
            parse_sha256_digest(Some(&format!("SHA256: {hex64} "))).as_deref(),
            Some(lower64.as_str())
        );
        assert_eq!(
            parse_sha256_digest(Some(hex64)).as_deref(),
            Some(lower64.as_str())
        );
        assert_eq!(parse_sha256_digest(None), None);
        assert_eq!(parse_sha256_digest(Some("")), None);
        assert_eq!(parse_sha256_digest(Some("sha256:1234")), None);
        assert_eq!(
            parse_sha256_digest(Some(
                "zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz"
            )),
            None
        );
    }

    #[test]
    fn sanitize_asset_filename_strips_traversal_and_invalid_chars() {
        assert_eq!(
            sanitize_asset_filename("Orion Studio_1.6.2_x64-setup.exe", "windows"),
            "Orion Studio_1.6.2_x64-setup.exe"
        );
        assert_eq!(
            sanitize_asset_filename("../../evil.exe", "windows"),
            "orion-studio-update-setup.exe"
        );
        assert_eq!(
            sanitize_asset_filename(r"dir\evil.dmg", "macos"),
            "orion-studio-update.dmg"
        );
        assert_eq!(
            sanitize_asset_filename("", "macos"),
            "orion-studio-update.dmg"
        );
        assert_eq!(
            sanitize_asset_filename("Orion:Studio*1.6.2.exe", "windows"),
            "OrionStudio1.6.2.exe"
        );
    }

    #[test]
    fn verify_installer_header_validates_mz_and_rejects_html() {
        assert!(verify_installer_header(b"MZ\x90\x00\x03\x00", "windows").is_ok());
        assert!(verify_installer_header(b"PK\x03\x04", "windows").is_err());
        assert!(verify_installer_header(b"<!DOCTYPE html><html>", "windows").is_err());
        assert!(verify_installer_header(b"<!doctype html><html>", "macos").is_err());
        assert!(verify_installer_header(b"<?xml version=\"1.0\"?>", "macos").is_err());
        assert!(verify_installer_header(b"", "windows").is_err());
        assert!(verify_installer_header(b"kolyDMGheaderbytes...", "macos").is_ok());
    }

    #[test]
    fn resolve_windows_nsis_install_flag_detects_per_user_and_per_machine() {
        assert_eq!(
            resolve_windows_nsis_install_flag(
                Some(Path::new(r"\\?\C:\Program Files\Orion Studio\orion-studio.exe")),
                true,
                false
            ),
            "/ALLUSERS"
        );
        assert_eq!(
            resolve_windows_nsis_install_flag(
                Some(Path::new(r"C:\Program Files (x86)\Orion Studio\orion-studio.exe")),
                false,
                false
            ),
            "/ALLUSERS"
        );
        assert_eq!(
            resolve_windows_nsis_install_flag(
                Some(Path::new(
                    r"C:\Users\alice\AppData\Local\Orion Studio\orion-studio.exe"
                )),
                false,
                true
            ),
            "/CURRENTUSER"
        );
        assert_eq!(
            resolve_windows_nsis_install_flag(
                Some(Path::new(
                    r"C:\Users\alice\AppData\Local\Programs\Orion Studio\orion-studio.exe"
                )),
                false,
                true
            ),
            "/CURRENTUSER"
        );
        assert_eq!(
            resolve_windows_nsis_install_flag(None, false, true),
            "/ALLUSERS"
        );
        assert_eq!(
            resolve_windows_nsis_install_flag(None, true, false),
            "/CURRENTUSER"
        );
        assert_eq!(
            resolve_windows_nsis_install_flag(None, false, false),
            "/CURRENTUSER"
        );
    }

    #[test]
    fn windows_install_record_ignores_installer_language_only_hkcu_key() {
        // MUI_LANGDLL_DISPLAY writes only "Installer Language" under HKCU\Software\orionstudio\Orion Studio
        // with no default ("") install dir and no Uninstall entry.
        let lang_only = WindowsInstallRecord::from_registry_values(None, None, None, None);
        assert!(!lang_only.is_installed());
        assert_eq!(lang_only.install_dir, None);

        let quoted_location = WindowsInstallRecord::from_registry_values(
            None,
            Some(r#""C:\Program Files\Orion Studio\""#),
            Some(r#""C:\Program Files\Orion Studio\uninstall.exe""#),
            Some("1.6.5"),
        );
        assert!(quoted_location.is_installed());
        assert_eq!(
            quoted_location.install_dir,
            Some(PathBuf::from(r"C:\Program Files\Orion Studio"))
        );

        let from_uninstall_only = WindowsInstallRecord::from_registry_values(
            Some("   "),
            None,
            Some(r#""D:\科研\Orion Studio\uninstall.exe" /S"#),
            None,
        );
        assert!(from_uninstall_only.is_installed());
        assert_eq!(
            from_uninstall_only.install_dir,
            Some(PathBuf::from(r"D:\科研\Orion Studio"))
        );
    }

    #[test]
    fn plan_windows_nsis_update_handles_custom_dir_all_users_and_runas_elevation() {
        // Regression test for Root Cause #1: custom AllUsers install where HKCU subkey exists
        // only for "Installer Language" (so hkcu record is NOT installed).
        let probe = WindowsRegistryProbe {
            hkcu: WindowsInstallRecord::default(),
            hklm: WindowsInstallRecord::from_registry_values(
                Some(r"D:\Software\Orion Studio"),
                Some(r#""D:\Software\Orion Studio""#),
                Some(r#""D:\Software\Orion Studio\uninstall.exe""#),
                Some("1.6.5"),
            ),
        };

        let plan = plan_windows_nsis_update(
            Some(Path::new(r"\\?\D:\Software\Orion Studio\orion-studio.exe")),
            &probe,
        );
        assert_eq!(plan.scope, WindowsInstallScope::AllUsers);
        assert_eq!(plan.verb, "runas");
        assert_eq!(
            plan.target_dir,
            Some(PathBuf::from(r"D:\Software\Orion Studio"))
        );
        assert!(!plan.dual_install_detected);
        assert_eq!(
            plan.args,
            r#"/S /ALLUSERS /UPDATE /ORIONDIR="D:\Software\Orion Studio" /R /D=D:\Software\Orion Studio"#
        );
    }

    #[test]
    fn plan_windows_nsis_update_detects_dual_install_and_targets_running_directory() {
        // Machine has BOTH legacy per-user install (v1.5.3) and per-machine install (v1.6.5).
        let dual_probe = WindowsRegistryProbe {
            hkcu: WindowsInstallRecord::from_registry_values(
                Some(r"C:\Users\alice\AppData\Local\Orion Studio"),
                Some(r#""C:\Users\alice\AppData\Local\Orion Studio""#),
                Some(r#""C:\Users\alice\AppData\Local\Orion Studio\uninstall.exe""#),
                Some("1.5.3"),
            ),
            hklm: WindowsInstallRecord::from_registry_values(
                Some(r"C:\Program Files\Orion Studio"),
                Some(r#""C:\Program Files\Orion Studio""#),
                Some(r#""C:\Program Files\Orion Studio\uninstall.exe""#),
                Some("1.6.5"),
            ),
        };

        // Running the AllUsers copy: elevates with "runas", targets Program Files, flags dual install.
        let machine_plan = plan_windows_nsis_update(
            Some(Path::new(r"C:\Program Files\Orion Studio\orion-studio.exe")),
            &dual_probe,
        );
        assert_eq!(machine_plan.scope, WindowsInstallScope::AllUsers);
        assert_eq!(machine_plan.verb, "runas");
        assert!(machine_plan.dual_install_detected);
        assert_eq!(
            machine_plan.target_dir,
            Some(PathBuf::from(r"C:\Program Files\Orion Studio"))
        );
        assert!(machine_plan
            .args
            .ends_with(r" /R /D=C:\Program Files\Orion Studio"));

        // Running the legacy per-user copy: uses "open", targets exact AppData dir, flags dual install.
        let user_plan = plan_windows_nsis_update(
            Some(Path::new(
                r"C:\Users\alice\AppData\Local\Orion Studio\orion-studio.exe",
            )),
            &dual_probe,
        );
        assert_eq!(user_plan.scope, WindowsInstallScope::CurrentUser);
        assert_eq!(user_plan.verb, "open");
        assert!(user_plan.dual_install_detected);
        assert_eq!(
            user_plan.target_dir,
            Some(PathBuf::from(r"C:\Users\alice\AppData\Local\Orion Studio"))
        );
        assert_eq!(
            user_plan.args,
            r#"/S /CURRENTUSER /UPDATE /ORIONDIR="C:\Users\alice\AppData\Local\Orion Studio" /R /D=C:\Users\alice\AppData\Local\Orion Studio"#
        );
    }

    #[test]
    fn build_windows_nsis_args_enforces_order_unquoted_d_and_sanitization() {
        let args = build_windows_nsis_args(
            WindowsInstallScope::AllUsers,
            Some(Path::new(r"\\?\D:\科研\Orion Studio\")),
        );
        assert!(args.starts_with("/S /ALLUSERS /UPDATE "));
        assert!(args.contains(r#"/ORIONDIR="D:\科研\Orion Studio""#));
        // /D= must be the final parameter and must NOT be quoted.
        assert!(args.ends_with(r" /R /D=D:\科研\Orion Studio"));
        assert!(!args.ends_with('"'));

        // Unsafe embedded quotes or empty path fall back cleanly without /D=.
        let fallback_quote = build_windows_nsis_args(
            WindowsInstallScope::CurrentUser,
            Some(Path::new(r#"C:\bad"dir\Orion Studio"#)),
        );
        assert_eq!(fallback_quote, "/S /CURRENTUSER /UPDATE /R");

        let fallback_none = build_windows_nsis_args(WindowsInstallScope::AllUsers, None);
        assert_eq!(fallback_none, "/S /ALLUSERS /UPDATE /R");
    }

    #[test]
    fn find_macos_app_bundle_resolves_applications_and_rejects_translocation() {
        assert_eq!(
            find_macos_app_bundle(Path::new(
                "/Applications/Orion Studio.app/Contents/MacOS/orion-studio"
            )),
            Some(PathBuf::from("/Applications/Orion Studio.app"))
        );
        assert_eq!(
            find_macos_app_bundle(Path::new(
                "/Applications/Orion Studio.app/Contents/Helpers/Helper.app/Contents/MacOS/helper"
            )),
            Some(PathBuf::from("/Applications/Orion Studio.app"))
        );
        assert_eq!(
            find_macos_app_bundle(Path::new(
                "/private/var/folders/xx/T/AppTranslocation/1234/d/Orion Studio.app/Contents/MacOS/orion-studio"
            )),
            None
        );
        assert_eq!(
            find_macos_app_bundle(Path::new(
                "/Volumes/Orion Studio/Orion Studio.app/Contents/MacOS/orion-studio"
            )),
            None
        );
        assert_eq!(
            find_macos_app_bundle(Path::new(
                "/Users/alice/.Trash/Orion Studio.app/Contents/MacOS/orion-studio"
            )),
            None
        );
        assert_eq!(
            find_macos_app_bundle(Path::new("/usr/local/bin/orion-studio")),
            None
        );
    }

    #[test]
    fn macos_apply_update_script_uses_hidden_backup_ensures_exit_and_refreshes_lsregister() {
        let script = build_macos_apply_update_script();
        // Backup bundle must be dot-prefixed so Finder/Launchpad never show a duplicate app.
        assert!(script.contains(r#"BACKUP_APP="${TARGET_PARENT}/.orion-studio-update-backup-$$""#));
        // Must terminate lingering old PID so single-instance never bounces relaunch to old version.
        assert!(script.contains(r#"kill -TERM "$OLD_PID""#));
        assert!(script.contains(r#"kill -KILL "$OLD_PID""#));
        // Must refresh LaunchServices, roll back on ditto failure, and clean up script + dmg.
        assert!(script.contains("lsregister -f"));
        assert!(script.contains(r#"mv "$BACKUP_APP" "$TARGET_APP""#));
        assert!(script.contains(r#"rm -f "$SCRIPT_PATH""#));
        assert!(script.contains(r#"open -n "$TARGET_APP""#));
    }

    #[test]
    fn select_preferred_asset_handles_real_github_v1_6_9_and_space_variants() {
        let release_url = "https://github.com/BowenXiao1229/orion-studio/releases/tag/v1.6.9";
        let real_v169_assets = vec![
            GithubReleaseAsset {
                name: "Orion.Studio_1.6.9_aarch64.dmg".to_string(),
                browser_download_url: "https://github.com/BowenXiao1229/orion-studio/releases/download/v1.6.9/Orion.Studio_1.6.9_aarch64.dmg".to_string(),
                size: 11_988_890,
                digest: Some("sha256:0dd46fd614e468920449f6f79386d0fc89203faa0d1ec9c89e0b6897a250a1e6".to_string()),
            },
            GithubReleaseAsset {
                name: "Orion.Studio_1.6.9_x64-setup.exe".to_string(),
                browser_download_url: "https://github.com/BowenXiao1229/orion-studio/releases/download/v1.6.9/Orion.Studio_1.6.9_x64-setup.exe".to_string(),
                size: 10_614_772,
                digest: Some("sha256:e4ae87debdd3550ac390e9685e7803ab609d9bf24de51bb3b79b029c947b6c64".to_string()),
            },
        ];

        let win_x64 = select_preferred_asset_for_os_and_arch(
            &real_v169_assets,
            release_url,
            "windows",
            "x86_64",
        );
        assert!(win_x64.can_direct_install);
        assert_eq!(win_x64.asset_name, "Orion.Studio_1.6.9_x64-setup.exe");
        assert_eq!(win_x64.asset_size, 10_614_772);
        assert_eq!(
            win_x64.asset_sha256.as_deref(),
            Some("e4ae87debdd3550ac390e9685e7803ab609d9bf24de51bb3b79b029c947b6c64")
        );

        // Windows ARM64 can emulate x64 setup when no dedicated arm64 installer is attached.
        let win_arm = select_preferred_asset_for_os_and_arch(
            &real_v169_assets,
            release_url,
            "windows",
            "aarch64",
        );
        assert!(win_arm.can_direct_install);
        assert_eq!(win_arm.asset_name, "Orion.Studio_1.6.9_x64-setup.exe");

        // Apple Silicon macOS selects aarch64 DMG.
        let mac_arm = select_preferred_asset_for_os_and_arch(
            &real_v169_assets,
            release_url,
            "macos",
            "aarch64",
        );
        assert!(mac_arm.can_direct_install);
        assert_eq!(mac_arm.asset_name, "Orion.Studio_1.6.9_aarch64.dmg");
        assert_eq!(mac_arm.asset_size, 11_988_890);

        // Intel macOS must NOT silently auto-install an Apple Silicon-only DMG.
        let mac_intel = select_preferred_asset_for_os_and_arch(
            &real_v169_assets,
            release_url,
            "macos",
            "x86_64",
        );
        assert!(!mac_intel.can_direct_install);
        assert_eq!(mac_intel.download_url, release_url);

        // Space-named & mixed-arch assets pick the right host architecture and skip uninstall.exe.
        let multi_arch_assets = vec![
            GithubReleaseAsset {
                name: "Orion Studio_1.7.0_uninstall.exe".to_string(),
                browser_download_url: "https://github.com/BowenXiao1229/orion-studio/releases/download/v1.7.0/uninstall.exe".to_string(),
                size: 500_000,
                digest: None,
            },
            GithubReleaseAsset {
                name: "Orion Studio_1.7.0_arm64-setup.exe".to_string(),
                browser_download_url: "https://github.com/BowenXiao1229/orion-studio/releases/download/v1.7.0/arm64-setup.exe".to_string(),
                size: 11_000_000,
                digest: None,
            },
            GithubReleaseAsset {
                name: "Orion Studio_1.7.0_x86_64-setup.EXE".to_string(),
                browser_download_url: "https://github.com/BowenXiao1229/orion-studio/releases/download/v1.7.0/x86_64-setup.EXE".to_string(),
                size: 11_200_000,
                digest: None,
            },
            GithubReleaseAsset {
                name: "Orion Studio_1.7.0_universal.dmg".to_string(),
                browser_download_url: "https://github.com/BowenXiao1229/orion-studio/releases/download/v1.7.0/universal.dmg".to_string(),
                size: 15_000_000,
                digest: None,
            },
            GithubReleaseAsset {
                name: "Orion Studio_1.7.0_aarch64.dmg".to_string(),
                browser_download_url: "https://github.com/BowenXiao1229/orion-studio/releases/download/v1.7.0/aarch64.dmg".to_string(),
                size: 12_000_000,
                digest: None,
            },
        ];

        assert_eq!(
            select_preferred_asset_for_os_and_arch(&multi_arch_assets, release_url, "windows", "x86_64").asset_name,
            "Orion Studio_1.7.0_x86_64-setup.EXE"
        );
        assert_eq!(
            select_preferred_asset_for_os_and_arch(&multi_arch_assets, release_url, "windows", "aarch64").asset_name,
            "Orion Studio_1.7.0_arm64-setup.exe"
        );
        assert_eq!(
            select_preferred_asset_for_os_and_arch(&multi_arch_assets, release_url, "macos", "x86_64").asset_name,
            "Orion Studio_1.7.0_universal.dmg"
        );
        assert_eq!(
            select_preferred_asset_for_os_and_arch(&multi_arch_assets, release_url, "macos", "aarch64").asset_name,
            "Orion Studio_1.7.0_aarch64.dmg"
        );
    }

    #[test]
    fn trusted_redirect_url_allows_github_azure_blob_and_s3_release_buckets() {
        assert!(is_trusted_redirect_url(
            "https://release-assets.githubusercontent.com/github-production-release-asset/123/file"
        ));
        assert!(is_trusted_redirect_url(
            "https://objects.githubusercontent.com/github-production-release-asset-2e65be/file"
        ));
        assert!(is_trusted_redirect_url(
            "https://releaseassetproduction.blob.core.windows.net/github-production-release-asset/file"
        ));
        assert!(is_trusted_redirect_url(
            "https://github-production-release-asset-2e65be.s3.amazonaws.com/123/file"
        ));
        assert!(is_trusted_redirect_url(
            "https://github-cloud.s3.amazonaws.com/releases/file"
        ));

        // Reject insecure HTTP, arbitrary third-party buckets, and credentialed URLs.
        assert!(!is_trusted_redirect_url(
            "http://releaseassetproduction.blob.core.windows.net/file"
        ));
        assert!(!is_trusted_redirect_url(
            "https://evil-bucket.s3.amazonaws.com/malware.exe"
        ));
        assert!(!is_trusted_redirect_url(
            "https://captive.portal.local/login"
        ));
        assert!(!is_trusted_redirect_url(
            "https://user:pass@releaseassetproduction.blob.core.windows.net/file"
        ));
    }

    #[test]
    fn proxy_normalization_and_env_resolution_safely_skip_socks() {
        assert_eq!(
            normalize_http_proxy_url("127.0.0.1:7897").as_deref(),
            Some("http://127.0.0.1:7897")
        );
        assert_eq!(
            normalize_http_proxy_url("http://127.0.0.1:7897/").as_deref(),
            Some("http://127.0.0.1:7897")
        );
        assert_eq!(
            normalize_http_proxy_url("https://proxy.lab.edu:8443").as_deref(),
            Some("https://proxy.lab.edu:8443")
        );
        assert_eq!(normalize_http_proxy_url("socks5://127.0.0.1:7897"), None);
        assert_eq!(normalize_http_proxy_url("socks5h://127.0.0.1:1080"), None);
        assert_eq!(normalize_http_proxy_url("socks4://127.0.0.1:1080"), None);
        assert_eq!(normalize_http_proxy_url(""), None);

        // When only ALL_PROXY=socks5:// is present, do not emit an unsupported proxy route.
        assert_eq!(
            resolve_env_proxy_from_pairs(&[("ALL_PROXY", "socks5://127.0.0.1:7897")]),
            None
        );

        // When both ALL_PROXY=socks5:// and https_proxy=http:// are set, prefer https_proxy.
        let resolved = resolve_env_proxy_from_pairs(&[
            ("ALL_PROXY", "socks5://127.0.0.1:7897"),
            ("https_proxy", "http://127.0.0.1:7897"),
            ("NO_PROXY", "localhost,127.0.0.1"),
        ])
        .expect("should resolve https_proxy");
        assert_eq!(resolved.proxy_url, "http://127.0.0.1:7897");
        assert_eq!(resolved.no_proxy.as_deref(), Some("localhost,127.0.0.1"));
        assert_eq!(resolved.source, "env-proxy");
    }

    #[test]
    fn windows_and_macos_system_proxy_parsers_handle_real_formats() {
        assert_eq!(
            parse_windows_proxy_server("127.0.0.1:7897").as_deref(),
            Some("http://127.0.0.1:7897")
        );
        assert_eq!(
            parse_windows_proxy_server("http=127.0.0.1:7890;https=127.0.0.1:7897;socks=127.0.0.1:7891")
                .as_deref(),
            Some("http://127.0.0.1:7897")
        );
        assert_eq!(
            parse_windows_proxy_server("http=127.0.0.1:7890;socks=127.0.0.1:7891").as_deref(),
            Some("http://127.0.0.1:7890")
        );
        assert_eq!(parse_windows_proxy_server("socks=127.0.0.1:7891"), None);
        assert_eq!(
            parse_windows_proxy_server("PROXY 127.0.0.1:7897; DIRECT").as_deref(),
            Some("http://127.0.0.1:7897")
        );
        assert_eq!(
            parse_windows_proxy_server("SOCKS 127.0.0.1:1080; PROXY 10.0.0.2:8080; DIRECT")
                .as_deref(),
            Some("http://10.0.0.2:8080")
        );

        assert_eq!(
            normalize_windows_proxy_override("localhost;127.*;192.168.*;*.local;<local>").as_deref(),
            Some("localhost,127.0.0.0/8,192.168.0.0/16,.local")
        );

        let scutil_sample = r#"
<dictionary> {
  ExceptionsList : <array> {
    0 : 127.0.0.1
    1 : localhost
    2 : *.local
  }
  HTTPEnable : 1
  HTTPPort : 7890
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 1
  HTTPSPort : 7897
  HTTPSProxy : 127.0.0.1
}
"#;
        let mac_route = parse_macos_scutil_proxy_output(scutil_sample).expect("mac proxy");
        assert_eq!(mac_route.proxy_url, "http://127.0.0.1:7897");
        assert_eq!(mac_route.no_proxy.as_deref(), Some("127.0.0.1,localhost,.local"));

        let scutil_disabled = r#"
<dictionary> {
  HTTPEnable : 0
  HTTPSEnable : 0
}
"#;
        assert_eq!(parse_macos_scutil_proxy_output(scutil_disabled), None);
    }

    #[test]
    fn content_range_content_type_and_error_formatting_helpers_validate_properly() {
        assert_eq!(
            parse_content_range_header("bytes 0-63/10614772"),
            Some((0, 63, Some(10_614_772)))
        );
        assert_eq!(
            parse_content_range_header("bytes 4096-8191/*"),
            Some((4096, 8191, None))
        );
        assert_eq!(parse_content_range_header("bytes 100-50/1000"), None);
        assert_eq!(parse_content_range_header("bytes 0-100/100"), None);
        assert_eq!(parse_content_range_header("items 0-10/20"), None);

        assert_eq!(
            parse_content_range_unsatisfied_total("bytes */10614772"),
            Some(10_614_772)
        );
        assert_eq!(
            parse_content_range_unsatisfied_total("BYTES */512"),
            Some(512)
        );
        assert_eq!(parse_content_range_unsatisfied_total("bytes */0"), None);
        assert_eq!(parse_content_range_unsatisfied_total("bytes */*"), None);
        assert_eq!(
            parse_content_range_unsatisfied_total("bytes 0-10/20"),
            None
        );

        assert!(is_rejected_installer_content_type("text/html; charset=utf-8"));
        assert!(is_rejected_installer_content_type("application/json"));
        assert!(is_rejected_installer_content_type("application/xml"));
        assert!(is_rejected_installer_content_type("text/plain"));
        assert!(!is_rejected_installer_content_type("application/octet-stream"));
        assert!(!is_rejected_installer_content_type("application/zip"));

        assert!(verify_installer_header(br#"{"message":"Not Found"}"#, "macos").is_err());

        let proxy_msg = format_download_error_summary("connection refused", true, false);
        assert!(proxy_msg.contains("系统代理连接失败"));
        let resume_msg = format_download_error_summary("connection reset by peer", false, true);
        assert!(resume_msg.contains("断点续传"));
    }

    #[test]
    fn expanded_assets_html_fallback_parses_real_v1_6_9_markup_and_digests() {
        assert_eq!(
            extract_tag_from_release_url(
                "https://github.com/BowenXiao1229/orion-studio/releases/tag/v1.6.9"
            )
            .as_deref(),
            Some("v1.6.9")
        );

        let html = r#"
<ul>
  <li class="Box-row">
    <a href="/BowenXiao1229/orion-studio/releases/download/v1.6.9/Orion.Studio_1.6.9_aarch64.dmg">Orion.Studio_1.6.9_aarch64.dmg</a>
    <clipboard-copy value="sha256:0dd46fd614e468920449f6f79386d0fc89203faa0d1ec9c89e0b6897a250a1e6"></clipboard-copy>
  </li>
  <li class="Box-row">
    <a href="/BowenXiao1229/orion-studio/releases/download/v1.6.9/Orion.Studio_1.6.9_x64-setup.exe">Orion.Studio_1.6.9_x64-setup.exe</a>
    <clipboard-copy value="sha256:e4ae87debdd3550ac390e9685e7803ab609d9bf24de51bb3b79b029c947b6c64"></clipboard-copy>
  </li>
  <li class="Box-row">
    <a href="/BowenXiao1229/orion-studio/archive/refs/tags/v1.6.9.zip">Source code</a>
  </li>
</ul>
"#;
        let parsed = parse_github_expanded_assets_html("v1.6.9", html);
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0].name, "Orion.Studio_1.6.9_aarch64.dmg");
        assert_eq!(
            parsed[0].digest.as_deref(),
            Some("sha256:0dd46fd614e468920449f6f79386d0fc89203faa0d1ec9c89e0b6897a250a1e6")
        );
        assert_eq!(parsed[1].name, "Orion.Studio_1.6.9_x64-setup.exe");
        assert_eq!(
            parsed[1].browser_download_url,
            "https://github.com/BowenXiao1229/orion-studio/releases/download/v1.6.9/Orion.Studio_1.6.9_x64-setup.exe"
        );
        assert_eq!(
            parsed[1].digest.as_deref(),
            Some("sha256:e4ae87debdd3550ac390e9685e7803ab609d9bf24de51bb3b79b029c947b6c64")
        );
    }

    #[test]
    fn incomplete_asset_cache_ttl_is_short_and_partial_resume_validates_metadata() {
        let incomplete = GithubUpdateInfo {
            has_update: true,
            current_version: "1.6.8".to_string(),
            latest_version: "1.6.9".to_string(),
            release_name: "Orion Studio v1.6.9".to_string(),
            release_notes: String::new(),
            release_url: "https://github.com/BowenXiao1229/orion-studio/releases/tag/v1.6.9".to_string(),
            download_url: "https://github.com/BowenXiao1229/orion-studio/releases/tag/v1.6.9".to_string(),
            published_at: String::new(),
            asset_name: String::new(),
            asset_size: 0,
            asset_sha256: None,
            can_direct_install: false,
        };
        assert_eq!(
            effective_cache_ttl(&incomplete, CACHE_TTL),
            INCOMPLETE_ASSET_CACHE_TTL
        );

        let mut complete = incomplete;
        complete.can_direct_install = true;
        assert_eq!(effective_cache_ttl(&complete, CACHE_TTL), CACHE_TTL);

        // Resumable partial file validation
        let temp_dir = std::env::temp_dir().join(format!(
            "orion-update-resume-test-{}",
            uuid::Uuid::new_v4()
        ));
        fs::create_dir_all(&temp_dir).unwrap();
        let part_path = temp_dir.join("Orion.Studio_1.6.9_x64-setup.exe.part");
        let meta_path = temp_dir.join("Orion.Studio_1.6.9_x64-setup.exe.part.json");
        let meta = PartialDownloadMeta {
            target_version: "1.6.9".to_string(),
            download_url: "https://github.com/BowenXiao1229/orion-studio/releases/download/v1.6.9/Orion.Studio_1.6.9_x64-setup.exe".to_string(),
            asset_name: "Orion.Studio_1.6.9_x64-setup.exe".to_string(),
            expected_size: 10_614_772,
            expected_sha256: Some("e4ae87debdd3550ac390e9685e7803ab609d9bf24de51bb3b79b029c947b6c64".to_string()),
        };

        fs::write(&part_path, b"MZ\x90\x00\x03\x00test-installer-bytes").unwrap();
        save_partial_meta(&meta_path, &meta);
        assert_eq!(
            load_resumable_part_offset(&part_path, &meta_path, &meta, "windows"),
            26
        );

        // Version mismatch invalidates & cleans up partial files
        let mut newer_meta = meta.clone();
        newer_meta.target_version = "1.7.0".to_string();
        assert_eq!(
            load_resumable_part_offset(&part_path, &meta_path, &newer_meta, "windows"),
            0
        );
        assert!(!part_path.exists());
        assert!(!meta_path.exists());

        // HTML payload saved as .part must be rejected & cleaned up
        fs::write(&part_path, b"<!DOCTYPE html><html>error</html>").unwrap();
        save_partial_meta(&meta_path, &meta);
        assert_eq!(
            load_resumable_part_offset(&part_path, &meta_path, &meta, "windows"),
            0
        );
        assert!(!part_path.exists());

        let _ = fs::remove_dir_all(&temp_dir);
    }

    #[test]
    fn verify_installer_file_validates_size_header_and_sha256_on_disk() {
        let temp_dir = std::env::temp_dir().join(format!(
            "orion-update-verify-test-{}",
            uuid::Uuid::new_v4()
        ));
        fs::create_dir_all(&temp_dir).unwrap();

        let installer_path = temp_dir.join("Orion.Studio_1.6.9_x64-setup.exe");
        let payload = b"MZ\x90\x00\x03\x00fake-nsis-installer-payload-1234567890";
        fs::write(&installer_path, payload).unwrap();

        let mut hasher = Sha256::new();
        hasher.update(payload);
        let expected_hash = hex::encode(hasher.finalize());

        // Exact size + valid MZ header + matching SHA-256 passes.
        assert_eq!(
            verify_installer_file(
                &installer_path,
                payload.len() as u64,
                Some(&expected_hash),
                "windows"
            )
            .unwrap(),
            payload.len() as u64
        );

        // Size mismatch fails cleanly.
        assert!(verify_installer_file(
            &installer_path,
            payload.len() as u64 + 10,
            Some(&expected_hash),
            "windows"
        )
        .is_err());

        // SHA-256 mismatch fails cleanly.
        assert!(verify_installer_file(
            &installer_path,
            payload.len() as u64,
            Some("0000000000000000000000000000000000000000000000000000000000000000"),
            "windows"
        )
        .is_err());

        // HTML saved as .exe fails cleanly even if size matches.
        let html_path = temp_dir.join("bad.exe");
        let html = b"<!DOCTYPE html><html><body>502 Bad Gateway</body></html>";
        fs::write(&html_path, html).unwrap();
        assert!(verify_installer_file(&html_path, html.len() as u64, None, "windows").is_err());

        let _ = fs::remove_dir_all(&temp_dir);
    }

    #[tokio::test]
    async fn direct_route_client_works_even_with_socks_env_and_supports_range_resume() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let full_body = b"MZ\x90\x00\x03\x00orion-range-resume-payload-abcdefghij0123456789";
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let server = tokio::spawn(async move {
            for _ in 0..2 {
                let (mut sock, _) = listener.accept().await.unwrap();
                let mut req_buf = [0u8; 2048];
                let n = sock.read(&mut req_buf).await.unwrap();
                let req_str = String::from_utf8_lossy(&req_buf[..n]);
                let range_start = req_str.lines().find_map(|line| {
                    let lower = line.to_ascii_lowercase();
                    let rest = lower.strip_prefix("range:")?.trim();
                    let bytes_spec = rest.strip_prefix("bytes=")?;
                    let (start_s, _) = bytes_spec.split_once('-')?;
                    start_s.trim().parse::<usize>().ok()
                });

                if let Some(start) = range_start {
                    let slice = &full_body[start..];
                    let end = full_body.len() - 1;
                    let header = format!(
                        "HTTP/1.1 206 Partial Content\r\nContent-Type: application/octet-stream\r\nContent-Range: bytes {start}-{end}/{}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        full_body.len(),
                        slice.len()
                    );
                    sock.write_all(header.as_bytes()).await.unwrap();
                    sock.write_all(slice).await.unwrap();
                } else {
                    // Simulate mid-stream truncation after sending first 12 bytes while advertising full length.
                    let header = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        full_body.len()
                    );
                    sock.write_all(header.as_bytes()).await.unwrap();
                    sock.write_all(&full_body[..12]).await.unwrap();
                }
                let _ = sock.shutdown().await;
            }
        });

        let client = build_http_client_for_route(
            &NetworkRoute::Direct,
            "OrionStudio/1.7.0",
            Duration::from_secs(5),
            Some(Duration::from_secs(5)),
            reqwest::redirect::Policy::none(),
        )
        .expect("build direct client");

        let url = format!("http://{addr}/Orion.Studio_1.7.0_x64-setup.exe");

        // First request: receives truncated first 12 bytes
        let mut resp1 = client.get(&url).send().await.unwrap();
        assert_eq!(resp1.status(), reqwest::StatusCode::OK);
        let mut buf = Vec::new();
        while let Ok(Some(chunk)) = resp1.chunk().await {
            buf.extend_from_slice(&chunk);
        }
        assert_eq!(buf.len(), 12);

        // Second request: resumes from byte 12 using Range header
        let mut resp2 = client
            .get(&url)
            .header(reqwest::header::RANGE, format!("bytes={}-", buf.len()))
            .send()
            .await
            .unwrap();
        assert_eq!(resp2.status(), reqwest::StatusCode::PARTIAL_CONTENT);
        let cr = resp2
            .headers()
            .get(reqwest::header::CONTENT_RANGE)
            .and_then(|v| v.to_str().ok())
            .and_then(parse_content_range_header)
            .expect("valid Content-Range");
        assert_eq!(cr, (12, (full_body.len() - 1) as u64, Some(full_body.len() as u64)));
        while let Some(chunk) = resp2.chunk().await.unwrap() {
            buf.extend_from_slice(&chunk);
        }
        assert_eq!(buf.as_slice(), full_body);

        server.await.unwrap();
    }

    #[tokio::test]
    async fn wait_for_cancel_wakes_immediately_without_lost_wakeup() {
        let flag = Arc::new(AtomicBool::new(false));
        let notify = Arc::new(tokio::sync::Notify::new());

        // Case 1: already set before awaiting.
        flag.store(true, AtomicOrdering::SeqCst);
        tokio::time::timeout(
            Duration::from_millis(200),
            wait_for_cancel(&flag, &notify),
        )
        .await
        .expect("already-cancelled flag must resolve immediately");

        // Case 2: concurrent flag store + notify_waiters wakes wait_for_cancel promptly.
        flag.store(false, AtomicOrdering::SeqCst);
        let flag_clone = flag.clone();
        let notify_clone = notify.clone();
        let waiter = tokio::spawn(async move {
            wait_for_cancel(&flag_clone, &notify_clone).await;
        });
        tokio::task::yield_now().await;
        flag.store(true, AtomicOrdering::SeqCst);
        notify.notify_waiters();

        tokio::time::timeout(Duration::from_millis(500), waiter)
            .await
            .expect("cancel waiter must wake promptly")
            .expect("cancel waiter task must not panic");
    }
}
