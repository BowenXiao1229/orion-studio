use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

use anyhow::{anyhow, Context, Result};
use reqwest::Client;
use serde::Deserialize;
use serde_json::Value;
use tauri::{AppHandle, State};
use uuid::Uuid;

use crate::ai_provider;
use crate::codex_service::{self, CodexExecRequest};
use crate::core_commands::scholars::scholar_update_avatar_inner;
use crate::core_models::{
    Scholar, ScholarAvatarCandidate, ScholarAvatarResolveInput, ScholarAvatarResolveResult,
};
use crate::custom_api::{self, ChatMessage, CustomApiChatRequest};
use crate::db;
use crate::openalex;
use crate::pubmed;
use crate::state::AppState;

const BROWSER_UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

fn orion_app_ua() -> String {
    format!(
        "OrionStudio/{} (https://github.com/NewYunming/orion-studio; academic-research-workbench)",
        env!("CARGO_PKG_VERSION")
    )
}

fn build_http_client(timeout_secs: u64, browser_ua: bool) -> Result<Client> {
    Client::builder()
        .user_agent(if browser_ua {
            BROWSER_UA.to_string()
        } else {
            orion_app_ua()
        })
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

fn looks_like_bad_image_url(url: &str) -> bool {
    let lc = url.to_ascii_lowercase();
    if !lc.starts_with("http://") && !lc.starts_with("https://") {
        return true;
    }
    for bad in [
        ".svg",
        ".ico",
        "favicon",
        "logo",
        "banner",
        "sprite",
        "placeholder",
        "default-avatar",
        "default_avatar",
        "default_blue",
        "blank.gif",
        "1x1",
        "badge",
        "seal",
        "emblem",
        "order.gif",
    ] {
        if lc.contains(bad) {
            return true;
        }
    }
    false
}

fn resolve_relative_url(base_url: &str, raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.starts_with("data:") {
        return None;
    }
    if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
        return Some(trimmed.to_string());
    }
    if trimmed.starts_with("//") {
        return Some(format!("https:{trimmed}"));
    }
    let scheme_end = base_url.find("://")? + 3;
    let origin = match base_url[scheme_end..].find('/') {
        Some(pos) => &base_url[..scheme_end + pos],
        None => base_url,
    };
    if trimmed.starts_with('/') {
        Some(format!("{origin}{trimmed}"))
    } else {
        let dir = match base_url.rfind('/') {
            Some(pos) if pos >= scheme_end => &base_url[..=pos],
            _ => origin,
        };
        Some(format!("{dir}{trimmed}"))
    }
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

/// Extracts the most likely portrait image URL from a faculty/homepage HTML document,
/// preferring `<img>` elements whose `src`/`alt` matches the scholar's surname and rejecting logos.
pub fn extract_portrait_from_html(html: &str, page_url: &str, scholar_name: &str) -> Option<String> {
    let name_tokens: Vec<String> = scholar_name
        .split(|c: char| !c.is_alphanumeric() && !('\u{4E00}'..='\u{9FFF}').contains(&c))
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| s.chars().count() >= 2)
        .collect();

    let mut best_img: Option<(i32, String)> = None;
    let lower_html = html.to_ascii_lowercase();

    let mut cursor = 0usize;
    while let Some(rel) = lower_html[cursor..].find("<img") {
        let abs = cursor + rel;
        let Some(gt_rel) = html[abs..].find('>') else {
            break;
        };
        let tag = &html[abs..=abs + gt_rel];
        cursor = abs + gt_rel + 1;

        let raw_src = extract_attr_value(tag, "src")
            .or_else(|| extract_attr_value(tag, "data-src"))
            .or_else(|| extract_attr_value(tag, "data-lazy-src"));
        let Some(src) = raw_src.and_then(|u| resolve_relative_url(page_url, &u)) else {
            continue;
        };
        if looks_like_bad_image_url(&src) {
            continue;
        }
        let alt = extract_attr_value(tag, "alt").unwrap_or_default();
        let combined = format!("{} {}", src.to_ascii_lowercase(), alt.to_ascii_lowercase());

        let mut score = 0i32;
        let matched_tokens = name_tokens
            .iter()
            .filter(|t| combined.contains(t.as_str()))
            .count();
        if matched_tokens > 0 {
            score += 40 + (matched_tokens as i32 * 25);
        }
        for hint in [
            "portrait", "headshot", "profile", "faculty", "avatar", "photo", "staff", "doctor",
            "people",
        ] {
            if combined.contains(hint) {
                score += 18;
                break;
            }
        }
        if combined.contains("fellows-program")
            || combined.contains("group")
            || combined.contains("campus")
        {
            score -= 25;
        }
        if score >= 35 && best_img.as_ref().is_none_or(|(bs, _)| score > *bs) {
            best_img = Some((score, src));
        }
    }

    if let Some((_, url)) = best_img {
        return Some(url);
    }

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
            if let Some(content) =
                extract_attr_value(tag, "content").and_then(|u| resolve_relative_url(page_url, &u))
            {
                if !looks_like_bad_image_url(&content) {
                    return Some(content);
                }
            }
        }
    }

    None
}

