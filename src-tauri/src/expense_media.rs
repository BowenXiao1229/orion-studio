use std::collections::HashSet;
use std::fs;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::path::{Component, Path, PathBuf};
use std::time::Duration;

use anyhow::{anyhow, Context, Result};
use base64::Engine as _;
use reqwest::{header, Client, Url};
use serde_json::Value;
use tauri::State;
use uuid::Uuid;

use crate::core_commands::expenses::{
    expense_update_delivery_note_inner, expense_update_image_inner, normalize_currency,
};
use crate::core_models::{
    ExpenseDeliveryNoteResult, ExpenseFetchMetaInput, ExpenseImageResult,
    ExpenseProductMetaResult, ExpenseSaveDeliveryNoteInput, ExpenseSaveImageInput,
};
use crate::scholar_avatar::detect_image_extension;
use crate::state::AppState;

const BROWSER_UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";
const MIN_IMAGE_BYTES: usize = 200;
const MAX_IMAGE_BYTES: usize = 8 * 1024 * 1024;
const MIN_DELIVERY_PDF_BYTES: usize = 100;
const MAX_DELIVERY_NOTE_BYTES: usize = 20 * 1024 * 1024;
const MAX_HTML_BYTES: usize = 2 * 1024 * 1024;
const HTTP_TIMEOUT_SECS: u64 = 15;
const MAX_CANDIDATE_IMAGES: usize = 12;
const MAX_DOWNLOAD_ATTEMPTS: usize = 6;

pub fn resolve_expense_media_dir(db_path: &Path) -> PathBuf {
    db_path
        .parent()
        .unwrap_or_else(|| Path::new("."))
        .join("media")
        .join("expenses")
}

fn is_blocked_ipv4(ip: Ipv4Addr) -> bool {
    let octets = ip.octets();
    let is_cgnat = octets[0] == 100 && (octets[1] & 0b1100_0000) == 64;
    ip.is_loopback()
        || ip.is_private()
        || ip.is_link_local()
        || ip.is_unspecified()
        || ip.is_broadcast()
        || ip.is_multicast()
        || ip.is_documentation()
        || is_cgnat
}

fn is_blocked_ipv6(ip: Ipv6Addr) -> bool {
    if let Some(v4) = ip.to_ipv4_mapped() {
        return is_blocked_ipv4(v4);
    }
    let seg0 = ip.segments()[0];
    let is_unique_local = (seg0 & 0xfe00) == 0xfc00;
    let is_link_local = (seg0 & 0xffc0) == 0xfe80;
    ip.is_loopback()
        || ip.is_unspecified()
        || ip.is_multicast()
        || is_unique_local
        || is_link_local
}

pub fn validate_public_http_url(url: &Url) -> Result<()> {
    match url.scheme() {
        "http" | "https" => {}
        other => {
            return Err(anyhow!(
                "Only http:// and https:// URLs are supported (got {other}://)"
            ))
        }
    }
    let Some(raw_host) = url.host_str() else {
        return Err(anyhow!("URL must include a valid host"));
    };
    let host_trimmed = raw_host
        .trim()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .trim_end_matches('.')
        .to_ascii_lowercase();
    if host_trimmed.is_empty() {
        return Err(anyhow!("URL must include a valid host"));
    }
    if host_trimmed == "localhost"
        || host_trimmed == "ip6-localhost"
        || host_trimmed == "ip6-loopback"
        || host_trimmed.ends_with(".localhost")
        || host_trimmed.ends_with(".local")
        || host_trimmed.ends_with(".internal")
    {
        return Err(anyhow!(
            "Local and internal hostnames are blocked for remote product fetching"
        ));
    }
    if let Ok(ip) = host_trimmed.parse::<IpAddr>() {
        let blocked = match ip {
            IpAddr::V4(v4) => is_blocked_ipv4(v4),
            IpAddr::V6(v6) => is_blocked_ipv6(v6),
        };
        if blocked {
            return Err(anyhow!(
                "Loopback, link-local, and private IP addresses are blocked for remote product fetching"
            ));
        }
    }
    Ok(())
}

fn build_http_client() -> Result<Client> {
    let redirect_policy = reqwest::redirect::Policy::custom(|attempt| {
        if attempt.previous().len() >= 10 {
            return attempt.error("Too many HTTP redirects (max 10)");
        }
        if let Err(err) = validate_public_http_url(attempt.url()) {
            return attempt.error(format!("Blocked unsafe redirect target: {err}"));
        }
        attempt.follow()
    });
    Client::builder()
        .user_agent(BROWSER_UA)
        .timeout(Duration::from_secs(HTTP_TIMEOUT_SECS))
        .redirect(redirect_policy)
        .build()
        .context("Failed to initialize HTTP client for expense media")
}

pub fn parse_http_url(raw: &str) -> Result<Url> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(anyhow!("URL cannot be empty"));
    }
    let url = Url::parse(trimmed).map_err(|_| anyhow!("Invalid URL format"))?;
    validate_public_http_url(&url)?;
    Ok(url)
}

pub fn validate_image_bytes(bytes: &[u8]) -> Result<&'static str> {
    if bytes.len() < MIN_IMAGE_BYTES {
        return Err(anyhow!(
            "Image data is too small ({} bytes; minimum {MIN_IMAGE_BYTES} bytes)",
            bytes.len()
        ));
    }
    if bytes.len() > MAX_IMAGE_BYTES {
        return Err(anyhow!(
            "Image exceeds maximum allowed size of {} MB",
            MAX_IMAGE_BYTES / (1024 * 1024)
        ));
    }
    detect_image_extension(bytes)
        .ok_or_else(|| anyhow!("Unsupported image format (expected JPG, PNG, WebP, or GIF)"))
}

pub fn save_image_bytes_to_media_dir(media_dir: &Path, bytes: &[u8]) -> Result<PathBuf> {
    let ext = validate_image_bytes(bytes)?;
    fs::create_dir_all(media_dir).with_context(|| {
        format!(
            "Failed to create expense media directory: {}",
            media_dir.display()
        )
    })?;
    let file_name = format!("exp_{}.{ext}", Uuid::new_v4().simple());
    let dest = media_dir.join(file_name);
    fs::write(&dest, bytes)
        .with_context(|| format!("Failed to write cached image: {}", dest.display()))?;
    Ok(dest)
}

pub fn decode_base64_data_uri(data_uri: &str) -> Result<Vec<u8>> {
    let trimmed = data_uri.trim();
    let lower = trimmed.to_ascii_lowercase();
    if !lower.starts_with("data:image/") {
        return Err(anyhow!("Data URI must be a data:image/* payload"));
    }
    let comma_idx = trimmed
        .find(',')
        .ok_or_else(|| anyhow!("Malformed data URI: missing comma separator"))?;
    let header_part = &lower[..comma_idx];
    if !header_part.contains(";base64") {
        return Err(anyhow!("Only base64-encoded image data URIs are supported"));
    }
    let b64_payload: String = trimmed[comma_idx + 1..]
        .chars()
        .filter(|c| !c.is_whitespace())
        .collect();
    if b64_payload.is_empty() {
        return Err(anyhow!("Empty base64 image payload"));
    }
    base64::engine::general_purpose::STANDARD
        .decode(b64_payload.as_bytes())
        .map_err(|e| anyhow!("Invalid base64 image data: {e}"))
}

pub fn validate_delivery_note_bytes(bytes: &[u8]) -> Result<(&'static str, &'static str)> {
    if bytes.len() > MAX_DELIVERY_NOTE_BYTES {
        return Err(anyhow!(
            "Delivery note exceeds maximum allowed size of {} MB",
            MAX_DELIVERY_NOTE_BYTES / (1024 * 1024)
        ));
    }
    if bytes.starts_with(b"%PDF-") {
        if bytes.len() < MIN_DELIVERY_PDF_BYTES {
            return Err(anyhow!(
                "PDF delivery note is too small ({} bytes; minimum {MIN_DELIVERY_PDF_BYTES} bytes)",
                bytes.len()
            ));
        }
        return Ok(("pdf", "pdf"));
    }
    if let Some(ext) = detect_image_extension(bytes) {
        if bytes.len() < MIN_IMAGE_BYTES {
            return Err(anyhow!(
                "Delivery note image is too small ({} bytes; minimum {MIN_IMAGE_BYTES} bytes)",
                bytes.len()
            ));
        }
        return Ok((ext, "image"));
    }
    Err(anyhow!(
        "Unsupported delivery note format (expected JPG, PNG, WebP, GIF, or PDF)"
    ))
}

pub fn save_delivery_note_bytes_to_media_dir(
    media_dir: &Path,
    bytes: &[u8],
) -> Result<(PathBuf, &'static str)> {
    let (ext, file_type) = validate_delivery_note_bytes(bytes)?;
    fs::create_dir_all(media_dir).with_context(|| {
        format!(
            "Failed to create expense media directory: {}",
            media_dir.display()
        )
    })?;
    let file_name = format!("dn_{}.{ext}", Uuid::new_v4().simple());
    let dest = media_dir.join(file_name);
    fs::write(&dest, bytes)
        .with_context(|| format!("Failed to write cached delivery note: {}", dest.display()))?;
    Ok((dest, file_type))
}

