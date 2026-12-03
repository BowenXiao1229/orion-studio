use std::cmp::Ordering;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

const GITHUB_LATEST_RELEASE_URL: &str =
    "https://api.github.com/repos/BowenXiao1229/orion-studio/releases/latest";
const GITHUB_RELEASES_FALLBACK_URL: &str =
    "https://github.com/BowenXiao1229/orion-studio/releases";
const CACHE_TTL: Duration = Duration::from_secs(6 * 60 * 60);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(8);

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
}

#[derive(Debug, Clone, Deserialize)]
struct GithubReleaseAsset {
    #[serde(default)]
    name: String,
    #[serde(default)]
    browser_download_url: String,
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

fn select_preferred_download_url_for_os(
    assets: &[GithubReleaseAsset],
    release_url: &str,
    target_os: &str,
) -> String {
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
            return arm_dmg.browser_download_url.trim().to_string();
        }

        if let Some(universal_dmg) = valid_dmg_assets
            .iter()
            .find(|asset| asset.name.to_ascii_lowercase().contains("universal"))
        {
            return universal_dmg.browser_download_url.trim().to_string();
        }

        if let Some(first_dmg) = valid_dmg_assets.first() {
            return first_dmg.browser_download_url.trim().to_string();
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
            return setup_x64.browser_download_url.trim().to_string();
        }

        if let Some(setup_exe) = valid_exe_assets
            .iter()
            .find(|asset| asset.name.to_ascii_lowercase().contains("setup"))
        {
            return setup_exe.browser_download_url.trim().to_string();
        }

        if let Some(first_exe) = valid_exe_assets.first() {
            return first_exe.browser_download_url.trim().to_string();
        }
    }

    if !release_url.trim().is_empty() {
        release_url.trim().to_string()
    } else {
        GITHUB_RELEASES_FALLBACK_URL.to_string()
    }
}

fn select_preferred_download_url(assets: &[GithubReleaseAsset], release_url: &str) -> String {
    select_preferred_download_url_for_os(assets, release_url, std::env::consts::OS)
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

    let download_url = select_preferred_download_url(&release.assets, &release_url);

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
        download_url,
        published_at,
    }
}

/// Check GitHub Releases for a newer version of Orion Studio (Open-Source Edition).
/// Caches successful checks in memory for 6 hours unless `force == Some(true)`.
#[tauri::command]
pub async fn app_check_github_update(force: Option<bool>) -> Result<GithubUpdateInfo, String> {
    let force_refresh = force.unwrap_or(false);
    let now = Instant::now();

    if !force_refresh {
        if let Some(cached) = read_cached_update(now, CACHE_TTL) {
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
    Ok(info)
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
        let release_url = "https://github.com/BowenXiao1229/orion-studio/releases/tag/v1.6.0";
        let assets = vec![
            GithubReleaseAsset {
                name: "Orion Studio_1.6.0_x64.msi".to_string(),
                browser_download_url: "https://example.com/app.msi".to_string(),
            },
            GithubReleaseAsset {
                name: "Orion Studio_1.6.0_x64-setup.exe".to_string(),
                browser_download_url: "https://example.com/setup-x64.exe".to_string(),
            },
            GithubReleaseAsset {
                name: "Orion Studio_1.6.0_x64.dmg".to_string(),
                browser_download_url: "https://example.com/app-x64.dmg".to_string(),
            },
            GithubReleaseAsset {
                name: "Orion Studio_1.6.0_aarch64.dmg".to_string(),
                browser_download_url: "https://example.com/app-aarch64.dmg".to_string(),
            },
            GithubReleaseAsset {
                name: "checksums.txt".to_string(),
                browser_download_url: "https://example.com/checksums.txt".to_string(),
            },
        ];

        assert_eq!(
            select_preferred_download_url_for_os(&assets, release_url, "windows"),
            "https://example.com/setup-x64.exe"
        );
        assert_eq!(
            select_preferred_download_url_for_os(&assets, release_url, "macos"),
            "https://example.com/app-aarch64.dmg"
        );

        let no_installer = vec![GithubReleaseAsset {
            name: "source.tar.gz".to_string(),
            browser_download_url: "https://example.com/source.tar.gz".to_string(),
        }];
        assert_eq!(
            select_preferred_download_url_for_os(&no_installer, release_url, "windows"),
            release_url
        );
        assert_eq!(
            select_preferred_download_url_for_os(&no_installer, release_url, "macos"),
            release_url
        );
    }

    #[test]
    fn build_update_info_handles_release_flags_and_fields() {
        let release = GithubReleaseResponse {
            tag_name: "v1.6.0".to_string(),
            name: Some("Orion Studio v1.6.0".to_string()),
            body: Some("- Cross-platform release".to_string()),
            html_url: "https://github.com/BowenXiao1229/orion-studio/releases/tag/v1.6.0".to_string(),
            published_at: Some("2026-12-03T12:00:00Z".to_string()),
            draft: false,
            prerelease: false,
            assets: vec![
                GithubReleaseAsset {
                    name: "Orion Studio_1.6.0_x64-setup.exe".to_string(),
                    browser_download_url: "https://github.com/BowenXiao1229/orion-studio/releases/download/v1.6.0/Orion.Studio_1.6.0_x64-setup.exe".to_string(),
                },
                GithubReleaseAsset {
                    name: "Orion Studio_1.6.0_aarch64.dmg".to_string(),
                    browser_download_url: "https://github.com/BowenXiao1229/orion-studio/releases/download/v1.6.0/Orion.Studio_1.6.0_aarch64.dmg".to_string(),
                },
            ],
        };

        let info = build_update_info("1.5.8", &release);
        assert!(info.has_update);
        assert_eq!(info.current_version, "1.5.8");
        assert_eq!(info.latest_version, "1.6.0");
        assert_eq!(info.release_name, "Orion Studio v1.6.0");
        assert_eq!(info.release_notes, "- Cross-platform release");
        #[cfg(target_os = "windows")]
        assert!(info.download_url.ends_with("-setup.exe"));
        #[cfg(target_os = "macos")]
        assert!(info.download_url.ends_with("_aarch64.dmg"));

        // Draft or prerelease flagged releases must never trigger auto-update banner
        let mut prerelease = release.clone();
        prerelease.prerelease = true;
        assert!(!build_update_info("1.5.8", &prerelease).has_update);

        let mut draft = release;
        draft.draft = true;
        assert!(!build_update_info("1.5.8", &draft).has_update);
    }
}
