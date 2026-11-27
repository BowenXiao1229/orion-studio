use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

use anyhow::{anyhow, Context, Result};
use reqwest::Client;
use serde_json::Value;

use crate::openalex;
use crate::zotero_models::{
    DownloadOaPdfInput, OaPdfCandidate, OaPdfDownloadResult, OaPdfResolveResult, ResolveOaPdfInput,
};

const MAX_PDF_BYTES: usize = 100 * 1024 * 1024; // 100 MB safety cap
const DEFAULT_UNPAYWALL_EMAIL: &str = "orion-studio@users.noreply.github.com";

fn build_oa_client(timeout_secs: u64, mailto: Option<&str>) -> Result<Client> {
    let ua = match mailto.map(str::trim).filter(|s| !s.is_empty()) {
        Some(email) => format!("OrionStudio/{} (mailto:{email})", env!("CARGO_PKG_VERSION")),
        None => format!("OrionStudio/{}", env!("CARGO_PKG_VERSION")),
    };
    Client::builder()
        .user_agent(ua)
        .timeout(Duration::from_secs(timeout_secs))
        .redirect(reqwest::redirect::Policy::limited(8))
        .build()
        .context("创建 OA PDF HTTP 客户端失败")
}

/// Validates PDF magic bytes (`%PDF-`) and rejects HTML login/paywall pages.
pub fn is_valid_pdf_bytes(bytes: &[u8]) -> bool {
    if bytes.len() < 128 {
        return false;
    }
    let prefix_len = bytes.len().min(1024);
    let prefix = &bytes[..prefix_len];

    // Quick reject common HTML / XML responses
    let lower_start = String::from_utf8_lossy(&prefix[..prefix_len.min(64)])
        .trim_start()
        .to_ascii_lowercase();
    if lower_start.starts_with("<!doctype html")
        || lower_start.starts_with("<html")
        || lower_start.starts_with("<?xml")
    {
        return false;
    }

    prefix.windows(5).any(|w| w == b"%PDF-")
}

/// Pure-Rust FIPS 180-4 SHA-256 hex digest (zero extra crypto crate dependency).
pub fn sha256_hex(data: &[u8]) -> String {
    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4,
        0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe,
        0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f,
        0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7,
        0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc,
        0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
        0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116,
        0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
        0xc67178f2,
    ];

    let mut h: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
        0x5be0cd19,
    ];

    let bit_len = (data.len() as u64).wrapping_mul(8);
    let mut padded = Vec::with_capacity(data.len() + 72);
    padded.extend_from_slice(data);
    padded.push(0x80);
    while (padded.len() % 64) != 56 {
        padded.push(0);
    }
    padded.extend_from_slice(&bit_len.to_be_bytes());

    for chunk in padded.chunks_exact(64) {
        let mut w = [0u32; 64];
        for i in 0..16 {
            w[i] = u32::from_be_bytes([
                chunk[i * 4],
                chunk[i * 4 + 1],
                chunk[i * 4 + 2],
                chunk[i * 4 + 3],
            ]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }

        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh] = h;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = hh
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);

            hh = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }

        h[0] = h[0].wrapping_add(a);
        h[1] = h[1].wrapping_add(b);
        h[2] = h[2].wrapping_add(c);
        h[3] = h[3].wrapping_add(d);
        h[4] = h[4].wrapping_add(e);
        h[5] = h[5].wrapping_add(f);
        h[6] = h[6].wrapping_add(g);
        h[7] = h[7].wrapping_add(hh);
    }

    let mut hex = String::with_capacity(64);
    for word in h {
        hex.push_str(&format!("{word:08x}"));
    }
    hex
}