pub fn decode_delivery_note_data_uri(data_uri: &str) -> Result<Vec<u8>> {
    let trimmed = data_uri.trim();
    let lower = trimmed.to_ascii_lowercase();
    let is_image = lower.starts_with("data:image/");
    let is_pdf = lower.starts_with("data:application/pdf;");
    if !is_image && !is_pdf {
        return Err(anyhow!(
            "Data URI must be a data:image/* or data:application/pdf;base64 payload"
        ));
    }
    let comma_idx = trimmed
        .find(',')
        .ok_or_else(|| anyhow!("Malformed data URI: missing comma separator"))?;
    let header_part = &lower[..comma_idx];
    if !header_part.contains(";base64") {
        return Err(anyhow!(
            "Only base64-encoded delivery note data URIs are supported"
        ));
    }
    let b64_payload: String = trimmed[comma_idx + 1..]
        .chars()
        .filter(|c| !c.is_whitespace())
        .collect();
    if b64_payload.is_empty() {
        return Err(anyhow!("Empty base64 delivery note payload"));
    }
    let max_b64_len = (MAX_DELIVERY_NOTE_BYTES / 3 + 2) * 4;
    if b64_payload.len() > max_b64_len {
        return Err(anyhow!(
            "Delivery note exceeds maximum allowed size of {} MB",
            MAX_DELIVERY_NOTE_BYTES / (1024 * 1024)
        ));
    }
    base64::engine::general_purpose::STANDARD
        .decode(b64_payload.as_bytes())
        .map_err(|e| anyhow!("Invalid base64 delivery note data: {e}"))
}

async fn read_response_capped(mut resp: reqwest::Response, max_bytes: usize) -> Result<Vec<u8>> {
    // Stream up to `max_bytes` without hard-failing when Content-Length exceeds `max_bytes`
    // so large vendor HTML pages (>2MB) still parse their head/product metadata cleanly.
    let mut buf = Vec::new();
    while let Some(chunk) = resp.chunk().await.context("Failed reading response body")? {
        if buf.len() + chunk.len() >= max_bytes {
            let remaining = max_bytes.saturating_sub(buf.len());
            buf.extend_from_slice(&chunk[..remaining]);
            break;
        }
        buf.extend_from_slice(&chunk);
    }
    Ok(buf)
}

async fn read_image_response_exact(mut resp: reqwest::Response) -> Result<Vec<u8>> {
    if let Some(len) = resp.content_length() {
        if len as usize > MAX_IMAGE_BYTES {
            return Err(anyhow!(
                "Remote image exceeds maximum allowed size of {} MB",
                MAX_IMAGE_BYTES / (1024 * 1024)
            ));
        }
    }
    let mut buf = Vec::new();
    while let Some(chunk) = resp.chunk().await.context("Failed downloading image")? {
        if buf.len() + chunk.len() > MAX_IMAGE_BYTES {
            return Err(anyhow!(
                "Remote image exceeds maximum allowed size of {} MB",
                MAX_IMAGE_BYTES / (1024 * 1024)
            ));
        }
        buf.extend_from_slice(&chunk);
    }
    Ok(buf)
}

async fn download_and_save_image(
    client: &Client,
    image_url: &str,
    referer: Option<&str>,
    media_dir: &Path,
) -> Result<PathBuf> {
    let parsed = parse_http_url(image_url)?;
    let mut req = client.get(parsed).header(
        header::ACCEPT,
        "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
    );
    if let Some(ref_url) = referer.map(str::trim).filter(|s| !s.is_empty()) {
        req = req.header(header::REFERER, ref_url);
    }
    let resp = req
        .send()
        .await
        .context("Failed to connect to remote image URL")?;
    if !resp.status().is_success() {
        return Err(anyhow!("Remote image returned HTTP {}", resp.status()));
    }
    let bytes = read_image_response_exact(resp).await?;
    save_image_bytes_to_media_dir(media_dir, &bytes)
}

// ============================================================
// HTML Product Metadata Parser (Pure, Zero-Regex, UTF-8 Safe)
// ============================================================

#[derive(Debug, Clone, Default, PartialEq)]
pub struct ParsedProductMeta {
    pub candidate_images: Vec<String>,
    pub suggested_name: String,
    pub suggested_vendor: String,
    pub suggested_catalog_no: String,
    pub suggested_spec: String,
    pub suggested_price: Option<f64>,
    pub suggested_currency: String,
}

fn unescape_html(raw: &str) -> String {
    let mut out = raw
        .replace("&quot;", "\"")
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&#39;", "'")
        .replace("&#x27;", "'")
        .replace("&apos;", "'")
        .replace("&nbsp;", " ")
        .replace("&mu;", "μ")
        .replace("&#956;", "μ")
        .replace("&#181;", "µ")
        .replace("\\u0026", "&")
        .replace("\\/", "/");
    // Collapse consecutive whitespace
    let collapsed: String = out.split_whitespace().collect::<Vec<_>>().join(" ");
    out.clear();
    out.push_str(collapsed.trim());
    out
}

fn resolve_candidate_url(base: &Url, raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("data:")
        || lower.starts_with("javascript:")
        || lower.starts_with("mailto:")
        || lower.starts_with("blob:")
    {
        return None;
    }
    let resolved = if trimmed.starts_with("//") {
        Url::parse(&format!("{}:{trimmed}", base.scheme())).ok()?
    } else if lower.starts_with("http://") || lower.starts_with("https://") {
        Url::parse(trimmed).ok()?
    } else {
        base.join(trimmed).ok()?
    };
    if validate_public_http_url(&resolved).is_ok() {
        Some(resolved.to_string())
    } else {
        None
    }
}

fn is_low_signal_image_url(url: &str) -> bool {
    let lc = url.to_ascii_lowercase();
    if !lc.starts_with("http://") && !lc.starts_with("https://") {
        return true;
    }
    let path_part = lc.split('?').next().unwrap_or(&lc);
    if path_part.ends_with(".svg") || path_part.ends_with(".ico") {
        return true;
    }
    for bad in [
        "favicon",
        "/logo",
        "_logo",
        "-logo",
        "logo.",
        "sprite",
        "icon-",
        "icon_",
        "/icons/",
        "pixel",
        "tracking",
        "analytics",
        "spacer",
        "blank.gif",
        "1x1",
        "placeholder",
        "loading",
        "spinner",
        "arrow",
        "badge",
        "flag",
        "social-",
        "wechat",
        "qrcode",
    ] {
        if lc.contains(bad) {
            return true;
        }
    }
    false
}

fn extract_tag_attr(tag: &str, attr_name: &str) -> Option<String> {
    // `.to_ascii_lowercase()` preserves exact byte lengths and UTF-8 boundaries.
    let lower = tag.to_ascii_lowercase();
    let needle = format!("{attr_name}=");
    let mut start = 0usize;
    while let Some(rel) = lower[start..].find(&needle) {
        let pos = start + rel;
        let prev_ok = pos == 0
            || matches!(
                lower.as_bytes()[pos - 1],
                b' ' | b'\t' | b'\n' | b'\r' | b'<' | b'/'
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
                    return Some(unescape_html(&rest[..end]));
                }
            } else {
                let end = after
                    .find(|c: char| c.is_whitespace() || c == '>' || c == '/')
                    .unwrap_or(after.len());
                return Some(unescape_html(&after[..end]));
            }
        }
        break;
    }
    None
}

fn find_tag_end(html: &str, open_pos: usize) -> Option<usize> {
    let bytes = html.as_bytes();
    let mut quote: Option<u8> = None;
    let mut i = open_pos;
    while i < bytes.len() {
        let b = bytes[i];
        match quote {
            Some(q) if b == q => quote = None,
            Some(_) => {}
            None if b == b'"' || b == b'\'' => quote = Some(b),
            None if b == b'>' => return Some(i),
            None => {}
        }
        i += 1;
    }
    None
}

fn parse_price_number(raw: &str) -> Option<f64> {
    let mut cleaned = String::new();
    let mut seen_digit = false;
    let mut seen_dot = false;
    for ch in raw.chars() {
        if ch.is_ascii_digit() {
            cleaned.push(ch);
            seen_digit = true;
        } else if ch == '.' && seen_digit && !seen_dot {
            cleaned.push('.');
            seen_dot = true;
        } else if ch == ',' && seen_digit {
            continue;
        } else if seen_digit {
            break;
        }
    }
    if !seen_digit {
        return None;
    }
    let val = cleaned.parse::<f64>().ok()?;
    if val.is_finite() && val >= 0.0 {
        Some((val * 100.0).round() / 100.0)
    } else {
        None
    }
}

fn infer_currency_from_text(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let upper = trimmed.to_ascii_uppercase();
    for (needle, code) in [
        ("CNY", "CNY"),
        ("RMB", "CNY"),
        ("USD", "USD"),
        ("EUR", "EUR"),
        ("GBP", "GBP"),
        ("JPY", "JPY"),
    ] {
        if upper.contains(needle) {
            return Some(code.to_string());
        }
    }
    if trimmed.contains('¥') || trimmed.contains('￥') {
        return Some("CNY".to_string());
    }
    if trimmed.contains('$') {
        return Some("USD".to_string());
    }
    if trimmed.contains('€') {
        return Some("EUR".to_string());
    }
    if trimmed.contains('£') {
        return Some("GBP".to_string());
    }
    None
}

