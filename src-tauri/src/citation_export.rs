use std::time::Duration;

use anyhow::Result;
use reqwest::Client;

use crate::openalex;
use crate::zotero_models::{CitationExportInput, CitationExportResponse};

fn first_author_surname(authors: &[String]) -> String {
    let Some(first) = authors.first().map(|s| s.trim()).filter(|s| !s.is_empty()) else {
        return "anonymous".to_string();
    };
    let surname = if let Some((last, _)) = first.split_once(',') {
        last.trim()
    } else {
        first.split_whitespace().last().unwrap_or(first)
    };
    let clean: String = surname
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .collect();
    if clean.is_empty() {
        "paper".to_string()
    } else {
        clean.to_ascii_lowercase()
    }
}

fn effective_year(input: &CitationExportInput) -> String {
    if let Some(y) = input.year {
        return y.to_string();
    }
    input
        .published_date
        .trim()
        .get(0..4)
        .filter(|s| s.chars().all(|c| c.is_ascii_digit()))
        .unwrap_or("n.d.")
        .to_string()
}

fn build_cite_key(input: &CitationExportInput) -> String {
    let author = first_author_surname(&input.authors);
    let year = effective_year(input);
    let title_word: String = input
        .title
        .split_whitespace()
        .map(|w| {
            w.chars()
                .filter(|c| c.is_ascii_alphanumeric())
                .collect::<String>()
                .to_ascii_lowercase()
        })
        .find(|w| w.len() >= 4 && !matches!(w.as_str(), "with" | "from" | "that" | "this" | "into"))
        .unwrap_or_else(|| "work".to_string());
    format!("{author}{year}{title_word}")
}

fn escape_bibtex(s: &str) -> String {
    s.replace('\\', "\\\\")
        .replace('{', "\\{")
        .replace('}', "\\}")
        .trim()
        .to_string()
}

pub fn format_bibtex(input: &CitationExportInput) -> String {
    let key = build_cite_key(input);
    let entry_type = if input.venue.to_ascii_lowercase().contains("arxiv")
        || (!input.arxiv_id.trim().is_empty() && input.venue.trim().is_empty())
    {
        "misc"
    } else {
        "article"
    };

    let mut lines = vec![format!("@{entry_type}{{{key},")];
    if !input.title.trim().is_empty() {
        lines.push(format!("  title = {{{{{}}}}},", escape_bibtex(&input.title)));
    }
    if !input.authors.is_empty() {
        lines.push(format!(
            "  author = {{{}}},",
            escape_bibtex(&input.authors.join(" and "))
        ));
    }
    if !input.venue.trim().is_empty() {
        let field = if entry_type == "misc" {
            "howpublished"
        } else {
            "journal"
        };
        lines.push(format!("  {field} = {{{}}},", escape_bibtex(&input.venue)));
    }
    let yr = effective_year(input);
    if yr != "n.d." {
        lines.push(format!("  year = {{{yr}}},"));
    }
    let doi = openalex::strip_doi_prefix(&input.doi);
    if !doi.is_empty() {
        lines.push(format!("  doi = {{{doi}}},"));
    }
    if !input.arxiv_id.trim().is_empty() {
        lines.push(format!("  eprint = {{{}}},", input.arxiv_id.trim()));
        lines.push("  archivePrefix = {arXiv},".to_string());
    }
    if !input.pmid.trim().is_empty() {
        lines.push(format!("  pmid = {{{}}},", input.pmid.trim()));
    }
    if !input.url.trim().is_empty() {
        lines.push(format!("  url = {{{}}},", input.url.trim()));
    }
    lines.push("}".to_string());
    lines.join("\n")
}

pub fn format_ris(input: &CitationExportInput) -> String {
    let mut lines = vec!["TY  - JOUR".to_string()];
    if !input.title.trim().is_empty() {
        lines.push(format!("TI  - {}", input.title.trim()));
    }
    for author in &input.authors {
        let a = author.trim();
        if !a.is_empty() {
            lines.push(format!("AU  - {a}"));
        }
    }
    if !input.venue.trim().is_empty() {
        lines.push(format!("JO  - {}", input.venue.trim()));
    }
    let yr = effective_year(input);
    if yr != "n.d." {
        lines.push(format!("PY  - {yr}"));
    }
    if !input.published_date.trim().is_empty() {
        lines.push(format!(
            "DA  - {}",
            input.published_date.trim().replace('-', "/")
        ));
    }
    let doi = openalex::strip_doi_prefix(&input.doi);
    if !doi.is_empty() {
        lines.push(format!("DO  - {doi}"));
    }
    if !input.pmid.trim().is_empty() {
        lines.push(format!("AN  - PMID:{}", input.pmid.trim()));
    }
    if !input.url.trim().is_empty() {
        lines.push(format!("UR  - {}", input.url.trim()));
    }
    if !input.abstract_text.trim().is_empty() {
        let abs = input
            .abstract_text
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ");
        lines.push(format!("AB  - {abs}"));
    }
    lines.push("ER  - ".to_string());
    lines.join("\n")
}

