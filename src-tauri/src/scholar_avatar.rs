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
        "OrionStudio/{} (academic-research-workbench)",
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
        "blank.gif",
        "1x1",
        "badge",
        "seal",
        "emblem",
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
        for hint in ["portrait", "headshot", "profile", "faculty", "avatar", "photo", "staff", "doctor", "people"] {
            if combined.contains(hint) {
                score += 18;
                break;
            }
        }
        if combined.contains("fellows-program") || combined.contains("group") || combined.contains("campus") {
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
            if let Some(content) = extract_attr_value(tag, "content")
                .and_then(|u| resolve_relative_url(page_url, &u))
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
// Tier 1A: Homepage & ORCID researcher-urls
// ============================================================

async fn probe_orcid_and_homepage(
    input: &ScholarAvatarResolveInput,
) -> Vec<ScholarAvatarCandidate> {
    let mut urls_to_check: Vec<String> = Vec::new();
    if let Some(ref hp) = input.homepage_url {
        let clean = hp.trim();
        if clean.starts_with("http://") || clean.starts_with("https://") {
            urls_to_check.push(clean.to_string());
        }
    }

    if let Some(ref raw_orcid) = input.orcid {
        let orcid = openalex::short_orcid(raw_orcid);
        if !orcid.is_empty() {
            if let Ok(client) = build_http_client(7, false) {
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
                                        if (lc.starts_with("http://") || lc.starts_with("https://"))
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

    let mut out = Vec::new();
    if urls_to_check.is_empty() {
        return out;
    }

    let Ok(client) = build_http_client(7, true) else {
        return out;
    };

    for page_url in urls_to_check.into_iter().take(2) {
        if let Ok(resp) = client.get(&page_url).send().await {
            if !resp.status().is_success() {
                continue;
            }
            if let Ok(html) = resp.text().await {
                let capped: String = html.chars().take(260_000).collect();
                if let Some(img_url) = extract_portrait_from_html(&capped, &page_url, &input.name) {
                    out.push(ScholarAvatarCandidate {
                        image_url: img_url.clone(),
                        thumbnail_url: img_url,
                        page_url: page_url.clone(),
                        title: format!("{} (学术主页)", input.name),
                        source: "orcid_homepage".to_string(),
                        confidence: 0.95,
                    });
                    break;
                }
            }
        }
    }

    out
}

// ============================================================
// Tier 1B: Wikidata SPARQL (Identity-verified by ORCID / OpenAlex ID)
// ============================================================

async fn probe_wikidata_portrait(input: &ScholarAvatarResolveInput) -> Vec<ScholarAvatarCandidate> {
    let orcid = input
        .orcid
        .as_deref()
        .map(openalex::short_orcid)
        .filter(|s| !s.is_empty());
    let oa_id = input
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
        "SELECT ?item ?itemLabel ?image WHERE {{ {union_clause} ?item wdt:P18 ?image . SERVICE wikibase:label {{ bd:serviceParam wikibase:language \"en,zh\". }} }} LIMIT 3"
    );

    let Ok(client) = build_http_client(7, false) else {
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
            let thumb_url = if https_img.contains("Special:FilePath/") && !https_img.contains('?') {
                format!("{https_img}?width=330")
            } else {
                https_img.clone()
            };
            let label = b
                .pointer("/itemLabel/value")
                .and_then(Value::as_str)
                .unwrap_or(&input.name)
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
    let combined = format!("{desc} {abstract_text}");
    let combined_lc = combined.to_ascii_lowercase();

    const DISQUALIFIERS: &[&str] = &[
        "公安局", "派出所", "检察院", "法院院长", "市委书记", "县长", "副市长", "歌手", "演员",
        "足球运动员", "篮球运动员", "主持人", "相声", "导演", "小说", "电视剧", "漫画", "游戏角色",
        "网红", "主播",
    ];
    for bad in DISQUALIFIERS {
        if combined.contains(bad) {
            return false;
        }
    }

    if let Some(aff) = affiliation.map(str::trim).filter(|s| !s.is_empty()) {
        for tok in aff
            .split(|c: char| !c.is_alphanumeric() && !('\u{4E00}'..='\u{9FFF}').contains(&c))
            .filter(|t| t.chars().count() >= 2)
        {
            if combined_lc.contains(&tok.to_ascii_lowercase()) {
                return true;
            }
        }
    }

    if let Some(focus) = research_focus.map(str::trim).filter(|s| !s.is_empty()) {
        for tok in focus
            .split(|c: char| !c.is_alphanumeric() && !('\u{4E00}'..='\u{9FFF}').contains(&c))
            .filter(|t| t.chars().count() >= 2)
        {
            if combined_lc.contains(&tok.to_ascii_lowercase()) {
                return true;
            }
        }
    }

    const ACADEMIC_TITLES: &[&str] = &[
        "院士", "教授", "博士生导师", "博导", "主任医师", "副主任医师", "研究员", "科学家",
    ];
    const ACADEMIC_PLACES: &[&str] = &[
        "大学", "医院", "医学院", "学院", "研究所", "实验室", "医学", "骨科", "肿瘤", "生物",
        "计算机", "人工智能",
    ];
    let has_title = ACADEMIC_TITLES.iter().any(|k| combined.contains(k));
    let has_place = ACADEMIC_PLACES.iter().any(|k| combined.contains(k));
    let has_cjk_affiliation = affiliation.is_some_and(pubmed::contains_cjk);
    has_title && has_place && !has_cjk_affiliation
}

async fn probe_baidu_baike_portrait(
    input: &ScholarAvatarResolveInput,
) -> Vec<ScholarAvatarCandidate> {
    let cjk_name = input
        .chinese_name
        .as_deref()
        .map(str::trim)
        .filter(|s| pubmed::contains_cjk(s))
        .or_else(|| {
            let n = input.name.trim();
            pubmed::contains_cjk(n).then_some(n)
        });

    let Some(bk_key) = cjk_name else {
        return Vec::new();
    };

    let Ok(client) = build_http_client(7, true) else {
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
    if !verify_baike_academic_match(
        desc,
        abs,
        input.affiliation.as_deref(),
        input.research_focus.as_deref(),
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
        confidence: 0.88,
    }]
}

// ============================================================
// Tier 3: Bing Face-Portrait Search + Strict Identity Scoring
// ============================================================

#[derive(Debug, Clone)]
pub struct BingImageRaw {
    pub title: String,
    pub page_url: String,
    pub media_url: String,
    pub thumb_url: String,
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

fn score_bing_candidate(
    raw: &BingImageRaw,
    name: &str,
    chinese_name: Option<&str>,
    affiliation: Option<&str>,
    research_focus: Option<&str>,
) -> Option<f64> {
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
        "lawyer", "attorney", "law firm", "jonesday", "baufinanzierung", "realtor",
        "real estate", "guitar", "musician", "actor", "actress", "football", "soccer",
        "nba", "律师", "公安局", "演员", "歌手", "漫画", "游戏", "财经", "房产",
    ];
    for neg in NEGATIVE_WORDS {
        if hay_lc.contains(neg) {
            return None;
        }
    }

    let mut name_matched = false;
    if let Some(zh) = chinese_name.map(str::trim).filter(|s| pubmed::contains_cjk(s)) {
        if hay.contains(zh) {
            name_matched = true;
        }
    }
    if !name_matched && pubmed::contains_cjk(name) {
        if hay.contains(name.trim()) {
            name_matched = true;
        }
    }
    if !name_matched {
        let tokens: Vec<String> = name
            .split(|c: char| !c.is_ascii_alphanumeric())
            .map(|s| s.to_ascii_lowercase())
            .filter(|s| s.len() >= 2)
            .collect();
        if tokens.len() >= 2 {
            let surname = tokens.last().unwrap();
            let given = tokens.first().unwrap();
            if hay_lc.contains(surname.as_str()) && hay_lc.contains(given.as_str()) {
                name_matched = true;
            }
        } else if tokens.len() == 1 && tokens[0].len() >= 4 && hay_lc.contains(tokens[0].as_str()) {
            name_matched = true;
        }
    }

    if !name_matched {
        return None;
    }

    let mut score: f64 = 0.42;

    const ACADEMIC_DOMAINS: &[&str] = &[
        ".edu", ".ac.uk", ".ac.cn", ".ac.jp", "hospital", "medicine", "med.", "clinic",
        "researchgate.net/profile", "scholar.google", "orcid.org", "baike.baidu.com",
        "wikipedia.org", "scripps.edu", "nih.gov", "faculty", "zhuanjia", "doctor",
        "profile", "people", "team", "professor", "专家", "教授", "主任医师", "医院", "大学",
    ];
    let domain_hits = ACADEMIC_DOMAINS
        .iter()
        .filter(|d| hay_lc.contains(*d))
        .count();
    score += (domain_hits.min(3) as f64) * 0.11;

    if let Some(aff) = affiliation.map(str::trim).filter(|s| !s.is_empty()) {
        const STOP: &[&str] = &[
            "university", "hospital", "school", "department", "center", "centre",
            "institute", "medicine", "medical", "affiliated", "first", "second",
            "college", "china", "usa", "the", "and", "for",
        ];
        let aff_tokens: Vec<String> = aff
            .split(|c: char| !c.is_alphanumeric() && !('\u{4E00}'..='\u{9FFF}').contains(&c))
            .map(|s| s.to_ascii_lowercase())
            .filter(|s| s.chars().count() >= 2 && !STOP.contains(&s.as_str()))
            .collect();
        let aff_hits = aff_tokens
            .iter()
            .filter(|t| hay_lc.contains(t.as_str()))
            .count();
        if aff_hits > 0 {
            score += 0.18 + ((aff_hits - 1).min(2) as f64) * 0.06;
        }
    }

    if let Some(focus) = research_focus.map(str::trim).filter(|s| !s.is_empty()) {
        let focus_tokens: Vec<String> = focus
            .split(|c: char| !c.is_alphanumeric() && !('\u{4E00}'..='\u{9FFF}').contains(&c))
            .map(|s| s.to_ascii_lowercase())
            .filter(|s| s.chars().count() >= 2)
            .collect();
        if focus_tokens.iter().any(|t| hay_lc.contains(t.as_str())) {
            score += 0.12;
        }
    }

    let url_lc = raw.media_url.to_ascii_lowercase();
    if ["portrait", "headshot", "profile", "faculty", "avatar", "photo", "people", "zhuanjia"]
        .iter()
        .any(|k| url_lc.contains(k))
    {
        score += 0.06;
    }

    Some(score.clamp(0.0, 0.94))
}

fn build_bing_portrait_queries(input: &ScholarAvatarResolveInput) -> Vec<String> {
    let mut queries = Vec::new();
    let aff_short = input
        .affiliation
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| {
            let s = s.split(',').next().unwrap_or(s).trim();
            s.chars().take(48).collect::<String>()
        })
        .unwrap_or_default();
    let focus_short = input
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

    let zh_name = input
        .chinese_name
        .as_deref()
        .map(str::trim)
        .filter(|s| pubmed::contains_cjk(s))
        .or_else(|| pubmed::contains_cjk(&input.name).then_some(input.name.trim()));

    if let Some(zh) = zh_name {
        let mut parts = vec![zh.to_string()];
        if !aff_short.is_empty() {
            parts.push(aff_short.clone());
        }
        if !focus_short.is_empty() {
            parts.push(focus_short.clone());
        } else {
            parts.push("教授".to_string());
        }
        queries.push(parts.join(" "));
    } else {
        let mut parts = vec![input.name.trim().to_string()];
        if !aff_short.is_empty() {
            parts.push(aff_short);
        }
        if !focus_short.is_empty() {
            parts.push(focus_short);
        } else {
            parts.push("professor".to_string());
        }
        queries.push(parts.join(" "));
    }

    queries
}

async fn probe_bing_portraits(input: &ScholarAvatarResolveInput) -> Vec<ScholarAvatarCandidate> {
    let Ok(client) = build_http_client(8, true) else {
        return Vec::new();
    };
    let queries = build_bing_portrait_queries(input);
    let mut candidates = Vec::new();
    let mut seen_urls = HashSet::new();

    for q in queries.into_iter().take(2) {
        let url = format!(
            "https://cn.bing.com/images/async?q={}&first=1&count=12&qft=+filterui:face-portrait",
            urlencoding::encode(&q)
        );
        let Ok(resp) = client
            .get(&url)
            .header("Accept-Language", "zh-CN,zh;q=0.9,en;q=0.8")
            .send()
            .await
        else {
            continue;
        };
        if !resp.status().is_success() {
            continue;
        }
        let Ok(html) = resp.text().await else {
            continue;
        };

        for raw in parse_bing_image_blocks(&html) {
            let Some(conf) = score_bing_candidate(
                &raw,
                &input.name,
                input.chinese_name.as_deref(),
                input.affiliation.as_deref(),
                input.research_focus.as_deref(),
            ) else {
                continue;
            };
            if conf < 0.45 {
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

            candidates.push(ScholarAvatarCandidate {
                image_url,
                thumbnail_url,
                page_url: raw.page_url,
                title: raw.title,
                source: "bing".to_string(),
                confidence: conf,
            });
        }
    }

    candidates.sort_by(|a, b| {
        b.confidence
            .partial_cmp(&a.confidence)
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    candidates.truncate(6);
    candidates
}

// ============================================================
// Tier 4: Optional AI Candidate Reranker (Dual Provider — OSS)
// ============================================================

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AiAvatarPick {
    best_index: i64,
}

async fn ai_verify_avatar_pick(
    app: &AppHandle,
    state: &AppState,
    input: &ScholarAvatarResolveInput,
    candidates: &[ScholarAvatarCandidate],
) -> Option<usize> {
    if candidates.is_empty() {
        return None;
    }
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

    let mut items_text = String::new();
    for (idx, c) in candidates.iter().take(6).enumerate() {
        items_text.push_str(&format!(
            "- index={idx} | source={} | title=\"{}\" | page=\"{}\"\n",
            c.source,
            c.title.chars().take(80).collect::<String>(),
            c.page_url.chars().take(100).collect::<String>()
        ));
    }

    let prompt = format!(
        "请判断下列候选头像中哪一条最可能是目标学者的本人真实照片。\n\
         目标学者：姓名={}，中文名={}，机构={}，方向={}\n\
         候选列表：\n{}\n\
         仅输出纯 JSON：{{\"bestIndex\": <0..{} 或 -1 表示都不匹配>}}",
        input.name,
        input.chinese_name.as_deref().unwrap_or(""),
        input.affiliation.as_deref().unwrap_or(""),
        input.research_focus.as_deref().unwrap_or(""),
        items_text,
        candidates.len().saturating_sub(1),
    );

    let run_id = Uuid::new_v4().to_string();
    let session_key = format!("avatar_verify:{run_id}");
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
            timeout_secs: 35,
        };
        custom_api::execute_custom_api_streaming(app, state.active_codex_runs.clone(), req)
            .await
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
            timeout_secs: 35,
        };
        codex_service::execute_codex_streaming(app, state.active_codex_runs.clone(), req)
            .await
            .ok()?
    };

    let trimmed = outcome.final_text.trim();
    let json_slice = if let (Some(s), Some(e)) = (trimmed.find('{'), trimmed.rfind('}')) {
        &trimmed[s..=e]
    } else {
        trimmed
    };
    let pick: AiAvatarPick = serde_json::from_str(json_slice).ok()?;
    if pick.best_index >= 0 && (pick.best_index as usize) < candidates.len() {
        Some(pick.best_index as usize)
    } else {
        None
    }
}

// ============================================================
// Image Download & Local Cache Persistence
// ============================================================

async fn download_valid_image(url: &str, use_app_ua: bool) -> Result<(Vec<u8>, &'static str)> {
    let client = build_http_client(8, !use_app_ua)?;
    let resp = client
        .get(url)
        .header("Accept", "image/avif,image/webp,image/apng,image/*,*/*;q=0.8")
        .send()
        .await?;
    if !resp.status().is_success() {
        return Err(anyhow!("HTTP {}", resp.status().as_u16()));
    }
    let bytes = resp.bytes().await?.to_vec();
    if bytes.len() < 1_000 || bytes.len() > 4_000_000 {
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
        || cand.image_url.contains("wikimedia.org")
        || cand.image_url.contains("wikipedia.org");

    let mut urls_to_try: Vec<(String, bool)> = Vec::new();
    if !cand.image_url.is_empty() {
        urls_to_try.push((cand.image_url.clone(), is_wikimedia));
    }
    if !cand.thumbnail_url.is_empty() && cand.thumbnail_url != cand.image_url {
        urls_to_try.push((cand.thumbnail_url.clone(), false));
    }
    if let Some(cn) = rewrite_bing_thumb_cn(&cand.thumbnail_url) {
        if !urls_to_try.iter().any(|(u, _)| u == &cn) {
            urls_to_try.push((cn, false));
        }
    }

    for (u, app_ua) in urls_to_try {
        if let Ok((bytes, ext)) = download_valid_image(&u, app_ua).await {
            for old_ext in ["jpg", "png", "webp", "gif"] {
                let old_path = cache_dir.join(format!("{stem}.{old_ext}"));
                if old_path.exists() {
                    let _ = fs::remove_file(&old_path);
                }
            }
            let target = cache_dir.join(format!("{stem}.{ext}"));
            if fs::write(&target, &bytes).is_ok() {
                return Some(target);
            }
        }
    }

    None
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
    }

    let (hp_cands, wd_cands, bk_cands, bing_cands) = tokio::join!(
        probe_orcid_and_homepage(input),
        probe_wikidata_portrait(input),
        probe_baidu_baike_portrait(input),
        probe_bing_portraits(input),
    );

    let mut all_candidates: Vec<ScholarAvatarCandidate> = Vec::new();
    let mut seen_urls = HashSet::new();
    for group in [hp_cands, wd_cands, bk_cands, bing_cands] {
        for c in group {
            if seen_urls.insert(c.image_url.clone()) {
                all_candidates.push(c);
            }
        }
    }
    all_candidates.truncate(8);

    if all_candidates.is_empty() {
        return Ok(ScholarAvatarResolveResult {
            resolved: false,
            avatar_path: None,
            source: String::new(),
            candidates: Vec::new(),
            message: "未匹配到可信学者照片，已回退字母头像".to_string(),
        });
    }

    let top_is_authoritative = all_candidates
        .first()
        .is_some_and(|c| c.source == "orcid_homepage" || c.source == "wikidata");
    if input.use_ai_verify.unwrap_or(false) && !top_is_authoritative && all_candidates.len() >= 2 {
        if let Some(app_handle) = app {
            if let Some(best_idx) = ai_verify_avatar_pick(app_handle, state, input, &all_candidates).await {
                let picked = all_candidates.remove(best_idx);
                all_candidates.insert(0, picked);
            }
        }
    }

    for cand in &all_candidates {
        if let Some(saved_path) = download_candidate_to_cache(cand, &cache_dir, &stem).await {
            let path_str = saved_path.to_string_lossy().into_owned();
            let resolved_source = cand.source.clone();
            if let Some(ref sid) = input.scholar_id {
                if !sid.trim().is_empty() {
                    if let Ok(conn) = state.lock_db() {
                        let _ = scholar_update_avatar_inner(&conn, sid.trim(), &path_str);
                    }
                }
            }
            return Ok(ScholarAvatarResolveResult {
                resolved: true,
                avatar_path: Some(path_str),
                message: format!("已获取学者头像 ({resolved_source})"),
                source: resolved_source,
                candidates: all_candidates,
            });
        }
    }

    Ok(ScholarAvatarResolveResult {
        resolved: false,
        avatar_path: None,
        source: String::new(),
        candidates: all_candidates,
        message: "候选图片下载校验未通过，可从候选列表手动选择或上传本地照片".to_string(),
    })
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
    let src = avatar_source.trim();
    if src.is_empty() {
        let conn = state.lock_db().map_err(|e| e.to_string())?;
        return scholar_update_avatar_inner(&conn, sid, "").map_err(|e| e.to_string());
    }

    let cache_dir = avatars_cache_dir(&state).map_err(|e| e.to_string())?;
    let stem = format!("scholar_{}", fnv1a_hex(sid));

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

        for old_ext in ["jpg", "png", "webp", "gif"] {
            let p = cache_dir.join(format!("{stem}.{old_ext}"));
            if p.exists() {
                let _ = fs::remove_file(&p);
            }
        }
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
    fn test_baike_academic_gate_rejects_homonym_and_accepts_scholar() {
        assert!(!verify_baike_academic_match(
            "某市公安局原副局长",
            "李明，男，曾任公安系统职务。",
            Some("清华大学"),
            Some("人工智能")
        ));
        assert!(verify_baike_academic_match(
            "清华大学计算机系教授、博士生导师",
            "李明，长期从事机器学习与计算机视觉研究。",
            Some("清华大学"),
            Some("人工智能")
        ));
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
        let url = extract_portrait_from_html(html, "https://example.edu/faculty/smith/", "Alice Smith");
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
        let score = score_bing_candidate(&blocks[0], "Alice Smith", None, Some("MIT"), Some("AI"));
        assert!(score.unwrap_or(0.0) >= 0.6);
    }
}