fn push_unique_image(
    list: &mut Vec<String>,
    seen: &mut HashSet<String>,
    base: &Url,
    raw: &str,
    allow_low_signal: bool,
) {
    if list.len() >= MAX_CANDIDATE_IMAGES {
        return;
    }
    let Some(url) = resolve_candidate_url(base, raw) else {
        return;
    };
    if !allow_low_signal && is_low_signal_image_url(&url) {
        return;
    }
    if seen.insert(url.clone()) {
        list.push(url);
    }
}

fn is_product_jsonld_type(val: &Value) -> bool {
    match val {
        Value::String(s) => {
            let lc = s.to_ascii_lowercase();
            lc == "product" || lc.ends_with("/product") || lc == "individualproduct"
        }
        Value::Array(arr) => arr.iter().any(is_product_jsonld_type),
        _ => false,
    }
}

fn collect_jsonld_images(
    val: &Value,
    base: &Url,
    out: &mut Vec<String>,
    seen: &mut HashSet<String>,
) {
    match val {
        Value::String(s) => push_unique_image(out, seen, base, s, false),
        Value::Array(arr) => {
            for item in arr {
                collect_jsonld_images(item, base, out, seen);
            }
        }
        Value::Object(map) => {
            for key in ["url", "contentUrl", "content_url", "@id"] {
                if let Some(Value::String(s)) = map.get(key) {
                    push_unique_image(out, seen, base, s, false);
                }
            }
        }
        _ => {}
    }
}

fn extract_jsonld_offer(val: &Value, meta: &mut ParsedProductMeta) {
    match val {
        Value::Array(arr) => {
            for item in arr {
                extract_jsonld_offer(item, meta);
            }
        }
        Value::Object(map) => {
            if meta.suggested_price.is_none() {
                for key in ["price", "lowPrice"] {
                    if let Some(pv) = map.get(key) {
                        let parsed = match pv {
                            Value::Number(n) => n.as_f64().filter(|v| v.is_finite() && *v >= 0.0),
                            Value::String(s) => parse_price_number(s),
                            _ => None,
                        };
                        if let Some(p) = parsed {
                            meta.suggested_price = Some((p * 100.0).round() / 100.0);
                            break;
                        }
                    }
                }
            }
            if meta.suggested_currency.is_empty() {
                if let Some(Value::String(curr)) = map.get("priceCurrency") {
                    let trimmed = curr.trim();
                    if !trimmed.is_empty() {
                        meta.suggested_currency = normalize_currency(Some(trimmed)).to_string();
                    }
                }
            }
            if meta.suggested_catalog_no.is_empty() {
                if let Some(Value::String(sku)) = map.get("sku") {
                    let clean = unescape_html(sku);
                    if !clean.is_empty() {
                        meta.suggested_catalog_no = clean;
                    }
                }
            }
        }
        _ => {}
    }
}

fn walk_jsonld_value(
    val: &Value,
    base: &Url,
    meta: &mut ParsedProductMeta,
    seen_images: &mut HashSet<String>,
) {
    match val {
        Value::Array(arr) => {
            for item in arr {
                walk_jsonld_value(item, base, meta, seen_images);
            }
        }
        Value::Object(map) => {
            if let Some(t) = map.get("@type") {
                if is_product_jsonld_type(t) {
                    if meta.suggested_name.is_empty() {
                        if let Some(Value::String(name)) = map.get("name") {
                            let clean = unescape_html(name);
                            if !clean.is_empty() {
                                meta.suggested_name = clean;
                            }
                        }
                    }
                    if meta.suggested_catalog_no.is_empty() {
                        for key in ["sku", "mpn", "productID", "productId", "model"] {
                            if let Some(Value::String(s)) = map.get(key) {
                                let clean = unescape_html(s);
                                if !clean.is_empty() {
                                    meta.suggested_catalog_no = clean;
                                    break;
                                }
                            }
                        }
                    }
                    if meta.suggested_vendor.is_empty() {
                        for key in ["brand", "manufacturer"] {
                            match map.get(key) {
                                Some(Value::String(s)) => {
                                    let clean = unescape_html(s);
                                    if !clean.is_empty() {
                                        meta.suggested_vendor = clean;
                                        break;
                                    }
                                }
                                Some(Value::Object(bmap)) => {
                                    if let Some(Value::String(s)) = bmap.get("name") {
                                        let clean = unescape_html(s);
                                        if !clean.is_empty() {
                                            meta.suggested_vendor = clean;
                                            break;
                                        }
                                    }
                                }
                                _ => {}
                            }
                        }
                    }
                    if meta.suggested_spec.is_empty() {
                        for key in ["size", "weight"] {
                            if let Some(Value::String(s)) = map.get(key) {
                                let clean = unescape_html(s);
                                if !clean.is_empty() {
                                    meta.suggested_spec = clean;
                                    break;
                                }
                            }
                        }
                    }
                    if let Some(img) = map.get("image") {
                        collect_jsonld_images(img, base, &mut meta.candidate_images, seen_images);
                    }
                    if let Some(offers) = map.get("offers") {
                        extract_jsonld_offer(offers, meta);
                    }
                }
            }
            if let Some(graph) = map.get("@graph") {
                walk_jsonld_value(graph, base, meta, seen_images);
            }
            if let Some(main_entity) = map.get("mainEntity") {
                walk_jsonld_value(main_entity, base, meta, seen_images);
            }
        }
        _ => {}
    }
}

fn parse_jsonld_blocks(
    html: &str,
    lower: &str,
    base: &Url,
    meta: &mut ParsedProductMeta,
    seen_images: &mut HashSet<String>,
) {
    let mut cursor = 0usize;
    while let Some(rel) = lower[cursor..].find("<script") {
        let open_pos = cursor + rel;
        let Some(tag_end) = find_tag_end(html, open_pos) else {
            break;
        };
        let open_tag = &html[open_pos..=tag_end];
        let body_start = tag_end + 1;
        let Some(close_rel) = lower[body_start..].find("</script") else {
            break;
        };
        let body_end = body_start + close_rel;
        cursor = body_end + "</script".len();

        let is_ld_json = extract_tag_attr(open_tag, "type")
            .map(|t| t.to_ascii_lowercase().contains("ld+json"))
            .unwrap_or(false);
        if !is_ld_json {
            continue;
        }

        let raw_body = html[body_start..body_end].trim();
        let cleaned_body = raw_body
            .trim_start_matches("<!--")
            .trim_end_matches("-->")
            .trim();
        if let Ok(val) = serde_json::from_str::<Value>(cleaned_body) {
            walk_jsonld_value(&val, base, meta, seen_images);
        }
    }
}

fn parse_meta_and_link_tags(
    html: &str,
    lower: &str,
    base: &Url,
    meta: &mut ParsedProductMeta,
    seen_images: &mut HashSet<String>,
) {
    // 1. <meta ...>
    let mut cursor = 0usize;
    while let Some(rel) = lower[cursor..].find("<meta") {
        let open_pos = cursor + rel;
        let next_b = lower.as_bytes().get(open_pos + 5).copied().unwrap_or(b' ');
        if !matches!(next_b, b' ' | b'\t' | b'\n' | b'\r' | b'/' | b'>') {
            cursor = open_pos + 5;
            continue;
        }
        let Some(tag_end) = find_tag_end(html, open_pos) else {
            break;
        };
        let tag = &html[open_pos..=tag_end];
        cursor = tag_end + 1;

        let Some(content) = extract_tag_attr(tag, "content").filter(|s| !s.is_empty()) else {
            continue;
        };

        let key = extract_tag_attr(tag, "property")
            .or_else(|| extract_tag_attr(tag, "name"))
            .or_else(|| extract_tag_attr(tag, "itemprop"))
            .unwrap_or_default()
            .to_ascii_lowercase();

        match key.as_str() {
            "og:image"
            | "og:image:secure_url"
            | "og:image:url"
            | "twitter:image"
            | "twitter:image:src"
            | "image" => {
                push_unique_image(&mut meta.candidate_images, seen_images, base, &content, false);
            }
            "og:title" | "twitter:title" => {
                if meta.suggested_name.is_empty() {
                    meta.suggested_name = content;
                }
            }
            "og:site_name" | "product:brand" | "brand" => {
                if meta.suggested_vendor.is_empty() {
                    meta.suggested_vendor = content;
                }
            }
            "product:price:amount" | "og:price:amount" | "price" => {
                if meta.suggested_price.is_none() {
                    meta.suggested_price = parse_price_number(&content);
                }
                if meta.suggested_currency.is_empty() {
                    if let Some(c) = infer_currency_from_text(&content) {
                        meta.suggested_currency = c;
                    }
                }
            }
            "product:price:currency" | "og:price:currency" | "pricecurrency" => {
                if meta.suggested_currency.is_empty() {
                    meta.suggested_currency = normalize_currency(Some(&content)).to_string();
                }
            }
            "product:retailer_item_id" | "sku" | "catalog_number" | "catalog-number" => {
                if meta.suggested_catalog_no.is_empty() {
                    meta.suggested_catalog_no = content;
                }
            }
            _ => {}
        }
    }

    // 2. <link rel="image_src" href="...">
    cursor = 0;
    while let Some(rel) = lower[cursor..].find("<link") {
        let open_pos = cursor + rel;
        let next_b = lower.as_bytes().get(open_pos + 5).copied().unwrap_or(b' ');
        if !matches!(next_b, b' ' | b'\t' | b'\n' | b'\r' | b'/' | b'>') {
            cursor = open_pos + 5;
            continue;
        }
        let Some(tag_end) = find_tag_end(html, open_pos) else {
            break;
        };
        let tag = &html[open_pos..=tag_end];
        cursor = tag_end + 1;

        let rel_val = extract_tag_attr(tag, "rel")
            .unwrap_or_default()
            .to_ascii_lowercase();
        if rel_val.contains("image_src") {
            if let Some(href) = extract_tag_attr(tag, "href") {
                push_unique_image(&mut meta.candidate_images, seen_images, base, &href, false);
            }
        }
    }

    // 3. <title>...</title> fallback
    if meta.suggested_name.is_empty() {
        if let Some(open_pos) = lower.find("<title") {
            if let Some(tag_end) = find_tag_end(html, open_pos) {
                let start = tag_end + 1;
                if let Some(close_rel) = lower[start..].find("</title") {
                    let raw_title = unescape_html(&html[start..start + close_rel]);
                    if !raw_title.is_empty() {
                        meta.suggested_name = raw_title;
                    }
                }
            }
        }
    }
}