pub fn format_enw(input: &CitationExportInput) -> String {
    let mut lines = vec!["%0 Journal Article".to_string()];
    if !input.title.trim().is_empty() {
        lines.push(format!("%T {}", input.title.trim()));
    }
    for author in &input.authors {
        let a = author.trim();
        if !a.is_empty() {
            lines.push(format!("%A {a}"));
        }
    }
    if !input.venue.trim().is_empty() {
        lines.push(format!("%J {}", input.venue.trim()));
    }
    let yr = effective_year(input);
    if yr != "n.d." {
        lines.push(format!("%D {yr}"));
    }
    let doi = openalex::strip_doi_prefix(&input.doi);
    if !doi.is_empty() {
        lines.push(format!("%R {doi}"));
    }
    if !input.pmid.trim().is_empty() {
        lines.push(format!("%M {}", input.pmid.trim()));
    }
    if !input.url.trim().is_empty() {
        lines.push(format!("%U {}", input.url.trim()));
    }
    if !input.abstract_text.trim().is_empty() {
        let abs = input
            .abstract_text
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ");
        lines.push(format!("%X {abs}"));
    }
    lines.join("\n")
}

fn format_author_list_compact(authors: &[String], max_shown: usize) -> String {
    if authors.is_empty() {
        return "Unknown Author".to_string();
    }
    if authors.len() <= max_shown {
        authors.join(", ")
    } else {
        format!("{} et al.", authors[..max_shown].join(", "))
    }
}

pub fn format_csl_offline(style: &str, input: &CitationExportInput) -> String {
    let title = input.title.trim().trim_end_matches('.');
    let venue = input.venue.trim();
    let yr = effective_year(input);
    let doi = openalex::strip_doi_prefix(&input.doi);
    let doi_tail = if !doi.is_empty() {
        format!(" https://doi.org/{doi}")
    } else if !input.url.trim().is_empty() {
        format!(" {}", input.url.trim())
    } else {
        String::new()
    };

    match style {
        "nature" => {
            let authors = format_author_list_compact(&input.authors, 5);
            let venue_part = if venue.is_empty() {
                String::new()
            } else {
                format!(" {venue}.")
            };
            format!("{authors} {title}.{venue_part} ({yr}).{doi_tail}").trim().to_string()
        }
        "ieee" => {
            let authors = format_author_list_compact(&input.authors, 6);
            let venue_part = if venue.is_empty() {
                String::new()
            } else {
                format!(", {venue}")
            };
            let doi_ieee = if !doi.is_empty() {
                format!(", doi: {doi}.")
            } else {
                ".".to_string()
            };
            format!("{authors}, \"{title}\"{venue_part}, {yr}{doi_ieee}")
        }
        "vancouver" => {
            let authors = format_author_list_compact(&input.authors, 6);
            let venue_part = if venue.is_empty() {
                String::new()
            } else {
                format!(" {venue}.")
            };
            let doi_van = if !doi.is_empty() {
                format!(" doi:{doi}.")
            } else {
                String::new()
            };
            format!("{authors}. {title}.{venue_part} {yr}.{doi_van}").trim().to_string()
        }
        _ => {
            // APA 7th fallback
            let authors = format_author_list_compact(&input.authors, 7);
            let venue_part = if venue.is_empty() {
                String::new()
            } else {
                format!(" {venue}.")
            };
            format!("{authors} ({yr}). {title}.{venue_part}{doi_tail}").trim().to_string()
        }
    }
}

async fn try_crossref_csl(doi: &str, style: &str, mailto: Option<&str>) -> Option<String> {
    let clean_doi = openalex::strip_doi_prefix(doi);
    if clean_doi.is_empty() {
        return None;
    }
    let ua = match mailto.map(str::trim).filter(|s| !s.is_empty()) {
        Some(email) => format!("OrionStudio/{} (mailto:{email})", env!("CARGO_PKG_VERSION")),
        None => format!("OrionStudio/{}", env!("CARGO_PKG_VERSION")),
    };
    let client = Client::builder()
        .user_agent(ua)
        .timeout(Duration::from_secs(6))
        .build()
        .ok()?;

    let accept_header = match style {
        "bibtex" => "application/x-bibtex".to_string(),
        "apa" | "nature" | "ieee" | "vancouver" => {
            format!("text/x-bibliography; style={style}")
        }
        _ => return None,
    };

    let url = format!("https://doi.org/{}", urlencoding::encode(&clean_doi));
    let resp = client
        .get(&url)
        .header("Accept", accept_header)
        .send()
        .await
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let text = resp.text().await.ok()?;
    let trimmed = text.trim();
    if trimmed.is_empty()
        || trimmed.to_ascii_lowercase().starts_with("<!doctype")
        || trimmed.to_ascii_lowercase().starts_with("<html")
    {
        return None;
    }
    Some(trimmed.to_string())
}

