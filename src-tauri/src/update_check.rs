use std::cmp::Ordering;
use std::fs;
use std::io::{BufWriter, Read, Write};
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
const GITHUB_RELEASES_FALLBACK_URL: &str =
    "https://github.com/BowenXiao1229/orion-studio/releases";
const CACHE_TTL: Duration = Duration::from_secs(6 * 60 * 60);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(8);
const DOWNLOAD_CONNECT_TIMEOUT: Duration = Duration::from_secs(20);
const DOWNLOAD_CHUNK_TIMEOUT: Duration = Duration::from_secs(45);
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

fn update_cache() -> &'static Mutex<Option<CachedUpdate>> {
    UPDATE_CACHE.get_or_init(|| Mutex::new(None))
}

fn read_cached_update(now: Instant, ttl: Duration) -> Option<GithubUpdateInfo> {
    let guard = update_cache().lock().ok()?;
    let cached = guard.as_ref()?;
    if now.saturating_duration_since(cached.fetched_at) < ttl {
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
    {
        return Err("下载返回了网页或错误页面而非安装包文件".to_string());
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

fn select_preferred_asset_for_os(
    assets: &[GithubReleaseAsset],
    release_url: &str,
    target_os: &str,
) -> SelectedReleaseAsset {
    let make_selected = |asset: &GithubReleaseAsset| SelectedReleaseAsset {
        download_url: asset.browser_download_url.trim().to_string(),
        asset_name: asset.name.trim().to_string(),
        asset_size: asset.size,
        asset_sha256: parse_sha256_digest(asset.digest.as_deref()),
        can_direct_install: true,
    };

    if target_os.eq_ignore_ascii_case("macos") {
        let valid_dmg_assets: Vec<&GithubReleaseAsset> = assets
            .iter()
            .filter(|asset| {
                let name = asset.name.trim().to_ascii_lowercase();
                let url = asset.browser_download_url.trim();
                name.ends_with(".dmg") && !url.is_empty()
            })
            .collect();

        if let Some(arm_dmg) = valid_dmg_assets.iter().find(|asset| {
            let lower = asset.name.to_ascii_lowercase();
            lower.contains("aarch64") || lower.contains("arm64")
        }) {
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
    } else if target_os.eq_ignore_ascii_case("windows") {
        let valid_exe_assets: Vec<&GithubReleaseAsset> = assets
            .iter()
            .filter(|asset| {
                let name = asset.name.trim().to_ascii_lowercase();
                let url = asset.browser_download_url.trim();
                name.ends_with(".exe") && !url.is_empty()
            })
            .collect();

        if let Some(setup_x64) = valid_exe_assets.iter().find(|asset| {
            let lower = asset.name.to_ascii_lowercase();
            lower.contains("setup") && lower.contains("x64")
        }) {
            return make_selected(setup_x64);
        }

        if let Some(setup_exe) = valid_exe_assets
            .iter()
            .find(|asset| asset.name.to_ascii_lowercase().contains("setup"))
        {
            return make_selected(setup_exe);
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

fn select_preferred_asset(assets: &[GithubReleaseAsset], release_url: &str) -> SelectedReleaseAsset {
    select_preferred_asset_for_os(assets, release_url, std::env::consts::OS)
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

fn cleanup_updates_dir(updates_dir: &Path, keep_filename: Option<&str>) {
    let Ok(entries) = fs::read_dir(updates_dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        if let Some(keep) = keep_filename {
            if name_str == keep {
                continue;
            }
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
        cleanup_updates_dir(&updates_dir, None);
    }
}

/// Check GitHub Releases for a newer version of Orion Studio (Open-Source Edition).
/// Caches successful checks in memory for 6 hours unless `force == Some(true)`.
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

    let client = reqwest::Client::builder()
        .timeout(REQUEST_TIMEOUT)
        .build()
        .map_err(|e| format!("Failed to build HTTP client: {e}"))?;

    let response = client
        .get(GITHUB_LATEST_RELEASE_URL)
        .header(reqwest::header::USER_AGENT, user_agent)
        .header(reqwest::header::ACCEPT, "application/vnd.github+json")
        .send()
        .await
        .map_err(|e| format!("GitHub update check request failed: {e}"))?;

    let status = response.status();
    if !status.is_success() {
        return Err(format!(
            "GitHub Releases API returned HTTP {}",
            status.as_u16()
        ));
    }

    let release = response
        .json::<GithubReleaseResponse>()
        .await
        .map_err(|e| format!("Failed to parse GitHub release metadata: {e}"))?;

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

async fn run_update_pipeline(
    app: AppHandle,
    cache_dir: PathBuf,
    cancel_slot: Arc<Mutex<Option<Arc<AtomicBool>>>>,
    cancel_flag: Arc<AtomicBool>,
    input: StartUpdateInput,
) {
    let _slot_guard = UpdateSlotGuard { slot: cancel_slot };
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

    let final_path = updates_dir.join(&safe_filename);
    let part_path = updates_dir.join(format!("{safe_filename}.part"));
    cleanup_updates_dir(&updates_dir, Some(&safe_filename));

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
        let _ = fs::remove_file(&part_path);
        emit_update_progress(
            &app,
            "downloading",
            &current_version,
            &target_version,
            &safe_filename,
            0,
            input.expected_size,
            0.0,
            0,
            "正在连接下载源…",
            None,
        );

        let user_agent = format!("OrionStudio/{current_version}");
        let redirect_policy = reqwest::redirect::Policy::custom(|attempt| {
            if attempt.previous().len() >= 8 {
                attempt.error("Too many redirects while downloading update")
            } else if !is_trusted_download_url(attempt.url().as_str()) {
                attempt.error("Blocked untrusted redirect host during update download")
            } else {
                attempt.follow()
            }
        });

        let client = match reqwest::Client::builder()
            .connect_timeout(DOWNLOAD_CONNECT_TIMEOUT)
            .redirect(redirect_policy)
            .user_agent(user_agent)
            .build()
        {
            Ok(c) => c,
            Err(e) => {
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
                    &format!("初始化下载客户端失败: {e}"),
                    None,
                );
                return;
            }
        };

        let mut response = match client.get(input.download_url.trim()).send().await {
            Ok(resp) => resp,
            Err(e) => {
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
                    &format!("下载请求失败: {e}"),
                    None,
                );
                return;
            }
        };

        if !response.status().is_success() {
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
                &format!("下载服务器返回 HTTP {}", response.status().as_u16()),
                None,
            );
            return;
        }

        if let Some(content_type) = response
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
        {
            if content_type.to_ascii_lowercase().contains("text/html") {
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
                    "下载链接返回了 HTML 页面而非二进制安装包",
                    None,
                );
                return;
            }
        }

        let server_content_length = response.content_length();
        let total_bytes = server_content_length.unwrap_or(input.expected_size);
        if total_bytes > MAX_INSTALLER_BYTES {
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

        let file = match fs::File::create(&part_path) {
            Ok(f) => f,
            Err(e) => {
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
                    &format!("创建临时下载文件失败: {e}"),
                    None,
                );
                return;
            }
        };
        let mut writer = BufWriter::with_capacity(64 * 1024, file);
        let mut hasher = Sha256::new();
        let mut header_prefix = Vec::with_capacity(128);

        let mut downloaded_bytes: u64 = 0;
        let started_at = Instant::now();
        let mut last_emit_at = Instant::now();
        let mut last_emit_bytes: u64 = 0;
        let mut smoothed_speed: f64 = 0.0;

        loop {
            if cancel_flag.load(AtomicOrdering::SeqCst) {
                drop(writer);
                let _ = fs::remove_file(&part_path);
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

            let chunk_res = tokio::time::timeout(DOWNLOAD_CHUNK_TIMEOUT, response.chunk()).await;
            let chunk = match chunk_res {
                Ok(Ok(Some(bytes))) => bytes,
                Ok(Ok(None)) => break,
                Ok(Err(e)) => {
                    drop(writer);
                    let _ = fs::remove_file(&part_path);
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
                        &format!("下载流中断: {e}"),
                        None,
                    );
                    return;
                }
                Err(_) => {
                    drop(writer);
                    let _ = fs::remove_file(&part_path);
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
                        "下载超时，请检查网络连接后重试",
                        None,
                    );
                    return;
                }
            };

            if downloaded_bytes.saturating_add(chunk.len() as u64) > MAX_INSTALLER_BYTES {
                drop(writer);
                let _ = fs::remove_file(&part_path);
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

            if header_prefix.len() < 128 {
                let take = (128 - header_prefix.len()).min(chunk.len());
                header_prefix.extend_from_slice(&chunk[..take]);
            }
            hasher.update(&chunk);

            if let Err(e) = writer.write_all(&chunk) {
                drop(writer);
                let _ = fs::remove_file(&part_path);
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
                let total_elapsed = now.saturating_duration_since(started_at).as_secs_f64();
                let inst_speed = if elapsed_since_emit.as_secs_f64() > 0.02 {
                    bytes_since_emit as f64 / elapsed_since_emit.as_secs_f64()
                } else if total_elapsed > 0.01 {
                    downloaded_bytes as f64 / total_elapsed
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
            let _ = fs::remove_file(&part_path);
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
            let _ = fs::remove_file(&part_path);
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

        let mut verify_err: Option<String> = None;
        if downloaded_bytes == 0 {
            verify_err = Some("下载的安装包为空".to_string());
        } else if let Some(cl) = server_content_length {
            if downloaded_bytes != cl {
                verify_err = Some(format!(
                    "安装包下载不完整（服务器声明 {cl} 字节，实际接收 {downloaded_bytes} 字节）"
                ));
            }
        }
        if verify_err.is_none()
            && input.expected_size > 0
            && server_content_length.map_or(true, |cl| cl == input.expected_size)
            && downloaded_bytes != input.expected_size
        {
            verify_err = Some(format!(
                "安装包大小与 Release 元数据不匹配（期望 {} 字节，实际 {} 字节）",
                input.expected_size, downloaded_bytes
            ));
        }
        if verify_err.is_none() && cfg!(target_os = "macos") && downloaded_bytes < MIN_MACOS_DMG_BYTES {
            verify_err = Some("DMG 安装镜像体积异常，请重试或改用浏览器下载".to_string());
        }
        if verify_err.is_none() {
            if let Err(e) = verify_installer_header(&header_prefix, std::env::consts::OS) {
                verify_err = Some(e);
            }
        }
        if verify_err.is_none() {
            if let Some(expected_hash) = expected_sha256.as_deref() {
                let actual_hash = hex::encode(hasher.finalize());
                if !actual_hash.eq_ignore_ascii_case(expected_hash) {
                    verify_err = Some("安装包 SHA-256 校验失败，请重试下载".to_string());
                }
            }
        }

        if let Some(err_msg) = verify_err {
            let _ = fs::remove_file(&part_path);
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

        #[cfg(target_os = "windows")]
        if final_path.exists() {
            let _ = fs::remove_file(&final_path);
        }

        if let Err(e) = fs::rename(&part_path, &final_path) {
            let _ = fs::remove_file(&part_path);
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
}
