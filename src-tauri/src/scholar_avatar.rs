use std::collections::HashSet;
use std::fs;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use anyhow::{anyhow, Context, Result};
use base64::Engine as _;
use reqwest::{redirect, Client, Url};
use serde::Deserialize;
use serde_json::Value;
use tauri::{AppHandle, State};
use uuid::Uuid;

use crate::ai_provider;
use crate::codex_service::CodexExecRequest;
use crate::core_commands::scholars::scholar_update_avatar_inner;
use crate::core_models::{
    Scholar, ScholarAvatarCandidate, ScholarAvatarResolveInput, ScholarAvatarResolveResult,
};
use crate::db;
use crate::openalex;
use crate::pubmed;
use crate::state::AppState;

const BROWSER_UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";
const MAX_AVATAR_DOWNLOAD_BYTES: usize = 5_000_000;
const MIN_AVATAR_DOWNLOAD_BYTES: usize = 1_200;
const MAX_HTML_FETCH_BYTES: usize = 450_000;

fn orion_app_ua() -> String {
    format!(
        "OrionStudio/{} (https://github.com/BowenXiao1229/orion-studio; academic-research-workbench)",
        env!("CARGO_PKG_VERSION")
    )
}

fn is_forbidden_ipv4(ip: Ipv4Addr) -> bool {
    let octets = ip.octets();
    ip.is_private()
        || ip.is_loopback()
        || ip.is_link_local()
        || ip.is_broadcast()
        || ip.is_documentation()
        || ip.is_unspecified()
        || ip.is_multicast()
        // CGNAT 100.64.0.0/10
        || (octets[0] == 100 && (octets[1] & 0b1100_0000) == 64)
        // Reserved 240.0.0.0/4 & 0.0.0.0/8
        || octets[0] == 0
        || octets[0] >= 240
}

fn is_forbidden_ipv6(ip: Ipv6Addr) -> bool {
    if let Some(v4) = ip.to_ipv4_mapped() {
        return is_forbidden_ipv4(v4);
    }
    let seg0 = ip.segments()[0];
    ip.is_loopback()
        || ip.is_unspecified()
        || ip.is_multicast()
        // Unique local fc00::/7
        || (seg0 & 0xfe00) == 0xfc00
        // Link-local unicast fe80::/10
        || (seg0 & 0xffc0) == 0xfe80
        // Site-local deprecated fec0::/10
        || (seg0 & 0xffc0) == 0xfec0
}

fn is_forbidden_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_forbidden_ipv4(v4),
        IpAddr::V6(v6) => is_forbidden_ipv6(v6),
    }
}

/// Strict SSRF gate for external URLs (scholar homepages, AI-suggested institution URLs, and image URLs).
/// Rejects non-HTTP(S), credentials in URL, unsafe ports, private/loopback/link-local IPs, and internal hosts.
pub fn is_safe_public_url(raw: &str) -> bool {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 2048 {
        return false;
    }
    if trimmed.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return false;
    }
    let Ok(parsed) = Url::parse(trimmed) else {
        return false;
    };
    if !matches!(parsed.scheme(), "http" | "https") {
        return false;
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return false;
    }
    if let Some(port) = parsed.port() {
        if !matches!(port, 80 | 443 | 8080 | 8443) {
            return false;
        }
    }
    let Some(host_raw) = parsed.host_str() else {
        return false;
    };
    let host = host_raw
        .trim_start_matches('[')
        .trim_end_matches(']')
        .trim_end_matches('.')
        .to_ascii_lowercase();
    if host.is_empty() {
        return false;
    }
    if let Ok(ip) = host.parse::<IpAddr>() {
        return !is_forbidden_ip(ip);
    }
    if host == "localhost"
        || host.ends_with(".localhost")
        || host.ends_with(".local")
        || host.ends_with(".internal")
        || host.ends_with(".localdomain")
        || host.ends_with(".home.arpa")
        || host.ends_with(".lan")
        || host.ends_with(".intranet")
        || !host.contains('.')
    {
        return false;
    }
    true
}

fn has_env_proxy_configured() -> bool {
    for key in [
        "HTTPS_PROXY",
        "https_proxy",
        "HTTP_PROXY",
        "http_proxy",
        "ALL_PROXY",
        "all_proxy",
    ] {
        if std::env::var(key)
            .ok()
            .is_some_and(|v| !v.trim().is_empty())
        {
            return true;
        }
    }
    false
}

/// Performs bounded DNS resolution check against SSRF/DNS-rebinding when direct networking is used.
async fn verify_url_safe_to_fetch(raw_url: &str) -> Result<()> {
    if !is_safe_public_url(raw_url) {
        return Err(anyhow!("URL 未通过公网安全校验"));
    }
    if has_env_proxy_configured() {
        return Ok(());
    }
    let parsed = Url::parse(raw_url.trim()).context("URL 解析失败")?;
    let host = parsed
        .host_str()
        .ok_or_else(|| anyhow!("URL 缺少主机名"))?
        .trim_start_matches('[')
        .trim_end_matches(']');
    if let Ok(ip) = host.parse::<IpAddr>() {
        if is_forbidden_ip(ip) {
            return Err(anyhow!("禁止访问内网或保留 IP"));
        }
        return Ok(());
    }
    let port = parsed.port_or_known_default().unwrap_or(443);
    if let Ok(Ok(addrs)) =
        tokio::time::timeout(Duration::from_secs(3), tokio::net::lookup_host((host, port))).await
    {
        for sock in addrs {
            if is_forbidden_ip(sock.ip()) {
                return Err(anyhow!("域名解析到内网或保留 IP，已拦截"));
            }
        }
    }
    Ok(())
}

fn build_http_client(timeout_secs: u64, browser_ua: bool) -> Result<Client> {
    let policy = redirect::Policy::custom(|attempt| {
        if attempt.previous().len() >= 4 {
            return attempt.error("Too many redirects");
        }
        if !is_safe_public_url(attempt.url().as_str()) {
            return attempt.error("Blocked unsafe redirect target");
        }
        attempt.follow()
    });
    Client::builder()
        .user_agent(if browser_ua {
            BROWSER_UA.to_string()
        } else {
            orion_app_ua()
        })
        .redirect(policy)
        .connect_timeout(Duration::from_secs(timeout_secs.min(5)))
        .timeout(Duration::from_secs(timeout_secs))
        .build()
        .context("Failed to create HTTP client for scholar avatar")
}

pub fn fnv1a_hex(input: &str) -> String {
    let mut hash: u64 = 0xcbf29ce484222325;
    for b in input.as_bytes() {
        hash ^= *b as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    format!("{hash:016x}")
}

fn avatars_cache_dir(state: &AppState) -> Result<PathBuf> {
    let dir = state.cache_dir.join("avatars");
    fs::create_dir_all(&dir)?;
    Ok(dir)
}

fn cache_key_for_input(input: &ScholarAvatarResolveInput) -> String {
    if let Some(ref sid) = input.scholar_id {
        let trimmed = sid.trim();
        if !trimmed.is_empty() {
            return format!("scholar_{}", fnv1a_hex(trimmed));
        }
    }
    let norm = format!(
        "{}|{}|{}|{}",
        input.name.trim().to_ascii_lowercase(),
        input.chinese_name.as_deref().unwrap_or("").trim(),
        input.affiliation.as_deref().unwrap_or("").trim().to_ascii_lowercase(),
        input.orcid.as_deref().unwrap_or("").trim().to_ascii_uppercase(),
    );
    format!("cand_{}", fnv1a_hex(&norm))
}

fn find_cached_avatar(dir: &Path, stem: &str) -> Option<PathBuf> {
    for ext in ["jpg", "png", "webp", "gif"] {
        let p = dir.join(format!("{stem}.{ext}"));
        if p.is_file() {
            if let Ok(meta) = fs::metadata(&p) {
                if meta.len() >= 1_000 {
                    return Some(p);
                }
            }
        }
    }
    None
}

fn remove_cached_avatar_files(dir: &Path, stem: &str) {
    for ext in ["jpg", "png", "webp", "gif"] {
        let p = dir.join(format!("{stem}.{ext}"));
        if p.exists() {
            let _ = fs::remove_file(&p);
        }
    }
}

/// Validates image bytes by magic header and returns canonical extension (`"jpg" | "png" | "webp" | "gif"`).
pub fn detect_image_extension(bytes: &[u8]) -> Option<&'static str> {
    if bytes.len() < 12 {
        return None;
    }
    if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        return Some("jpg");
    }
    if bytes.starts_with(&[0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]) {
        return Some("png");
    }
    if bytes.starts_with(b"RIFF") && &bytes[8..12] == b"WEBP" {
        return Some("webp");
    }
    if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        return Some("gif");
    }
    None
}

/// Parses raster image pixel dimensions `(width, height)` for PNG / JPEG / WebP / GIF without extra crates.
pub fn parse_image_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    if bytes.len() >= 24
        && bytes.starts_with(&[0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A])
        && &bytes[12..16] == b"IHDR"
    {
        let w = u32::from_be_bytes([bytes[16], bytes[17], bytes[18], bytes[19]]);
        let h = u32::from_be_bytes([bytes[20], bytes[21], bytes[22], bytes[23]]);
        return (w > 0 && h > 0).then_some((w, h));
    }

    if bytes.len() >= 10 && (bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a")) {
        let w = u16::from_le_bytes([bytes[6], bytes[7]]) as u32;
        let h = u16::from_le_bytes([bytes[8], bytes[9]]) as u32;
        return (w > 0 && h > 0).then_some((w, h));
    }

    if bytes.len() >= 30 && bytes.starts_with(b"RIFF") && &bytes[8..12] == b"WEBP" {
        match &bytes[12..16] {
            b"VP8X" => {
                let w = 1
                    + ((bytes[24] as u32)
                        | ((bytes[25] as u32) << 8)
                        | ((bytes[26] as u32) << 16));
                let h = 1
                    + ((bytes[27] as u32)
                        | ((bytes[28] as u32) << 8)
                        | ((bytes[29] as u32) << 16));
                return (w > 0 && h > 0).then_some((w, h));
            }
            b"VP8 " => {
                if bytes[23] == 0x9D && bytes[24] == 0x01 && bytes[25] == 0x2A {
                    let w = (u16::from_le_bytes([bytes[26], bytes[27]]) & 0x3FFF) as u32;
                    let h = (u16::from_le_bytes([bytes[28], bytes[29]]) & 0x3FFF) as u32;
                    return (w > 0 && h > 0).then_some((w, h));
                }
            }
            b"VP8L" => {
                if bytes[20] == 0x2F {
                    let bits = u32::from_le_bytes([bytes[21], bytes[22], bytes[23], bytes[24]]);
                    let w = (bits & 0x3FFF) + 1;
                    let h = ((bits >> 14) & 0x3FFF) + 1;
                    return (w > 0 && h > 0).then_some((w, h));
                }
            }
            _ => {}
        }
    }

    if bytes.len() >= 4 && bytes[0] == 0xFF && bytes[1] == 0xD8 {
        let mut i = 2usize;
        while i + 1 < bytes.len() {
            if bytes[i] != 0xFF {
                i += 1;
                continue;
            }
            while i < bytes.len() && bytes[i] == 0xFF {
                i += 1;
            }
            if i >= bytes.len() {
                break;
            }
            let marker = bytes[i];
            i += 1;
            if marker == 0xD9 || marker == 0xDA {
                break;
            }
            if marker == 0x01 || (0xD0..=0xD8).contains(&marker) {
                continue;
            }
            if i + 1 >= bytes.len() {
                break;
            }
            let seg_len = u16::from_be_bytes([bytes[i], bytes[i + 1]]) as usize;
            if seg_len < 2 || i + seg_len > bytes.len() {
                break;
            }
            let is_sof = matches!(
                marker,
                0xC0 | 0xC1
                    | 0xC2
                    | 0xC3
                    | 0xC5
                    | 0xC6
                    | 0xC7
                    | 0xC9
                    | 0xCA
                    | 0xCB
                    | 0xCD
                    | 0xCE
                    | 0xCF
            );
            if is_sof && seg_len >= 7 && i + 7 <= bytes.len() {
                let h = u16::from_be_bytes([bytes[i + 3], bytes[i + 4]]) as u32;
                let w = u16::from_be_bytes([bytes[i + 5], bytes[i + 6]]) as u32;
                return (w > 0 && h > 0).then_some((w, h));
            }
            i += seg_len;
        }
    }

    None
}

/// Validates downloaded image payload by Content-Type, byte size, magic header, and portrait dimensions/aspect ratio.
pub fn validate_portrait_image_bytes(
    bytes: &[u8],
    content_type: Option<&str>,
    strict_portrait_ratio: bool,
) -> Result<&'static str> {
    if let Some(raw_ct) = content_type {
        let ct = raw_ct
            .split(';')
            .next()
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();
        if !ct.is_empty() {
            let allowed = matches!(
                ct.as_str(),
                "image/jpeg"
                    | "image/jpg"
                    | "image/pjpeg"
                    | "image/png"
                    | "image/webp"
                    | "image/gif"
                    | "application/octet-stream"
                    | "binary/octet-stream"
            );
            if !allowed {
                return Err(anyhow!("不支持的图片 Content-Type: {ct}"));
            }
        }
    }

    let min_bytes = if strict_portrait_ratio {
        MIN_AVATAR_DOWNLOAD_BYTES
    } else {
        400
    };
    if bytes.len() < min_bytes || bytes.len() > MAX_AVATAR_DOWNLOAD_BYTES {
        return Err(anyhow!("图片文件大小超出允许范围 ({} bytes)", bytes.len()));
    }

    let ext = detect_image_extension(bytes)
        .ok_or_else(|| anyhow!("下载内容不是有效的 JPG/PNG/WebP/GIF 图片"))?;

    if strict_portrait_ratio {
        if let Some((w, h)) = parse_image_dimensions(bytes) {
            if w < 64 || h < 64 {
                return Err(anyhow!("图片尺寸过小 ({w}x{h})，疑似小图标/占位图"));
            }
            if w > 6000 || h > 6000 {
                return Err(anyhow!("图片尺寸过大 ({w}x{h})"));
            }
            let ratio = (w as f64) / (h as f64);
            if !(0.40..=2.20).contains(&ratio) {
                return Err(anyhow!(
                    "图片纵横比异常 ({w}x{h}, ratio={ratio:.2})，疑似横幅/条幅"
                ));
            }
            if ext == "png" && ratio > 1.85 && h < 140 {
                return Err(anyhow!("窄横幅 PNG ({w}x{h})，疑似网站 Logo/文字条"));
            }
        }
    }

    Ok(ext)
}

/// Rewrites global Bing thumbnail host (`tsN.mm.bing.net`) to CN-accessible `tseN-mm.cn.bing.net`.
pub fn rewrite_bing_thumb_cn(url: &str) -> Option<String> {
    let prefixes = [
        ("https://ts1.mm.bing.net/", "https://tse1-mm.cn.bing.net/"),
        ("https://ts2.mm.bing.net/", "https://tse2-mm.cn.bing.net/"),
        ("https://ts3.mm.bing.net/", "https://tse3-mm.cn.bing.net/"),
        ("https://ts4.mm.bing.net/", "https://tse4-mm.cn.bing.net/"),
        ("http://ts1.mm.bing.net/", "https://tse1-mm.cn.bing.net/"),
        ("http://ts2.mm.bing.net/", "https://tse2-mm.cn.bing.net/"),
        ("http://ts3.mm.bing.net/", "https://tse3-mm.cn.bing.net/"),
        ("http://ts4.mm.bing.net/", "https://tse4-mm.cn.bing.net/"),
    ];
    for (from, to) in prefixes {
        if let Some(rest) = url.strip_prefix(from) {
            return Some(format!("{to}{rest}"));
        }
    }
    None
}

fn unescape_html_basic(raw: &str) -> String {
    raw.replace("&quot;", "\"")
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&#39;", "'")
        .replace("&#x27;", "'")
        .replace("\\u0026", "&")
        .replace("\\/", "/")
}

pub fn looks_like_bad_image_url(url: &str) -> bool {
    if !is_safe_public_url(url) {
        return true;
    }
    let lc = url.to_ascii_lowercase();
    let path_only = lc.split('?').next().unwrap_or(&lc);
    for ext in [".svg", ".ico", ".bmp", ".tif", ".tiff", ".pdf", ".mp4", ".webm"] {
        if path_only.ends_with(ext) || lc.contains(&format!("{ext}?")) {
            return true;
        }
    }
    for bad in [
        "favicon",
        "logo",
        "banner",
        "sprite",
        "placeholder",
        "default-avatar",
        "default_avatar",
        "default_blue",
        "default_head",
        "default_photo",
        "default_doctor",
        "no_photo",
        "nophoto",
        "no-image",
        "noimage",
        "nopic",
        "blank.gif",
        "spacer.gif",
        "pixel.gif",
        "1x1",
        "badge",
        "seal",
        "emblem",
        "crest",
        "coat_of_arms",
        "xiaohui",
        "yuanhui",
        "guohui",
        "danghui",
        "qrcode",
        "qr_code",
        "qr-code",
        "erweima",
        "/ewm",
        "ewm.",
        "weixin",
        "wechat",
        "weibo",
        "douyin",
        "tiktok",
        "conac.cn",
        "jiucuo",
        "zfwz",
        "beian",
        "ghs.png",
        "gov_icon",
        "order.gif",
        "loading.gif",
        "spinner",
        "captcha",
        "verifycode",
        "watermark",
        "shuiyin",
        "/icons/",
        "icon_",
        "_icon.",
        "-icon.",
        "header_bg",
        "footer_bg",
        "nav_bg",
        "top_bg",
        "slider",
        "carousel",
        "share_",
        "search_btn",
    ] {
        if lc.contains(bad) {
            return true;
        }
    }
    false
}

fn resolve_relative_url(base_url: &str, raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.starts_with("data:")
        || trimmed.starts_with("javascript:")
        || trimmed.starts_with('#')
    {
        return None;
    }
    if let Ok(base) = Url::parse(base_url) {
        if let Ok(joined) = base.join(trimmed) {
            if matches!(joined.scheme(), "http" | "https") {
                return Some(joined.into());
            }
        }
    }
    if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
        return Some(trimmed.to_string());
    }
    if trimmed.starts_with("//") {
        return Some(format!("https:{trimmed}"));
    }
    None
}

fn extract_attr_value(tag: &str, attr_name: &str) -> Option<String> {
    let lower = tag.to_ascii_lowercase();
    let needle = format!("{attr_name}=");
    let mut start = 0usize;
    while let Some(rel) = lower[start..].find(&needle) {
        let pos = start + rel;
        let prev_ok = pos == 0
            || matches!(
                lower.as_bytes()[pos - 1],
                b' ' | b'\t' | b'\n' | b'\r' | b'<'
            );
        if !prev_ok {
            start = pos + needle.len();
            continue;
        }
        let after = tag[pos + needle.len()..].trim_start();
        if let Some(first) = after.chars().next() {
            if first == '"' || first == '\'' {
                let rest = &after[1..];
                if let Some(end) = rest.find(first) {
                    return Some(unescape_html_basic(&rest[..end]));
                }
            } else {
                let end = after
                    .find(|c: char| c.is_whitespace() || c == '>')
                    .unwrap_or(after.len());
                return Some(unescape_html_basic(&after[..end]));
            }
        }
        break;
    }
    None
}

// ============================================================
// Affiliation, Name & Chinese Scholar Identity Helpers
// ============================================================

#[derive(Debug, Clone)]
struct EffectiveAvatarContext {
    name: String,
    chinese_name: Option<String>,
    affiliation: Option<String>,
    institution_zh: Option<String>,
    research_focus: Option<String>,
    department_zh: Option<String>,
    orcid: Option<String>,
    openalex_id: Option<String>,
    homepage_url: Option<String>,
    distinctive_inst_tokens: Vec<String>,
    distinctive_focus_tokens: Vec<String>,
}

/// Extracts the primary institution/hospital/university from a multi-segment affiliation string,
/// avoiding the bug where `split(',').next()` truncates `"Department of ..., Example University"` to just the department.
pub fn extract_primary_institution(affiliation: &str) -> String {
    let trimmed = affiliation.trim();
    if trimmed.is_empty() {
        return String::new();
    }

    const INST_HINTS: &[&str] = &[
        "university",
        "hospital",
        "institute",
        "college",
        "academy",
        "clinic",
        "medical center",
        "medical centre",
        "research",
        "school of medicine",
        "大学",
        "医院",
        "研究所",
        "学院",
        "医学中心",
        "科学院",
    ];
    const DEPT_PREFIXES: &[&str] = &[
        "department of ",
        "dept. of ",
        "dept of ",
        "division of ",
        "section of ",
        "center for ",
        "centre for ",
    ];

    let segments: Vec<&str> = trimmed
        .split([',', ';', '；'])
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect();

    if segments.is_empty() {
        return String::new();
    }

    let mut inst_segments: Vec<&str> = Vec::new();
    for seg in &segments {
        let lc = seg.to_ascii_lowercase();
        let is_dept_only = DEPT_PREFIXES.iter().any(|p| lc.starts_with(p))
            && !INST_HINTS.iter().any(|h| lc.contains(h));
        if is_dept_only {
            continue;
        }
        if INST_HINTS.iter().any(|h| lc.contains(h)) {
            inst_segments.push(*seg);
        }
    }

    let chosen = if !inst_segments.is_empty() {
        inst_segments.into_iter().take(2).collect::<Vec<_>>().join(" ")
    } else if segments.len() >= 2
        && DEPT_PREFIXES
            .iter()
            .any(|p| segments[0].to_ascii_lowercase().starts_with(p))
    {
        segments[1..].iter().take(2).copied().collect::<Vec<_>>().join(" ")
    } else {
        segments[0].to_string()
    };

    chosen.chars().take(72).collect()
}