/// Exports citation in `bibtex` | `ris` | `enw` | `apa` | `nature` | `ieee` | `vancouver`.
/// For CSL bibliography styles (`apa`/`nature`/`ieee`/`vancouver`) with a DOI, attempts
/// CrossRef/DOI Content Negotiation first and transparently falls back to offline formatting.
pub async fn export_citation(
    input: &CitationExportInput,
    mailto: Option<&str>,
) -> Result<CitationExportResponse> {
    let fmt = match input.format.trim().to_ascii_lowercase().as_str() {
        "bib" | "bibtex" => "bibtex",
        "ris" => "ris",
        "enw" | "endnote" => "enw",
        "apa" => "apa",
        "nature" => "nature",
        "ieee" => "ieee",
        "vancouver" => "vancouver",
        _ => "bibtex",
    };

    let ext = match fmt {
        "bibtex" => "bib",
        "ris" => "ris",
        "enw" => "enw",
        _ => "txt",
    };

    let prefer_online = input
        .prefer_online_csl
        .unwrap_or(matches!(fmt, "apa" | "nature" | "ieee" | "vancouver"));

    if prefer_online && matches!(fmt, "apa" | "nature" | "ieee" | "vancouver" | "bibtex") {
        if let Some(online) = try_crossref_csl(&input.doi, fmt, mailto).await {
            return Ok(CitationExportResponse {
                format: fmt.to_string(),
                content: online,
                file_extension: ext.to_string(),
                used_online_csl: true,
            });
        }
    }

    let content = match fmt {
        "bibtex" => format_bibtex(input),
        "ris" => format_ris(input),
        "enw" => format_enw(input),
        style => format_csl_offline(style, input),
    };

    Ok(CitationExportResponse {
        format: fmt.to_string(),
        content,
        file_extension: ext.to_string(),
        used_online_csl: false,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_input(format: &str) -> CitationExportInput {
        CitationExportInput {
            format: format.to_string(),
            title: "Attention Is All You Need".to_string(),
            authors: vec!["Ashish Vaswani".into(), "Noam Shazeer".into()],
            venue: "NeurIPS".to_string(),
            year: Some(2017),
            published_date: "2017-06-12".to_string(),
            doi: "10.48550/arXiv.1706.03762".to_string(),
            pmid: String::new(),
            arxiv_id: "1706.03762".to_string(),
            url: "https://arxiv.org/abs/1706.03762".to_string(),
            abstract_text: "The dominant sequence transduction models.".to_string(),
            prefer_online_csl: Some(false),
        }
    }

    #[test]
    fn test_bibtex_ris_enw_and_csl_offline_formatting() {
        let bib = format_bibtex(&sample_input("bibtex"));
        assert!(bib.starts_with("@article{vaswani2017attention,"));
        assert!(bib.contains("title = {{Attention Is All You Need}}"));
        assert!(bib.contains("author = {Ashish Vaswani and Noam Shazeer}"));
        assert!(bib.contains("doi = {10.48550/arXiv.1706.03762}"));

        let ris = format_ris(&sample_input("ris"));
        assert!(ris.contains("TY  - JOUR"));
        assert!(ris.contains("AU  - Ashish Vaswani"));
        assert!(ris.contains("DO  - 10.48550/arXiv.1706.03762"));
        assert!(ris.ends_with("ER  - "));

        let enw = format_enw(&sample_input("enw"));
        assert!(enw.contains("%0 Journal Article"));
        assert!(enw.contains("%T Attention Is All You Need"));
        assert!(enw.contains("%R 10.48550/arXiv.1706.03762"));

        let apa = format_csl_offline("apa", &sample_input("apa"));
        assert!(apa.contains("(2017)"));
        assert!(apa.contains("https://doi.org/10.48550/arXiv.1706.03762"));

        let ieee = format_csl_offline("ieee", &sample_input("ieee"));
        assert!(ieee.contains("\"Attention Is All You Need\""));
        assert!(ieee.contains("doi: 10.48550/arXiv.1706.03762"));
    }

    #[tokio::test]
    async fn test_export_citation_offline_mode() {
        let res = export_citation(&sample_input("nature"), None).await.unwrap();
        assert_eq!(res.format, "nature");
        assert_eq!(res.file_extension, "txt");
        assert!(!res.used_online_csl);
        assert!(res.content.contains("Ashish Vaswani"));
    }
}