fn parse_img_tags(
    html: &str,
    lower: &str,
    base: &Url,
    meta: &mut ParsedProductMeta,
    seen_images: &mut HashSet<String>,
) {
    let mut scored: Vec<(i32, usize, String)> = Vec::new();
    let mut cursor = 0usize;
    let mut count = 0usize;

    while let Some(rel) = lower[cursor..].find("<img") {
        if count >= 250 {
            break;
        }
        let open_pos = cursor + rel;
        let next_b = lower.as_bytes().get(open_pos + 4).copied().unwrap_or(b' ');
        if !matches!(next_b, b' ' | b'\t' | b'\n' | b'\r' | b'/' | b'>') {
            cursor = open_pos + 4;
            continue;
        }
        let Some(tag_end) = find_tag_end(html, open_pos) else {
            break;
        };
        let tag = &html[open_pos..=tag_end];
        cursor = tag_end + 1;
        count += 1;

        // Skip explicitly tiny icons/pixels
        let is_tiny = ["width", "height"].iter().any(|attr| {
            extract_tag_attr(tag, attr)
                .and_then(|v| v.trim_end_matches("px").trim().parse::<u32>().ok())
                .map(|n| n > 0 && n <= 48)
                .unwrap_or(false)
        });
        if is_tiny {
            continue;
        }

        let mut raw_url = None;
        for attr in [
            "data-zoom-image",
            "data-large-image",
            "data-original",
            "data-src",
            "data-lazy-src",
            "src",
        ] {
            if let Some(val) = extract_tag_attr(tag, attr).filter(|s| !s.is_empty()) {
                raw_url = Some(val);
                break;
            }
        }
        if raw_url.is_none() {
            if let Some(srcset) = extract_tag_attr(tag, "srcset")
                .or_else(|| extract_tag_attr(tag, "data-srcset"))
            {
                if let Some(first) = srcset.split(',').next() {
                    if let Some(u) = first.split_whitespace().next() {
                        raw_url = Some(u.to_string());
                    }
                }
            }
        }
        let Some(raw) = raw_url else {
            continue;
        };
        let Some(resolved) = resolve_candidate_url(base, &raw) else {
            continue;
        };
        if is_low_signal_image_url(&resolved) {
            continue;
        }

        let tag_lc = tag.to_ascii_lowercase();
        let url_lc = resolved.to_ascii_lowercase();
        let mut score = 0i32;
        for hint in [
            "product", "gallery", "main", "zoom", "hero", "detail", "media", "goods", "item",
            "reagent", "vial", "bottle", "sku", "catalog",
        ] {
            if tag_lc.contains(hint) || url_lc.contains(hint) {
                score += 10;
            }
        }
        if extract_tag_attr(tag, "alt")
            .map(|a| a.len() >= 6)
            .unwrap_or(false)
        {
            score += 4;
        }
        if url_lc.ends_with(".jpg")
            || url_lc.ends_with(".jpeg")
            || url_lc.ends_with(".png")
            || url_lc.ends_with(".webp")
        {
            score += 3;
        }

        scored.push((score, count, resolved));
    }

    scored.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
    for (_, _, url) in scored {
        if meta.candidate_images.len() >= MAX_CANDIDATE_IMAGES {
            break;
        }
        if seen_images.insert(url.clone()) {
            meta.candidate_images.push(url);
        }
    }
}

fn strip_html_tags(html: &str) -> String {
    let mut out = String::with_capacity(html.len().min(65536));
    let mut in_tag = false;
    for ch in html.chars() {
        match ch {
            '<' => {
                in_tag = true;
                out.push(' ');
            }
            '>' => {
                in_tag = false;
                out.push(' ');
            }
            _ if !in_tag => out.push(ch),
            _ => {}
        }
    }
    unescape_html(&out)
}

fn is_valid_catalog_token(token: &str) -> bool {
    let len = token.len();
    if !(3..=25).contains(&len) {
        return false;
    }
    let bytes = token.as_bytes();
    if !bytes[0].is_ascii_alphanumeric() {
        return false;
    }
    if !bytes
        .iter()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
    {
        return false;
    }
    // Must contain at least one digit so generic English words are rejected
    bytes.iter().any(|b| b.is_ascii_digit())
}