fn extract_cjk_institution_stems(raw: &str) -> Vec<String> {
    const GENERIC_CJK: &[&str] = &[
        "医院",
        "大学",
        "学院",
        "医学院",
        "附属医院",
        "第一医院",
        "第二医院",
        "第三医院",
        "第四医院",
        "附属第一医院",
        "附属第二医院",
        "附属第三医院",
        "人民医院",
        "中心医院",
        "中心",
        "研究所",
        "实验室",
        "重点实验室",
        "中国",
        "中华",
        "国家",
        "医学",
        "临床",
        "外科",
        "内科",
        "骨科",
    ];

    let mut out = Vec::new();
    let mut push_stem = |cand: &str| {
        let s = cand.trim();
        let len = s.chars().count();
        if len >= 2
            && pubmed::contains_cjk(s)
            && !GENERIC_CJK.contains(&s)
            && !out.iter().any(|x: &String| x == s)
        {
            out.push(s.to_string());
        }
    };

    for seg in raw.split([',', '，', ';', '；', ' ', '/', '(', ')', '（', '）']) {
        let s = seg.trim();
        if !pubmed::contains_cjk(s) || s.chars().count() < 2 {
            continue;
        }
        push_stem(s);

        if let Some(pos) = s.find("附属") {
            let before = &s[..pos];
            let after = &s[pos + "附属".len()..];
            if before.chars().count() >= 3 {
                push_stem(before);
            }
            if after.chars().count() >= 3 {
                push_stem(after);
            }
        }

        if let Some(pos) = s.find("大学") {
            let uni = &s[..pos + "大学".len()];
            let tail = &s[pos + "大学".len()..];
            if uni.chars().count() >= 4 {
                push_stem(uni);
            }
            if tail.chars().count() >= 3 {
                push_stem(tail);
            }
        }

        if let Some(pos) = s.find("医院") {
            let hosp = &s[..pos + "医院".len()];
            if hosp.chars().count() >= 4 && !hosp.contains("附属") {
                push_stem(hosp);
            }
        }
    }

    out
}

/// Extracts distinctive institution tokens (both English and Chinese stems) while removing
/// generic words (`university`, `hospital`, `department`, `china`, etc.).
pub fn extract_distinctive_institution_tokens(
    affiliation: Option<&str>,
    institution_zh: Option<&str>,
) -> Vec<String> {
    const STOP_EN: &[&str] = &[
        "university",
        "hospital",
        "school",
        "department",
        "dept",
        "division",
        "section",
        "center",
        "centre",
        "institute",
        "institution",
        "college",
        "academy",
        "faculty",
        "clinic",
        "medicine",
        "medical",
        "clinical",
        "health",
        "healthcare",
        "sciences",
        "science",
        "research",
        "laboratory",
        "lab",
        "key",
        "state",
        "national",
        "affiliated",
        "first",
        "second",
        "third",
        "fourth",
        "fifth",
        "people",
        "peoples",
        "general",
        "central",
        "south",
        "north",
        "east",
        "west",
        "china",
        "chinese",
        "usa",
        "united",
        "states",
        "the",
        "and",
        "for",
        "of",
        "in",
        "at",
        "on",
        "surgery",
        "surgical",
        "orthopaedic",
        "orthopaedics",
        "orthopedic",
        "orthopedics",
        "internal",
        "biology",
        "biological",
        "biomedical",
        "engineering",
        "technology",
        "city",
        "province",
        "district",
        "road",
        "street",
        "system",
    ];

    let mut tokens: Vec<String> = Vec::new();
    let mut push_unique = |tok: String| {
        if !tok.is_empty() && !tokens.iter().any(|x| x == &tok) {
            tokens.push(tok);
        }
    };

    if let Some(zh) = institution_zh.map(str::trim).filter(|s| !s.is_empty()) {
        for stem in extract_cjk_institution_stems(zh) {
            push_unique(stem);
        }
    }

    if let Some(aff) = affiliation.map(str::trim).filter(|s| !s.is_empty()) {
        for stem in extract_cjk_institution_stems(aff) {
            push_unique(stem);
        }
        let aff_lc = aff.to_ascii_lowercase();
        for phrase in ["central south university", "peking union", "sun yat-sen", "jiao tong"] {
            if aff_lc.contains(phrase) {
                push_unique(phrase.to_string());
            }
        }
        for raw_tok in aff.split(|c: char| !c.is_ascii_alphanumeric()) {
            let lc = raw_tok.to_ascii_lowercase();
            if lc.len() >= 3 && !STOP_EN.contains(&lc.as_str()) {
                push_unique(lc);
            }
        }
    }

    tokens
}

fn extract_focus_tokens(research_focus: Option<&str>, department_zh: Option<&str>) -> Vec<String> {
    const STOP: &[&str] = &[
        "and", "for", "the", "with", "from", "research", "study", "clinical", "science",
        "medicine", "medical", "department", "surgery", "研究", "方向", "临床", "医学",
    ];
    let mut out = Vec::new();
    for src in [department_zh, research_focus].into_iter().flatten() {
        for tok in src.split(|c: char| !c.is_alphanumeric() && !('\u{4E00}'..='\u{9FFF}').contains(&c))
        {
            let clean = tok.trim();
            if clean.chars().count() < 2 {
                continue;
            }
            let lc = clean.to_ascii_lowercase();
            if STOP.contains(&lc.as_str()) {
                continue;
            }
            if !out.iter().any(|x| x == &lc) {
                out.push(lc);
            }
        }
    }
    out
}

/// Detects whether an English-named scholar likely works at a Chinese institution
/// so we can resolve their Chinese name & Chinese institution before querying Chinese sources.
pub fn looks_like_chinese_scholar(name: &str, affiliation: Option<&str>) -> bool {
    if pubmed::contains_cjk(name) {
        return false;
    }
    let Some(aff) = affiliation.map(str::trim).filter(|s| !s.is_empty()) else {
        return false;
    };
    if pubmed::contains_cjk(aff) {
        return true;
    }
    let lc = aff.to_ascii_lowercase();
    const CN_AFF_CUES: &[&str] = &[
        "china",
        "p.r. china",
        ".edu.cn",
        ".ac.cn",
        "affiliated hospital",
        "medical university",
        "normal university",
        "traditional chinese medicine",
        "chinese academy",
        "people's hospital",
        "peoples hospital",
        "central south",
        "jiao tong",
        "jiaotong",
        "huazhong",
        "sun yat-sen",
        "tsinghua",
        "peking",
        "fudan",
        "zhejiang",
        "sichuan",
        "tongji",
        "beijing",
        "shanghai",
        "guangzhou",
        "shenzhen",
        "chengdu",
        "wuhan",
        "nanjing",
        "hangzhou",
        "tianjin",
        "chongqing",
        "changsha",
        "xi'an",
        "hefei",
        "harbin",
        "shenyang",
        "dalian",
        "qingdao",
        "jinan",
        "zhengzhou",
        "kunming",
        "fuzhou",
        "xiamen",
        "suzhou",
        "xiangya",
        "huaxi",
        "cqmu",
        "pumc",
    ];
    CN_AFF_CUES.iter().any(|cue| lc.contains(cue))
}

fn hay_matches_any_token(hay_raw: &str, hay_lc: &str, tokens: &[String]) -> usize {
    tokens
        .iter()
        .filter(|tok| {
            if pubmed::contains_cjk(tok) {
                hay_raw.contains(tok.as_str())
            } else {
                hay_lc.contains(tok.as_str())
            }
        })
        .count()
}

/// Checks whether text references the scholar's exact name (full Chinese name or full English name,
/// properly handling hyphenated given names).
pub fn matches_scholar_exact_name(
    hay_raw: &str,
    hay_lc: &str,
    name: &str,
    chinese_name: Option<&str>,
) -> bool {
    if let Some(zh) = chinese_name.map(str::trim).filter(|s| pubmed::contains_cjk(s)) {
        if hay_raw.contains(zh) {
            return true;
        }
    }
    if pubmed::contains_cjk(name) && hay_raw.contains(name.trim()) {
        return true;
    }

    let raw_words: Vec<&str> = name.split_whitespace().filter(|w| !w.is_empty()).collect();
    if raw_words.len() >= 2 {
        let surname = raw_words
            .last()
            .unwrap()
            .trim_matches(|c: char| !c.is_ascii_alphanumeric())
            .to_ascii_lowercase();
        let given_raw = raw_words[0]
            .trim_matches(|c: char| !c.is_ascii_alphanumeric() && c != '-')
            .to_ascii_lowercase();
        if surname.len() < 2 || given_raw.len() < 2 {
            return false;
        }
        if !hay_lc.contains(surname.as_str()) {
            return false;
        }
        if given_raw.contains('-') {
            let joined = given_raw.replace('-', "");
            let parts: Vec<&str> = given_raw.split('-').filter(|p| p.len() >= 2).collect();
            let all_parts = !parts.is_empty() && parts.iter().all(|p| hay_lc.contains(*p));
            return hay_lc.contains(given_raw.as_str())
                || hay_lc.contains(joined.as_str())
                || all_parts;
        }
        return hay_lc.contains(given_raw.as_str());
    }

    let single = name
        .trim_matches(|c: char| !c.is_ascii_alphanumeric())
        .to_ascii_lowercase();
    single.len() >= 4 && hay_lc.contains(single.as_str())
}