// ============================================================
// Dual-Provider AI Helper (Codex CLI or Custom OpenAI-Compatible API)
// ============================================================

async fn run_quick_ai_json(
    app: &AppHandle,
    state: &AppState,
    session_prefix: &str,
    prompt: String,
    timeout_secs: u64,
) -> Option<String> {
    let (settings, custom_api_key) = {
        let conn = state.lock_db().ok()?;
        let st = db::load_app_settings(&conn).ok()?;
        let key = db::get_secret_setting(&conn, "custom_api_key").ok().flatten();
        (st, key)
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
    let session_key = format!("{session_prefix}:{run_id}");
    let outer = Duration::from_secs(timeout_secs + 1);

    let outcome = if effective_provider == "custom_api" {
        let req = CustomApiChatRequest {
            run_id,
            session_key,
            base_url: settings.custom_api_base_url,
            api_key: custom_api_key,
            model: effective_model,
            messages: vec![
                ChatMessage {
                    role: "system".to_string(),
                    content: "仅输出符合要求的 JSON 对象。".to_string(),
                },
                ChatMessage {
                    role: "user".to_string(),
                    content: prompt,
                },
            ],
            temperature: Some(0.0),
            json_mode: true,
            timeout_secs,
        };
        tokio::time::timeout(
            outer,
            custom_api::execute_custom_api_streaming(app, state.active_codex_runs.clone(), req),
        )
        .await
        .ok()?
        .ok()?
    } else {
        let req = CodexExecRequest {
            run_id,
            session_key,
            prompt,
            binary_path: settings.codex_path,
            work_dir,
            model: effective_model,
            reasoning_effort: "low".to_string(),
            use_mcp: false,
            enable_search: false,
            ephemeral: true,
            resume_thread_id: None,
            output_schema_path: None,
            timeout_secs,
        };
        tokio::time::timeout(
            outer,
            codex_service::execute_codex_streaming(app, state.active_codex_runs.clone(), req),
        )
        .await
        .ok()?
        .ok()?
    };

    Some(outcome.final_text)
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

    let raw = run_quick_ai_json(app, state, "avatar_zh_id", prompt, 16).await?;
    let trimmed = raw.trim();
    let json_slice = if let (Some(s), Some(e)) = (trimmed.find('{'), trimmed.rfind('}')) {
        if s < e {
            &trimmed[s..=e]
        } else {
            trimmed
        }
    } else {
        trimmed
    };
    serde_json::from_str::<AiChineseIdentity>(json_slice).ok()
}

// ============================================================
// Tier 1A: Homepage & ORCID researcher-urls (Bounded & Concurrent)
// ============================================================

async fn fetch_homepage_candidate(
    client: &Client,
    page_url: String,
    scholar_name: &str,
) -> Option<ScholarAvatarCandidate> {
    let resp = client.get(&page_url).send().await.ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let html = resp.text().await.ok()?;
    let capped: String = html.chars().take(240_000).collect();
    let img_url = extract_portrait_from_html(&capped, &page_url, scholar_name)?;
    Some(ScholarAvatarCandidate {
        image_url: img_url.clone(),
        thumbnail_url: img_url,
        page_url,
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
            if clean.starts_with("http://") || clean.starts_with("https://") {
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
                                            if (lc.starts_with("http://")
                                                || lc.starts_with("https://"))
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
            async {
                match u0 {
                    Some(u) => fetch_homepage_candidate(&client, u, &ctx.name).await,
                    None => None,
                }
            },
            async {
                match u1 {
                    Some(u) => fetch_homepage_candidate(&client, u, &ctx.name).await,
                    None => None,
                }
            },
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
    let Ok(resp) = client.get(page_url).send().await else {
        return false;
    };
    if !resp.status().is_success() {
        return false;
    }
    let Ok(html) = resp.text().await else {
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
        async {
            match q0 {
                Some(q) => fetch_one(q).await,
                None => Vec::new(),
            }
        },
        async {
            match q1 {
                Some(q) => fetch_one(q).await,
                None => Vec::new(),
            }
        },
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
                    async {
                        match u0 {
                            Some(ref u) => verify_page_body_identity(&page_client, u, ctx).await,
                            None => false,
                        }
                    },
                    async {
                        match u1 {
                            Some(ref u) => verify_page_body_identity(&page_client, u, ctx).await,
                            None => false,
                        }
                    },
                    async {
                        match u2 {
                            Some(ref u) => verify_page_body_identity(&page_client, u, ctx).await,
                            None => false,
                        }
                    },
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
// Tier 4: Strict AI Candidate Verifier (Dual Provider — OSS)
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
) -> AiVerifyOutcome {
    if candidates.is_empty() {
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

    let Some(raw) = run_quick_ai_json(app, state, "avatar_verify", prompt, 16).await else {
        return AiVerifyOutcome::Unavailable;
    };

    let trimmed = raw.trim();
    let json_slice = if let (Some(s), Some(e)) = (trimmed.find('{'), trimmed.rfind('}')) {
        if s < e {
            &trimmed[s..=e]
        } else {
            trimmed
        }
    } else {
        trimmed
    };
    let Ok(pick) = serde_json::from_str::<AiAvatarPick>(json_slice) else {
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
        "orcid_homepage" | "wikipedia" | "wikidata" | "baidu_baike" | "bing_verified"
        | "bing_ai_verified" => true,
        "bing" => !has_affiliation && !is_common_name && cand.confidence >= 0.72,
        _ => false,
    }
}

// ============================================================
// Image Download & Local Cache Persistence (Bounded Timeouts)
// ============================================================

async fn download_valid_image(url: &str, use_app_ua: bool) -> Result<(Vec<u8>, &'static str)> {
    let client = build_http_client(5, !use_app_ua)?;
    let resp = client
        .get(url)
        .header(
            "Accept",
            "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
        )
        .send()
        .await?;
    if !resp.status().is_success() {
        return Err(anyhow!("HTTP {}", resp.status().as_u16()));
    }
    let bytes = resp.bytes().await?.to_vec();
    if bytes.len() < 1_000 || bytes.len() > 5_000_000 {
        return Err(anyhow!("Image size out of range ({} bytes)", bytes.len()));
    }
    let ext = detect_image_extension(&bytes)
        .ok_or_else(|| anyhow!("Downloaded payload is not a valid image"))?;
    Ok((bytes, ext))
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
        if let Ok((bytes, ext)) = download_valid_image(&u, app_ua).await {
            remove_cached_avatar_files(cache_dir, stem);
            let target = cache_dir.join(format!("{stem}.{ext}"));
            if fs::write(&target, &bytes).is_ok() {
                return Some(target);
            }
        }
    }

    None
}

async fn resolve_avatar_core(
    app: Option<&AppHandle>,
    state: &AppState,
    input: &ScholarAvatarResolveInput,
    cache_dir: &Path,
    stem: &str,
    force_refresh: bool,
) -> ScholarAvatarResolveResult {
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
            if let Some(zh_id) = ai_resolve_chinese_identity(app_handle, state, input).await {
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

    let ctx = EffectiveAvatarContext {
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

    let (hp_cands, wiki_cands, wd_cands, bk_cands, bing_cands) = tokio::join!(
        probe_orcid_and_homepage(&ctx),
        probe_wikipedia_portrait(&ctx),
        probe_wikidata_portrait(&ctx),
        probe_baidu_baike_portrait(&ctx),
        probe_bing_portraits(&ctx),
    );

    let mut all_candidates: Vec<ScholarAvatarCandidate> = Vec::new();
    let mut seen_urls = HashSet::new();
    for group in [hp_cands, wd_cands, wiki_cands, bk_cands, bing_cands] {
        for c in group {
            if seen_urls.insert(c.image_url.clone()) {
                all_candidates.push(c);
            }
        }
    }
    all_candidates.truncate(8);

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

    if all_candidates.is_empty() {
        clear_bad_if_force();
        return ScholarAvatarResolveResult {
            resolved: false,
            avatar_path: None,
            source: String::new(),
            candidates: Vec::new(),
            message: "未找到机构核验通过的学者照片，已使用字母头像".to_string(),
        };
    }

    let has_affiliation = ctx.affiliation.is_some() || ctx.institution_zh.is_some();
    let common_name = is_common_ambiguous_name(&ctx.name, ctx.chinese_name.as_deref());

    let has_authoritative = all_candidates
        .iter()
        .any(|c| is_candidate_auto_verified(c, has_affiliation, common_name));

    if input.use_ai_verify.unwrap_or(false) && !has_authoritative {
        if let Some(app_handle) = app {
            match ai_verify_avatar_pick(app_handle, state, &ctx, &all_candidates).await {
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

    let auto_eligible: Vec<ScholarAvatarCandidate> = all_candidates
        .iter()
        .filter(|c| is_candidate_auto_verified(c, has_affiliation, common_name))
        .take(3)
        .cloned()
        .collect();

    if auto_eligible.is_empty() {
        clear_bad_if_force();
        return ScholarAvatarResolveResult {
            resolved: false,
            avatar_path: None,
            source: String::new(),
            candidates: all_candidates,
            message: "未匹配到可确认所属机构的学者照片，已使用字母头像（可在编辑弹窗手动选择或上传）"
                .to_string(),
        };
    }

    let download_fut = async {
        for cand in &auto_eligible {
            if let Some(saved_path) = download_candidate_to_cache(cand, cache_dir, stem).await {
                return Some((saved_path, cand.source.clone()));
            }
        }
        None
    };

    if let Ok(Some((saved_path, resolved_source))) =
        tokio::time::timeout(Duration::from_secs(12), download_fut).await
    {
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
            message: format!("已获取学者头像 ({resolved_source})"),
            source: resolved_source,
            candidates: all_candidates,
        };
    }

    clear_bad_if_force();
    ScholarAvatarResolveResult {
        resolved: false,
        avatar_path: None,
        source: String::new(),
        candidates: all_candidates,
        message: "已核验的候选照片下载超时或失败，可手动上传或稍后重试".to_string(),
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

    let total_budget = if input.use_ai_verify.unwrap_or(false) {
        Duration::from_secs(34)
    } else {
        Duration::from_secs(16)
    };

    match tokio::time::timeout(
        total_budget,
        resolve_avatar_core(app, state, input, &cache_dir, &stem, force_refresh),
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
    resolve_avatar_internal(Some(&app), &state, &payload)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn scholar_set_avatar(
    state: State<'_, AppState>,
    scholar_id: String,
    avatar_source: String,
) -> Result<Scholar, String> {
    let sid = scholar_id.trim();
    if sid.is_empty() {
        return Err("scholarId 不能为空".to_string());
    }
    let cache_dir = avatars_cache_dir(&state).map_err(|e| e.to_string())?;
    let stem = format!("scholar_{}", fnv1a_hex(sid));

    let src = avatar_source.trim();
    if src.is_empty() {
        remove_cached_avatar_files(&cache_dir, &stem);
        let conn = state.lock_db().map_err(|e| e.to_string())?;
        return scholar_update_avatar_inner(&conn, sid, "").map_err(|e| e.to_string());
    }

    let saved_path: PathBuf = if src.starts_with("http://") || src.starts_with("https://") {
        let use_app_ua = src.contains("wikimedia.org") || src.contains("wikipedia.org");
        let downloaded = match download_valid_image(src, use_app_ua).await {
            Ok(res) => Ok(res),
            Err(first_err) => {
                if let Some(cn_url) = rewrite_bing_thumb_cn(src) {
                    download_valid_image(&cn_url, false).await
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
}