/// Parses NCBI PMC OA Web Service XML (`oa.fcgi`) `<link format="pdf" href="..."/>`
/// and rewrites `ftp://` links to `https://`.
pub fn parse_pmc_oa_fcgi_xml(xml: &str) -> Vec<String> {
    let mut urls = Vec::new();
    let mut cursor = xml;
    while let Some(pos) = cursor.find("<link") {
        let rest = &cursor[pos + 5..];
        let Some(end) = rest.find('>') else {
            break;
        };
        let attrs = &rest[..end];
        let attrs_lc = attrs.to_ascii_lowercase();
        if attrs_lc.contains("format=\"pdf\"") || attrs_lc.contains("format='pdf'") {
            if let Some(href) = extract_xml_attr(attrs, "href") {
                let rewritten = if let Some(after_ftp) = href.strip_prefix("ftp://") {
                    format!("https://{after_ftp}")
                } else {
                    href
                };
                if !rewritten.is_empty() && !urls.contains(&rewritten) {
                    urls.push(rewritten);
                }
            }
        }
        cursor = &rest[end + 1..];
    }
    urls
}

fn extract_xml_attr(attrs: &str, name: &str) -> Option<String> {
    for quote in ['"', '\''] {
        let needle = format!("{name}={quote}");
        if let Some(pos) = attrs.find(&needle) {
            let after = &attrs[pos + needle.len()..];
            if let Some(end) = after.find(quote) {
                return Some(after[..end].trim().to_string());
            }
        }
    }
    None
}

fn looks_like_direct_pdf_url(url: &str) -> bool {
    let lc = url.to_ascii_lowercase();
    lc.ends_with(".pdf")
        || lc.contains(".pdf?")
        || lc.contains("/pdf/")
        || lc.contains("pdf=render")
        || lc.contains("arxiv.org/pdf/")
        || lc.contains("download=true")
}

fn push_candidate(
    list: &mut Vec<OaPdfCandidate>,
    seen: &mut HashSet<String>,
    url: &str,
    source: &str,
    license: Option<String>,
    priority: u8,
) {
    let clean = url.trim();
    if !(clean.starts_with("https://") || clean.starts_with("http://")) {
        return;
    }
    if !seen.insert(clean.to_string()) {
        return;
    }
    let is_direct_pdf = looks_like_direct_pdf_url(clean) || source == "pmc" || source == "arxiv";
    list.push(OaPdfCandidate {
        url: clean.to_string(),
        source: source.to_string(),
        license: license.filter(|s| !s.trim().is_empty()),
        is_direct_pdf,
        priority,
    });
}

fn extract_arxiv_from_input(input: &ResolveOaPdfInput) -> Option<String> {
    if let Some(aid) = input.arxiv_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        return Some(aid.trim_start_matches("arXiv:").trim_start_matches("arxiv:").to_string());
    }
    if let Some(doi) = input.doi.as_deref() {
        let clean = openalex::strip_doi_prefix(doi);
        let lc = clean.to_ascii_lowercase();
        if let Some(rest) = lc.strip_prefix("10.48550/arxiv.") {
            if !rest.is_empty() {
                return Some(rest.to_string());
            }
        }
    }
    None
}