fn extract_catalog_after_label(text: &str) -> Option<String> {
    const LABELS: &[&str] = &[
        "catalog number",
        "catalog no.",
        "catalog no",
        "catalog #",
        "catalog:",
        "cat. no.",
        "cat. no",
        "cat no.",
        "cat no",
        "cat.#",
        "cat#",
        "cat:",
        "sku:",
        "sku #",
        "货号",
        "产品编号",
        "目录号",
    ];
    let lower = text.to_ascii_lowercase();
    for label in LABELS {
        let mut start = 0usize;
        while let Some(rel) = lower[start..].find(label) {
            let pos = start + rel;
            let after_pos = pos + label.len();
            start = after_pos;

            let boundary_ok = pos == 0
                || !lower.as_bytes()[pos - 1].is_ascii_alphanumeric()
                || !label.is_ascii();
            if !boundary_ok {
                continue;
            }

            let rest = text[after_pos..].trim_start_matches(|c: char| {
                c.is_whitespace() || matches!(c, ':' | '：' | '#' | '.' | '－' | '-' | '·')
            });
            let token_end = rest
                .find(|c: char| {
                    !(c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
                })
                .unwrap_or(rest.len());
            let token = rest[..token_end].trim_end_matches(['.', '-', '_']);
            if is_valid_catalog_token(token) {
                return Some(token.to_string());
            }
        }
    }
    None
}

pub fn extract_catalog_from_url(url: &Url) -> Option<String> {
    let segments: Vec<&str> = url
        .path_segments()
        .map(|s| s.filter(|seg| !seg.is_empty()).collect())
        .unwrap_or_default();

    for (idx, raw_seg) in segments.iter().enumerate() {
        let seg = raw_seg
            .trim_end_matches(".html")
            .trim_end_matches(".htm")
            .trim_end_matches(".php")
            .trim_end_matches(".aspx");

        // Pattern 1: Alpha-hyphen-digits SKU (e.g. HY-12345, CS-0012, ab-1234)
        if let Some((prefix, suffix)) = seg.split_once('-') {
            if (1..=5).contains(&prefix.len())
                && prefix.bytes().all(|b| b.is_ascii_alphabetic())
                && suffix.len() >= 3
                && suffix.bytes().filter(|b| b.is_ascii_digit()).count() >= 3
                && is_valid_catalog_token(seg)
            {
                return Some(seg.to_string());
            }
        }

        // Pattern 2: Short alpha prefix + 4-8 digits (e.g. ab123456, M12345)
        let alpha_len = seg.bytes().take_while(|b| b.is_ascii_alphabetic()).count();
        let rest = &seg[alpha_len..];
        if (1..=3).contains(&alpha_len)
            && (4..=8).contains(&rest.len())
            && rest.bytes().all(|b| b.is_ascii_digit())
        {
            return Some(seg.to_string());
        }

        // Pattern 3: Segment directly following product/item/catalog/sku/p
        if idx > 0 {
            let prev = segments[idx - 1].to_ascii_lowercase();
            if matches!(prev.as_str(), "product" | "products" | "item" | "catalog" | "sku" | "p")
                && is_valid_catalog_token(seg)
            {
                return Some(seg.to_string());
            }
        }
    }
    None
}

fn extract_spec_from_text(text: &str) -> Option<String> {
    const UNITS: &[&str] = &[
        "μL", "uL", "µL", "mL", "ml", "μg", "ug", "µg", "mg", "kg", "g", "L", "rxns", "tests",
        "wells", "well", "T", "Tests",
    ];
    let tokens: Vec<&str> = text.split_whitespace().collect();
    for i in 0..tokens.len() {
        let tok = tokens[i].trim_matches(|c: char| matches!(c, ',' | ';' | '(' | ')' | '[' | ']'));
        // Case A: number and unit in one token like "100uL", "500mL", "50mg"
        let num_end = tok
            .bytes()
            .take_while(|b| b.is_ascii_digit() || *b == b'.')
            .count();
        if num_end > 0 && num_end < tok.len() {
            let num_part = &tok[..num_end];
            let unit_part = &tok[num_end..];
            if num_part.parse::<f64>().is_ok() && UNITS.contains(&unit_part) {
                return Some(format!("{num_part} {unit_part}"));
            }
        }
        // Case B: number followed by unit token like "100 μL" or "500 mL"
        if num_end == tok.len() && num_end > 0 && i + 1 < tokens.len() {
            let next_tok =
                tokens[i + 1].trim_matches(|c: char| matches!(c, ',' | ';' | '(' | ')' | '.'));
            if tok.parse::<f64>().is_ok() && UNITS.contains(&next_tok) {
                return Some(format!("{tok} {next_tok}"));
            }
        }
    }
    None
}

pub fn infer_vendor_from_url(url: &Url) -> String {
    let Some(host) = url.host_str() else {
        return String::new();
    };
    let lower = host.to_ascii_lowercase();
    let trimmed = lower
        .trim_start_matches("www.")
        .trim_start_matches("shop.")
        .trim_start_matches("store.")
        .trim_start_matches("cn.")
        .trim_start_matches("us.");
    let label = trimmed.split('.').next().unwrap_or("").trim();
    if label.is_empty() {
        return String::new();
    }
    let mut chars = label.chars();
    match chars.next() {
        Some(first) => format!("{}{}", first.to_ascii_uppercase(), chars.as_str()),
        None => String::new(),
    }
}

pub fn parse_product_html(base_url: &str, html: &str) -> ParsedProductMeta {
    let mut meta = ParsedProductMeta::default();
    let Ok(base) = parse_http_url(base_url) else {
        return meta;
    };

    let lower = html.to_ascii_lowercase();
    let mut seen_images: HashSet<String> = HashSet::new();

    // 1. Structured JSON-LD Product schema
    parse_jsonld_blocks(html, &lower, &base, &mut meta, &mut seen_images);

    // 2. OpenGraph / Twitter / product meta tags, <link rel="image_src">, <title>
    parse_meta_and_link_tags(html, &lower, &base, &mut meta, &mut seen_images);

    // 3. High-signal product <img> elements
    parse_img_tags(html, &lower, &base, &mut meta, &mut seen_images);

    // 4. Heuristic fallbacks for catalog_no, spec, vendor
    let plain_text = strip_html_tags(html);
    if meta.suggested_catalog_no.is_empty() {
        if let Some(cat) = extract_catalog_after_label(&plain_text)
            .or_else(|| extract_catalog_from_url(&base))
        {
            meta.suggested_catalog_no = cat;
        }
    }
    if meta.suggested_spec.is_empty() {
        if let Some(spec) = extract_spec_from_text(&meta.suggested_name)
            .or_else(|| extract_spec_from_text(&plain_text))
        {
            meta.suggested_spec = spec;
        }
    }
    if meta.suggested_name.contains('\u{FFFD}') {
        meta.suggested_name.clear();
    }
    if meta.suggested_vendor.contains('\u{FFFD}') {
        meta.suggested_vendor.clear();
    }
    if meta.suggested_catalog_no.contains('\u{FFFD}') {
        meta.suggested_catalog_no.clear();
    }
    if meta.suggested_spec.contains('\u{FFFD}') {
        meta.suggested_spec.clear();
    }
    if meta.suggested_vendor.is_empty() {
        meta.suggested_vendor = infer_vendor_from_url(&base);
    }

    meta
}

// ============================================================
// Persistence Helpers for Local File / Base64 / URL Saving
// ============================================================

pub fn save_local_or_data_uri_image_inner(
    conn: &rusqlite::Connection,
    media_dir: &Path,
    expense_id: Option<&str>,
    image_source: &str,
) -> Result<ExpenseImageResult> {
    let trimmed = image_source.trim();
    if trimmed.is_empty() {
        if let Some(eid) = expense_id.map(str::trim).filter(|s| !s.is_empty()) {
            let _ = expense_update_image_inner(conn, eid, "", "", Some(media_dir))?;
        }
        return Ok(ExpenseImageResult {
            image_path: String::new(),
            image_source_url: String::new(),
        });
    }

    let lower = trimmed.to_ascii_lowercase();
    let saved_path = if lower.starts_with("data:") {
        let bytes = decode_base64_data_uri(trimmed)?;
        save_image_bytes_to_media_dir(media_dir, &bytes)?
    } else {
        let src_path = Path::new(trimmed);
        if src_path
            .components()
            .any(|c| matches!(c, Component::ParentDir))
        {
            return Err(anyhow!("Path traversal ('..') is not allowed in image path"));
        }
        if !src_path.is_file() {
            return Err(anyhow!("Image file not found: {trimmed}"));
        }
        let file_meta = fs::metadata(src_path)
            .with_context(|| format!("Failed to read metadata for {trimmed}"))?;
        if file_meta.len() as usize > MAX_IMAGE_BYTES {
            return Err(anyhow!(
                "Image exceeds maximum allowed size of {} MB",
                MAX_IMAGE_BYTES / (1024 * 1024)
            ));
        }
        let bytes = fs::read(src_path)
            .with_context(|| format!("Failed to read image file: {trimmed}"))?;
        validate_image_bytes(&bytes)?;

        // If the file already lives inside `<data_dir>/media/expenses/`, reuse it directly.
        let already_in_media = media_dir.is_dir()
            && fs::canonicalize(media_dir)
                .ok()
                .zip(fs::canonicalize(src_path).ok())
                .map(|(dir_c, file_c)| file_c.starts_with(&dir_c) && file_c != dir_c)
                .unwrap_or(false);

        if already_in_media {
            src_path.to_path_buf()
        } else {
            save_image_bytes_to_media_dir(media_dir, &bytes)?
        }
    };

    let saved_str = saved_path.to_string_lossy().into_owned();
    if let Some(eid) = expense_id.map(str::trim).filter(|s| !s.is_empty()) {
        let _ = expense_update_image_inner(conn, eid, &saved_str, "", Some(media_dir))?;
    }

    Ok(ExpenseImageResult {
        image_path: saved_str,
        image_source_url: String::new(),
    })
}

pub fn save_delivery_note_inner(
    conn: &rusqlite::Connection,
    media_dir: &Path,
    expense_id: Option<&str>,
    source: &str,
) -> Result<ExpenseDeliveryNoteResult> {
    let trimmed = source.trim();
    if trimmed.is_empty() {
        if let Some(eid) = expense_id.map(str::trim).filter(|s| !s.is_empty()) {
            let _ = expense_update_delivery_note_inner(conn, eid, "", Some(media_dir))?;
        }
        return Ok(ExpenseDeliveryNoteResult {
            delivery_note_path: String::new(),
            file_type: String::new(),
        });
    }

    let lower = trimmed.to_ascii_lowercase();
    let (saved_path, file_type) = if lower.starts_with("data:") {
        let bytes = decode_delivery_note_data_uri(trimmed)?;
        let (_ext, ftype) = validate_delivery_note_bytes(&bytes)?;
        if lower.starts_with("data:application/pdf;") && ftype != "pdf" {
            return Err(anyhow!(
                "Data URI declared application/pdf but payload does not have a valid %PDF- header"
            ));
        }
        if lower.starts_with("data:image/") && ftype != "image" {
            return Err(anyhow!(
                "Data URI declared image/* but payload is not a supported image format"
            ));
        }
        save_delivery_note_bytes_to_media_dir(media_dir, &bytes)?
    } else {
        let src_path = Path::new(trimmed);
        if src_path
            .components()
            .any(|c| matches!(c, Component::ParentDir))
        {
            return Err(anyhow!(
                "Path traversal ('..') is not allowed in delivery note path"
            ));
        }
        if !src_path.is_file() {
            return Err(anyhow!("Delivery note file not found: {trimmed}"));
        }
        let file_meta = fs::metadata(src_path)
            .with_context(|| format!("Failed to read metadata for {trimmed}"))?;
        if file_meta.len() > MAX_DELIVERY_NOTE_BYTES as u64 {
            return Err(anyhow!(
                "Delivery note exceeds maximum allowed size of {} MB",
                MAX_DELIVERY_NOTE_BYTES / (1024 * 1024)
            ));
        }
        let bytes = fs::read(src_path)
            .with_context(|| format!("Failed to read delivery note file: {trimmed}"))?;
        let (_ext, ftype) = validate_delivery_note_bytes(&bytes)?;

        // If the file already lives inside canonical `<data_dir>/media/expenses/`, reuse it directly.
        let already_in_media = media_dir.is_dir()
            && fs::canonicalize(media_dir)
                .ok()
                .zip(fs::canonicalize(src_path).ok())
                .map(|(dir_c, file_c)| file_c.starts_with(&dir_c) && file_c != dir_c)
                .unwrap_or(false);

        if already_in_media {
            (src_path.to_path_buf(), ftype)
        } else {
            save_delivery_note_bytes_to_media_dir(media_dir, &bytes)?
        }
    };

    let saved_str = saved_path.to_string_lossy().into_owned();
    if let Some(eid) = expense_id.map(str::trim).filter(|s| !s.is_empty()) {
        let _ = expense_update_delivery_note_inner(conn, eid, &saved_str, Some(media_dir))?;
    }

    Ok(ExpenseDeliveryNoteResult {
        delivery_note_path: saved_str,
        file_type: file_type.to_string(),
    })
}

// ============================================================
// Tauri Commands
// ============================================================

#[tauri::command]
pub async fn expense_fetch_product_meta(
    state: State<'_, AppState>,
    payload: ExpenseFetchMetaInput,
) -> Result<ExpenseProductMetaResult, String> {
    Box::pin(expense_fetch_product_meta_inner(state.inner(), payload)).await
}

async fn expense_fetch_product_meta_inner(
    state: &AppState,
    payload: ExpenseFetchMetaInput,
) -> Result<ExpenseProductMetaResult, String> {
    let parsed_url = match parse_http_url(&payload.url) {
        Ok(u) => u,
        Err(err) => {
            return Ok(ExpenseProductMetaResult {
                ok: false,
                message: err.to_string(),
                ..Default::default()
            });
        }
    };

    let media_dir = resolve_expense_media_dir(&state.db_path);
    let client = match build_http_client() {
        Ok(c) => c,
        Err(err) => {
            return Ok(ExpenseProductMetaResult {
                ok: false,
                message: err.to_string(),
                ..Default::default()
            });
        }
    };

    let url_vendor_hint = infer_vendor_from_url(&parsed_url);
    let url_cat_hint = extract_catalog_from_url(&parsed_url).unwrap_or_default();

    let resp = match client
        .get(parsed_url.clone())
        .header(
            header::ACCEPT,
            "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8",
        )
        .header(header::ACCEPT_LANGUAGE, "zh-CN,zh;q=0.9,en;q=0.8")
        .send()
        .await
    {
        Ok(r) => r,
        Err(err) => {
            return Ok(ExpenseProductMetaResult {
                ok: false,
                suggested_vendor: url_vendor_hint,
                suggested_catalog_no: url_cat_hint,
                message: format!(
                    "Unable to fetch product page ({err}). You can upload or paste a product image manually."
                ),
                ..Default::default()
            });
        }
    };

    let final_url = resp.url().to_string();
    let status = resp.status();
    if !status.is_success() {
        return Ok(ExpenseProductMetaResult {
            ok: false,
            suggested_vendor: url_vendor_hint,
            suggested_catalog_no: url_cat_hint,
            message: format!(
                "Product page returned HTTP {} (the site may block automated requests). You can upload or paste an image manually.",
                status.as_u16()
            ),
            ..Default::default()
        });
    }

    let content_type = resp
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();

    // Direct image URL handling
    if content_type.starts_with("image/") {
        match read_image_response_exact(resp)
            .await
            .and_then(|bytes| save_image_bytes_to_media_dir(&media_dir, &bytes))
        {
            Ok(saved) => {
                let saved_str = saved.to_string_lossy().into_owned();
                if let Some(eid) = payload
                    .expense_id
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    if let Ok(conn) = state.lock_db() {
                        let _ = expense_update_image_inner(
                            &conn,
                            eid,
                            &saved_str,
                            &final_url,
                            Some(&media_dir),
                        );
                    }
                }
                return Ok(ExpenseProductMetaResult {
                    ok: true,
                    local_image_path: Some(saved_str),
                    image_source_url: final_url.clone(),
                    candidate_images: vec![final_url],
                    suggested_name: String::new(),
                    suggested_vendor: url_vendor_hint,
                    suggested_catalog_no: url_cat_hint,
                    suggested_spec: String::new(),
                    suggested_price: None,
                    suggested_currency: String::new(),
                    message: "Saved direct product image successfully.".to_string(),
                });
            }
            Err(err) => {
                return Ok(ExpenseProductMetaResult {
                    ok: false,
                    suggested_vendor: url_vendor_hint,
                    suggested_catalog_no: url_cat_hint,
                    message: format!("Failed to save direct image: {err}"),
                    ..Default::default()
                });
            }
        }
    }

    let body_bytes = match read_response_capped(resp, MAX_HTML_BYTES).await {
        Ok(b) => b,
        Err(err) => {
            return Ok(ExpenseProductMetaResult {
                ok: false,
                suggested_vendor: url_vendor_hint,
                suggested_catalog_no: url_cat_hint,
                message: format!("Failed reading product page: {err}"),
                ..Default::default()
            });
        }
    };

    // Fallback: some servers serve raw image bytes without an `image/*` Content-Type header.
    // Guard with `< MAX_HTML_BYTES` so a truncated >2MB image is never saved corrupted.
    if body_bytes.len() < MAX_HTML_BYTES && detect_image_extension(&body_bytes).is_some() {
        if let Ok(saved) = save_image_bytes_to_media_dir(&media_dir, &body_bytes) {
            let saved_str = saved.to_string_lossy().into_owned();
            if let Some(eid) = payload
                .expense_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                if let Ok(conn) = state.lock_db() {
                    let _ = expense_update_image_inner(
                        &conn,
                        eid,
                        &saved_str,
                        &final_url,
                        Some(&media_dir),
                    );
                }
            }
            return Ok(ExpenseProductMetaResult {
                ok: true,
                local_image_path: Some(saved_str),
                image_source_url: final_url.clone(),
                candidate_images: vec![final_url],
                suggested_name: String::new(),
                suggested_vendor: url_vendor_hint,
                suggested_catalog_no: url_cat_hint,
                suggested_spec: String::new(),
                suggested_price: None,
                suggested_currency: String::new(),
                message: "Saved direct product image successfully.".to_string(),
            });
        }
    }

    let html = String::from_utf8_lossy(&body_bytes);
    let parsed = parse_product_html(&final_url, &html);

    let mut local_image_path: Option<String> = None;
    let mut image_source_url = String::new();

    for cand in parsed.candidate_images.iter().take(MAX_DOWNLOAD_ATTEMPTS) {
        if let Ok(saved) = download_and_save_image(&client, cand, Some(&final_url), &media_dir).await
        {
            local_image_path = Some(saved.to_string_lossy().into_owned());
            image_source_url = cand.clone();
            break;
        }
    }

    if let (Some(ref saved_str), Some(eid)) = (
        &local_image_path,
        payload
            .expense_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty()),
    ) {
        if let Ok(conn) = state.lock_db() {
            let _ = expense_update_image_inner(
                &conn,
                eid,
                saved_str,
                &image_source_url,
                Some(&media_dir),
            );
        }
    }

    let has_any_metadata = local_image_path.is_some()
        || !parsed.suggested_name.is_empty()
        || !parsed.suggested_catalog_no.is_empty()
        || parsed.suggested_price.is_some();

    let message = if local_image_path.is_some() {
        format!(
            "Fetched product image and metadata ({} candidate images found).",
            parsed.candidate_images.len()
        )
    } else if has_any_metadata {
        "Extracted product metadata, but could not download a product image (you can upload or paste one manually)."
            .to_string()
    } else {
        "No product image or structured metadata could be extracted from this page (you can fill fields or upload an image manually)."
            .to_string()
    };

    Ok(ExpenseProductMetaResult {
        ok: has_any_metadata,
        local_image_path,
        image_source_url,
        candidate_images: parsed.candidate_images,
        suggested_name: parsed.suggested_name,
        suggested_vendor: parsed.suggested_vendor,
        suggested_catalog_no: parsed.suggested_catalog_no,
        suggested_spec: parsed.suggested_spec,
        suggested_price: parsed.suggested_price,
        suggested_currency: parsed.suggested_currency,
        message,
    })
}