/// Checks if a scholar name is a short/common name highly prone to homonym collisions.
pub fn is_common_ambiguous_name(name: &str, chinese_name: Option<&str>) -> bool {
    if let Some(zh) = chinese_name.map(str::trim).filter(|s| pubmed::contains_cjk(s)) {
        if zh.chars().count() <= 2 {
            return true;
        }
    }
    let lc = name.trim().to_ascii_lowercase();
    let parts: Vec<&str> = lc.split_whitespace().collect();
    if parts.len() == 2 && parts[0].len() <= 5 && parts[1].len() <= 6 {
        return true;
    }
    false
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HtmlPortraitCandidate {
    pub image_url: String,
    pub score: i32,
    pub alt: String,
    pub reason: String,
}

fn floor_char_boundary(s: &str, mut idx: usize) -> usize {
    idx = idx.min(s.len());
    while idx > 0 && !s.is_char_boundary(idx) {
        idx -= 1;
    }
    idx
}

fn ceil_char_boundary(s: &str, mut idx: usize) -> usize {
    idx = idx.min(s.len());
    while idx < s.len() && !s.is_char_boundary(idx) {
        idx += 1;
    }
    idx
}

fn slice_around_byte(s: &str, center: usize, radius: usize) -> &str {
    let start = floor_char_boundary(s, center.saturating_sub(radius));
    let end = ceil_char_boundary(s, center.saturating_add(radius).min(s.len()));
    if start <= end {
        &s[start..end]
    } else {
        ""
    }
}

/// Strips HTML tags and script/style blocks into readable plain text for identity & proximity checks.
pub fn strip_html_to_text(html: &str) -> String {
    let lower = html.to_ascii_lowercase();
    let mut out = String::with_capacity(html.len().min(65_536));
    let bytes = html.as_bytes();
    let mut i = 0usize;
    let mut in_tag = false;
    let mut last_was_space = true;

    while i < bytes.len() {
        if !in_tag && bytes[i] == b'<' {
            if lower[i..].starts_with("<script") {
                if let Some(rel_end) = lower[i..].find("</script>") {
                    i += rel_end + "</script>".len();
                    continue;
                }
            } else if lower[i..].starts_with("<style") {
                if let Some(rel_end) = lower[i..].find("</style>") {
                    i += rel_end + "</style>".len();
                    continue;
                }
            }
            in_tag = true;
            if !last_was_space {
                out.push(' ');
                last_was_space = true;
            }
            i += 1;
            continue;
        }
        if in_tag {
            if bytes[i] == b'>' {
                in_tag = false;
            }
            i += 1;
            continue;
        }
        let ch = html[i..].chars().next().unwrap_or(' ');
        i += ch.len_utf8();
        if ch.is_whitespace() {
            if !last_was_space {
                out.push(' ');
                last_was_space = true;
            }
        } else {
            out.push(ch);
            last_was_space = false;
        }
    }
    unescape_html_basic(&out)
}

fn extract_html_title(html: &str) -> String {
    let lower = html.to_ascii_lowercase();
    let Some(start) = lower.find("<title") else {
        return String::new();
    };
    let Some(gt) = html[start..].find('>') else {
        return String::new();
    };
    let content_start = start + gt + 1;
    let Some(end_rel) = lower[content_start..].find("</title>") else {
        return String::new();
    };
    unescape_html_basic(&html[content_start..content_start + end_rel])
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

fn find_landmark_ranges(lower_html: &str, tag: &str) -> Vec<(usize, usize)> {
    let open_pat = format!("<{tag}");
    let close_pat = format!("</{tag}>");
    let mut ranges = Vec::new();
    let mut cursor = 0usize;
    while let Some(rel) = lower_html[cursor..].find(&open_pat) {
        let abs = cursor + rel;
        let next_byte = lower_html.as_bytes().get(abs + open_pat.len()).copied();
        let valid_boundary = matches!(
            next_byte,
            Some(b'>' | b' ' | b'\t' | b'\n' | b'\r' | b'/')
        );
        if !valid_boundary {
            cursor = abs + open_pat.len();
            continue;
        }
        if let Some(close_rel) = lower_html[abs..].find(&close_pat) {
            let end = abs + close_rel + close_pat.len();
            ranges.push((abs, end));
            cursor = end;
        } else {
            break;
        }
    }
    ranges
}

fn parse_px_attr(raw: Option<String>) -> Option<u32> {
    let s = raw?;
    let digits: String = s
        .trim()
        .chars()
        .take_while(|c| c.is_ascii_digit())
        .collect();
    if digits.is_empty() {
        None
    } else {
        digits.parse::<u32>().ok()
    }
}

fn pick_best_from_srcset(srcset: &str) -> Option<String> {
    let mut best: Option<(u32, String)> = None;
    for entry in srcset.split(',') {
        let mut parts = entry.trim().split_whitespace();
        let Some(url) = parts.next() else {
            continue;
        };
        if url.is_empty() {
            continue;
        }
        let weight = parts
            .next()
            .and_then(|desc| {
                let d = desc.trim().to_ascii_lowercase();
                if let Some(w) = d.strip_suffix('w') {
                    w.parse::<u32>().ok()
                } else if let Some(x) = d.strip_suffix('x') {
                    x.parse::<f32>().ok().map(|v| (v * 300.0) as u32)
                } else {
                    None
                }
            })
            .unwrap_or(200);
        if best.as_ref().is_none_or(|(bw, _)| weight > *bw) {
            best = Some((weight, url.to_string()));
        }
    }
    best.map(|(_, u)| u)
}

fn extract_css_bg_urls(style_val: &str) -> Vec<String> {
    let mut out = Vec::new();
    let lower = style_val.to_ascii_lowercase();
    let mut cursor = 0usize;
    while let Some(rel) = lower[cursor..].find("url(") {
        let start = cursor + rel + 4;
        let Some(end_rel) = style_val[start..].find(')') else {
            break;
        };
        let inner = style_val[start..start + end_rel]
            .trim()
            .trim_matches('"')
            .trim_matches('\'')
            .trim();
        if !inner.is_empty() {
            out.push(unescape_html_basic(inner));
        }
        cursor = start + end_rel + 1;
    }
    out
}

fn collect_jsonld_person_images(
    val: &Value,
    page_url: &str,
    scholar_name: &str,
    chinese_name: Option<&str>,
    out: &mut Vec<HtmlPortraitCandidate>,
) {
    match val {
        Value::Array(arr) => {
            for item in arr {
                collect_jsonld_person_images(item, page_url, scholar_name, chinese_name, out);
            }
        }
        Value::Object(map) => {
            if let Some(graph) = map.get("@graph") {
                collect_jsonld_person_images(graph, page_url, scholar_name, chinese_name, out);
            }
            if let Some(main_entity) = map.get("mainEntity") {
                collect_jsonld_person_images(
                    main_entity,
                    page_url,
                    scholar_name,
                    chinese_name,
                    out,
                );
            }
            let is_person = map.get("@type").is_some_and(|t| match t {
                Value::String(s) => {
                    let lc = s.to_ascii_lowercase();
                    lc == "person" || lc == "physician" || lc == "profilepage"
                }
                Value::Array(arr) => arr.iter().any(|x| {
                    x.as_str().is_some_and(|s| {
                        let lc = s.to_ascii_lowercase();
                        lc == "person" || lc == "physician" || lc == "profilepage"
                    })
                }),
                _ => false,
            });
            if is_person {
                let entity_name = map.get("name").and_then(Value::as_str).unwrap_or("");
                let name_matches = entity_name.is_empty()
                    || matches_scholar_exact_name(
                        entity_name,
                        &entity_name.to_ascii_lowercase(),
                        scholar_name,
                        chinese_name,
                    );
                if name_matches {
                    let mut raw_urls = Vec::new();
                    if let Some(img) = map.get("image") {
                        match img {
                            Value::String(s) => raw_urls.push(s.as_str()),
                            Value::Object(obj) => {
                                if let Some(u) = obj
                                    .get("url")
                                    .or_else(|| obj.get("contentUrl"))
                                    .and_then(Value::as_str)
                                {
                                    raw_urls.push(u);
                                }
                            }
                            Value::Array(arr) => {
                                for item in arr.iter().take(3) {
                                    if let Some(s) = item.as_str() {
                                        raw_urls.push(s);
                                    } else if let Some(u) = item
                                        .get("url")
                                        .or_else(|| item.get("contentUrl"))
                                        .and_then(Value::as_str)
                                    {
                                        raw_urls.push(u);
                                    }
                                }
                            }
                            _ => {}
                        }
                    }
                    for raw in raw_urls {
                        if let Some(resolved) = resolve_relative_url(page_url, raw) {
                            if !looks_like_bad_image_url(&resolved) {
                                out.push(HtmlPortraitCandidate {
                                    image_url: resolved,
                                    score: if entity_name.is_empty() { 70 } else { 95 },
                                    alt: entity_name.to_string(),
                                    reason: "jsonld_person".to_string(),
                                });
                            }
                        }
                    }
                }
            }
        }
        _ => {}
    }
}

fn has_negative_img_metadata(meta_raw: &str, meta_lc: &str) -> bool {
    const NEG_EN: &[&str] = &[
        "logo",
        "banner",
        "qrcode",
        "qr-code",
        "qr_code",
        "wechat",
        "weixin",
        "favicon",
        "emblem",
        "crest",
        "badge",
        "campus",
        "building",
        "group photo",
        "group-photo",
        "team photo",
        "fellows-program",
        "diagram",
        "graphical abstract",
        "figure ",
        "fig.",
        "carousel",
        "slider",
        "advert",
        "sponsor",
        "map",
    ];
    const NEG_ZH: &[&str] = &[
        "校徽",
        "院徽",
        "图标",
        "二维码",
        "公众号",
        "微信",
        "官方微博",
        "合影",
        "合照",
        "团体照",
        "大合照",
        "校园",
        "院区",
        "大楼",
        "横幅",
        "轮播",
        "广告",
        "找错",
        "党政机关",
        "事业单位",
        "备案",
    ];
    NEG_EN.iter().any(|k| meta_lc.contains(k)) || NEG_ZH.iter().any(|k| meta_raw.contains(k))
}

/// Extracts ranked portrait image candidates from a university/hospital/institute HTML page.
/// Supports JSON-LD `Person.image`, `<img>` (src/data-src/data-original/srcset), CSS `background-image`,
/// and conservative `og:image` fallback, while filtering out logos, headers/footers, QR codes, banners, and tiny icons.
pub fn extract_html_portrait_candidates(
    html: &str,
    page_url: &str,
    scholar_name: &str,
    chinese_name: Option<&str>,
) -> Vec<HtmlPortraitCandidate> {
    let mut name_tokens: Vec<String> = scholar_name
        .split(|c: char| !c.is_alphanumeric() && !('\u{4E00}'..='\u{9FFF}').contains(&c))
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| s.chars().count() >= 2)
        .collect();
    if let Some(zh) = chinese_name.map(str::trim).filter(|s| pubmed::contains_cjk(s)) {
        if !name_tokens.iter().any(|t| t == zh) {
            name_tokens.push(zh.to_string());
        }
    }

    let lower_html = html.to_ascii_lowercase();
    let mut blocked_ranges = find_landmark_ranges(&lower_html, "header");
    blocked_ranges.extend(find_landmark_ranges(&lower_html, "nav"));
    blocked_ranges.extend(find_landmark_ranges(&lower_html, "footer"));
    let in_header_or_footer =
        |pos: usize| blocked_ranges.iter().any(|&(s, e)| pos >= s && pos <= e);

    let mut raw_candidates: Vec<HtmlPortraitCandidate> = Vec::new();

    // 1. JSON-LD Person / Physician / ProfilePage image
    let mut ld_cursor = 0usize;
    while let Some(rel) = lower_html[ld_cursor..].find("<script") {
        let abs = ld_cursor + rel;
        let Some(gt_rel) = html[abs..].find('>') else {
            break;
        };
        let open_tag = &html[abs..=abs + gt_rel];
        let body_start = abs + gt_rel + 1;
        let Some(close_rel) = lower_html[body_start..].find("</script>") else {
            break;
        };
        ld_cursor = body_start + close_rel + "</script>".len();

        let script_type = extract_attr_value(open_tag, "type")
            .unwrap_or_default()
            .to_ascii_lowercase();
        if script_type.contains("ld+json") {
            let body = html[body_start..body_start + close_rel].trim();
            if let Ok(val) = serde_json::from_str::<Value>(body) {
                collect_jsonld_person_images(
                    &val,
                    page_url,
                    scholar_name,
                    chinese_name,
                    &mut raw_candidates,
                );
            }
        }
    }

    let img_count = lower_html.matches("<img").count();
    let is_dense_directory = img_count >= 18;

    const PORTRAIT_URL_HINTS: &[&str] = &[
        "portrait",
        "headshot",
        "profile",
        "faculty",
        "avatar",
        "photo",
        "staff",
        "doctor",
        "physician",
        "expert",
        "zhuanjia",
        "teacher",
        "daoshi",
        "people",
        "person",
        "member",
        "leader",
        "ysimg",
        "doc_img",
        "doc-img",
        "pic_box",
        "bio",
    ];
    const PROFILE_CONTEXT_HINTS: &[&str] = &[
        "professor",
        "faculty",
        "biography",
        "research interest",
        "department",
        "md",
        "ph.d",
        "phd",
        "curriculum vitae",
        "教授",
        "副教授",
        "主任医师",
        "副主任医师",
        "主治医师",
        "研究员",
        "博士生导师",
        "博导",
        "专家介绍",
        "个人简介",
        "医生简介",
        "师资",
        "擅长",
        "出诊",
    ];

    // 2. Collect all <img> spans first so each image's proximity window is bounded by neighboring <img> tags
    let mut img_spans: Vec<(usize, usize)> = Vec::new();
    let mut scan_cursor = 0usize;
    while let Some(rel) = lower_html[scan_cursor..].find("<img") {
        let abs = scan_cursor + rel;
        let Some(gt_rel) = html[abs..].find('>') else {
            break;
        };
        let tag_end = abs + gt_rel + 1;
        img_spans.push((abs, tag_end));
        scan_cursor = tag_end;
    }

    for (img_idx, &(abs, tag_end)) in img_spans.iter().enumerate() {
        let tag = &html[abs..tag_end];

        if in_header_or_footer(abs) {
            continue;
        }

        let pick_non_empty = |attr: &str| {
            extract_attr_value(tag, attr).filter(|u| {
                let t = u.trim();
                !t.is_empty() && !t.starts_with("data:") && !t.starts_with("javascript:")
            })
        };
        let raw_src = pick_non_empty("data-original")
            .or_else(|| pick_non_empty("data-src"))
            .or_else(|| pick_non_empty("data-lazy-src"))
            .or_else(|| pick_non_empty("data-echo"))
            .or_else(|| pick_non_empty("src"))
            .or_else(|| {
                extract_attr_value(tag, "srcset").and_then(|s| pick_best_from_srcset(&s))
            });
        let Some(src) = raw_src.and_then(|u| resolve_relative_url(page_url, &u)) else {
            continue;
        };
        if looks_like_bad_image_url(&src) {
            continue;
        }

        let attr_w = parse_px_attr(extract_attr_value(tag, "width"));
        let attr_h = parse_px_attr(extract_attr_value(tag, "height"));
        if let Some(w) = attr_w {
            if w < 48 {
                continue;
            }
        }
        if let Some(h) = attr_h {
            if h < 48 {
                continue;
            }
        }
        if let (Some(w), Some(h)) = (attr_w, attr_h) {
            let ratio = (w as f64) / (h as f64);
            if !(0.38..=2.35).contains(&ratio) {
                continue;
            }
        }

        let alt = extract_attr_value(tag, "alt").unwrap_or_default();
        let title_attr = extract_attr_value(tag, "title").unwrap_or_default();
        let class_attr = extract_attr_value(tag, "class").unwrap_or_default();
        let id_attr = extract_attr_value(tag, "id").unwrap_or_default();

        let meta_raw = format!("{alt} {title_attr} {class_attr} {id_attr}");
        let meta_lc = meta_raw.to_ascii_lowercase();
        if has_negative_img_metadata(&meta_raw, &meta_lc) {
            continue;
        }

        let combined_raw = format!("{src} {meta_raw}");
        let combined_lc = combined_raw.to_ascii_lowercase();

        let mut score = 0i32;
        let mut reasons: Vec<&str> = Vec::new();

        let exact_attr_name =
            matches_scholar_exact_name(&combined_raw, &combined_lc, scholar_name, chinese_name);
        let matched_tokens = name_tokens
            .iter()
            .filter(|t| {
                if pubmed::contains_cjk(t) {
                    combined_raw.contains(t.as_str())
                } else {
                    combined_lc.contains(t.as_str())
                }
            })
            .count();

        if exact_attr_name {
            score += 85;
            reasons.push("exact_name_attr");
        } else if matched_tokens > 0 {
            score += 42 + (matched_tokens as i32 * 22);
            reasons.push("name_token_attr");
        }

        if PORTRAIT_URL_HINTS.iter().any(|h| combined_lc.contains(h)) {
            score += 22;
            reasons.push("portrait_hint");
        }

        let radius = if is_dense_directory { 360 } else { 900 };
        let prev_bound = if is_dense_directory {
            img_idx
                .checked_sub(1)
                .map(|pi| img_spans[pi].1)
                .unwrap_or(0)
                .max(abs.saturating_sub(radius))
        } else {
            abs.saturating_sub(radius)
        };
        let next_bound = if is_dense_directory {
            img_spans
                .get(img_idx + 1)
                .map(|&(ns, _)| ns)
                .unwrap_or(html.len())
                .min(tag_end.saturating_add(radius))
        } else {
            tag_end.saturating_add(radius).min(html.len())
        };

        let before_html = &html[floor_char_boundary(html, prev_bound)..abs];
        let after_html = &html[tag_end..ceil_char_boundary(html, next_bound)];
        let before_text = strip_html_to_text(before_html);
        let after_text = strip_html_to_text(after_html);
        let before_lc = before_text.to_ascii_lowercase();
        let after_lc = after_text.to_ascii_lowercase();

        let near_after_name =
            matches_scholar_exact_name(&after_text, &after_lc, scholar_name, chinese_name);
        let near_before_name =
            matches_scholar_exact_name(&before_text, &before_lc, scholar_name, chinese_name);
        let near_exact_name = near_after_name || near_before_name;

        if near_after_name {
            score += if is_dense_directory { 48 } else { 38 };
            reasons.push("near_name_after");
        } else if near_before_name {
            score += if is_dense_directory { 38 } else { 34 };
            reasons.push("near_name_before");
        }

        let nearby_combined = format!("{before_text} {after_text}");
        let nearby_combined_lc = format!("{before_lc} {after_lc}");
        if PROFILE_CONTEXT_HINTS
            .iter()
            .any(|h| nearby_combined.contains(h) || nearby_combined_lc.contains(h))
        {
            score += 18;
            reasons.push("profile_context");
        }

        if let (Some(w), Some(h)) = (attr_w, attr_h) {
            let ratio = (w as f64) / (h as f64);
            if (0.60..=1.25).contains(&ratio) && w >= 100 && h >= 100 {
                score += 12;
            }
        }

        let min_threshold = if is_dense_directory { 55 } else { 34 };
        if is_dense_directory && !exact_attr_name && !near_exact_name && matched_tokens == 0 {
            continue;
        }

        if score >= min_threshold {
            raw_candidates.push(HtmlPortraitCandidate {
                image_url: src,
                score,
                alt,
                reason: reasons.join("+"),
            });
        }
    }

    // 3. Scan inline CSS `background-image: url(...)`
    let mut bg_cursor = 0usize;
    while let Some(rel) = lower_html[bg_cursor..].find("background") {
        let abs = bg_cursor + rel;
        let window_end = ceil_char_boundary(html, (abs + 420).min(html.len()));
        let slice = &html[abs..window_end];
        bg_cursor = abs + "background".len();
        if !slice.to_ascii_lowercase().contains("url(") || in_header_or_footer(abs) {
            continue;
        }
        let urls = extract_css_bg_urls(slice);
        if urls.is_empty() {
            continue;
        }
        let nearby_html = slice_around_byte(html, abs, if is_dense_directory { 300 } else { 750 });
        let nearby_lc_raw = nearby_html.to_ascii_lowercase();
        if has_negative_img_metadata(nearby_html, &nearby_lc_raw) {
            continue;
        }
        let nearby_text = strip_html_to_text(nearby_html);
        let nearby_lc = nearby_text.to_ascii_lowercase();
        let near_name =
            matches_scholar_exact_name(&nearby_text, &nearby_lc, scholar_name, chinese_name);
        let has_hint = PORTRAIT_URL_HINTS.iter().any(|h| nearby_lc_raw.contains(h));
        let has_profile_ctx = PROFILE_CONTEXT_HINTS
            .iter()
            .any(|h| nearby_text.contains(h) || nearby_lc.contains(h));

        for raw_u in urls {
            let Some(resolved) = resolve_relative_url(page_url, &raw_u) else {
                continue;
            };
            if looks_like_bad_image_url(&resolved) {
                continue;
            }
            let mut score = 0i32;
            if near_name {
                score += 42;
            }
            if has_hint {
                score += 24;
            }
            if has_profile_ctx {
                score += 14;
            }
            if score >= 42 {
                raw_candidates.push(HtmlPortraitCandidate {
                    image_url: resolved,
                    score,
                    alt: String::new(),
                    reason: "css_background".to_string(),
                });
            }
        }
    }

    // 4. Conservative og:image / twitter:image fallback
    if raw_candidates.iter().all(|c| c.score < 50) {
        let mut m_cursor = 0usize;
        while let Some(rel) = lower_html[m_cursor..].find("<meta") {
            let abs = m_cursor + rel;
            let Some(gt_rel) = html[abs..].find('>') else {
                break;
            };
            let tag = &html[abs..=abs + gt_rel];
            m_cursor = abs + gt_rel + 1;

            let prop = extract_attr_value(tag, "property")
                .or_else(|| extract_attr_value(tag, "name"))
                .unwrap_or_default()
                .to_ascii_lowercase();
            if prop == "og:image" || prop == "twitter:image" {
                if let Some(content) = extract_attr_value(tag, "content")
                    .and_then(|u| resolve_relative_url(page_url, &u))
                {
                    let c_lc = content.to_ascii_lowercase();
                    let generic_site_share = [
                        "og-default",
                        "og_default",
                        "social-share",
                        "share-image",
                        "site-image",
                        "default-og",
                        "campus",
                    ]
                    .iter()
                    .any(|k| c_lc.contains(k));
                    if !looks_like_bad_image_url(&content) && !generic_site_share {
                        let name_in_url = name_tokens.iter().any(|t| c_lc.contains(t.as_str()));
                        raw_candidates.push(HtmlPortraitCandidate {
                            image_url: content,
                            score: if name_in_url { 58 } else { 32 },
                            alt: String::new(),
                            reason: "og_image".to_string(),
                        });
                    }
                }
            }
        }
    }

    raw_candidates.sort_by(|a, b| b.score.cmp(&a.score));
    let mut seen = HashSet::new();
    let mut deduped = Vec::new();
    for cand in raw_candidates {
        if seen.insert(cand.image_url.clone()) {
            deduped.push(cand);
        }
    }
    deduped.truncate(4);
    deduped
}

/// Extracts the most likely portrait image URL from a faculty/homepage HTML document,
/// preferring `<img>` / JSON-LD elements matching the scholar's name and rejecting logos/banners.
pub fn extract_portrait_from_html(html: &str, page_url: &str, scholar_name: &str) -> Option<String> {
    extract_html_portrait_candidates(html, page_url, scholar_name, None)
        .into_iter()
        .next()
        .map(|c| c.image_url)
}

async fn fetch_safe_html_capped(client: &Client, url: &str) -> Option<(String, String)> {
    verify_url_safe_to_fetch(url).await.ok()?;
    let resp = client
        .get(url)
        .header(
            "Accept",
            "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        )
        .header("Accept-Language", "zh-CN,zh;q=0.9,en;q=0.8")
        .send()
        .await
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let final_url = resp.url().to_string();
    if !is_safe_public_url(&final_url) {
        return None;
    }
    if let Some(ct) = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
    {
        let ct_lc = ct.to_ascii_lowercase();
        if !ct_lc.contains("text/html")
            && !ct_lc.contains("application/xhtml")
            && !ct_lc.contains("text/plain")
        {
            return None;
        }
    }
    let bytes = resp.bytes().await.ok()?;
    let slice = if bytes.len() > MAX_HTML_FETCH_BYTES {
        &bytes[..MAX_HTML_FETCH_BYTES]
    } else {
        &bytes[..]
    };
    let html = String::from_utf8_lossy(slice).into_owned();
    Some((final_url, html))
}

// ============================================================
// Multi-Provider AI Helper (Codex CLI / Antigravity CLI / Custom API)
// ============================================================

fn extract_json_object_slice(raw: &str) -> &str {
    let trimmed = raw.trim();
    let stripped = if let Some(rest) = trimmed.strip_prefix("```json") {
        rest.strip_suffix("```").unwrap_or(rest).trim()
    } else if let Some(rest) = trimmed.strip_prefix("```") {
        rest.strip_suffix("```").unwrap_or(rest).trim()
    } else {
        trimmed
    };
    if let (Some(s), Some(e)) = (stripped.find('{'), stripped.rfind('}')) {
        if s < e {
            return &stripped[s..=e];
        }
    }
    stripped
}

/// RAII guard that removes a temporary file (e.g. JSON schema passed to CLI) on normal return,
/// early error return, panic, or outer `tokio::time::timeout` future cancellation/drop.
struct TempFileGuard {
    path: PathBuf,
}

impl TempFileGuard {
    fn new(path: PathBuf) -> Self {
        Self { path }
    }

    fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for TempFileGuard {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
    }
}

/// Computes `(inner_cli_timeout_secs, outer_hard_timeout_secs)` so the inner executor always
/// times out and cleans up cleanly before the outer `tokio::time::timeout` fires.
fn compute_ai_timeout_pair(budget_secs: u64) -> Option<(u64, u64)> {
    if budget_secs < 6 {
        return None;
    }
    let inner = budget_secs.saturating_sub(2).max(4);
    let outer = budget_secs;
    Some((inner, outer))
}

/// Unified bounded AI call for scholar avatar helpers (identity bridge, institution website search, candidate verification).
/// Routes through `ai_provider::execute_ai_once` across `codex_cli`, `antigravity_cli`, and `custom_api`.
async fn run_avatar_ai_json(
    app: &AppHandle,
    state: &AppState,
    session_prefix: &str,
    prompt: String,
    schema_json: Option<&str>,
    enable_search: bool,
    timeout_secs: u64,
) -> Option<String> {
    let (inner_timeout_secs, outer_timeout_secs) = compute_ai_timeout_pair(timeout_secs)?;
    let settings = {
        let conn = state.lock_db().ok()?;
        db::load_app_settings(&conn).ok()?
    };
    let effective_provider = ai_provider::resolve_effective_provider(&settings, None);
    let effective_model =
        ai_provider::resolve_effective_model_for_provider(&settings, &effective_provider, None);
    let work_dir = state
        .db_path
        .parent()
        .map(PathBuf::from)
        .unwrap_or_else(|| state.cache_dir.clone());

    let run_id = Uuid::new_v4().to_string();
    let schema_guard = if let Some(schema) = schema_json {
        let p = state
            .cache_dir
            .join(format!("avatar_schema_{session_prefix}_{run_id}.json"));
        fs::write(&p, schema).ok()?;
        Some(TempFileGuard::new(p))
    } else {
        None
    };

    let req = CodexExecRequest {
        run_id: run_id.clone(),
        session_key: format!("{session_prefix}:{run_id}"),
        prompt,
        binary_path: settings.codex_path.clone(),
        work_dir,
        model: effective_model,
        reasoning_effort: "low".to_string(),
        use_mcp: false,
        enable_search,
        ephemeral: true,
        resume_thread_id: None,
        output_schema_path: schema_guard.as_ref().map(|g| g.path().to_path_buf()),
        timeout_secs: inner_timeout_secs,
    };

    let outcome = tokio::time::timeout(
        Duration::from_secs(outer_timeout_secs),
        ai_provider::execute_ai_once(
            app,
            state.active_codex_runs.clone(),
            &settings,
            Some(&effective_provider),
            req,
        ),
    )
    .await;

    drop(schema_guard);

    let ok_outcome = outcome.ok()?.ok()?;
    let final_text = ok_outcome.final_text.trim().to_string();
    (!final_text.is_empty()).then_some(final_text)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AiChineseIdentity {
    #[serde(default)]
    chinese_name: String,
    #[serde(default)]
    institution_zh: String,
    #[serde(default)]
    department_zh: String,
    #[serde(default)]
    confidence: String,
}

async fn ai_resolve_chinese_identity(
    app: &AppHandle,
    state: &AppState,
    input: &ScholarAvatarResolveInput,
) -> Option<AiChineseIdentity> {
    let prompt = format!(
        "请根据下列英文学者信息，还原其准确中文机构名、科室/方向中文名，并在确信其本人汉字姓名时给出中文姓名。\n\
         规则：\n\
         1. `institutionZh`：将所属高校/医院译为标准中文全称。\n\
         2. `departmentZh`：将科室或研究方向译为简洁中文。\n\
         3. `chineseName`：仅当你有把握确认该学者真实汉字姓名（例如知名教授、系主任、院长、院士等）时填写 2~4 字中文姓名并设 `confidence` 为 \"high\" 或 \"medium\"；若拼音存在明显歧义无法确定，必须将 `chineseName` 留空 \"\" 并设 `confidence` 为 \"low\"，严禁臆测。\n\
         目标学者：英文姓名={}，所属机构={}，研究方向={}\n\
         仅输出纯 JSON：{{\"chineseName\":\"\",\"institutionZh\":\"\",\"departmentZh\":\"\",\"confidence\":\"high|medium|low\"}}",
        input.name.trim(),
        input.affiliation.as_deref().unwrap_or(""),
        input.research_focus.as_deref().unwrap_or(""),
    );

    let raw = run_avatar_ai_json(app, state, "avatar_zh_id", prompt, None, false, 10).await?;
    serde_json::from_str::<AiChineseIdentity>(extract_json_object_slice(&raw)).ok()
}

// ============================================================
// Tier 1A: Homepage & ORCID researcher-urls (Bounded & Concurrent)
// ============================================================

async fn fetch_homepage_candidate(
    client: &Client,
    page_url: String,
    scholar_name: &str,
    chinese_name: Option<&str>,
) -> Option<ScholarAvatarCandidate> {
    let (final_url, html) = fetch_safe_html_capped(client, &page_url).await?;
    let capped: String = html.chars().take(240_000).collect();
    let best = extract_html_portrait_candidates(&capped, &final_url, scholar_name, chinese_name)
        .into_iter()
        .next()?;
    Some(ScholarAvatarCandidate {
        image_url: best.image_url.clone(),
        thumbnail_url: best.image_url,
        page_url: final_url,
        title: format!("{scholar_name} (学术主页)"),
        source: "orcid_homepage".to_string(),
        confidence: 0.95,
    })
}

async fn probe_orcid_and_homepage(ctx: &EffectiveAvatarContext) -> Vec<ScholarAvatarCandidate> {
    let inner = async {
        let mut urls_to_check: Vec<String> = Vec::new();
        if let Some(ref hp) = ctx.homepage_url {
            let clean = hp.trim();
            if is_safe_public_url(clean) {
                urls_to_check.push(clean.to_string());
            }
        }

        if let Some(ref raw_orcid) = ctx.orcid {
            let orcid = openalex::short_orcid(raw_orcid);
            if !orcid.is_empty() {
                if let Ok(client) = build_http_client(4, false) {
                    let api_url = format!("https://pub.orcid.org/v3.0/{orcid}/person");
                    if let Ok(resp) = client
                        .get(&api_url)
                        .header("Accept", "application/json")
                        .send()
                        .await
                    {
                        if resp.status().is_success() {
                            if let Ok(val) = resp.json::<Value>().await {
                                if let Some(arr) = val
                                    .pointer("/researcher-urls/researcher-url")
                                    .and_then(Value::as_array)
                                {
                                    for item in arr.iter().take(4) {
                                        if let Some(u) = item
                                            .pointer("/url/value")
                                            .and_then(Value::as_str)
                                            .map(str::trim)
                                        {
                                            let lc = u.to_ascii_lowercase();
                                            if is_safe_public_url(u)
                                                && !lc.contains("twitter.com")
                                                && !lc.contains("x.com")
                                                && !lc.contains("linkedin.com")
                                                && !urls_to_check.iter().any(|x| x == u)
                                            {
                                                urls_to_check.push(u.to_string());
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }

        if urls_to_check.is_empty() {
            return Vec::new();
        }

        let Ok(client) = build_http_client(5, true) else {
            return Vec::new();
        };

        let u0 = urls_to_check.first().cloned();
        let u1 = urls_to_check.get(1).cloned();
        let (r0, r1) = tokio::join!(
            Box::pin(async {
                match u0 {
                    Some(u) => {
                        fetch_homepage_candidate(&client, u, &ctx.name, ctx.chinese_name.as_deref())
                            .await
                    }
                    None => None,
                }
            }),
            Box::pin(async {
                match u1 {
                    Some(u) => {
                        fetch_homepage_candidate(&client, u, &ctx.name, ctx.chinese_name.as_deref())
                            .await
                    }
                    None => None,
                }
            }),
        );
        [r0, r1].into_iter().flatten().take(1).collect()
    };

    tokio::time::timeout(Duration::from_secs(7), inner)
        .await
        .unwrap_or_default()
}

// ============================================================
// Tier 1B: Wikipedia MediaWiki API + Wikidata (Strict Title & Bio Gate)
// ============================================================

/// Verifies a Wikipedia article title strictly matches the scholar's name
/// (allowing optional disambiguation suffix such as `" (biologist)"`, rejecting surnames/universities).
pub fn wikipedia_title_matches_name(page_title: &str, scholar_name: &str) -> bool {
    let base_title = page_title
        .split('(')
        .next()
        .unwrap_or(page_title)
        .trim()
        .to_ascii_lowercase();
    let title_lc = page_title.to_ascii_lowercase();
    if title_lc.contains("(surname)")
        || title_lc.contains("(disambiguation)")
        || title_lc.contains("university")
        || title_lc.contains("hospital")
        || title_lc.contains("list of ")
    {
        return false;
    }

    let name_words: Vec<String> = scholar_name
        .split_whitespace()
        .map(|w| {
            w.trim_matches(|c: char| !c.is_ascii_alphanumeric() && c != '-')
                .to_ascii_lowercase()
        })
        .filter(|w| w.len() >= 2)
        .collect();
    if name_words.len() < 2 {
        return false;
    }

    let title_words: Vec<String> = base_title
        .split_whitespace()
        .map(|w| {
            w.trim_matches(|c: char| !c.is_ascii_alphanumeric() && c != '-')
                .to_ascii_lowercase()
        })
        .filter(|w| !w.is_empty())
        .collect();

    if title_words.len() < 2 || title_words.len() > name_words.len() + 2 {
        return false;
    }

    let first = &name_words[0];
    let last = name_words.last().unwrap();
    let first_ok = title_words.first().is_some_and(|w| {
        w == first || w.replace('-', "") == first.replace('-', "")
    });
    let last_ok = title_words.last().is_some_and(|w| w == last);
    first_ok && last_ok
}

fn verify_wikipedia_academic_extract(
    extract: &str,
    inst_tokens: &[String],
    focus_tokens: &[String],
) -> bool {
    let lc = extract.to_ascii_lowercase();
    const DISQUALIFIERS: &[&str] = &[
        "footballer",
        "soccer player",
        "basketball player",
        "baseball player",
        "actor",
        "actress",
        "singer",
        "rapper",
        "musician",
        "politician",
        "fictional character",
        "novel",
        "television series",
        "video game",
    ];
    if DISQUALIFIERS.iter().any(|d| lc.contains(d)) {
        return false;
    }

    const ACADEMIC_HINTS: &[&str] = &[
        "professor",
        "scientist",
        "biochemist",
        "biologist",
        "physician",
        "surgeon",
        "researcher",
        "neuroscientist",
        "chemist",
        "physicist",
        "mathematician",
        "computer scientist",
        "nobel",
        "university",
        "institute",
        "faculty",
        "academic",
        "epidemiologist",
        "immunologist",
        "geneticist",
    ];
    let is_academic = ACADEMIC_HINTS.iter().any(|k| lc.contains(k));
    if !is_academic {
        return false;
    }

    let inst_hit = hay_matches_any_token(extract, &lc, inst_tokens) > 0;
    let focus_hit = hay_matches_any_token(extract, &lc, focus_tokens) > 0;
    if !inst_tokens.is_empty() {
        return inst_hit || focus_hit;
    }
    true
}

async fn probe_wikipedia_portrait(ctx: &EffectiveAvatarContext) -> Vec<ScholarAvatarCandidate> {
    if pubmed::contains_cjk(&ctx.name) {
        return Vec::new();
    }
    let Ok(client) = build_http_client(6, false) else {
        return Vec::new();
    };

    let inst_short = ctx
        .affiliation
        .as_deref()
        .map(extract_primary_institution)
        .unwrap_or_default();
    let query = if !inst_short.is_empty() {
        format!("{} {}", ctx.name.trim(), inst_short)
    } else {
        ctx.name.trim().to_string()
    };

    let url = format!(
        "https://en.wikipedia.org/w/api.php?action=query&generator=search&gsrsearch={}&gsrlimit=3&prop=pageimages|extracts&exintro=1&explaintext=1&exsentences=3&pithumbsize=330&format=json",
        urlencoding::encode(&query)
    );
    let Ok(resp) = client.get(&url).send().await else {
        return Vec::new();
    };
    if !resp.status().is_success() {
        return Vec::new();
    }
    let Ok(val) = resp.json::<Value>().await else {
        return Vec::new();
    };

    let Some(pages) = val.pointer("/query/pages").and_then(Value::as_object) else {
        return Vec::new();
    };

    let mut out = Vec::new();
    for page in pages.values() {
        let title = page.get("title").and_then(Value::as_str).unwrap_or("");
        if !wikipedia_title_matches_name(title, &ctx.name) {
            continue;
        }
        let Some(thumb) = page.pointer("/thumbnail/source").and_then(Value::as_str) else {
            continue;
        };
        if looks_like_bad_image_url(thumb) {
            continue;
        }
        let extract = page.get("extract").and_then(Value::as_str).unwrap_or("");
        if !verify_wikipedia_academic_extract(
            extract,
            &ctx.distinctive_inst_tokens,
            &ctx.distinctive_focus_tokens,
        ) {
            continue;
        }
        let page_url = format!(
            "https://en.wikipedia.org/wiki/{}",
            urlencoding::encode(&title.replace(' ', "_"))
        );
        out.push(ScholarAvatarCandidate {
            image_url: thumb.to_string(),
            thumbnail_url: thumb.to_string(),
            page_url,
            title: format!("{title} (Wikipedia)"),
            source: "wikipedia".to_string(),
            confidence: 0.95,
        });
        break;
    }
    out
}

async fn probe_wikidata_portrait(ctx: &EffectiveAvatarContext) -> Vec<ScholarAvatarCandidate> {
    let orcid = ctx
        .orcid
        .as_deref()
        .map(openalex::short_orcid)
        .filter(|s| !s.is_empty());
    let oa_id = ctx
        .openalex_id
        .as_deref()
        .map(openalex::short_openalex_id)
        .filter(|s| s.starts_with('A'));

    if orcid.is_none() && oa_id.is_none() {
        return Vec::new();
    }

    let mut clauses = Vec::new();
    if let Some(ref oid) = orcid {
        clauses.push(format!("{{ ?item wdt:P496 \"{oid}\" . }}"));
    }
    if let Some(ref oa) = oa_id {
        clauses.push(format!("{{ ?item wdt:P10283 \"{oa}\" . }}"));
    }
    let union_clause = clauses.join(" UNION ");
    let sparql = format!(
        "SELECT ?item ?itemLabel ?image WHERE {{ {union_clause} ?item wdt:P18 ?image . SERVICE wikibase:label {{ bd:serviceParam wikibase:language \"en,zh\". }} }} LIMIT 2"
    );

    let Ok(client) = build_http_client(4, false) else {
        return Vec::new();
    };
    let url = format!(
        "https://query.wikidata.org/sparql?format=json&query={}",
        urlencoding::encode(&sparql)
    );
    let Ok(resp) = client
        .get(&url)
        .header("Accept", "application/sparql-results+json")
        .send()
        .await
    else {
        return Vec::new();
    };
    if !resp.status().is_success() {
        return Vec::new();
    }
    let Ok(val) = resp.json::<Value>().await else {
        return Vec::new();
    };

    let mut out = Vec::new();
    if let Some(bindings) = val.pointer("/results/bindings").and_then(Value::as_array) {
        for b in bindings {
            let Some(img_raw) = b.pointer("/image/value").and_then(Value::as_str) else {
                continue;
            };
            let https_img = img_raw.replacen("http://", "https://", 1);
            let thumb_url = if https_img.contains("Special:FilePath/") && !https_img.contains('?')
            {
                format!("{https_img}?width=330")
            } else {
                https_img.clone()
            };
            let label = b
                .pointer("/itemLabel/value")
                .and_then(Value::as_str)
                .unwrap_or(&ctx.name)
                .to_string();
            let page_url = b
                .pointer("/item/value")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            out.push(ScholarAvatarCandidate {
                image_url: thumb_url.clone(),
                thumbnail_url: thumb_url,
                page_url,
                title: format!("{label} (Wikidata)"),
                source: "wikidata".to_string(),
                confidence: 0.96,
            });
        }
    }
    out
}

// ============================================================
// Tier 2: Baidu Baike OpenAPI (Strict Academic/Affiliation Gate)
// ============================================================

pub fn verify_baike_academic_match(
    desc: &str,
    abstract_text: &str,
    affiliation: Option<&str>,
    research_focus: Option<&str>,
) -> bool {
    verify_baike_academic_match_ex(desc, abstract_text, affiliation, None, research_focus, None)
}

pub fn verify_baike_academic_match_ex(
    desc: &str,
    abstract_text: &str,
    affiliation: Option<&str>,
    institution_zh: Option<&str>,
    research_focus: Option<&str>,
    department_zh: Option<&str>,
) -> bool {
    let combined = format!("{desc} {abstract_text}");
    let combined_lc = combined.to_ascii_lowercase();

    const DISQUALIFIERS: &[&str] = &[
        "公安局",
        "派出所",
        "检察院",
        "法院院长",
        "市委书记",
        "县长",
        "副市长",
        "歌手",
        "演员",
        "足球运动员",
        "篮球运动员",
        "主持人",
        "相声",
        "导演",
        "小说",
        "电视剧",
        "漫画",
        "游戏角色",
        "网红",
        "主播",
        "律师",
        "企业家",
        "董事长",
        "书画家",
        "画家",
        "诗人",
        "作家",
    ];
    for bad in DISQUALIFIERS {
        if combined.contains(bad) {
            return false;
        }
    }

    const ACADEMIC_TITLES: &[&str] = &[
        "院士",
        "教授",
        "博士生导师",
        "博导",
        "主任医师",
        "副主任医师",
        "研究员",
        "科学家",
        "院长",
    ];
    const ACADEMIC_PLACES: &[&str] = &[
        "大学",
        "医院",
        "医学院",
        "学院",
        "研究所",
        "实验室",
        "医学",
        "骨科",
        "肿瘤",
        "生物",
        "计算机",
        "人工智能",
    ];
    let has_title = ACADEMIC_TITLES.iter().any(|k| combined.contains(k));
    let has_place = ACADEMIC_PLACES.iter().any(|k| combined.contains(k));

    let inst_tokens = extract_distinctive_institution_tokens(affiliation, institution_zh);
    let has_cjk_inst_target = inst_tokens.iter().any(|t| pubmed::contains_cjk(t));

    if hay_matches_any_token(&combined, &combined_lc, &inst_tokens) > 0 {
        return has_title || has_place;
    }

    if has_cjk_inst_target {
        return false;
    }

    let focus_tokens = extract_focus_tokens(research_focus, department_zh);
    if hay_matches_any_token(&combined, &combined_lc, &focus_tokens) > 0 && has_title {
        return true;
    }

    let has_any_affiliation = affiliation.is_some_and(|s| !s.trim().is_empty());
    has_title && has_place && !has_any_affiliation
}

async fn probe_baidu_baike_portrait(ctx: &EffectiveAvatarContext) -> Vec<ScholarAvatarCandidate> {
    let cjk_name = ctx
        .chinese_name
        .as_deref()
        .map(str::trim)
        .filter(|s| pubmed::contains_cjk(s))
        .or_else(|| {
            let n = ctx.name.trim();
            pubmed::contains_cjk(n).then_some(n)
        });

    let Some(bk_key) = cjk_name else {
        return Vec::new();
    };

    let Ok(client) = build_http_client(5, true) else {
        return Vec::new();
    };
    let url = format!(
        "https://baike.baidu.com/api/openapi/BaikeLemmaCardApi?scope=103&format=json&appid=379020&bk_key={}",
        urlencoding::encode(bk_key)
    );
    let Ok(resp) = client.get(&url).send().await else {
        return Vec::new();
    };
    if !resp.status().is_success() {
        return Vec::new();
    }
    let Ok(val) = resp.json::<Value>().await else {
        return Vec::new();
    };
    let image = val
        .get("image")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    if image.is_empty() || looks_like_bad_image_url(image) {
        return Vec::new();
    }

    let desc = val.get("desc").and_then(Value::as_str).unwrap_or("");
    let abs = val.get("abstract").and_then(Value::as_str).unwrap_or("");
    if !verify_baike_academic_match_ex(
        desc,
        abs,
        ctx.affiliation.as_deref(),
        ctx.institution_zh.as_deref(),
        ctx.research_focus.as_deref(),
        ctx.department_zh.as_deref(),
    ) {
        return Vec::new();
    }

    let page_url = val
        .get("url")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let title = if desc.is_empty() {
        format!("{bk_key} - 百度百科")
    } else {
        format!("{bk_key}（{desc}）")
    };

    vec![ScholarAvatarCandidate {
        image_url: image.to_string(),
        thumbnail_url: image.to_string(),
        page_url,
        title,
        source: "baidu_baike".to_string(),
        confidence: 0.91,
    }]
}

// ============================================================
// Tier 3: Bing Face-Portrait Search + Page Verification + Strict Gate
// ============================================================

#[derive(Debug, Clone)]
pub struct BingImageRaw {
    pub title: String,
    pub page_url: String,
    pub media_url: String,
    pub thumb_url: String,
}

#[derive(Debug, Clone)]
pub struct BingScoreDetail {
    pub score: f64,
    pub aff_matched: bool,
    pub focus_matched: bool,
    pub academic_domain: bool,
}

pub fn parse_bing_image_blocks(html: &str) -> Vec<BingImageRaw> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    let needle = " m=\"{";
    let mut cursor = 0usize;

    while let Some(rel) = html[cursor..].find(needle) {
        let json_start = cursor + rel + 4;
        let Some(end_rel) = html[json_start..].find('"') else {
            break;
        };
        let raw_attr = &html[json_start..json_start + end_rel];
        cursor = json_start + end_rel + 1;

        let decoded = unescape_html_basic(raw_attr);
        let Ok(val) = serde_json::from_str::<Value>(&decoded) else {
            continue;
        };
        let murl = val
            .get("murl")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();
        let turl = val
            .get("turl")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();
        if murl.is_empty() && turl.is_empty() {
            continue;
        }
        let dedupe_key = if !murl.is_empty() {
            murl.clone()
        } else {
            turl.clone()
        };
        if !seen.insert(dedupe_key) {
            continue;
        }

        let title = val
            .get("t")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();
        let purl = val
            .get("purl")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();

        out.push(BingImageRaw {
            title,
            page_url: purl,
            media_url: murl,
            thumb_url: turl,
        });
    }

    out
}

fn has_conflicting_baike_institution(title: &str, inst_tokens: &[String]) -> bool {
    if inst_tokens.is_empty() {
        return false;
    }
    if !title.contains("百度百科") && !title.contains('（') {
        return false;
    }
    let Some(open) = title.find('（') else {
        return false;
    };
    let rest = &title[open + '（'.len_utf8()..];
    let paren = rest.split('）').next().unwrap_or(rest);
    let mentions_other_org = ["大学", "医院", "研究院", "研究所", "科学院", "学院", "公司", "集团", "局"]
        .iter()
        .any(|k| paren.contains(k));
    if !mentions_other_org {
        return false;
    }
    let paren_lc = paren.to_ascii_lowercase();
    hay_matches_any_token(paren, &paren_lc, inst_tokens) == 0
}

pub fn score_bing_candidate_detailed(
    raw: &BingImageRaw,
    name: &str,
    chinese_name: Option<&str>,
    inst_tokens: &[String],
    focus_tokens: &[String],
) -> Option<BingScoreDetail> {
    let primary_url = if !raw.media_url.is_empty() {
        raw.media_url.as_str()
    } else {
        raw.thumb_url.as_str()
    };
    if looks_like_bad_image_url(primary_url) {
        return None;
    }

    let hay = format!("{} {} {}", raw.title, raw.page_url, raw.media_url);
    let hay_lc = hay.to_ascii_lowercase();

    const NEGATIVE_WORDS: &[&str] = &[
        "lawyer",
        "attorney",
        "law firm",
        "chambers.com/lawyer",
        "jonesday",
        "baufinanzierung",
        "realtor",
        "real estate",
        "guitar",
        "musician",
        "actor",
        "actress",
        "football",
        "soccer",
        "nba",
        "律师",
        "公安局",
        "演员",
        "歌手",
        "漫画",
        "游戏",
        "财经",
        "房产",
        "51wendang",
        "docin",
        "wenku",
    ];
    for neg in NEGATIVE_WORDS {
        if hay_lc.contains(neg) {
            return None;
        }
    }

    if !matches_scholar_exact_name(&hay, &hay_lc, name, chinese_name) {
        return None;
    }

    if has_conflicting_baike_institution(&raw.title, inst_tokens) {
        return None;
    }

    let mut score: f64 = 0.40;

    const ACADEMIC_DOMAINS: &[&str] = &[
        ".edu",
        ".ac.uk",
        ".ac.cn",
        ".ac.jp",
        "hospital",
        "medicine",
        "med.",
        "clinic",
        "researchgate.net/profile",
        "scholar.google",
        "orcid.org",
        "baike.baidu.com",
        "wikipedia.org",
        "nih.gov",
        "faculty",
        "zhuanjia",
        "professor",
        "专家",
        "教授",
        "主任医师",
        "医院",
        "大学",
        "院士",
    ];
    let domain_hits = ACADEMIC_DOMAINS
        .iter()
        .filter(|d| hay_lc.contains(*d))
        .count();
    let academic_domain = domain_hits > 0;
    score += (domain_hits.min(3) as f64) * 0.08;

    let aff_hits = hay_matches_any_token(&hay, &hay_lc, inst_tokens);
    let aff_matched = aff_hits > 0;
    if aff_matched {
        score += 0.24 + ((aff_hits - 1).min(2) as f64) * 0.06;
    }

    let focus_hits = hay_matches_any_token(&hay, &hay_lc, focus_tokens);
    let focus_matched = focus_hits > 0;
    if focus_matched {
        score += 0.14;
    }

    let url_lc = raw.media_url.to_ascii_lowercase();
    if [
        "portrait", "headshot", "profile", "faculty", "avatar", "photo", "people", "zhuanjia",
    ]
    .iter()
    .any(|k| url_lc.contains(k))
    {
        score += 0.04;
    }

    Some(BingScoreDetail {
        score: score.clamp(0.0, 0.94),
        aff_matched,
        focus_matched,
        academic_domain,
    })
}

fn build_bing_portrait_queries(ctx: &EffectiveAvatarContext) -> Vec<String> {
    let mut queries = Vec::new();
    let focus_en = ctx
        .research_focus
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| {
            s.split(['/', ',', '，', ';'])
                .next()
                .unwrap_or(s)
                .trim()
                .chars()
                .take(28)
                .collect::<String>()
        })
        .unwrap_or_default();

    let zh_name = ctx
        .chinese_name
        .as_deref()
        .map(str::trim)
        .filter(|s| pubmed::contains_cjk(s))
        .or_else(|| pubmed::contains_cjk(&ctx.name).then_some(ctx.name.trim()));

    if let Some(zh) = zh_name {
        let inst_zh = ctx
            .institution_zh
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .or_else(|| {
                ctx.affiliation
                    .as_deref()
                    .filter(|s| pubmed::contains_cjk(s))
                    .map(extract_primary_institution)
            })
            .unwrap_or_default();
        let dept_zh = ctx
            .department_zh
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .or_else(|| {
                ctx.research_focus
                    .as_deref()
                    .filter(|s| pubmed::contains_cjk(s))
                    .map(|s| s.split(['/', ',', '，']).next().unwrap_or(s).trim().to_string())
            })
            .unwrap_or_default();

        let mut parts1 = vec![zh.to_string()];
        if !inst_zh.is_empty() {
            parts1.push(inst_zh.clone());
        }
        if !dept_zh.is_empty() {
            parts1.push(dept_zh.clone());
        } else {
            parts1.push("教授".to_string());
        }
        queries.push(parts1.join(" "));

        if let Some(pos) = inst_zh.find("附属") {
            let uni = inst_zh[..pos].trim();
            if uni.chars().count() >= 3 {
                let mut parts2 = vec![zh.to_string(), uni.to_string()];
                if !dept_zh.is_empty() {
                    parts2.push(dept_zh);
                } else {
                    parts2.push("教授".to_string());
                }
                let q2 = parts2.join(" ");
                if !queries.contains(&q2) {
                    queries.push(q2);
                }
            }
        }
    } else {
        let inst_en = ctx
            .affiliation
            .as_deref()
            .map(extract_primary_institution)
            .unwrap_or_default();
        let mut parts = vec![ctx.name.trim().to_string()];
        if !inst_en.is_empty() {
            parts.push(inst_en);
        }
        if !focus_en.is_empty() {
            parts.push(focus_en);
        } else {
            parts.push("professor".to_string());
        }
        queries.push(parts.join(" "));
    }

    queries
}

fn should_skip_page_verification(url: &str) -> bool {
    let lc = url.to_ascii_lowercase();
    if !lc.starts_with("http://") && !lc.starts_with("https://") {
        return true;
    }
    const SKIP_HOSTS: &[&str] = &[
        "researchgate.net",
        "linkedin.com",
        "facebook.com",
        "instagram.com",
        "twitter.com",
        "x.com",
        "youtube.com",
        "baike.baidu.com",
        "scholar.google",
    ];
    SKIP_HOSTS.iter().any(|h| lc.contains(h))
}

async fn verify_page_body_identity(
    client: &Client,
    page_url: &str,
    ctx: &EffectiveAvatarContext,
) -> bool {
    if ctx.distinctive_inst_tokens.is_empty() || should_skip_page_verification(page_url) {
        return false;
    }
    let Some((_, html)) = fetch_safe_html_capped(client, page_url).await else {
        return false;
    };
    let capped: String = html.chars().take(80_000).collect();
    let capped_lc = capped.to_ascii_lowercase();
    let has_name = matches_scholar_exact_name(
        &capped,
        &capped_lc,
        &ctx.name,
        ctx.chinese_name.as_deref(),
    );
    let has_inst = hay_matches_any_token(&capped, &capped_lc, &ctx.distinctive_inst_tokens) > 0;
    has_name && has_inst
}

async fn probe_bing_portraits(ctx: &EffectiveAvatarContext) -> Vec<ScholarAvatarCandidate> {
    let Ok(client) = build_http_client(6, true) else {
        return Vec::new();
    };
    let queries = build_bing_portrait_queries(ctx);

    let fetch_one = |q: String| {
        let client_ref = client.clone();
        async move {
            let url = format!(
                "https://cn.bing.com/images/async?q={}&first=1&count=12&qft=+filterui:face-portrait",
                urlencoding::encode(&q)
            );
            let Ok(resp) = client_ref
                .get(&url)
                .header("Accept-Language", "zh-CN,zh;q=0.9,en;q=0.8")
                .send()
                .await
            else {
                return Vec::new();
            };
            if !resp.status().is_success() {
                return Vec::new();
            }
            let Ok(html) = resp.text().await else {
                return Vec::new();
            };
            parse_bing_image_blocks(&html)
        }
    };

    let q0 = queries.first().cloned();
    let q1 = queries.get(1).cloned();
    let (raw0, raw1) = tokio::join!(
        Box::pin(async {
            match q0 {
                Some(q) => fetch_one(q).await,
                None => Vec::new(),
            }
        }),
        Box::pin(async {
            match q1 {
                Some(q) => fetch_one(q).await,
                None => Vec::new(),
            }
        }),
    );

    let mut candidates: Vec<(BingScoreDetail, ScholarAvatarCandidate)> = Vec::new();
    let mut seen_urls = HashSet::new();

    for raw in raw0.into_iter().chain(raw1.into_iter()) {
        let Some(detail) = score_bing_candidate_detailed(
            &raw,
            &ctx.name,
            ctx.chinese_name.as_deref(),
            &ctx.distinctive_inst_tokens,
            &ctx.distinctive_focus_tokens,
        ) else {
            continue;
        };
        if detail.score < 0.44 {
            continue;
        }
        let image_url = if !raw.media_url.is_empty() {
            raw.media_url.clone()
        } else {
            raw.thumb_url.clone()
        };
        if !seen_urls.insert(image_url.clone()) {
            continue;
        }
        let thumbnail_url = rewrite_bing_thumb_cn(&raw.thumb_url).unwrap_or_else(|| {
            if !raw.thumb_url.is_empty() {
                raw.thumb_url.clone()
            } else {
                image_url.clone()
            }
        });
        let source = if detail.aff_matched && detail.score >= 0.64 {
            "bing_verified".to_string()
        } else {
            "bing".to_string()
        };

        candidates.push((
            detail.clone(),
            ScholarAvatarCandidate {
                image_url,
                thumbnail_url,
                page_url: raw.page_url,
                title: raw.title,
                source,
                confidence: detail.score,
            },
        ));
    }

    candidates.sort_by(|a, b| {
        b.1.confidence
            .partial_cmp(&a.1.confidence)
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    candidates.truncate(6);

    if !ctx.distinctive_inst_tokens.is_empty() {
        let to_verify_indices: Vec<usize> = candidates
            .iter()
            .enumerate()
            .filter(|(_, (d, c))| {
                c.source != "bing_verified"
                    && (d.focus_matched || d.academic_domain || ctx.chinese_name.is_some())
            })
            .map(|(i, _)| i)
            .take(3)
            .collect();

        if !to_verify_indices.is_empty() {
            if let Ok(page_client) = build_http_client(4, true) {
                let u0 = to_verify_indices
                    .first()
                    .map(|&i| candidates[i].1.page_url.clone());
                let u1 = to_verify_indices
                    .get(1)
                    .map(|&i| candidates[i].1.page_url.clone());
                let u2 = to_verify_indices
                    .get(2)
                    .map(|&i| candidates[i].1.page_url.clone());

                let (v0, v1, v2) = tokio::join!(
                    Box::pin(async {
                        match u0 {
                            Some(ref u) => verify_page_body_identity(&page_client, u, ctx).await,
                            None => false,
                        }
                    }),
                    Box::pin(async {
                        match u1 {
                            Some(ref u) => verify_page_body_identity(&page_client, u, ctx).await,
                            None => false,
                        }
                    }),
                    Box::pin(async {
                        match u2 {
                            Some(ref u) => verify_page_body_identity(&page_client, u, ctx).await,
                            None => false,
                        }
                    }),
                );

                for (slot, ok) in [v0, v1, v2].into_iter().enumerate() {
                    if ok {
                        if let Some(&idx) = to_verify_indices.get(slot) {
                            candidates[idx].1.source = "bing_verified".to_string();
                            candidates[idx].1.confidence =
                                candidates[idx].1.confidence.max(0.86);
                        }
                    }
                }
            }
        }
    }

    candidates.sort_by(|a, b| {
        let a_ver = a.1.source == "bing_verified";
        let b_ver = b.1.source == "bing_verified";
        b_ver.cmp(&a_ver).then_with(|| {
            b.1.confidence
                .partial_cmp(&a.1.confidence)
                .unwrap_or(std::cmp::Ordering::Equal)
        })
    });

    candidates.into_iter().map(|(_, c)| c).collect()
}

// ============================================================
// Tier 3A & 3.5: Institution Official Website Search (Direct + AI)
// ============================================================

const INSTITUTION_WEBSITE_AI_SCHEMA_JSON: &str = r#"{
  "type": "object",
  "additionalProperties": false,
  "required": [
    "chineseName",
    "institutionZh",
    "departmentZh",
    "institutionDomain",
    "profileUrls",
    "portraitImageUrls",
    "searchQueries",
    "matchedReason"
  ],
  "properties": {
    "chineseName": { "type": "string" },
    "institutionZh": { "type": "string" },
    "departmentZh": { "type": "string" },
    "institutionDomain": { "type": "string" },
    "profileUrls": { "type": "array", "items": { "type": "string" } },
    "portraitImageUrls": { "type": "array", "items": { "type": "string" } },
    "searchQueries": { "type": "array", "items": { "type": "string" } },
    "matchedReason": { "type": "string" }
  }
}"#;

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiInstitutionAvatarPlan {
    #[serde(default)]
    pub chinese_name: String,
    #[serde(default)]
    pub institution_zh: String,
    #[serde(default)]
    pub department_zh: String,
    #[serde(default)]
    pub institution_domain: String,
    #[serde(default)]
    pub profile_urls: Vec<String>,
    #[serde(default)]
    pub portrait_image_urls: Vec<String>,
    #[serde(default)]
    pub search_queries: Vec<String>,
    #[serde(default)]
    pub matched_reason: String,
}

pub fn parse_ai_institution_plan_json(raw: &str) -> Option<AiInstitutionAvatarPlan> {
    let slice = extract_json_object_slice(raw);
    serde_json::from_str::<AiInstitutionAvatarPlan>(slice).ok()
}

fn extract_url_host(url: &str) -> Option<String> {
    let parsed = Url::parse(url.trim()).ok()?;
    let host = parsed
        .host_str()?
        .trim_start_matches('[')
        .trim_end_matches(']')
        .trim_end_matches('.')
        .to_ascii_lowercase();
    (!host.is_empty()).then_some(host)
}

fn normalize_domain_hint(raw: &str) -> Option<String> {
    let trimmed = raw.trim().to_ascii_lowercase();
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
        return extract_url_host(&trimmed);
    }
    let clean = trimmed
        .split('/')
        .next()
        .unwrap_or("")
        .trim_start_matches("www.")
        .trim_matches('.');
    (clean.contains('.') && !clean.contains(' ')).then(|| clean.to_string())
}

fn registrable_domain_suffix(host: &str) -> String {
    let parts: Vec<&str> = host
        .trim_matches('.')
        .split('.')
        .filter(|s| !s.is_empty())
        .collect();
    if parts.len() <= 2 {
        return parts.join(".");
    }
    let second_last = parts[parts.len() - 2];
    let last = parts[parts.len() - 1];
    let is_compound_tld = last.len() == 2
        && matches!(
            second_last,
            "edu" | "ac" | "gov" | "org" | "com" | "net" | "co" | "go" | "or"
        );
    if is_compound_tld && parts.len() >= 3 {
        parts[parts.len() - 3..].join(".")
    } else {
        parts[parts.len() - 2..].join(".")
    }
}

pub fn hosts_share_registrable_domain(host_a: &str, host_b: &str) -> bool {
    let a = host_a.trim().trim_start_matches("www.").to_ascii_lowercase();
    let b = host_b.trim().trim_start_matches("www.").to_ascii_lowercase();
    if a.is_empty() || b.is_empty() {
        return false;
    }
    if a == b || a.ends_with(&format!(".{b}")) || b.ends_with(&format!(".{a}")) {
        return true;
    }
    registrable_domain_suffix(&a) == registrable_domain_suffix(&b)
}

pub fn is_institution_host(url: &str) -> bool {
    let Some(host) = extract_url_host(url) else {
        return false;
    };
    const ACADEMIC_TLDS: &[&str] = &[
        ".edu",
        ".edu.cn",
        ".ac.cn",
        ".ac.uk",
        ".edu.au",
        ".ac.jp",
        ".edu.hk",
        ".edu.sg",
        ".edu.tw",
        ".ac.kr",
        ".edu.my",
        ".ac.nz",
        ".nih.gov",
        ".mpg.de",
        ".cnrs.fr",
        ".inserm.fr",
        ".org.cn",
    ];
    if ACADEMIC_TLDS.iter().any(|tld| host.ends_with(tld)) {
        return true;
    }
    const INST_HOST_HINTS: &[&str] = &[
        "hospital",
        "hosp",
        "clinic",
        "med.",
        "medicine",
        "medical",
        "health",
        "univ",
        "college",
        "school",
        "institute",
        "research",
        "cancer",
        "ortho",
        "wchscu",
        "cqmu",
        "xiangya",
        "pumch",
        "pkuhsc",
        "yiyuan",
        "daxue",
    ];
    INST_HOST_HINTS.iter().any(|h| host.contains(h))
}

/// Scores how likely a URL is a scholar's official university / hospital / institute profile page.
/// Returns a negative score for blocked non-institution domains (social media, publishers, stock photo sites, PDFs).
pub fn score_institution_page_url(
    url: &str,
    inst_tokens: &[String],
    ai_domain: Option<&str>,
) -> i32 {
    if !is_safe_public_url(url) {
        return -100;
    }
    let lc = url.to_ascii_lowercase();
    let path_only = lc.split('?').next().unwrap_or(&lc);
    if path_only.ends_with(".pdf")
        || path_only.ends_with(".doc")
        || path_only.ends_with(".docx")
        || path_only.ends_with(".ppt")
        || path_only.ends_with(".pptx")
        || path_only.ends_with(".zip")
    {
        return -100;
    }

    let Some(host) = extract_url_host(url) else {
        return -100;
    };

    const BLOCKED_DOMAINS: &[&str] = &[
        "facebook.com",
        "twitter.com",
        "x.com",
        "instagram.com",
        "linkedin.com",
        "youtube.com",
        "youtu.be",
        "tiktok.com",
        "zhihu.com",
        "weibo.com",
        "douyin.com",
        "xiaohongshu.com",
        "bilibili.com",
        "baike.baidu.com",
        "wikipedia.org",
        "wikidata.org",
        "researchgate.net",
        "scholar.google",
        "pubmed.ncbi.nlm.nih.gov",
        "pmc.ncbi.nlm.nih.gov",
        "europepmc.org",
        "doi.org",
        "openalex.org",
        "orcid.org",
        "semanticscholar.org",
        "springer.com",
        "link.springer.com",
        "sciencedirect.com",
        "elsevier.com",
        "wiley.com",
        "onlinelibrary.wiley.com",
        "nature.com",
        "thelancet.com",
        "bmj.com",
        "frontiersin.org",
        "mdpi.com",
        "plos.org",
        "arxiv.org",
        "biorxiv.org",
        "medrxiv.org",
        "cell.com",
        "science.org",
        "jamanetwork.com",
        "nejm.org",
        "tandfonline.com",
        "sagepub.com",
        "oup.com",
        "cambridge.org",
        "ieee.org",
        "acm.org",
        "docin.com",
        "wenku.baidu.com",
        "51wendang.com",
        "qichacha.com",
        "tianyancha.com",
        "pinterest.com",
        "istockphoto.com",
        "shutterstock.com",
        "gettyimages.com",
        "alamy.com",
        "vcg.com",
        "bing.com",
        "baidu.com",
        "google.com",
        "sohu.com",
        "163.com",
        "sina.com.cn",
        "qq.com",
    ];
    if BLOCKED_DOMAINS
        .iter()
        .any(|d| host == *d || host.ends_with(&format!(".{d}")) || host.contains(d))
    {
        return -100;
    }

    let mut score = 0i32;

    if is_institution_host(url) {
        score += 45;
    }

    if let Some(domain_hint) = ai_domain.and_then(normalize_domain_hint) {
        if hosts_share_registrable_domain(&host, &domain_hint) {
            score += 48;
        }
    }

    let host_token_hit = inst_tokens.iter().any(|tok| {
        !pubmed::contains_cjk(tok)
            && tok.len() >= 4
            && !tok.contains(' ')
            && host.contains(tok.as_str())
    });
    if host_token_hit {
        score += 40;
    }

    const PROFILE_PATH_CUES: &[&str] = &[
        "/faculty",
        "/people",
        "/profile",
        "/staff",
        "/person",
        "/doctor",
        "/physician",
        "/clinician",
        "/expert",
        "/zhuanjia",
        "/teacher",
        "/tutor",
        "/mentor",
        "/daoshi",
        "/szdw",
        "/jsml",
        "/zjjs",
        "/ysjs",
        "/ksjs",
        "/ryjs",
        "/team",
        "/member",
        "/directory",
        "/bio",
        "/investigator",
        "/researcher",
        "/~",
    ];
    if PROFILE_PATH_CUES.iter().any(|p| path_only.contains(p)) {
        score += 26;
    }

    const NEWS_PATH_CUES: &[&str] = &[
        "/news/",
        "/notice/",
        "/gonggao/",
        "/tzgg/",
        "/xwdt/",
        "/xwzx/",
        "/events/",
        "/press/",
        "/blog/",
    ];
    if NEWS_PATH_CUES.iter().any(|p| path_only.contains(p)) {
        score -= 22;
    }

    score
}

/// Decodes Bing web search redirect links (`https://www.bing.com/ck/a?...&u=a1<url-safe-base64>`).
pub fn decode_bing_redirect_url(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let Ok(parsed) = Url::parse(trimmed) else {
        return None;
    };
    let host = parsed.host_str().unwrap_or("").to_ascii_lowercase();
    if !host.ends_with("bing.com") || !parsed.path().starts_with("/ck/") {
        return is_safe_public_url(trimmed).then(|| trimmed.to_string());
    }
    for (k, v) in parsed.query_pairs() {
        if k == "u" {
            let encoded = v.strip_prefix("a1").unwrap_or(&v);
            let decoded_bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
                .decode(encoded)
                .or_else(|_| base64::engine::general_purpose::URL_SAFE.decode(encoded))
                .ok()?;
            let decoded = String::from_utf8(decoded_bytes).ok()?;
            let clean = decoded.trim();
            if is_safe_public_url(clean) {
                return Some(clean.to_string());
            }
        }
    }
    None
}

/// Extracts organic result URLs from Bing web search HTML (`<li class="b_algo"...><h2><a href="...">`).
pub fn parse_bing_web_result_urls(html: &str) -> Vec<String> {
    let lower = html.to_ascii_lowercase();
    let mut urls = Vec::new();
    let mut seen = HashSet::new();

    let mut cursor = 0usize;
    while let Some(rel) = lower[cursor..].find("b_algo") {
        let abs = cursor + rel;
        let block_end = ceil_char_boundary(html, (abs + 2200).min(html.len()));
        let block = &html[abs..block_end];
        let block_lc = &lower[abs..block_end];
        cursor = abs + "b_algo".len();

        let a_start_rel = block_lc
            .find("<h2")
            .and_then(|h2_pos| block_lc[h2_pos..].find("<a ").map(|a| h2_pos + a))
            .or_else(|| block_lc.find("<a "));
        let Some(a_rel) = a_start_rel else {
            continue;
        };
        let Some(gt_rel) = block[a_rel..].find('>') else {
            continue;
        };
        let a_tag = &block[a_rel..=a_rel + gt_rel];
        let Some(href) = extract_attr_value(a_tag, "href") else {
            continue;
        };
        let Some(resolved) = decode_bing_redirect_url(&href) else {
            continue;
        };
        if seen.insert(resolved.clone()) {
            urls.push(resolved);
        }
        if urls.len() >= 10 {
            break;
        }
    }
    urls
}

fn contains_ascii_word(hay_lc: &str, word: &str) -> bool {
    if word.is_empty() {
        return false;
    }
    let hay_bytes = hay_lc.as_bytes();
    let mut start = 0usize;
    while let Some(rel) = hay_lc[start..].find(word) {
        let pos = start + rel;
        let end = pos + word.len();
        let before_ok = pos == 0 || !hay_bytes[pos - 1].is_ascii_alphanumeric();
        let after_ok = end == hay_bytes.len() || !hay_bytes[end].is_ascii_alphanumeric();
        if before_ok && after_ok {
            return true;
        }
        start = pos + 1;
    }
    false
}

/// Word-boundary-aware scholar name match for institution web page verification
/// (prevents e.g. `"Xin Chen"` from falsely matching `"Xinyi Chen"` on a faculty page).
pub fn matches_scholar_page_name(
    text_raw: &str,
    text_lc: &str,
    name: &str,
    chinese_name: Option<&str>,
) -> bool {
    if let Some(zh) = chinese_name.map(str::trim).filter(|s| pubmed::contains_cjk(s)) {
        if text_raw.contains(zh) {
            return true;
        }
    }
    if pubmed::contains_cjk(name) && text_raw.contains(name.trim()) {
        return true;
    }
    let raw_words: Vec<&str> = name.split_whitespace().filter(|w| !w.is_empty()).collect();
    if raw_words.len() >= 2 {
        let surname = raw_words
            .last()
            .unwrap()
            .trim_matches(|c: char| !c.is_ascii_alphanumeric())
            .to_ascii_lowercase();
        let given_raw = raw_words[0]
            .trim_matches(|c: char| !c.is_ascii_alphanumeric() && c != '-')
            .to_ascii_lowercase();
        if surname.len() < 2 || given_raw.len() < 2 {
            return false;
        }
        if !contains_ascii_word(text_lc, &surname) {
            return false;
        }
        if given_raw.contains('-') {
            let joined = given_raw.replace('-', "");
            let parts: Vec<&str> = given_raw.split('-').filter(|p| p.len() >= 2).collect();
            let all_parts = !parts.is_empty() && parts.iter().all(|p| contains_ascii_word(text_lc, p));
            return contains_ascii_word(text_lc, &given_raw)
                || contains_ascii_word(text_lc, &joined)
                || all_parts;
        }
        return contains_ascii_word(text_lc, &given_raw);
    }
    let single = name
        .trim_matches(|c: char| !c.is_ascii_alphanumeric())
        .to_ascii_lowercase();
    single.len() >= 4 && contains_ascii_word(text_lc, &single)
}

/// Verifies an institution web page truly describes the target scholar (strict name + institution/academic check).
pub fn verify_institution_page_identity(
    html: &str,
    page_url: &str,
    name: &str,
    chinese_name: Option<&str>,
    inst_tokens: &[String],
    focus_tokens: &[String],
    ai_domain: Option<&str>,
) -> bool {
    let title = extract_html_title(html);
    let title_lc = title.to_ascii_lowercase();
    for err_cue in [
        "404",
        "not found",
        "access denied",
        "forbidden",
        "页面不存在",
        "找不到页面",
        "安全验证",
        "请登录",
    ] {
        if title_lc.contains(err_cue) || title.contains(err_cue) {
            return false;
        }
    }

    let capped_html: String = html.chars().take(160_000).collect();
    let plain = strip_html_to_text(&capped_html);
    let body_raw = format!("{title} {plain}");
    let body_lc = body_raw.to_ascii_lowercase();

    if !matches_scholar_page_name(&body_raw, &body_lc, name, chinese_name) {
        return false;
    }

    const ACADEMIC_CUES: &[&str] = &[
        "professor",
        "faculty",
        "researcher",
        "scientist",
        "physician",
        "surgeon",
        "clinician",
        "investigator",
        "department",
        "university",
        "hospital",
        "institute",
        "college",
        "clinic",
        "laboratory",
        "ph.d",
        "phd",
        "m.d.",
        "教授",
        "副教授",
        "讲师",
        "研究员",
        "副研究员",
        "主任医师",
        "副主任医师",
        "主治医师",
        "医师",
        "博士生导师",
        "博导",
        "硕士生导师",
        "硕导",
        "院长",
        "副院长",
        "科室",
        "医院",
        "大学",
        "学院",
        "研究所",
        "实验室",
        "专家介绍",
        "师资",
    ];
    let has_academic_cue = ACADEMIC_CUES
        .iter()
        .any(|k| body_raw.contains(k) || body_lc.contains(k));

    let host = extract_url_host(page_url).unwrap_or_default();
    let host_matches_ai_domain = ai_domain
        .and_then(normalize_domain_hint)
        .is_some_and(|d| hosts_share_registrable_domain(&host, &d));
    let host_matches_inst_token = inst_tokens.iter().any(|tok| {
        !pubmed::contains_cjk(tok)
            && tok.len() >= 4
            && !tok.contains(' ')
            && host.contains(tok.as_str())
    });
    let body_matches_inst = hay_matches_any_token(&body_raw, &body_lc, inst_tokens) > 0;
    let body_matches_focus = hay_matches_any_token(&body_raw, &body_lc, focus_tokens) > 0;
    let is_inst_site = is_institution_host(page_url) || host_matches_ai_domain;

    if !inst_tokens.is_empty() {
        if (body_matches_inst || host_matches_inst_token || host_matches_ai_domain)
            && (has_academic_cue || is_inst_site)
        {
            return true;
        }
        return is_inst_site && body_matches_focus && has_academic_cue;
    }

    if !focus_tokens.is_empty() {
        return is_inst_site && has_academic_cue && body_matches_focus;
    }
    is_inst_site && has_academic_cue
}

fn build_institution_web_queries(ctx: &EffectiveAvatarContext) -> Vec<String> {
    let mut queries = Vec::new();
    let zh_name = ctx
        .chinese_name
        .as_deref()
        .map(str::trim)
        .filter(|s| pubmed::contains_cjk(s))
        .or_else(|| pubmed::contains_cjk(&ctx.name).then_some(ctx.name.trim()));

    if let Some(zh) = zh_name {
        let inst_zh = ctx
            .institution_zh
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .or_else(|| {
                ctx.affiliation
                    .as_deref()
                    .filter(|s| pubmed::contains_cjk(s))
                    .map(extract_primary_institution)
            })
            .unwrap_or_default();
        if !inst_zh.is_empty() {
            let dept_zh = ctx.department_zh.as_deref().unwrap_or("").trim();
            let q = if !dept_zh.is_empty() {
                format!("\"{zh}\" \"{inst_zh}\" {dept_zh} 专家介绍 OR 教授 OR 导师")
            } else {
                format!("\"{zh}\" \"{inst_zh}\" 专家介绍 OR 教授 OR 主任医师 OR 师资")
            };
            queries.push(q);
        }
    }

    let inst_en = ctx
        .affiliation
        .as_deref()
        .map(extract_primary_institution)
        .unwrap_or_default();
    if !inst_en.is_empty() && !pubmed::contains_cjk(&ctx.name) {
        queries.push(format!(
            "\"{}\" \"{}\" faculty OR profile OR staff OR people",
            ctx.name.trim(),
            inst_en
        ));
    }

    queries.truncate(2);
    queries
}

async fn search_bing_web_urls(client: &Client, query: &str) -> Vec<String> {
    let url = format!(
        "https://cn.bing.com/search?q={}&count=10",
        urlencoding::encode(query)
    );
    let Ok(resp) = client
        .get(&url)
        .header("Accept-Language", "zh-CN,zh;q=0.9,en;q=0.8")
        .send()
        .await
    else {
        return Vec::new();
    };
    if !resp.status().is_success() {
        return Vec::new();
    }
    let Ok(html) = resp.text().await else {
        return Vec::new();
    };
    parse_bing_web_result_urls(&html)
}

async fn fetch_institution_page_candidates(
    client: &Client,
    page_url: &str,
    ctx: &EffectiveAvatarContext,
    ai_domain: Option<&str>,
    source_tag: &str,
) -> (bool, Vec<ScholarAvatarCandidate>) {
    let Some((final_url, html)) = fetch_safe_html_capped(client, page_url).await else {
        return (false, Vec::new());
    };
    let capped: String = html.chars().take(240_000).collect();
    if !verify_institution_page_identity(
        &capped,
        &final_url,
        &ctx.name,
        ctx.chinese_name.as_deref(),
        &ctx.distinctive_inst_tokens,
        &ctx.distinctive_focus_tokens,
        ai_domain,
    ) {
        return (false, Vec::new());
    }

    let portraits = extract_html_portrait_candidates(
        &capped,
        &final_url,
        &ctx.name,
        ctx.chinese_name.as_deref(),
    );
    if portraits.is_empty() {
        return (true, Vec::new());
    }

    let host_label = extract_url_host(&final_url).unwrap_or_else(|| "官网".to_string());
    let page_title = extract_html_title(&capped);
    let suffix = if source_tag == "institution_website_ai" {
        "官网 AI"
    } else {
        "学校/单位官网"
    };
    let display_title = if !page_title.is_empty() {
        let short_title: String = page_title.chars().take(48).collect();
        format!("{short_title} ({host_label} · {suffix})")
    } else {
        format!("{} ({host_label} · {suffix})", ctx.name)
    };

    let base_conf = if source_tag == "institution_website_ai" {
        0.93
    } else {
        0.91
    };

    let out = portraits
        .into_iter()
        .take(2)
        .enumerate()
        .map(|(idx, p)| {
            let bonus = if p.score >= 85 { 0.01 } else { 0.0 };
            let conf = (base_conf + bonus - (idx as f64) * 0.02).clamp(0.85, 0.95);
            ScholarAvatarCandidate {
                image_url: p.image_url.clone(),
                thumbnail_url: p.image_url,
                page_url: final_url.clone(),
                title: display_title.clone(),
                source: source_tag.to_string(),
                confidence: conf,
            }
        })
        .collect();
    (true, out)
}

/// Non-AI lightweight institution official website probe (graceful fallback when AI is disabled/unavailable).
async fn probe_institution_website_direct(
    ctx: &EffectiveAvatarContext,
) -> Vec<ScholarAvatarCandidate> {
    let queries = build_institution_web_queries(ctx);
    if queries.is_empty() {
        return Vec::new();
    }

    let inner = async {
        let Ok(client) = build_http_client(4, true) else {
            return Vec::new();
        };

        let q0 = queries.first().cloned();
        let q1 = queries.get(1).cloned();
        let (urls0, urls1) = tokio::join!(
            Box::pin(async {
                match q0 {
                    Some(ref q) => search_bing_web_urls(&client, q).await,
                    None => Vec::new(),
                }
            }),
            Box::pin(async {
                match q1 {
                    Some(ref q) => search_bing_web_urls(&client, q).await,
                    None => Vec::new(),
                }
            }),
        );

        let mut scored_urls: Vec<(i32, String)> = Vec::new();
        let mut seen = HashSet::new();
        for u in urls0.into_iter().chain(urls1.into_iter()) {
            if !seen.insert(u.clone()) {
                continue;
            }
            let s = score_institution_page_url(&u, &ctx.distinctive_inst_tokens, None);
            if s >= 45 {
                scored_urls.push((s, u));
            }
        }
        scored_urls.sort_by(|a, b| b.0.cmp(&a.0));
        scored_urls.truncate(2);

        if scored_urls.is_empty() {
            return Vec::new();
        }

        let u0 = scored_urls.first().map(|(_, u)| u.clone());
        let u1 = scored_urls.get(1).map(|(_, u)| u.clone());
        let ((_, c0), (_, c1)) = tokio::join!(
            Box::pin(async {
                match u0 {
                    Some(ref u) => {
                        fetch_institution_page_candidates(
                            &client,
                            u,
                            ctx,
                            None,
                            "institution_website",
                        )
                        .await
                    }
                    None => (false, Vec::new()),
                }
            }),
            Box::pin(async {
                match u1 {
                    Some(ref u) => {
                        fetch_institution_page_candidates(
                            &client,
                            u,
                            ctx,
                            None,
                            "institution_website",
                        )
                        .await
                    }
                    None => (false, Vec::new()),
                }
            }),
        );

        let mut out = Vec::new();
        let mut seen_img = HashSet::new();
        for cand in c0.into_iter().chain(c1.into_iter()) {
            if seen_img.insert(cand.image_url.clone()) {
                out.push(cand);
            }
        }
        out.truncate(2);
        out
    };

    tokio::time::timeout(Duration::from_secs(6), inner)
        .await
        .unwrap_or_default()
}

fn validate_ai_direct_portrait_url(
    raw_url: &str,
    verified_page_hosts: &[String],
    ai_domain: Option<&str>,
    name: &str,
    chinese_name: Option<&str>,
) -> bool {
    if looks_like_bad_image_url(raw_url) {
        return false;
    }
    let Some(img_host) = extract_url_host(raw_url) else {
        return false;
    };
    let same_verified_host = verified_page_hosts
        .iter()
        .any(|h| hosts_share_registrable_domain(&img_host, h));
    let same_ai_domain = ai_domain
        .and_then(normalize_domain_hint)
        .is_some_and(|d| hosts_share_registrable_domain(&img_host, &d));
    if same_verified_host || same_ai_domain {
        return true;
    }
    if is_institution_host(raw_url) {
        let lc = raw_url.to_ascii_lowercase();
        if matches_scholar_exact_name(raw_url, &lc, name, chinese_name) {
            return true;
        }
        return [
            "portrait", "headshot", "faculty", "zhuanjia", "doctor", "teacher", "staff", "profile",
        ]
        .iter()
        .any(|k| lc.contains(k));
    }
    false
}

struct AiWebsiteSearchResult {
    candidates: Vec<ScholarAvatarCandidate>,
    discovered_chinese_name: Option<String>,
    discovered_institution_zh: Option<String>,
    discovered_department_zh: Option<String>,
}

/// AI-assisted official university / hospital / institute website portrait search.
/// Uses live web search first to locate the scholar's real faculty/doctor/staff profile page,
/// gracefully degrades to offline AI query/domain synthesis + Bing web search if live search is unavailable,
/// then strictly fetches, verifies page identity, and extracts non-logo portrait images.
async fn probe_institution_website_with_ai(
    app: &AppHandle,
    state: &AppState,
    ctx: &EffectiveAvatarContext,
    remaining_secs: u64,
) -> AiWebsiteSearchResult {
    let empty = AiWebsiteSearchResult {
        candidates: Vec::new(),
        discovered_chinese_name: None,
        discovered_institution_zh: None,
        discovered_department_zh: None,
    };
    if remaining_secs < 10 {
        return empty;
    }

    let prompt_live = format!(
        "你是学术人物官方资料定位助手。请使用联网搜索，寻找目标学者在其**所属大学、医院或研究所官方网站**上的个人主页、师资介绍页或科室专家介绍页（如 faculty / profile / staff / people / 专家介绍 / 师资队伍页面），用于提取真实人物头像。\n\
         严格要求：\n\
         1. 必须同时核对【姓名】与【所属单位/学校/医院/科室/研究方向】完全一致，严禁返回同名同姓的其他单位人员。\n\
         2. `profileUrls`：仅填 1~3 个真实存在的学校/医院/研究所官网个人主页 URL（优先 `.edu`、`.edu.cn`、`.ac.cn`、大学/医院官网）。禁止填论文链接（PubMed/DOI/Springer/Nature/Elsevier）、维基百科、社交媒体或 PDF。\n\
         3. `portraitImageUrls`：仅当你明确从上述官网个人页中看到本人真人头像图片直链时填 0~2 个；严禁填写校徽、院徽、logo、横幅、二维码、SVG 或臆测 URL，不确定就留空数组 []。\n\
         4. `institutionDomain`：填该单位官网主域名（如 `tsinghua.edu.cn`、`stanford.edu`）。\n\
         5. `chineseName`：若从官方页面明确核实了该学者真实中文汉字姓名则填写，否则留空 \"\"；同时给出规范 `institutionZh`、`departmentZh`。\n\
         6. `searchQueries`：提供 1~2 条面向该单位官网的高精度网页检索词（如 `site:tsinghua.edu.cn \"朱军\" 人工智能`）。\n\
         目标学者信息：\n\
         - 姓名：{}\n\
         - 已知中文名：{}\n\
         - 所属机构/学校/医院：{}\n\
         - 中文机构：{}\n\
         - 研究方向/科室：{}\n\
         - ORCID：{}\n\
         - 已知主页：{}\n\
         请严格按 JSON Schema 输出纯 JSON。",
        ctx.name,
        ctx.chinese_name.as_deref().unwrap_or(""),
        ctx.affiliation.as_deref().unwrap_or(""),
        ctx.institution_zh.as_deref().unwrap_or(""),
        ctx.research_focus.as_deref().unwrap_or(""),
        ctx.orcid.as_deref().unwrap_or(""),
        ctx.homepage_url.as_deref().unwrap_or(""),
    );

    let ai_started = Instant::now();
    let live_timeout = remaining_secs.saturating_sub(7).clamp(6, 16);
    let mut plan = run_avatar_ai_json(
        app,
        state,
        "avatar_inst_web",
        prompt_live,
        Some(INSTITUTION_WEBSITE_AI_SCHEMA_JSON),
        true,
        live_timeout,
    )
    .await
    .and_then(|raw| parse_ai_institution_plan_json(&raw));

    // Graceful degradation: if live web-search call failed/timed out and budget allows,
    // ask AI without live search to infer official domain + site: search queries for local Bing search.
    let elapsed_after_live = ai_started.elapsed().as_secs();
    let rem_after_live = remaining_secs.saturating_sub(elapsed_after_live);
    if plan.is_none() && rem_after_live >= 11 {
        let prompt_offline = format!(
            "请根据以下学者信息，推断其所属大学/医院/研究所的官方主域名、标准中文机构名与科室名，并生成 2 条可用于定位该学者官网个人介绍页的精准搜索引擎检索词（优先使用 `site:官网域名`）。\n\
             严禁编造不确定的具体个人页 URL 或图片 URL（可将 `profileUrls` 和 `portraitImageUrls` 留空 []）。\n\
             目标学者：姓名={}，中文名={}，机构={}，中文机构={}，研究方向={}\n\
             严格按 JSON Schema 输出纯 JSON。",
            ctx.name,
            ctx.chinese_name.as_deref().unwrap_or(""),
            ctx.affiliation.as_deref().unwrap_or(""),
            ctx.institution_zh.as_deref().unwrap_or(""),
            ctx.research_focus.as_deref().unwrap_or(""),
        );
        plan = run_avatar_ai_json(
            app,
            state,
            "avatar_inst_query",
            prompt_offline,
            Some(INSTITUTION_WEBSITE_AI_SCHEMA_JSON),
            false,
            rem_after_live.saturating_sub(5).clamp(6, 8),
        )
        .await
        .and_then(|raw| parse_ai_institution_plan_json(&raw));
    }

    let Some(plan) = plan else {
        return empty;
    };

    let mut enriched_ctx = ctx.clone();
    let mut discovered_chinese_name = None;
    let mut discovered_institution_zh = None;
    let mut discovered_department_zh = None;

    let cand_zh = plan.chinese_name.trim();
    if enriched_ctx.chinese_name.is_none()
        && pubmed::contains_cjk(cand_zh)
        && (2..=4).contains(&cand_zh.chars().count())
    {
        enriched_ctx.chinese_name = Some(cand_zh.to_string());
        discovered_chinese_name = Some(cand_zh.to_string());
    }
    let cand_inst_zh = plan.institution_zh.trim();
    if enriched_ctx.institution_zh.is_none()
        && !cand_inst_zh.is_empty()
        && pubmed::contains_cjk(cand_inst_zh)
    {
        enriched_ctx.institution_zh = Some(cand_inst_zh.to_string());
        discovered_institution_zh = Some(cand_inst_zh.to_string());
    }
    let cand_dept_zh = plan.department_zh.trim();
    if enriched_ctx.department_zh.is_none()
        && !cand_dept_zh.is_empty()
        && pubmed::contains_cjk(cand_dept_zh)
    {
        enriched_ctx.department_zh = Some(cand_dept_zh.to_string());
        discovered_department_zh = Some(cand_dept_zh.to_string());
    }
    enriched_ctx.distinctive_inst_tokens = extract_distinctive_institution_tokens(
        enriched_ctx.affiliation.as_deref(),
        enriched_ctx.institution_zh.as_deref(),
    );
    enriched_ctx.distinctive_focus_tokens = extract_focus_tokens(
        enriched_ctx.research_focus.as_deref(),
        enriched_ctx.department_zh.as_deref(),
    );

    let ai_domain = normalize_domain_hint(&plan.institution_domain);
    let Ok(client) = build_http_client(4, true) else {
        return AiWebsiteSearchResult {
            candidates: Vec::new(),
            discovered_chinese_name,
            discovered_institution_zh,
            discovered_department_zh,
        };
    };

    let mut page_urls_scored: Vec<(i32, String)> = Vec::new();
    let mut seen_pages = HashSet::new();
    for raw_u in &plan.profile_urls {
        let u = raw_u.trim();
        if !is_safe_public_url(u) || !seen_pages.insert(u.to_string()) {
            continue;
        }
        let s = score_institution_page_url(
            u,
            &enriched_ctx.distinctive_inst_tokens,
            ai_domain.as_deref(),
        );
        if s >= 20 {
            page_urls_scored.push((s + 25, u.to_string()));
        }
    }

    if page_urls_scored.len() < 2 {
        let mut fallback_queries: Vec<String> = plan
            .search_queries
            .iter()
            .map(|q| q.trim().to_string())
            .filter(|q| !q.is_empty())
            .take(2)
            .collect();
        if let Some(ref dom) = ai_domain {
            let best_name = enriched_ctx
                .chinese_name
                .as_deref()
                .unwrap_or(&enriched_ctx.name);
            let site_q = format!("site:{dom} \"{best_name}\"");
            if !fallback_queries.iter().any(|q| q.contains(dom)) {
                fallback_queries.insert(0, site_q);
            }
        }
        fallback_queries.truncate(2);

        let fq0 = fallback_queries.first().cloned();
        let fq1 = fallback_queries.get(1).cloned();
        let (r0, r1) = tokio::join!(
            Box::pin(async {
                match fq0 {
                    Some(ref q) => search_bing_web_urls(&client, q).await,
                    None => Vec::new(),
                }
            }),
            Box::pin(async {
                match fq1 {
                    Some(ref q) => search_bing_web_urls(&client, q).await,
                    None => Vec::new(),
                }
            }),
        );
        for u in r0.into_iter().chain(r1.into_iter()) {
            if !seen_pages.insert(u.clone()) {
                continue;
            }
            let s = score_institution_page_url(
                &u,
                &enriched_ctx.distinctive_inst_tokens,
                ai_domain.as_deref(),
            );
            if s >= 40 {
                page_urls_scored.push((s, u));
            }
        }
    }

    page_urls_scored.sort_by(|a, b| b.0.cmp(&a.0));
    page_urls_scored.truncate(3);

    let rem_for_fetch = remaining_secs.saturating_sub(ai_started.elapsed().as_secs());
    let fetch_budget = rem_for_fetch.min(6);
    if fetch_budget == 0 {
        return AiWebsiteSearchResult {
            candidates: Vec::new(),
            discovered_chinese_name,
            discovered_institution_zh,
            discovered_department_zh,
        };
    }

    let u0 = page_urls_scored.first().map(|(_, u)| u.clone());
    let u1 = page_urls_scored.get(1).map(|(_, u)| u.clone());
    let u2 = page_urls_scored.get(2).map(|(_, u)| u.clone());

    let ((ok0, c0), (ok1, c1), (ok2, c2)) = tokio::time::timeout(
        Duration::from_secs(fetch_budget),
        async {
            tokio::join!(
                Box::pin(async {
                    match u0 {
                        Some(ref u) => {
                            fetch_institution_page_candidates(
                                &client,
                                u,
                                &enriched_ctx,
                                ai_domain.as_deref(),
                                "institution_website_ai",
                            )
                            .await
                        }
                        None => (false, Vec::new()),
                    }
                }),
                Box::pin(async {
                    match u1 {
                        Some(ref u) => {
                            fetch_institution_page_candidates(
                                &client,
                                u,
                                &enriched_ctx,
                                ai_domain.as_deref(),
                                "institution_website_ai",
                            )
                            .await
                        }
                        None => (false, Vec::new()),
                    }
                }),
                Box::pin(async {
                    match u2 {
                        Some(ref u) => {
                            fetch_institution_page_candidates(
                                &client,
                                u,
                                &enriched_ctx,
                                ai_domain.as_deref(),
                                "institution_website_ai",
                            )
                            .await
                        }
                        None => (false, Vec::new()),
                    }
                }),
            )
        },
    )
    .await
    .unwrap_or(((false, Vec::new()), (false, Vec::new()), (false, Vec::new())));

    let mut verified_page_hosts: Vec<String> = Vec::new();
    let mut verified_page_url: Option<String> = None;
    for (ok, maybe_u) in [(ok0, u0), (ok1, u1), (ok2, u2)] {
        if ok {
            if let Some(u) = maybe_u {
                if verified_page_url.is_none() {
                    verified_page_url = Some(u.clone());
                }
                if let Some(h) = extract_url_host(&u) {
                    verified_page_hosts.push(h);
                }
            }
        }
    }

    let mut out = Vec::new();
    let mut seen_imgs = HashSet::new();
    for cand in c0.into_iter().chain(c1.into_iter()).chain(c2.into_iter()) {
        if seen_imgs.insert(cand.image_url.clone()) {
            out.push(cand);
        }
    }

    for raw_img in plan.portrait_image_urls.iter().take(2) {
        let img = raw_img.trim();
        if img.is_empty() || seen_imgs.contains(img) {
            continue;
        }
        if !validate_ai_direct_portrait_url(
            img,
            &verified_page_hosts,
            ai_domain.as_deref(),
            &enriched_ctx.name,
            enriched_ctx.chinese_name.as_deref(),
        ) {
            continue;
        }
        if seen_imgs.insert(img.to_string()) {
            let host_label = extract_url_host(img).unwrap_or_else(|| "官网".to_string());
            out.push(ScholarAvatarCandidate {
                image_url: img.to_string(),
                thumbnail_url: img.to_string(),
                page_url: verified_page_url
                    .clone()
                    .or_else(|| plan.profile_urls.first().cloned())
                    .unwrap_or_default(),
                title: format!("{} ({host_label} · 官网 AI)", enriched_ctx.name),
                source: "institution_website_ai".to_string(),
                confidence: if !verified_page_hosts.is_empty() {
                    0.92
                } else {
                    0.89
                },
            });
        }
    }

    out.truncate(3);
    AiWebsiteSearchResult {
        candidates: out,
        discovered_chinese_name,
        discovered_institution_zh,
        discovered_department_zh,
    }
}

// ============================================================
// Tier 4: Strict AI Candidate Verifier (Multi-Provider — OSS)
// ============================================================

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AiAvatarPick {
    best_index: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum AiVerifyOutcome {
    Confirmed(usize),
    Rejected,
    Unavailable,
}

async fn ai_verify_avatar_pick(
    app: &AppHandle,
    state: &AppState,
    ctx: &EffectiveAvatarContext,
    candidates: &[ScholarAvatarCandidate],
    timeout_secs: u64,
) -> AiVerifyOutcome {
    if candidates.is_empty() || timeout_secs < 6 {
        return AiVerifyOutcome::Unavailable;
    }

    let mut items_text = String::new();
    for (idx, c) in candidates.iter().take(6).enumerate() {
        items_text.push_str(&format!(
            "- index={idx} | source={} | title=\"{}\" | page=\"{}\"\n",
            c.source,
            c.title.chars().take(90).collect::<String>(),
            c.page_url.chars().take(110).collect::<String>()
        ));
    }

    let prompt = format!(
        "请严格审核下列候选头像中哪一条属于目标学者的本人真实照片。\n\
         严格原则（宁缺毋滥）：\n\
         - 必须同时核对【姓名】与【所属机构/医院/研究方向】是否一致。\n\
         - 若候选链接属于其他高校、医院、公司或同名同姓的无关人士，或无法从标题与链接确认是同一人，必须返回 -1，严禁猜测！\n\
         目标学者：英文名={}，中文名={}，英文机构={}，中文机构={}，研究方向={}\n\
         候选列表：\n{}\n\
         仅输出纯 JSON：{{\"bestIndex\": <0..{} 或 -1 表示均无法确认匹配>}}",
        ctx.name,
        ctx.chinese_name.as_deref().unwrap_or(""),
        ctx.affiliation.as_deref().unwrap_or(""),
        ctx.institution_zh.as_deref().unwrap_or(""),
        ctx.research_focus.as_deref().unwrap_or(""),
        items_text,
        candidates.len().saturating_sub(1),
    );

    let Some(raw) =
        run_avatar_ai_json(app, state, "avatar_verify", prompt, None, false, timeout_secs).await
    else {
        return AiVerifyOutcome::Unavailable;
    };

    let Ok(pick) = serde_json::from_str::<AiAvatarPick>(extract_json_object_slice(&raw)) else {
        return AiVerifyOutcome::Unavailable;
    };
    if pick.best_index >= 0 && (pick.best_index as usize) < candidates.len() {
        AiVerifyOutcome::Confirmed(pick.best_index as usize)
    } else {
        AiVerifyOutcome::Rejected
    }
}

/// Returns whether a candidate is verified strongly enough for automatic assignment without human selection.
pub fn is_candidate_auto_verified(
    cand: &ScholarAvatarCandidate,
    has_affiliation: bool,
    is_common_name: bool,
) -> bool {
    match cand.source.as_str() {
        "orcid_homepage"
        | "wikipedia"
        | "wikidata"
        | "institution_website_ai"
        | "institution_website"
        | "baidu_baike"
        | "bing_verified"
        | "bing_ai_verified" => true,
        "bing" => !has_affiliation && !is_common_name && cand.confidence >= 0.72,
        _ => false,
    }
}

fn source_priority_rank(source: &str) -> u8 {
    match source {
        "orcid_homepage" => 0,
        "wikidata" => 1,
        "wikipedia" => 2,
        "institution_website_ai" => 3,
        "institution_website" => 4,
        "baidu_baike" => 5,
        "bing_verified" => 6,
        "bing_ai_verified" => 7,
        "bing" => 8,
        _ => 9,
    }
}

fn format_resolved_source_message(source: &str) -> String {
    match source {
        "institution_website_ai" => "已从学校/单位官网 (AI) 获取学者头像".to_string(),
        "institution_website" => "已从学校/单位官网获取学者头像".to_string(),
        "orcid_homepage" => "已从学术主页 / ORCID 获取学者头像".to_string(),
        "wikipedia" => "已从维基百科获取学者头像".to_string(),
        "wikidata" => "已从 Wikidata 获取学者头像".to_string(),
        "baidu_baike" => "已从百度百科获取学者头像".to_string(),
        "bing_verified" => "已从 Bing 机构核验获取学者头像".to_string(),
        "bing_ai_verified" => "已通过 AI 核验获取学者头像".to_string(),
        other => format!("已获取学者头像 ({other})"),
    }
}

// ============================================================
// Image Download & Local Cache Persistence (SSRF + Dimension Safe)
// ============================================================

async fn download_valid_image_inner(
    url: &str,
    use_app_ua: bool,
    referer: Option<&str>,
    strict_portrait_ratio: bool,
) -> Result<(Vec<u8>, &'static str)> {
    verify_url_safe_to_fetch(url).await?;
    let client = build_http_client(6, !use_app_ua)?;
    let mut req = client.get(url).header(
        "Accept",
        "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
    );
    if let Some(ref_url) = referer.filter(|r| is_safe_public_url(r)) {
        req = req.header("Referer", ref_url);
    }
    let resp = req.send().await?;
    if !resp.status().is_success() {
        return Err(anyhow!("HTTP {}", resp.status().as_u16()));
    }
    if !is_safe_public_url(resp.url().as_str()) {
        return Err(anyhow!("图片重定向目标未通过公网安全校验"));
    }
    if let Some(cl) = resp.content_length() {
        if cl > MAX_AVATAR_DOWNLOAD_BYTES as u64 {
            return Err(anyhow!("图片体积过大 ({cl} bytes)"));
        }
    }
    let content_type = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(String::from);
    let bytes = resp.bytes().await?.to_vec();
    let ext = validate_portrait_image_bytes(&bytes, content_type.as_deref(), strict_portrait_ratio)?;
    Ok((bytes, ext))
}

async fn download_valid_image(
    url: &str,
    use_app_ua: bool,
    referer: Option<&str>,
    strict_portrait_ratio: bool,
) -> Result<(Vec<u8>, &'static str)> {
    match download_valid_image_inner(url, use_app_ua, referer, strict_portrait_ratio).await {
        Ok(res) => Ok(res),
        Err(first_err) => {
            if referer.is_some() {
                download_valid_image_inner(url, use_app_ua, None, strict_portrait_ratio)
                    .await
                    .map_err(|_| first_err)
            } else {
                Err(first_err)
            }
        }
    }
}

async fn download_candidate_to_cache(
    cand: &ScholarAvatarCandidate,
    cache_dir: &Path,
    stem: &str,
) -> Option<PathBuf> {
    let is_wikimedia = cand.source == "wikidata"
        || cand.source == "wikipedia"
        || cand.image_url.contains("wikimedia.org")
        || cand.image_url.contains("wikipedia.org");
    let use_referer = matches!(
        cand.source.as_str(),
        "institution_website_ai" | "institution_website" | "orcid_homepage"
    ) && !cand.page_url.trim().is_empty();
    let referer = use_referer.then_some(cand.page_url.as_str());

    let mut urls_to_try: Vec<(String, bool)> = Vec::new();
    if !cand.image_url.is_empty() {
        urls_to_try.push((cand.image_url.clone(), is_wikimedia));
    }
    if let Some(cn) = rewrite_bing_thumb_cn(&cand.thumbnail_url) {
        if !urls_to_try.iter().any(|(u, _)| u == &cn) {
            urls_to_try.push((cn, false));
        }
    } else if !cand.thumbnail_url.is_empty() && cand.thumbnail_url != cand.image_url {
        urls_to_try.push((cand.thumbnail_url.clone(), is_wikimedia));
    }

    for (u, app_ua) in urls_to_try.into_iter().take(2) {
        if let Ok((bytes, ext)) = download_valid_image(&u, app_ua, referer, true).await {
            remove_cached_avatar_files(cache_dir, stem);
            let target = cache_dir.join(format!("{stem}.{ext}"));
            if fs::write(&target, &bytes).is_ok() {
                return Some(target);
            }
        }
    }

    None
}

async fn try_download_verified_candidates(
    candidates: &[ScholarAvatarCandidate],
    has_affiliation: bool,
    common_name: bool,
    cache_dir: &Path,
    stem: &str,
    timeout_secs: u64,
) -> Option<(PathBuf, String)> {
    let auto_eligible: Vec<ScholarAvatarCandidate> = candidates
        .iter()
        .filter(|c| is_candidate_auto_verified(c, has_affiliation, common_name))
        .take(4)
        .cloned()
        .collect();
    if auto_eligible.is_empty() || timeout_secs == 0 {
        return None;
    }

    let download_fut = async {
        for cand in &auto_eligible {
            if let Some(saved_path) = download_candidate_to_cache(cand, cache_dir, stem).await {
                return Some((saved_path, cand.source.clone()));
            }
        }
        None
    };

    tokio::time::timeout(Duration::from_secs(timeout_secs), download_fut)
        .await
        .ok()
        .flatten()
}

fn sort_candidates_by_authority(candidates: &mut Vec<ScholarAvatarCandidate>) {
    candidates.sort_by(|a, b| {
        source_priority_rank(&a.source)
            .cmp(&source_priority_rank(&b.source))
            .then_with(|| {
                b.confidence
                    .partial_cmp(&a.confidence)
                    .unwrap_or(std::cmp::Ordering::Equal)
            })
    });
}

fn merge_unique_candidates(
    target: &mut Vec<ScholarAvatarCandidate>,
    incoming: Vec<ScholarAvatarCandidate>,
    limit: usize,
) {
    let mut seen: HashSet<String> = target.iter().map(|c| c.image_url.clone()).collect();
    for c in incoming {
        if seen.insert(c.image_url.clone()) {
            target.push(c);
        }
    }
    sort_candidates_by_authority(target);
    target.truncate(limit);
}

async fn resolve_avatar_core(
    app: Option<&AppHandle>,
    state: &AppState,
    input: &ScholarAvatarResolveInput,
    cache_dir: &Path,
    stem: &str,
    force_refresh: bool,
    total_budget_secs: u64,
) -> ScholarAvatarResolveResult {
    let started = Instant::now();
    let remaining_secs = || total_budget_secs.saturating_sub(started.elapsed().as_secs());

    let mut chinese_name = input
        .chinese_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);
    let mut institution_zh: Option<String> = None;
    let mut department_zh: Option<String> = None;

    if chinese_name.is_none()
        && input.use_ai_verify.unwrap_or(false)
        && looks_like_chinese_scholar(&input.name, input.affiliation.as_deref())
    {
        if let Some(app_handle) = app {
            if let Some(zh_id) =
                Box::pin(ai_resolve_chinese_identity(app_handle, state, input)).await
            {
                let conf = zh_id.confidence.trim().to_ascii_lowercase();
                let cand_zh = zh_id.chinese_name.trim();
                if conf != "low"
                    && pubmed::contains_cjk(cand_zh)
                    && (2..=4).contains(&cand_zh.chars().count())
                {
                    chinese_name = Some(cand_zh.to_string());
                }
                let inst_clean = zh_id.institution_zh.trim();
                if !inst_clean.is_empty() && pubmed::contains_cjk(inst_clean) {
                    institution_zh = Some(inst_clean.to_string());
                }
                let dept_clean = zh_id.department_zh.trim();
                if !dept_clean.is_empty() && pubmed::contains_cjk(dept_clean) {
                    department_zh = Some(dept_clean.to_string());
                }
            }
        }
    }

    let distinctive_inst_tokens = extract_distinctive_institution_tokens(
        input.affiliation.as_deref(),
        institution_zh.as_deref(),
    );
    let distinctive_focus_tokens =
        extract_focus_tokens(input.research_focus.as_deref(), department_zh.as_deref());

    let mut ctx = EffectiveAvatarContext {
        name: input.name.trim().to_string(),
        chinese_name,
        affiliation: input
            .affiliation
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from),
        institution_zh,
        research_focus: input
            .research_focus
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from),
        department_zh,
        orcid: input.orcid.clone(),
        openalex_id: input.openalex_id.clone(),
        homepage_url: input.homepage_url.clone(),
        distinctive_inst_tokens,
        distinctive_focus_tokens,
    };

    // Phase 1: Concurrent fast probes — ORCID/Homepage, Wikipedia, Wikidata, Baidu Baike,
    // Direct Institution Website Search, and Bing Portrait Search + Page Verification
    let (hp_cands, wiki_cands, wd_cands, bk_cands, inst_web_cands, bing_cands) = tokio::join!(
        Box::pin(probe_orcid_and_homepage(&ctx)),
        Box::pin(probe_wikipedia_portrait(&ctx)),
        Box::pin(probe_wikidata_portrait(&ctx)),
        Box::pin(probe_baidu_baike_portrait(&ctx)),
        Box::pin(probe_institution_website_direct(&ctx)),
        Box::pin(probe_bing_portraits(&ctx)),
    );

    let mut all_candidates: Vec<ScholarAvatarCandidate> = Vec::new();
    for group in [
        hp_cands,
        wd_cands,
        wiki_cands,
        inst_web_cands,
        bk_cands,
        bing_cands,
    ] {
        merge_unique_candidates(&mut all_candidates, group, 8);
    }

    let clear_bad_if_force = || {
        if force_refresh {
            remove_cached_avatar_files(cache_dir, stem);
            if let Some(ref sid) = input.scholar_id {
                if !sid.trim().is_empty() {
                    if let Ok(conn) = state.lock_db() {
                        let _ = scholar_update_avatar_inner(&conn, sid.trim(), "");
                    }
                }
            }
        }
    };

    let has_affiliation = ctx.affiliation.is_some() || ctx.institution_zh.is_some();
    let mut common_name = is_common_ambiguous_name(&ctx.name, ctx.chinese_name.as_deref());

    let has_authoritative = |cands: &[ScholarAvatarCandidate], common: bool| {
        cands
            .iter()
            .any(|c| is_candidate_auto_verified(c, has_affiliation, common))
    };

    let has_official_or_encyclopedia = all_candidates.iter().any(|c| {
        matches!(
            c.source.as_str(),
            "orcid_homepage"
                | "wikidata"
                | "wikipedia"
                | "institution_website"
                | "institution_website_ai"
                | "baidu_baike"
        ) || (c.source == "bing_verified" && is_institution_host(&c.page_url))
    });

    // Phase 2 (Tier 3.5): AI-Assisted Official Institution Website Search
    let use_ai = input.use_ai_verify.unwrap_or(false);
    let mut ran_ai_website_search = false;
    let should_run_ai_website = use_ai
        && app.is_some()
        && (!has_authoritative(&all_candidates, common_name)
            || (force_refresh && !has_official_or_encyclopedia))
        && remaining_secs() >= 10;

    if should_run_ai_website {
        if let Some(app_handle) = app {
            ran_ai_website_search = true;
            let ai_web = Box::pin(probe_institution_website_with_ai(
                app_handle,
                state,
                &ctx,
                remaining_secs(),
            ))
            .await;

            let mut zh_updated = false;
            if let Some(zh) = ai_web.discovered_chinese_name {
                if ctx.chinese_name.is_none() {
                    ctx.chinese_name = Some(zh);
                    zh_updated = true;
                }
            }
            if let Some(inst_zh) = ai_web.discovered_institution_zh {
                if ctx.institution_zh.is_none() {
                    ctx.institution_zh = Some(inst_zh);
                    zh_updated = true;
                }
            }
            if let Some(dept_zh) = ai_web.discovered_department_zh {
                if ctx.department_zh.is_none() {
                    ctx.department_zh = Some(dept_zh);
                }
            }
            if zh_updated {
                ctx.distinctive_inst_tokens = extract_distinctive_institution_tokens(
                    ctx.affiliation.as_deref(),
                    ctx.institution_zh.as_deref(),
                );
                ctx.distinctive_focus_tokens = extract_focus_tokens(
                    ctx.research_focus.as_deref(),
                    ctx.department_zh.as_deref(),
                );
                common_name = is_common_ambiguous_name(&ctx.name, ctx.chinese_name.as_deref());
            }

            if !ai_web.candidates.is_empty() {
                merge_unique_candidates(&mut all_candidates, ai_web.candidates, 8);
            } else if zh_updated && remaining_secs() >= 5 {
                if let Ok(extra_bk) = tokio::time::timeout(
                    Duration::from_secs(3),
                    Box::pin(probe_baidu_baike_portrait(&ctx)),
                )
                .await
                {
                    merge_unique_candidates(&mut all_candidates, extra_bk, 8);
                }
            }
        }
    }

    if all_candidates.is_empty() {
        clear_bad_if_force();
        return ScholarAvatarResolveResult {
            resolved: false,
            avatar_path: None,
            source: String::new(),
            candidates: Vec::new(),
            message: "已检索学术主页、百科及学校/单位官网，暂未找到核验通过的学者照片，已使用字母头像"
                .to_string(),
        };
    }

    // Tier 4: Strict AI verification ONLY when no authoritative/website/page-verified candidate exists
    if use_ai && !has_authoritative(&all_candidates, common_name) && remaining_secs() >= 9 {
        if let Some(app_handle) = app {
            let verify_timeout = remaining_secs().saturating_sub(3).clamp(6, 12);
            match Box::pin(ai_verify_avatar_pick(
                app_handle,
                state,
                &ctx,
                &all_candidates,
                verify_timeout,
            ))
            .await
            {
                AiVerifyOutcome::Confirmed(best_idx) => {
                    let mut picked = all_candidates.remove(best_idx);
                    picked.source = "bing_ai_verified".to_string();
                    picked.confidence = picked.confidence.max(0.84);
                    all_candidates.insert(0, picked);
                }
                AiVerifyOutcome::Rejected => {
                    clear_bad_if_force();
                    return ScholarAvatarResolveResult {
                        resolved: false,
                        avatar_path: None,
                        source: String::new(),
                        candidates: all_candidates,
                        message: "候选照片均未通过身份核验（避免同名错图），已保留字母头像".to_string(),
                    };
                }
                AiVerifyOutcome::Unavailable => {}
            }
        }
    }

    let mut downloaded = Box::pin(try_download_verified_candidates(
        &all_candidates,
        has_affiliation,
        common_name,
        cache_dir,
        stem,
        remaining_secs().min(9),
    ))
    .await;

    if downloaded.is_none() && use_ai && !ran_ai_website_search && remaining_secs() >= 10 {
        if let Some(app_handle) = app {
            let ai_web = Box::pin(probe_institution_website_with_ai(
                app_handle,
                state,
                &ctx,
                remaining_secs(),
            ))
            .await;
            if !ai_web.candidates.is_empty() {
                let fresh = ai_web.candidates.clone();
                merge_unique_candidates(&mut all_candidates, ai_web.candidates, 8);
                downloaded = Box::pin(try_download_verified_candidates(
                    &fresh,
                    has_affiliation,
                    common_name,
                    cache_dir,
                    stem,
                    remaining_secs().min(6),
                ))
                .await;
            }
        }
    }

    if let Some((saved_path, resolved_source)) = downloaded {
        let path_str = saved_path.to_string_lossy().into_owned();
        if let Some(ref sid) = input.scholar_id {
            if !sid.trim().is_empty() {
                if let Ok(conn) = state.lock_db() {
                    let _ = scholar_update_avatar_inner(&conn, sid.trim(), &path_str);
                }
            }
        }
        return ScholarAvatarResolveResult {
            resolved: true,
            avatar_path: Some(path_str),
            message: format_resolved_source_message(&resolved_source),
            source: resolved_source,
            candidates: all_candidates,
        };
    }

    let had_verified = has_authoritative(&all_candidates, common_name);
    clear_bad_if_force();
    ScholarAvatarResolveResult {
        resolved: false,
        avatar_path: None,
        source: String::new(),
        candidates: all_candidates,
        message: if had_verified {
            "已核验的候选照片下载失败或未通过人像尺寸校验，可手动上传或稍后重试".to_string()
        } else {
            "未匹配到可确认所属机构的学者照片，已使用字母头像（可在编辑弹窗手动选择或上传）"
                .to_string()
        },
    }
}

pub async fn resolve_avatar_internal(
    app: Option<&AppHandle>,
    state: &AppState,
    input: &ScholarAvatarResolveInput,
) -> Result<ScholarAvatarResolveResult> {
    let name = input.name.trim();
    if name.is_empty() {
        return Ok(ScholarAvatarResolveResult {
            resolved: false,
            avatar_path: None,
            source: String::new(),
            candidates: Vec::new(),
            message: "学者姓名为空".to_string(),
        });
    }

    let cache_dir = avatars_cache_dir(state)?;
    let stem = cache_key_for_input(input);
    let force_refresh = input.force_refresh.unwrap_or(false);

    if !force_refresh {
        if let Some(cached) = find_cached_avatar(&cache_dir, &stem) {
            let cached_str = cached.to_string_lossy().into_owned();
            if let Some(ref sid) = input.scholar_id {
                if !sid.trim().is_empty() {
                    if let Ok(conn) = state.lock_db() {
                        let _ = scholar_update_avatar_inner(&conn, sid.trim(), &cached_str);
                    }
                }
            }
            return Ok(ScholarAvatarResolveResult {
                resolved: true,
                avatar_path: Some(cached_str),
                source: "cache".to_string(),
                candidates: Vec::new(),
                message: "已命中本地头像缓存".to_string(),
            });
        }
    } else {
        remove_cached_avatar_files(&cache_dir, &stem);
    }

    // Keep total budget safely under the 38s frontend timeout on ScholarsPage, and leave a 2s soft
    // margin inside `resolve_avatar_core` so inner timeouts wind down cleanly before outer drop.
    let budget_secs: u64 = if input.use_ai_verify.unwrap_or(false) {
        35
    } else {
        16
    };

    match tokio::time::timeout(
        Duration::from_secs(budget_secs),
        Box::pin(resolve_avatar_core(
            app,
            state,
            input,
            &cache_dir,
            &stem,
            force_refresh,
            budget_secs.saturating_sub(2),
        )),
    )
    .await
    {
        Ok(res) => Ok(res),
        Err(_) => {
            if force_refresh {
                remove_cached_avatar_files(&cache_dir, &stem);
                if let Some(ref sid) = input.scholar_id {
                    if !sid.trim().is_empty() {
                        if let Ok(conn) = state.lock_db() {
                            let _ = scholar_update_avatar_inner(&conn, sid.trim(), "");
                        }
                    }
                }
            }
            Ok(ScholarAvatarResolveResult {
                resolved: false,
                avatar_path: None,
                source: String::new(),
                candidates: Vec::new(),
                message: "头像匹配超时，已回退字母头像".to_string(),
            })
        }
    }
}

#[tauri::command]
pub async fn scholar_resolve_avatar(
    app: AppHandle,
    state: State<'_, AppState>,
    payload: ScholarAvatarResolveInput,
) -> Result<ScholarAvatarResolveResult, String> {
    Box::pin(async move {
        resolve_avatar_internal(Some(&app), &state, &payload)
            .await
            .map_err(|e| e.to_string())
    })
    .await
}

#[tauri::command]
pub async fn scholar_set_avatar(
    state: State<'_, AppState>,
    scholar_id: String,
    avatar_source: String,
) -> Result<Scholar, String> {
    Box::pin(async move {
        scholar_set_avatar_inner(&state, scholar_id, avatar_source).await
    })
    .await
}

async fn scholar_set_avatar_inner(
    state: &AppState,
    scholar_id: String,
    avatar_source: String,
) -> Result<Scholar, String> {
    let sid = scholar_id.trim();
    if sid.is_empty() {
        return Err("scholarId 不能为空".to_string());
    }
    let cache_dir = avatars_cache_dir(state).map_err(|e| e.to_string())?;
    let stem = format!("scholar_{}", fnv1a_hex(sid));

    let src = avatar_source.trim();
    if src.is_empty() {
        remove_cached_avatar_files(&cache_dir, &stem);
        let conn = state.lock_db().map_err(|e| e.to_string())?;
        return scholar_update_avatar_inner(&conn, sid, "").map_err(|e| e.to_string());
    }

    let saved_path: PathBuf = if src.starts_with("http://") || src.starts_with("https://") {
        if !is_safe_public_url(src) {
            return Err("图片链接未通过安全校验（禁止内网/本地地址）".to_string());
        }
        let use_app_ua = src.contains("wikimedia.org") || src.contains("wikipedia.org");
        let downloaded = match download_valid_image(src, use_app_ua, None, false).await {
            Ok(res) => Ok(res),
            Err(first_err) => {
                if let Some(cn_url) = rewrite_bing_thumb_cn(src) {
                    download_valid_image(&cn_url, false, None, false).await
                } else {
                    Err(first_err)
                }
            }
        }
        .map_err(|e| format!("头像下载失败: {e}"))?;

        remove_cached_avatar_files(&cache_dir, &stem);
        let target = cache_dir.join(format!("{stem}.{}", downloaded.1));
        fs::write(&target, &downloaded.0).map_err(|e| format!("保存本地头像失败: {e}"))?;
        target
    } else {
        let local_path = PathBuf::from(src);
        let bytes = fs::read(&local_path).map_err(|e| format!("读取本地图片失败: {e}"))?;
        if bytes.len() < 200 || bytes.len() > 8_000_000 {
            return Err("图片文件大小无效（需在 200B–8MB 之间）".to_string());
        }
        let ext = detect_image_extension(&bytes)
            .ok_or_else(|| "仅支持 JPG / PNG / WebP / GIF 格式图片".to_string())?;

        let target = cache_dir.join(format!("{stem}.{ext}"));
        if local_path != target {
            for old_ext in ["jpg", "png", "webp", "gif"] {
                let p = cache_dir.join(format!("{stem}.{old_ext}"));
                if p.exists() && p != local_path {
                    let _ = fs::remove_file(&p);
                }
            }
            fs::write(&target, &bytes).map_err(|e| format!("缓存头像失败: {e}"))?;
        }
        target
    };

    let path_str = saved_path.to_string_lossy().into_owned();
    let conn = state.lock_db().map_err(|e| e.to_string())?;
    scholar_update_avatar_inner(&conn, sid, &path_str).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_extract_primary_institution_skips_department_prefix() {
        assert_eq!(
            extract_primary_institution(
                "Department of Computer Science, Tsinghua University"
            ),
            "Tsinghua University"
        );
        assert_eq!(
            extract_primary_institution(
                "Department of Bioengineering, Stanford Hospital, Stanford University"
            ),
            "Stanford Hospital Stanford University"
        );
    }

    #[test]
    fn test_baike_academic_gate_rejects_homonym_and_accepts_scholar() {
        assert!(!verify_baike_academic_match_ex(
            "某市公安局原副局长",
            "李明，男，曾任公安系统职务。",
            Some("Tsinghua University"),
            Some("清华大学"),
            Some("Artificial Intelligence"),
            Some("人工智能")
        ));
        assert!(!verify_baike_academic_match_ex(
            "某植物园研究员",
            "李明，长期从事植物分类研究。",
            Some("Tsinghua University"),
            Some("清华大学"),
            Some("Artificial Intelligence"),
            Some("人工智能")
        ));
        assert!(verify_baike_academic_match_ex(
            "清华大学计算机系教授、博士生导师",
            "李明，长期从事机器学习与计算机视觉研究。",
            Some("Tsinghua University"),
            Some("清华大学"),
            Some("Artificial Intelligence"),
            Some("人工智能")
        ));
    }

    #[test]
    fn test_strict_bing_gate_blocks_wrong_homonym_and_accepts_verified_match() {
        let inst_tokens = extract_distinctive_institution_tokens(
            Some("Department of Computer Science, Tsinghua University"),
            Some("清华大学"),
        );
        let focus_tokens = extract_focus_tokens(Some("Machine Learning"), Some("机器学习"));

        let stranger = BingImageRaw {
            title: "Ming Li - Unrelated Clinic".into(),
            page_url: "https://example-clinic.org/doctors/ming-li".into(),
            media_url: "https://example-clinic.org/profile.jpg".into(),
            thumb_url: String::new(),
        };
        let detail = score_bing_candidate_detailed(
            &stranger,
            "Ming Li",
            Some("李明"),
            &inst_tokens,
            &focus_tokens,
        )
        .unwrap();
        assert!(!detail.aff_matched);
        let unverified_cand = ScholarAvatarCandidate {
            image_url: stranger.media_url,
            thumbnail_url: String::new(),
            page_url: stranger.page_url,
            title: stranger.title,
            source: "bing".into(),
            confidence: detail.score,
        };
        assert!(!is_candidate_auto_verified(&unverified_cand, true, true));

        let wrong_baike = BingImageRaw {
            title: "李明（某省农业科学院研究员）_百度百科".into(),
            page_url: "https://baike.baidu.com/item/李明/12345".into(),
            media_url: "https://bkimg.cdn.bcebos.com/pic/test.jpg".into(),
            thumb_url: String::new(),
        };
        assert!(score_bing_candidate_detailed(
            &wrong_baike,
            "Ming Li",
            Some("李明"),
            &inst_tokens,
            &focus_tokens,
        )
        .is_none());

        assert!(!matches_scholar_exact_name(
            "Seminar - Hua Lu",
            "seminar - hua lu",
            "Jun-Hua Chen",
            None,
        ));
        assert!(matches_scholar_exact_name(
            "Jun-Hua Chen MIT CSAIL",
            "jun-hua chen mit csail",
            "Jun-Hua Chen",
            None,
        ));
    }

    #[test]
    fn test_wikipedia_title_matcher_rejects_surname_pages() {
        assert!(wikipedia_title_matches_name("Jennifer Doudna", "Jennifer Doudna"));
        assert!(wikipedia_title_matches_name("Feng Zhang (biologist)", "Feng Zhang"));
        assert!(!wikipedia_title_matches_name("Smith (surname)", "Alice Smith"));
        assert!(!wikipedia_title_matches_name("Stanford University", "Alice Smith"));
    }

    #[test]
    fn test_extract_portrait_from_html_prefers_name_over_logo() {
        let html = r#"
        <html><head>
            <meta property="og:image" content="https://example.edu/logo-square.jpg" />
        </head><body>
            <img src="/uploads/1080x1080_alice_smith-696x696.jpg" alt="Alice Smith" />
        </body></html>
        "#;
        let url =
            extract_portrait_from_html(html, "https://example.edu/faculty/smith/", "Alice Smith");
        assert_eq!(
            url.as_deref(),
            Some("https://example.edu/uploads/1080x1080_alice_smith-696x696.jpg")
        );
    }

    #[test]
    fn test_parse_bing_image_blocks_and_cn_thumb_rewrite() {
        let html = r#"<a class="iusc" m="{&quot;t&quot;:&quot;Alice Smith Professor MIT&quot;,&quot;purl&quot;:&quot;https://csail.mit.edu/person/alice-smith&quot;,&quot;murl&quot;:&quot;https://csail.mit.edu/alice.jpg&quot;,&quot;turl&quot;:&quot;https://ts2.mm.bing.net/th?id=OIP.xyz&amp;pid=1&quot;}"></a>"#;
        let blocks = parse_bing_image_blocks(html);
        assert_eq!(blocks.len(), 1);
        assert_eq!(
            rewrite_bing_thumb_cn(&blocks[0].thumb_url).as_deref(),
            Some("https://tse2-mm.cn.bing.net/th?id=OIP.xyz&pid=1")
        );
        let inst_tokens = extract_distinctive_institution_tokens(Some("MIT"), None);
        let focus_tokens = extract_focus_tokens(Some("AI"), None);
        let detail = score_bing_candidate_detailed(
            &blocks[0],
            "Alice Smith",
            None,
            &inst_tokens,
            &focus_tokens,
        )
        .unwrap();
        assert!(detail.aff_matched);
        assert!(detail.score >= 0.64);
    }

    #[test]
    fn test_ssrf_url_guard_blocks_private_and_accepts_public() {
        assert!(is_safe_public_url("https://profiles.stanford.edu/alice-smith"));
        assert!(is_safe_public_url("https://med.tsinghua.edu.cn/detail/12345.html"));
        assert!(is_safe_public_url("http://csail.mit.edu:8080/people/a.jpg"));

        for blocked in [
            "http://127.0.0.1/avatar.jpg",
            "http://localhost:8080/a.png",
            "http://169.254.169.254/latest/meta-data/",
            "http://10.0.0.1/internal.jpg",
            "http://172.16.5.9/photo.jpg",
            "http://192.168.1.10/photo.jpg",
            "http://0.0.0.0/photo.jpg",
            "http://2130706433/photo.jpg",
            "http://[::1]/photo.jpg",
            "http://[::ffff:127.0.0.1]/photo.jpg",
            "http://[fc00::1]/photo.jpg",
            "http://[fe80::1]/photo.jpg",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "https://user:pass@www.stanford.edu/a.jpg",
            "https://www.stanford.edu:6379/a.jpg",
            "http://intranet/staff/a.jpg",
            "http://hospital.local/staff/a.jpg",
            "http://metadata.google.internal/computeMetadata/v1/",
        ] {
            assert!(
                !is_safe_public_url(blocked),
                "expected SSRF guard to block {blocked}"
            );
        }
    }

    fn make_synthetic_png(width: u32, height: u32, total_len: usize) -> Vec<u8> {
        let mut buf = vec![0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A];
        buf.extend_from_slice(&13u32.to_be_bytes());
        buf.extend_from_slice(b"IHDR");
        buf.extend_from_slice(&width.to_be_bytes());
        buf.extend_from_slice(&height.to_be_bytes());
        buf.resize(total_len.max(32), 0xAB);
        buf
    }

    fn make_synthetic_jpeg(width: u16, height: u16, total_len: usize) -> Vec<u8> {
        let mut buf = vec![0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10];
        buf.extend_from_slice(&[0u8; 14]);
        buf.extend_from_slice(&[0xFF, 0xC0, 0x00, 0x0B, 0x08]);
        buf.extend_from_slice(&height.to_be_bytes());
        buf.extend_from_slice(&width.to_be_bytes());
        buf.resize(total_len.max(64), 0xCD);
        buf
    }

    #[test]
    fn test_image_dimensions_and_portrait_validation() {
        let good_png = make_synthetic_png(300, 400, 4096);
        assert_eq!(parse_image_dimensions(&good_png), Some((300, 400)));
        assert_eq!(
            validate_portrait_image_bytes(&good_png, Some("image/png"), true).unwrap(),
            "png"
        );

        let good_jpg = make_synthetic_jpeg(260, 340, 5000);
        assert_eq!(parse_image_dimensions(&good_jpg), Some((260, 340)));
        assert_eq!(
            validate_portrait_image_bytes(&good_jpg, Some("image/jpeg; charset=binary"), true)
                .unwrap(),
            "jpg"
        );

        let tiny_icon = make_synthetic_png(32, 32, 2048);
        assert!(validate_portrait_image_bytes(&tiny_icon, Some("image/png"), true).is_err());

        let banner = make_synthetic_png(1200, 200, 8192);
        assert!(validate_portrait_image_bytes(&banner, Some("image/png"), true).is_err());

        assert!(validate_portrait_image_bytes(&good_png, Some("image/svg+xml"), true).is_err());
        assert!(
            validate_portrait_image_bytes(b"<html>404</html>", Some("text/html"), true).is_err()
        );

        let mut webp = b"RIFF\x00\x00\x00\x00WEBPVP8X\x0A\x00\x00\x00\x00\x00\x00\x00".to_vec();
        let w_minus_1: u32 = 239;
        let h_minus_1: u32 = 319;
        webp.push((w_minus_1 & 0xFF) as u8);
        webp.push(((w_minus_1 >> 8) & 0xFF) as u8);
        webp.push(((w_minus_1 >> 16) & 0xFF) as u8);
        webp.push((h_minus_1 & 0xFF) as u8);
        webp.push(((h_minus_1 >> 8) & 0xFF) as u8);
        webp.push(((h_minus_1 >> 16) & 0xFF) as u8);
        webp.resize(3000, 0x11);
        assert_eq!(parse_image_dimensions(&webp), Some((240, 320)));
        assert_eq!(
            validate_portrait_image_bytes(&webp, Some("image/webp"), true).unwrap(),
            "webp"
        );
    }

    #[test]
    fn test_extract_html_portrait_candidates_hospital_and_filters_noise() {
        let html = r#"
        <html>
          <head><title>李明 - 肿瘤内科 - 示例大学附属医院</title></head>
          <body>
            <header>
              <img src="/static/images/logo_uni.png" alt="大学校徽" />
              <img src="/static/images/top_banner.jpg" width="1200" height="180" />
            </header>
            <main class="expert-detail">
              <div class="doc_img">
                <img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" data-original="../uploads/doctor/liming_2025.jpg" width="220" height="280" alt="李明 主任医师" />
              </div>
              <div class="doc-info">
                <h1>李明</h1>
                <p>示例大学附属医院肿瘤内科主任医师、教授、博士生导师。</p>
                <img src="/uploads/wx_qrcode.png" alt="科室微信公众号二维码" />
              </div>
            </main>
            <footer>
              <img src="https://dcs.conac.cn/image/blue.png" alt="事业单位" />
              <img src="/images/jiucuo.png" alt="政府网站找错" />
            </footer>
          </body>
        </html>
        "#;
        let cands = extract_html_portrait_candidates(
            html,
            "https://hospital.example.edu.cn/expert/detail/1008.html",
            "Ming Li",
            Some("李明"),
        );
        assert!(!cands.is_empty());
        assert_eq!(
            cands[0].image_url,
            "https://hospital.example.edu.cn/expert/uploads/doctor/liming_2025.jpg"
        );
        assert!(cands.iter().all(|c| !c.image_url.contains("logo")));
        assert!(cands.iter().all(|c| !c.image_url.contains("qrcode")));
        assert!(cands.iter().all(|c| !c.image_url.contains("conac")));
        assert!(cands.iter().all(|c| !c.image_url.contains("jiucuo")));
    }

    #[test]
    fn test_extract_html_portrait_candidates_dense_directory_picks_target_doctor() {
        let mut body = String::from("<html><body><div class='dept-list'>");
        for i in 1..=20 {
            if i == 14 {
                body.push_str(
                    r#"<div class="doc-card"><img src="/uploads/doc_14.jpg" width="180" height="220" alt="专家照片" /><h4>李明</h4><p>主任医师 肿瘤内科</p></div>"#,
                );
            } else {
                body.push_str(&format!(
                    r#"<div class="doc-card"><img src="/uploads/doc_{i}.jpg" width="180" height="220" alt="医生{i}" /><h4>王某{i}</h4><p>主任医师 内科</p></div>"#
                ));
            }
        }
        body.push_str("</div></body></html>");
        let cands = extract_html_portrait_candidates(
            &body,
            "https://hospital.example.edu.cn/department/oncology/doctors.html",
            "Ming Li",
            Some("李明"),
        );
        assert_eq!(
            cands.first().map(|c| c.image_url.as_str()),
            Some("https://hospital.example.edu.cn/uploads/doc_14.jpg")
        );
    }

    #[test]
    fn test_extract_html_portrait_candidates_jsonld_and_css_background() {
        let jsonld_html = r#"
        <html><head>
          <script type="application/ld+json">
          {
            "@context": "https://schema.org",
            "@type": "Person",
            "name": "Jennifer Doudna",
            "image": "/profiles/photos/jennifer-doudna-headshot.jpg"
          }
          </script>
        </head><body><p>University of California, Berkeley</p></body></html>
        "#;
        let cands = extract_html_portrait_candidates(
            jsonld_html,
            "https://mcb.berkeley.edu/faculty/doudna",
            "Jennifer Doudna",
            None,
        );
        assert_eq!(
            cands.first().map(|c| c.image_url.as_str()),
            Some("https://mcb.berkeley.edu/profiles/photos/jennifer-doudna-headshot.jpg")
        );

        let css_bg_html = r#"
        <html><body>
          <div class="doctor-card">
            <div class="doc-photo" style="background-image: url('/Uploads/Picture/2025/zhangsan.jpg');"></div>
            <h3>张三 教授</h3>
            <p>清华大学医学院 博士生导师</p>
          </div>
        </body></html>
        "#;
        let bg_cands = extract_html_portrait_candidates(
            css_bg_html,
            "https://med.tsinghua.edu.cn/info/1022/999.htm",
            "San Zhang",
            Some("张三"),
        );
        assert_eq!(
            bg_cands.first().map(|c| c.image_url.as_str()),
            Some("https://med.tsinghua.edu.cn/Uploads/Picture/2025/zhangsan.jpg")
        );
    }

    #[test]
    fn test_score_institution_page_url_and_domain_matching() {
        let tokens = extract_distinctive_institution_tokens(
            Some("Department of Computer Science, Tsinghua University"),
            Some("清华大学"),
        );
        let good_uni = score_institution_page_url(
            "https://www.cs.tsinghua.edu.cn/faculty/123.html",
            &tokens,
            Some("tsinghua.edu.cn"),
        );
        let blocked_paper = score_institution_page_url(
            "https://www.nature.com/articles/s41586-024-00001-x",
            &tokens,
            None,
        );
        let blocked_pdf = score_institution_page_url(
            "https://www.cs.tsinghua.edu.cn/files/cv.pdf",
            &tokens,
            Some("tsinghua.edu.cn"),
        );
        assert!(good_uni >= 90);
        assert!(blocked_paper < 0);
        assert!(blocked_pdf < 0);

        assert!(hosts_share_registrable_domain(
            "med.tsinghua.edu.cn",
            "img.tsinghua.edu.cn"
        ));
        assert!(!hosts_share_registrable_domain(
            "med.tsinghua.edu.cn",
            "med.pku.edu.cn"
        ));
    }

    #[test]
    fn test_decode_bing_redirect_and_parse_web_results() {
        let target = "https://csail.mit.edu/person/alice-smith";
        let b64 = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(target);
        let bing_link = format!("https://www.bing.com/ck/a?p=1&u=a1{b64}&ntb=1");
        assert_eq!(decode_bing_redirect_url(&bing_link).as_deref(), Some(target));

        let html = format!(
            r#"<ol id="b_results">
                <li class="b_algo"><h2><a href="{bing_link}">Alice Smith | MIT CSAIL</a></h2></li>
                <li class="b_algo"><h2><a href="http://127.0.0.1/admin">Blocked Local</a></h2></li>
                <li class="b_algo"><h2><a href="https://med.tsinghua.edu.cn/expert/123.html">陈欣</a></h2></li>
               </ol>"#
        );
        let parsed = parse_bing_web_result_urls(&html);
        assert_eq!(
            parsed,
            vec![
                "https://csail.mit.edu/person/alice-smith".to_string(),
                "https://med.tsinghua.edu.cn/expert/123.html".to_string(),
            ]
        );
    }

    #[test]
    fn test_verify_institution_page_identity_word_boundary_and_homonym() {
        let inst_tokens = extract_distinctive_institution_tokens(
            Some("Pacific Medical Center, Tsinghua University"),
            Some("清华大学附属医院"),
        );
        let focus_tokens = extract_focus_tokens(Some("Immunology"), Some("免疫学"));

        // Must NOT match "Xinyi Chen" when target is "Xin Chen"
        let wrong_person_html = r#"
        <html><head><title>Xinyi Chen - Tsinghua University</title></head>
        <body><h1>Xinyi Chen</h1><p>Associate Professor at Tsinghua University, Architecture.</p></body></html>
        "#;
        assert!(!verify_institution_page_identity(
            wrong_person_html,
            "https://arch.tsinghua.edu.cn/faculty/xinyi-chen.html",
            "Xin Chen",
            None,
            &inst_tokens,
            &focus_tokens,
            None,
        ));

        let right_person_html = r#"
        <html><head><title>陈欣 - 清华大学附属医院</title></head>
        <body><h1>陈欣 (Xin Chen)</h1><p>清华大学附属医院免疫学主任医师、教授。</p></body></html>
        "#;
        assert!(verify_institution_page_identity(
            right_person_html,
            "https://med.tsinghua.edu.cn/expert/1008.html",
            "Xin Chen",
            Some("陈欣"),
            &inst_tokens,
            &focus_tokens,
            Some("tsinghua.edu.cn"),
        ));

        let err_page = "<html><head><title>404 Not Found</title></head><body>Xin Chen Tsinghua University</body></html>";
        assert!(!verify_institution_page_identity(
            err_page,
            "https://med.tsinghua.edu.cn/expert/404.html",
            "Xin Chen",
            Some("陈欣"),
            &inst_tokens,
            &focus_tokens,
            Some("tsinghua.edu.cn"),
        ));
    }

    #[test]
    fn test_parse_ai_institution_plan_json_and_direct_portrait_vetting() {
        let raw = r#"```json
        {
          "chineseName": "陈欣",
          "institutionZh": "清华大学",
          "departmentZh": "人工智能研究院",
          "institutionDomain": "tsinghua.edu.cn",
          "profileUrls": ["https://www.cs.tsinghua.edu.cn/faculty/1008.html"],
          "portraitImageUrls": ["https://www.cs.tsinghua.edu.cn/uploads/chenxin.jpg"],
          "searchQueries": ["site:tsinghua.edu.cn \"陈欣\" 人工智能"],
          "matchedReason": "清华大学官网计算机系师资介绍页"
        }
        ```"#;
        let plan = parse_ai_institution_plan_json(raw).expect("valid AI plan JSON");
        assert_eq!(plan.chinese_name, "陈欣");
        assert_eq!(plan.institution_domain, "tsinghua.edu.cn");
        assert_eq!(plan.profile_urls.len(), 1);

        let verified_hosts = vec!["www.cs.tsinghua.edu.cn".to_string()];
        assert!(validate_ai_direct_portrait_url(
            "https://img.tsinghua.edu.cn/uploads/chenxin.jpg",
            &verified_hosts,
            Some("tsinghua.edu.cn"),
            "Xin Chen",
            Some("陈欣"),
        ));
        assert!(!validate_ai_direct_portrait_url(
            "https://www.cs.tsinghua.edu.cn/images/logo.png",
            &verified_hosts,
            Some("tsinghua.edu.cn"),
            "Xin Chen",
            Some("陈欣"),
        ));
        assert!(!validate_ai_direct_portrait_url(
            "https://random-blog.example.com/photo.jpg",
            &verified_hosts,
            Some("tsinghua.edu.cn"),
            "Xin Chen",
            Some("陈欣"),
        ));
    }

    #[test]
    fn test_auto_verified_and_source_priority_includes_institution_website() {
        let ai_site = ScholarAvatarCandidate {
            image_url: "https://www.cs.tsinghua.edu.cn/uploads/chenxin.jpg".into(),
            thumbnail_url: String::new(),
            page_url: "https://www.cs.tsinghua.edu.cn/faculty/1008.html".into(),
            title: "陈欣 (tsinghua.edu.cn · 官网 AI)".into(),
            source: "institution_website_ai".into(),
            confidence: 0.93,
        };
        let direct_site = ScholarAvatarCandidate {
            source: "institution_website".into(),
            ..ai_site.clone()
        };
        assert!(is_candidate_auto_verified(&ai_site, true, true));
        assert!(is_candidate_auto_verified(&direct_site, true, true));
        assert!(
            source_priority_rank("institution_website_ai")
                < source_priority_rank("bing_verified")
        );
        assert!(
            source_priority_rank("institution_website") < source_priority_rank("bing_verified")
        );
        assert!(format_resolved_source_message("institution_website_ai").contains("学校/单位官网 (AI)"));
    }

    #[test]
    fn test_temp_file_guard_cleans_up_on_scope_exit_and_timeout_drop() {
        let tmp_dir = std::env::temp_dir();

        let p1 = tmp_dir.join(format!("orion_oss_avatar_guard_scope_{}.json", Uuid::new_v4()));
        {
            fs::write(&p1, "{}").unwrap();
            let _guard = TempFileGuard::new(p1.clone());
            assert!(p1.exists());
        }
        assert!(!p1.exists(), "TempFileGuard must delete temp file on scope exit");

        let p2 = tmp_dir.join(format!("orion_oss_avatar_guard_timeout_{}.json", Uuid::new_v4()));
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_time()
            .build()
            .unwrap();
        let timed_out = rt.block_on(async {
            let fut = async {
                fs::write(&p2, "{}").unwrap();
                let _guard = TempFileGuard::new(p2.clone());
                assert!(p2.exists());
                tokio::time::sleep(Duration::from_secs(10)).await;
            };
            tokio::time::timeout(Duration::from_millis(25), fut)
                .await
                .is_err()
        });
        assert!(timed_out);
        assert!(
            !p2.exists(),
            "TempFileGuard must delete temp schema file even when outer timeout drops the future"
        );
    }

    #[test]
    fn test_avatar_ai_timeout_coordination_margins() {
        assert_eq!(compute_ai_timeout_pair(3), None);
        assert_eq!(compute_ai_timeout_pair(5), None);
        assert_eq!(compute_ai_timeout_pair(6), Some((4, 6)));
        assert_eq!(compute_ai_timeout_pair(10), Some((8, 10)));
        assert_eq!(compute_ai_timeout_pair(16), Some((14, 16)));
        let (inner, outer) = compute_ai_timeout_pair(16).unwrap();
        assert!(outer >= inner + 2);
    }

    #[test]
    fn test_scholar_avatar_future_sizes_are_small() {
        fn future_size_of_3<A, B, C, Fut, F>(_: F) -> usize
        where
            F: FnOnce(A, B, C) -> Fut,
            Fut: std::future::Future,
        {
            std::mem::size_of::<Fut>()
        }

        fn future_size_of_7<A, B, C, D, E, G, H, Fut, F>(_: F) -> usize
        where
            F: FnOnce(A, B, C, D, E, G, H) -> Fut,
            Fut: std::future::Future,
        {
            std::mem::size_of::<Fut>()
        }

        let cmd_size = future_size_of_3(
            |a: AppHandle, s: State<'static, AppState>, p: ScholarAvatarResolveInput| {
                scholar_resolve_avatar(a, s, p)
            },
        );
        assert!(
            cmd_size <= 2048,
            "scholar_resolve_avatar command future size {cmd_size} bytes exceeds 2048 bytes"
        );

        let set_cmd_size = future_size_of_3(
            |s: State<'static, AppState>, id: String, src: String| {
                scholar_set_avatar(s, id, src)
            },
        );
        assert!(
            set_cmd_size <= 2048,
            "scholar_set_avatar command future size {set_cmd_size} bytes exceeds 2048 bytes"
        );

        let internal_size = future_size_of_3(
            |a: Option<&'static AppHandle>,
             s: &'static AppState,
             p: &'static ScholarAvatarResolveInput| { resolve_avatar_internal(a, s, p) },
        );
        assert!(
            internal_size <= 4096,
            "resolve_avatar_internal future size {internal_size} bytes exceeds 4096 bytes"
        );

        let core_size = future_size_of_7(
            |a: Option<&'static AppHandle>,
             s: &'static AppState,
             p: &'static ScholarAvatarResolveInput,
             d: &'static Path,
             stem: &'static str,
             force: bool,
             budget: u64| { resolve_avatar_core(a, s, p, d, stem, force, budget) },
        );
        assert!(
            core_size <= 8192,
            "resolve_avatar_core future size {core_size} bytes exceeds 8192 bytes"
        );
    }
}