/// Login-free OA PDF waterfall:
/// `arXiv` -> `Europe PMC (DOI/PMID -> PMCID)` -> `NCBI PMC OA (oa.fcgi, ftp->https)`
/// -> `Unpaywall v2` -> `OpenAlex best_oa_location` -> `CrossRef PDF + license`.
/// Zero cookies, zero institutional proxies, zero browser automation.
pub async fn resolve_oa_pdf(
    input: &ResolveOaPdfInput,
    mailto: Option<&str>,
) -> OaPdfResolveResult {
    let doi = input
        .doi
        .as_deref()
        .map(openalex::strip_doi_prefix)
        .filter(|s| !s.is_empty());
    let pmid = input
        .pmid
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);
    let mut pmcid = input
        .pmcid
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_ascii_uppercase());
    let arxiv_id = extract_arxiv_from_input(input);

    let mut candidates: Vec<OaPdfCandidate> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();

    // 1. arXiv direct OA PDF
    if let Some(ref aid) = arxiv_id {
        let pdf = format!("https://arxiv.org/pdf/{aid}.pdf");
        push_candidate(&mut candidates, &mut seen, &pdf, "arxiv", Some("arXiv".into()), 5);
    }

    let Ok(client) = build_oa_client(10, mailto) else {
        return OaPdfResolveResult {
            resolved: !candidates.is_empty(),
            best_url: candidates.first().map(|c| c.url.clone()),
            source: candidates.first().map(|c| c.source.clone()),
            pmcid,
            candidates,
            message: "HTTP 客户端初始化失败".to_string(),
        };
    };

    // 2. Europe PMC lookup (DOI / PMID -> PMCID + OA PDF URL)
    if doi.is_some() || pmid.is_some() {
        let query = if let Some(ref p) = pmid {
            format!("EXT_ID:{p} AND SRC:MED")
        } else if let Some(ref d) = doi {
            format!("DOI:\"{d}\"")
        } else {
            String::new()
        };
        if !query.is_empty() {
            let epmc_url = format!(
                "https://www.ebi.ac.uk/europepmc/webservices/rest/search?query={}&resultType=core&format=json&pageSize=1",
                urlencoding::encode(&query)
            );
            if let Ok(resp) = client.get(&epmc_url).send().await {
                if resp.status().is_success() {
                    if let Ok(val) = resp.json::<Value>().await {
                        if let Some(item) = val.pointer("/resultList/result/0") {
                            if pmcid.is_none() {
                                if let Some(id) = item
                                    .get("pmcid")
                                    .and_then(Value::as_str)
                                    .map(str::trim)
                                    .filter(|s| !s.is_empty())
                                {
                                    pmcid = Some(id.to_ascii_uppercase());
                                }
                            }
                            if let Some(urls) = item
                                .pointer("/fullTextUrlList/fullTextUrl")
                                .and_then(Value::as_array)
                            {
                                for u in urls {
                                    let is_pdf = u
                                        .get("documentStyle")
                                        .and_then(Value::as_str)
                                        .is_some_and(|s| s.eq_ignore_ascii_case("pdf"));
                                    let is_oa = u
                                        .get("availabilityCode")
                                        .and_then(Value::as_str)
                                        .is_some_and(|c| c == "OA" || c == "F");
                                    if is_pdf && is_oa {
                                        if let Some(link) = u.get("url").and_then(Value::as_str) {
                                            push_candidate(
                                                &mut candidates,
                                                &mut seen,
                                                link,
                                                "europepmc",
                                                Some("OA".into()),
                                                2,
                                            );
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

    // 3. NCBI PMC OA Web Service (`oa.fcgi`, rewriting `ftp://` -> `https://`)
    if let Some(ref pmc) = pmcid {
        let fcgi_url = format!(
            "https://www.ncbi.nlm.nih.gov/pmc/utils/oa/oa.fcgi?id={}",
            urlencoding::encode(pmc)
        );
        if let Ok(resp) = client.get(&fcgi_url).send().await {
            if resp.status().is_success() {
                if let Ok(xml) = resp.text().await {
                    for pdf_url in parse_pmc_oa_fcgi_xml(&xml) {
                        push_candidate(
                            &mut candidates,
                            &mut seen,
                            &pdf_url,
                            "pmc",
                            Some("PMC OA".into()),
                            1,
                        );
                    }
                }
            }
        }
        let epmc_render = format!("https://europepmc.org/articles/{pmc}?pdf=render");
        push_candidate(
            &mut candidates,
            &mut seen,
            &epmc_render,
            "pmc",
            Some("PMC".into()),
            1,
        );
    }

    // 4. Unpaywall v2 (free, email-only)
    if let Some(ref d) = doi {
        let email = mailto
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(DEFAULT_UNPAYWALL_EMAIL);
        let upw_url = format!(
            "https://api.unpaywall.org/v2/{}?email={}",
            urlencoding::encode(d),
            urlencoding::encode(email)
        );
        if let Ok(resp) = client.get(&upw_url).send().await {
            if resp.status().is_success() {
                if let Ok(val) = resp.json::<Value>().await {
                    if let Some(best) = val.get("best_oa_location").filter(|v| v.is_object()) {
                        let lic = best
                            .get("license")
                            .and_then(Value::as_str)
                            .map(String::from);
                        if let Some(u) = best.get("url_for_pdf").and_then(Value::as_str) {
                            push_candidate(&mut candidates, &mut seen, u, "unpaywall", lic, 2);
                        }
                    }
                    if let Some(arr) = val.get("oa_locations").and_then(Value::as_array) {
                        for loc in arr.iter().take(4) {
                            let lic = loc
                                .get("license")
                                .and_then(Value::as_str)
                                .map(String::from);
                            if let Some(u) = loc.get("url_for_pdf").and_then(Value::as_str) {
                                push_candidate(&mut candidates, &mut seen, u, "unpaywall", lic, 2);
                            }
                        }
                    }
                }
            }
        }

        // 5. OpenAlex `best_oa_location`
        let oa_url = format!(
            "https://api.openalex.org/works/https://doi.org/{}?mailto={}",
            urlencoding::encode(d),
            urlencoding::encode(email)
        );
        if let Ok(resp) = client.get(&oa_url).send().await {
            if resp.status().is_success() {
                if let Ok(val) = resp.json::<Value>().await {
                    let host_type = val
                        .pointer("/best_oa_location/source/type")
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    let (src_label, prio) = if host_type == "journal" {
                        ("publisher_oa", 3u8)
                    } else {
                        ("repository", 4u8)
                    };
                    let lic = val
                        .pointer("/best_oa_location/license")
                        .and_then(Value::as_str)
                        .map(String::from);
                    if let Some(u) = val
                        .pointer("/best_oa_location/pdf_url")
                        .and_then(Value::as_str)
                    {
                        push_candidate(&mut candidates, &mut seen, u, src_label, lic.clone(), prio);
                    }
                    if let Some(u) = val
                        .pointer("/open_access/oa_url")
                        .and_then(Value::as_str)
                    {
                        push_candidate(&mut candidates, &mut seen, u, src_label, lic, prio + 1);
                    }
                }
            }
        }

        // 6. CrossRef `link[application/pdf]` + license
        let cr_url = format!(
            "https://api.crossref.org/works/{}?mailto={}",
            urlencoding::encode(d),
            urlencoding::encode(email)
        );
        if let Ok(resp) = client.get(&cr_url).send().await {
            if resp.status().is_success() {
                if let Ok(val) = resp.json::<Value>().await {
                    let lic = val
                        .pointer("/message/license/0/URL")
                        .and_then(Value::as_str)
                        .map(String::from);
                    if let Some(links) = val.pointer("/message/link").and_then(Value::as_array) {
                        for l in links {
                            let is_pdf = l
                                .get("content-type")
                                .and_then(Value::as_str)
                                .is_some_and(|ct| ct.to_ascii_lowercase().contains("pdf"));
                            if is_pdf {
                                if let Some(u) = l.get("URL").and_then(Value::as_str) {
                                    push_candidate(
                                        &mut candidates,
                                        &mut seen,
                                        u,
                                        "crossref",
                                        lic.clone(),
                                        4,
                                    );
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    // Rank: direct PDF preferred over landing page, then `pmc > unpaywall > publisher_oa > repository > arxiv`
    candidates.sort_by(|a, b| {
        b.is_direct_pdf
            .cmp(&a.is_direct_pdf)
            .then_with(|| a.priority.cmp(&b.priority))
    });

    let best = candidates.first().cloned();
    let resolved = best.is_some();
    let message = match &best {
        Some(c) => format!("已解析到开放获取 PDF（来源：{}，共 {} 个候选）", c.source, candidates.len()),
        None => "未在公开 OA 渠道（PMC / Unpaywall / OpenAlex / CrossRef / arXiv）找到免费 PDF".to_string(),
    };

    OaPdfResolveResult {
        resolved,
        best_url: best.as_ref().map(|c| c.url.clone()),
        source: best.as_ref().map(|c| c.source.clone()),
        pmcid,
        candidates,
        message,
    }
}

fn sanitize_pdf_filename(raw: &str) -> String {
    let cleaned: String = raw
        .trim()
        .chars()
        .map(|c| {
            if c.is_alphanumeric() || matches!(c, '-' | '_' | '.' | ' ') {
                c
            } else {
                '_'
            }
        })
        .collect();
    let compact = cleaned
        .split_whitespace()
        .collect::<Vec<_>>()
        .join("_");
    let trimmed = compact.trim_matches(['_', '.']);
    let base: String = trimmed.chars().take(96).collect();
    let name = if base.is_empty() {
        format!("paper_{}", chrono::Utc::now().format("%Y%m%d_%H%M%S"))
    } else {
        base
    };
    if name.to_ascii_lowercase().ends_with(".pdf") {
        name
    } else {
        format!("{name}.pdf")
    }
}

/// Downloads a verified OA PDF (`%PDF-` magic-byte check) and writes atomically via `.part` + SHA-256.
pub async fn download_oa_pdf(
    input: &DownloadOaPdfInput,
    default_dir: &Path,
    mailto: Option<&str>,
) -> Result<OaPdfDownloadResult> {
    let client = build_oa_client(45, mailto)?;

    let mut urls_to_try: Vec<(String, String)> = Vec::new();
    let mut seen = HashSet::new();

    if let Some(u) = input.pdf_url.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        if seen.insert(u.to_string()) {
            urls_to_try.push((u.to_string(), "direct".to_string()));
        }
    }

    let has_ids = input.doi.as_deref().is_some_and(|s| !s.trim().is_empty())
        || input.pmid.as_deref().is_some_and(|s| !s.trim().is_empty())
        || input.pmcid.as_deref().is_some_and(|s| !s.trim().is_empty())
        || input.arxiv_id.as_deref().is_some_and(|s| !s.trim().is_empty());

    if has_ids {
        let resolve_in = ResolveOaPdfInput {
            doi: input.doi.clone(),
            pmid: input.pmid.clone(),
            pmcid: input.pmcid.clone(),
            arxiv_id: input.arxiv_id.clone(),
            title: input.title.clone(),
        };
        let resolved = resolve_oa_pdf(&resolve_in, mailto).await;
        for cand in resolved.candidates {
            if seen.insert(cand.url.clone()) {
                urls_to_try.push((cand.url, cand.source));
            }
        }
    }

    if urls_to_try.is_empty() {
        return Err(anyhow!(
            "未提供有效的 PDF URL 或可解析 OA 的 DOI/PMID/PMCID/arXiv ID"
        ));
    }

    let dest_dir = match input.dest_dir.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(dir) => PathBuf::from(dir),
        None => default_dir.to_path_buf(),
    };
    fs::create_dir_all(&dest_dir)
        .with_context(|| format!("创建 PDF 保存目录失败: {}", dest_dir.display()))?;

    let raw_name = input
        .filename
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .or(input.title.as_deref().filter(|s| !s.trim().is_empty()))
        .or(input.doi.as_deref().filter(|s| !s.trim().is_empty()))
        .or(input.arxiv_id.as_deref().filter(|s| !s.trim().is_empty()))
        .unwrap_or("open_access_paper");
    let filename = sanitize_pdf_filename(raw_name);
    let final_path = dest_dir.join(&filename);
    let part_path = dest_dir.join(format!("{filename}.part"));

    let mut last_errors: Vec<String> = Vec::new();
    for (url, source) in urls_to_try {
        let resp = match client
            .get(&url)
            .header("Accept", "application/pdf,application/octet-stream;q=0.9,*/*;q=0.5")
            .send()
            .await
        {
            Ok(r) => r,
            Err(e) => {
                last_errors.push(format!("{source}: {e}"));
                continue;
            }
        };

        if !resp.status().is_success() {
            last_errors.push(format!("{source}: HTTP {}", resp.status().as_u16()));
            continue;
        }

        if let Some(cl) = resp.content_length() {
            if cl as usize > MAX_PDF_BYTES {
                last_errors.push(format!("{source}: 文件超过 100MB 限制"));
                continue;
            }
        }

        let bytes = match resp.bytes().await {
            Ok(b) => b,
            Err(e) => {
                last_errors.push(format!("{source}: 读取字节流失败 ({e})"));
                continue;
            }
        };

        if bytes.len() > MAX_PDF_BYTES {
            last_errors.push(format!("{source}: 文件超过 100MB 限制"));
            continue;
        }
        if !is_valid_pdf_bytes(&bytes) {
            last_errors.push(format!("{source}: 响应非有效 PDF（可能为付费墙或网页跳转页）"));
            continue;
        }

        let digest = sha256_hex(&bytes);
        if let Err(e) = fs::write(&part_path, &bytes) {
            let _ = fs::remove_file(&part_path);
            return Err(anyhow!("写入临时 PDF 文件失败: {e}"));
        }
        if final_path.exists() {
            let _ = fs::remove_file(&final_path);
        }
        if let Err(e) = fs::rename(&part_path, &final_path) {
            let _ = fs::remove_file(&part_path);
            return Err(anyhow!("原子重命名 PDF 文件失败: {e}"));
        }

        return Ok(OaPdfDownloadResult {
            saved_path: final_path.to_string_lossy().into_owned(),
            source_url: url,
            source,
            bytes_written: bytes.len() as u64,
            sha256: digest,
            filename,
        });
    }

    Err(anyhow!(
        "所有公开 OA PDF 候选均未通过 `%PDF-` 校验：{}",
        last_errors.join(" | ")
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_is_valid_pdf_bytes_accepts_pdf_and_rejects_html() {
        let mut fake_pdf = b"%PDF-1.7\n%valid header\n".to_vec();
        fake_pdf.resize(256, b'0');
        assert!(is_valid_pdf_bytes(&fake_pdf));

        let mut html_paywall = b"<!DOCTYPE html><html><body>Sign in to access PDF</body></html>".to_vec();
        html_paywall.resize(256, b' ');
        assert!(!is_valid_pdf_bytes(&html_paywall));

        let too_short = b"%PDF-1.4";
        assert!(!is_valid_pdf_bytes(too_short));
    }

    #[test]
    fn test_sha256_hex_standard_vectors() {
        assert_eq!(
            sha256_hex(b""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            sha256_hex(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }

    #[test]
    fn test_parse_pmc_oa_fcgi_xml_rewrites_ftp_to_https() {
        let xml = r#"
        <OA>
          <records returned-count="1">
            <record id="PMC11223344">
              <link format="tgz" href="ftp://ftp.ncbi.nlm.nih.gov/pub/pmc/oa_package/aa/bb/PMC11223344.tar.gz"/>
              <link format="pdf" href="ftp://ftp.ncbi.nlm.nih.gov/pub/pmc/oa_pdf/aa/bb/paper.pdf"/>
            </record>
          </records>
        </OA>
        "#;
        let urls = parse_pmc_oa_fcgi_xml(xml);
        assert_eq!(
            urls,
            vec!["https://ftp.ncbi.nlm.nih.gov/pub/pmc/oa_pdf/aa/bb/paper.pdf"]
        );
    }

    #[test]
    fn test_sanitize_pdf_filename() {
        assert_eq!(
            sanitize_pdf_filename("Attention Is All You Need: 2017/v1"),
            "Attention_Is_All_You_Need__2017_v1.pdf"
        );
        assert_eq!(sanitize_pdf_filename("my_paper.pdf"), "my_paper.pdf");
    }
}