#[tauri::command]
pub async fn expense_save_image(
    state: State<'_, AppState>,
    payload: ExpenseSaveImageInput,
) -> Result<ExpenseImageResult, String> {
    let media_dir = resolve_expense_media_dir(&state.db_path);
    let source = payload.image_source.trim().to_string();
    let lower = source.to_ascii_lowercase();

    // Remote URL case runs async HTTP download outside the DB mutex
    if lower.starts_with("http://") || lower.starts_with("https://") {
        let client = build_http_client().map_err(|e| e.to_string())?;
        let saved = download_and_save_image(&client, &source, None, &media_dir)
            .await
            .map_err(|e| e.to_string())?;
        let saved_str = saved.to_string_lossy().into_owned();
        if let Some(eid) = payload
            .expense_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let conn = state.lock_db().map_err(|e| e.to_string())?;
            let _ = expense_update_image_inner(&conn, eid, &saved_str, &source, Some(&media_dir))
                .map_err(|e| e.to_string())?;
        }
        return Ok(ExpenseImageResult {
            image_path: saved_str,
            image_source_url: source,
        });
    }

    // Empty / base64 data URI / local file path
    let conn = state.lock_db().map_err(|e| e.to_string())?;
    save_local_or_data_uri_image_inner(
        &conn,
        &media_dir,
        payload.expense_id.as_deref(),
        &source,
    )
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn expense_save_delivery_note(
    state: State<'_, AppState>,
    payload: ExpenseSaveDeliveryNoteInput,
) -> Result<ExpenseDeliveryNoteResult, String> {
    let media_dir = resolve_expense_media_dir(&state.db_path);
    let conn = state.lock_db().map_err(|e| e.to_string())?;
    save_delivery_note_inner(
        &conn,
        &media_dir,
        payload.expense_id.as_deref(),
        &payload.source,
    )
    .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core_commands::expenses::{expense_get_by_id_inner, expense_upsert_inner};
    use crate::core_models::ExpenseInput;
    use crate::db;
    use rusqlite::Connection;

    fn make_valid_png_bytes() -> Vec<u8> {
        let mut bytes = vec![0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A];
        bytes.resize(512, 0x42);
        bytes
    }

    #[test]
    fn test_parse_product_html_jsonld_graph_and_relative_images() {
        let html = r#"<!doctype html>
<html>
<head>
  <title>Fallback Title</title>
  <script type="application/ld+json">
  {
    "@context": "https://schema.org",
    "@graph": [
      { "@type": "Organization", "name": "Example Corp" },
      {
        "@type": "Product",
        "name": "Recombinant Human IL-6 Protein &amp; Carrier-Free",
        "sku": "IL6-2048",
        "brand": { "@type": "Brand", "name": "BioVendor" },
        "size": "100 μg",
        "image": [
          "//cdn.example.com/images/il6-main.jpg",
          "/media/products/il6-vial.png",
          "/assets/site-logo.svg"
        ],
        "offers": {
          "@type": "Offer",
          "price": "1,280.50",
          "priceCurrency": "CNY"
        }
      }
    ]
  }
  </script>
</head>
<body>
  <img src="/media/products/il6-vial.png" class="product-gallery" />
  <img src="/icons/favicon.ico" width="16" height="16" />
</body>
</html>"#;

        let parsed = parse_product_html("https://shop.example.com/reagents/IL6-2048", html);
        assert_eq!(
            parsed.suggested_name,
            "Recombinant Human IL-6 Protein & Carrier-Free"
        );
        assert_eq!(parsed.suggested_vendor, "BioVendor");
        assert_eq!(parsed.suggested_catalog_no, "IL6-2048");
        assert_eq!(parsed.suggested_spec, "100 μg");
        assert_eq!(parsed.suggested_price, Some(1280.5));
        assert_eq!(parsed.suggested_currency, "CNY");
        assert_eq!(
            parsed.candidate_images,
            vec![
                "https://cdn.example.com/images/il6-main.jpg",
                "https://shop.example.com/media/products/il6-vial.png",
            ]
        );
    }

    #[test]
    fn test_parse_product_html_og_tags_img_lazy_and_catalog_heuristics() {
        let html = r#"<!doctype html>
<html>
<head>
  <meta property="og:title" content="Anti-GFP Monoclonal Antibody (500 mL)" />
  <meta property="og:site_name" content="SigmaLab" />
  <meta property="og:image" content="/uploads/product/gfp-bottle.webp" />
  <meta name="twitter:image" content="https://cdn.example.org/img/gfp-alt.jpg" />
  <meta property="product:price:amount" content="$329.99" />
  <link rel="image_src" href="../shared/vial-thumb.png" />
</head>
<body>
  <div>货号：HY-10982A | 纯度 99%</div>
  <img src="/assets/logo.png" alt="Site Logo" />
  <img data-original="https://cdn.example.org/gallery/product-detail.jpg" class="main-product" alt="Product Bottle" />
  <img src="/pixel/1x1.gif" width="1" height="1" />
</body>
</html>"#;

        let parsed = parse_product_html("https://www.example.org/catalog/antibodies/item.html", html);
        assert_eq!(parsed.suggested_name, "Anti-GFP Monoclonal Antibody (500 mL)");
        assert_eq!(parsed.suggested_vendor, "SigmaLab");
        assert_eq!(parsed.suggested_catalog_no, "HY-10982A");
        assert_eq!(parsed.suggested_spec, "500 mL");
        assert_eq!(parsed.suggested_price, Some(329.99));
        assert_eq!(parsed.suggested_currency, "USD");
        assert_eq!(
            parsed.candidate_images[0],
            "https://www.example.org/uploads/product/gfp-bottle.webp"
        );
        assert!(parsed
            .candidate_images
            .contains(&"https://cdn.example.org/img/gfp-alt.jpg".to_string()));
        assert!(parsed
            .candidate_images
            .contains(&"https://www.example.org/catalog/shared/vial-thumb.png".to_string()));
        assert!(parsed
            .candidate_images
            .contains(&"https://cdn.example.org/gallery/product-detail.jpg".to_string()));
        assert!(!parsed
            .candidate_images
            .iter()
            .any(|u| u.contains("logo") || u.contains("1x1")));
    }

    #[test]
    fn test_extract_catalog_from_url_and_url_validation() {
        let u1 = parse_http_url("https://example.com/compounds/HY-12345.html").unwrap();
        assert_eq!(extract_catalog_from_url(&u1).as_deref(), Some("HY-12345"));

        let u2 = parse_http_url("https://example.com/products/ab123456").unwrap();
        assert_eq!(extract_catalog_from_url(&u2).as_deref(), Some("ab123456"));

        let u3 = parse_http_url("https://example.com/product/998877").unwrap();
        assert_eq!(extract_catalog_from_url(&u3).as_deref(), Some("998877"));

        assert!(parse_http_url("file:///etc/passwd").is_err());
        assert!(parse_http_url("javascript:alert(1)").is_err());
        assert!(parse_http_url("ftp://example.com/img.png").is_err());
    }

    #[test]
    fn test_save_base64_local_copy_clear_and_validation() {
        let conn = Connection::open_in_memory().unwrap();
        db::init_db(&conn).unwrap();

        let base_dir = std::env::temp_dir().join(format!(
            "orion_test_media_{}",
            Uuid::new_v4().simple()
        ));
        let media_dir = resolve_expense_media_dir(&base_dir.join("orion.db"));

        let exp = expense_upsert_inner(
            &conn,
            ExpenseInput {
                item_name: "DMEM Medium".into(),
                purchase_date: "2026-11-10".into(),
                ..Default::default()
            },
            Some(&media_dir),
        )
        .unwrap();

        // 1. Save base64 PNG data URI
        let png_bytes = make_valid_png_bytes();
        let data_uri = format!(
            "data:image/png;base64,{}",
            base64::engine::general_purpose::STANDARD.encode(&png_bytes)
        );
        let saved1 =
            save_local_or_data_uri_image_inner(&conn, &media_dir, Some(&exp.id), &data_uri)
                .unwrap();
        assert!(Path::new(&saved1.image_path).is_file());
        assert!(saved1.image_path.ends_with(".png"));
        let db_exp1 = expense_get_by_id_inner(&conn, &exp.id).unwrap();
        assert_eq!(db_exp1.image_path, saved1.image_path);

        // 2. Save from local file -> copied into media_dir, old file cleaned up, deleting source keeps cache intact
        let external_src = base_dir.join("external_upload.png");
        fs::create_dir_all(&base_dir).unwrap();
        fs::write(&external_src, &png_bytes).unwrap();
        let saved2 = save_local_or_data_uri_image_inner(
            &conn,
            &media_dir,
            Some(&exp.id),
            &external_src.to_string_lossy(),
        )
        .unwrap();
        assert_ne!(saved2.image_path, external_src.to_string_lossy());
        assert!(!Path::new(&saved1.image_path).exists(), "replaced image should be removed");
        fs::remove_file(&external_src).unwrap();
        assert!(Path::new(&saved2.image_path).is_file(), "cached copy must survive source removal");

        // 3. Clear image with empty string -> clears DB and deletes cached file
        let cleared = save_local_or_data_uri_image_inner(&conn, &media_dir, Some(&exp.id), "")
            .unwrap();
        assert_eq!(cleared.image_path, "");
        assert!(!Path::new(&saved2.image_path).exists());
        let db_exp_cleared = expense_get_by_id_inner(&conn, &exp.id).unwrap();
        assert_eq!(db_exp_cleared.image_path, "");

        // 4. Reject invalid payloads & path traversal
        assert!(save_local_or_data_uri_image_inner(
            &conn,
            &media_dir,
            None,
            "../../etc/passwd"
        )
        .is_err());
        assert!(save_local_or_data_uri_image_inner(
            &conn,
            &media_dir,
            None,
            "data:image/png;base64,aGVsbG8="
        )
        .is_err());
        let bad_file = base_dir.join("not_an_image.txt");
        fs::write(&bad_file, vec![b'A'; 400]).unwrap();
        assert!(save_local_or_data_uri_image_inner(
            &conn,
            &media_dir,
            None,
            &bad_file.to_string_lossy()
        )
        .is_err());

        let _ = fs::remove_dir_all(&base_dir);
    }

    #[test]
    fn test_ssrf_blocks_local_private_loopback_and_garbled_utf8_fields() {
        for blocked in [
            "http://localhost:23119/api/users/0/items",
            "https://sub.localhost/img.png",
            "http://127.0.0.1:23119/api",
            "http://127.0.1.1/test",
            "http://0.0.0.0/",
            "http://169.254.169.254/latest/meta-data/",
            "http://10.0.0.1/internal.jpg",
            "http://172.16.0.5/internal.jpg",
            "http://192.168.1.10/internal.jpg",
            "http://100.64.0.1/cgnat.jpg",
            "http://[::1]:8080/secret",
            "http://[::ffff:127.0.0.1]:23119/zotero",
            "http://[fe80::1]/link-local",
            "http://[fc00::1]/ula",
            "http://printer.local/status",
        ] {
            assert!(
                parse_http_url(blocked).is_err(),
                "Expected SSRF guard to block URL: {blocked}"
            );
        }

        // Public URLs must pass
        assert!(parse_http_url("https://www.example.com/products/AB-100").is_ok());

        // Untrusted HTML with og:image pointing to 127.0.0.1 must be filtered out of candidate_images
        // and garbled replacement chars (`\u{FFFD}`) must be dropped from suggested_name/vendor
        let html = format!(
            r#"<!doctype html>
<html>
<head>
  <meta property="og:title" content="Broken Encoding {rep} Reagent" />
  <meta property="og:site_name" content="BadVendor {rep}" />
  <meta property="og:image" content="http://127.0.0.1:23119/secret.png" />
  <meta name="twitter:image" content="https://cdn.example.com/valid-product.jpg" />
</head>
<body></body>
</html>"#,
            rep = '\u{FFFD}'
        );
        let parsed = parse_product_html("https://shop.example.com/item/123", &html);
        assert_eq!(parsed.suggested_name, "");
        assert_eq!(parsed.suggested_vendor, "Example");
        assert_eq!(
            parsed.candidate_images,
            vec!["https://cdn.example.com/valid-product.jpg"]
        );
    }

    fn make_valid_pdf_bytes() -> Vec<u8> {
        let mut bytes = b"%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n".to_vec();
        bytes.resize(256, b' ');
        bytes.extend_from_slice(b"\n%%EOF\n");
        bytes
    }

    #[test]
    fn test_save_delivery_note_png_pdf_reuse_clear_and_security() {
        let conn = Connection::open_in_memory().unwrap();
        db::init_db(&conn).unwrap();

        let base_dir = std::env::temp_dir().join(format!(
            "orion_test_dn_{}",
            Uuid::new_v4().simple()
        ));
        let media_dir = resolve_expense_media_dir(&base_dir.join("orion.db"));

        let exp = expense_upsert_inner(
            &conn,
            ExpenseInput {
                item_name: "Centrifuge Tubes".into(),
                purchase_date: "2026-11-15".into(),
                ..Default::default()
            },
            Some(&media_dir),
        )
        .unwrap();

        // 1. Base64 PNG data URI -> saves dn_*.png, file_type == "image"
        let png_bytes = make_valid_png_bytes();
        let png_uri = format!(
            "data:image/png;base64,{}",
            base64::engine::general_purpose::STANDARD.encode(&png_bytes)
        );
        let res_png =
            save_delivery_note_inner(&conn, &media_dir, Some(&exp.id), &png_uri).unwrap();
        assert_eq!(res_png.file_type, "image");
        assert!(Path::new(&res_png.delivery_note_path).is_file());
        assert!(Path::new(&res_png.delivery_note_path)
            .file_name()
            .unwrap()
            .to_string_lossy()
            .starts_with("dn_"));
        assert!(res_png.delivery_note_path.ends_with(".png"));
        assert_eq!(
            expense_get_by_id_inner(&conn, &exp.id)
                .unwrap()
                .delivery_note_path,
            res_png.delivery_note_path
        );

        // 2. Base64 PDF data URI -> saves dn_*.pdf, file_type == "pdf", cleans replaced PNG
        let pdf_bytes = make_valid_pdf_bytes();
        let pdf_uri = format!(
            "data:application/pdf;base64,{}",
            base64::engine::general_purpose::STANDARD.encode(&pdf_bytes)
        );
        let res_pdf =
            save_delivery_note_inner(&conn, &media_dir, Some(&exp.id), &pdf_uri).unwrap();
        assert_eq!(res_pdf.file_type, "pdf");
        assert!(Path::new(&res_pdf.delivery_note_path).is_file());
        assert!(res_pdf.delivery_note_path.ends_with(".pdf"));
        assert!(
            !Path::new(&res_png.delivery_note_path).exists(),
            "replaced PNG delivery note must be cleaned up"
        );

        // 3. Reusing a file already inside canonical media/expenses/ keeps exact path
        let res_reuse = save_delivery_note_inner(
            &conn,
            &media_dir,
            Some(&exp.id),
            &res_pdf.delivery_note_path,
        )
        .unwrap();
        assert_eq!(res_reuse.delivery_note_path, res_pdf.delivery_note_path);
        assert_eq!(res_reuse.file_type, "pdf");
        assert!(Path::new(&res_pdf.delivery_note_path).is_file());

        // 4. Local PDF file outside media_dir -> copied into media_dir, survives source removal
        fs::create_dir_all(&base_dir).unwrap();
        let ext_pdf = base_dir.join("vendor_delivery_slip.pdf");
        fs::write(&ext_pdf, &pdf_bytes).unwrap();
        let res_local_pdf = save_delivery_note_inner(
            &conn,
            &media_dir,
            Some(&exp.id),
            &ext_pdf.to_string_lossy(),
        )
        .unwrap();
        assert_eq!(res_local_pdf.file_type, "pdf");
        assert_ne!(res_local_pdf.delivery_note_path, ext_pdf.to_string_lossy());
        assert!(
            !Path::new(&res_pdf.delivery_note_path).exists(),
            "previous cached PDF must be cleaned up"
        );
        fs::remove_file(&ext_pdf).unwrap();
        assert!(Path::new(&res_local_pdf.delivery_note_path).is_file());

        // 5. Clear delivery note with empty string -> clears DB & deletes cached file
        let cleared = save_delivery_note_inner(&conn, &media_dir, Some(&exp.id), "").unwrap();
        assert_eq!(cleared.delivery_note_path, "");
        assert_eq!(cleared.file_type, "");
        assert!(!Path::new(&res_local_pdf.delivery_note_path).exists());
        assert_eq!(
            expense_get_by_id_inner(&conn, &exp.id)
                .unwrap()
                .delivery_note_path,
            ""
        );

        // 6. Save without expense_id (draft upload in modal before Save)
        let draft = save_delivery_note_inner(&conn, &media_dir, None, &pdf_uri).unwrap();
        assert_eq!(draft.file_type, "pdf");
        assert!(Path::new(&draft.delivery_note_path).is_file());
        assert_eq!(
            expense_get_by_id_inner(&conn, &exp.id)
                .unwrap()
                .delivery_note_path,
            ""
        );

        // 7. Reject path traversal, undersized payloads, invalid magic bytes, and MIME spoofing
        assert!(save_delivery_note_inner(&conn, &media_dir, None, "../../etc/passwd").is_err());
        assert!(save_delivery_note_inner(&conn, &media_dir, None, "..\\secret.pdf").is_err());

        let tiny_pdf_uri = format!(
            "data:application/pdf;base64,{}",
            base64::engine::general_purpose::STANDARD.encode(b"%PDF-1.4 tiny")
        );
        assert!(save_delivery_note_inner(&conn, &media_dir, None, &tiny_pdf_uri).is_err());

        // MIME mismatch: PDF data URI carrying PNG bytes or image data URI carrying PDF bytes
        let spoof_pdf = format!(
            "data:application/pdf;base64,{}",
            base64::engine::general_purpose::STANDARD.encode(&png_bytes)
        );
        assert!(save_delivery_note_inner(&conn, &media_dir, None, &spoof_pdf).is_err());
        let spoof_img = format!(
            "data:image/png;base64,{}",
            base64::engine::general_purpose::STANDARD.encode(&pdf_bytes)
        );
        assert!(save_delivery_note_inner(&conn, &media_dir, None, &spoof_img).is_err());

        // Unsupported file content on disk (even with .pdf extension)
        let fake_pdf = base_dir.join("fake_slip.pdf");
        fs::write(&fake_pdf, vec![b'X'; 512]).unwrap();
        assert!(
            save_delivery_note_inner(&conn, &media_dir, None, &fake_pdf.to_string_lossy()).is_err()
        );

        let _ = fs::remove_dir_all(&base_dir);
    }
}
