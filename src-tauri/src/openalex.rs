use std::collections::{HashMap, HashSet};
use std::time::Duration;

use anyhow::{anyhow, Context, Result};
use reqwest::Client;
use serde_json::Value;

use crate::core_models::OpenAlexAuthorCandidate;

#[derive(Debug, Clone)]
pub struct OpenAlexAuthorMetrics {
    pub h_index: i64,
    pub works_count: i64,
    pub citations_count: i64,
    pub affiliation: Option<String>,
    pub orcid: Option<String>,
}

#[derive(Debug, Clone)]
pub struct OpenAlexWorkRecord {
    pub external_id: String,
    pub title: String,
    pub authors: Vec<String>,
    pub venue: String,
    pub year: Option<i64>,
    pub published_date: String,
    pub doi: String,
    pub url: String,
    pub pdf_url: String,
    pub abstract_text: String,
}

/// Extended OpenAlex author search result carrying medical-domain metadata & name alternatives
/// (useful when bridging Chinese-script scholars to their English PubMed/OpenAlex profiles).
#[derive(Debug, Clone)]
pub struct OpenAlexAuthorEnriched {
    pub candidate: OpenAlexAuthorCandidate,
    pub all_affiliations: Vec<String>,
    pub name_alternatives: Vec<String>,
    pub is_biomedical: bool,
}

fn build_client(timeout_secs: u64, mailto: Option<&str>) -> Result<Client> {
    let ua = match mailto.map(str::trim).filter(|s| !s.is_empty()) {
        Some(email) => format!("OrionStudio/{} (mailto:{email})", env!("CARGO_PKG_VERSION")),
        None => format!("OrionStudio/{}", env!("CARGO_PKG_VERSION")),
    };
    Client::builder()
        .user_agent(ua)
        .timeout(Duration::from_secs(timeout_secs))
        .build()
        .context("Failed to construct reqwest HTTP client")
}

fn append_mailto(url: &str, mailto: Option<&str>) -> String {
    match mailto.map(str::trim).filter(|s| !s.is_empty()) {
        Some(email) => {
            let sep = if url.contains('?') { '&' } else { '?' };
            format!("{url}{sep}mailto={}", urlencoding::encode(email))
        }
        None => url.to_string(),
    }
}

pub fn short_openalex_id(raw: &str) -> String {
    let trimmed = raw.trim().trim_end_matches('/');
    if let Some(idx) = trimmed.rfind('/') {
        let tail = &trimmed[idx + 1..];
        if tail.starts_with('A')
            || tail.starts_with('W')
            || tail.starts_with('S')
            || tail.starts_with('I')
        {
            return tail.to_string();
        }
    }
    trimmed.to_string()
}

pub fn short_orcid(raw: &str) -> String {
    let trimmed = raw.trim().trim_end_matches('/');
    let stripped = [
        "https://orcid.org/",
        "http://orcid.org/",
        "orcid.org/",
    ]
    .iter()
    .find_map(|prefix| trimmed.strip_prefix(prefix))
    .unwrap_or(trimmed);
    // Reject placeholder ORCID (e.g., 0000-0000-0000-0000)
    if stripped == "0000-0000-0000-0000" {
        return String::new();
    }
    stripped.to_string()
}

pub fn strip_doi_prefix(raw: &str) -> String {
    let trimmed = raw.trim();
    for prefix in [
        "https://doi.org/",
        "http://doi.org/",
        "https://dx.doi.org/",
        "http://dx.doi.org/",
        "doi:",
        "DOI:",
    ] {
        if let Some(rest) = trimmed.strip_prefix(prefix) {
            return rest.trim().to_string();
        }
    }
    trimmed.to_string()
}

fn contains_cjk(s: &str) -> bool {
    s.chars()
        .any(|c| ('\u{4E00}'..='\u{9FFF}').contains(&c) || ('\u{3400}'..='\u{4DBF}').contains(&c))
}

fn extract_orcid_like(input: &str) -> Option<String> {
    let clean = short_orcid(input);
    let b = clean.as_bytes();
    if b.len() == 19
        && b[4] == b'-'
        && b[9] == b'-'
        && b[14] == b'-'
        && b[0..4].iter().all(|c| c.is_ascii_digit())
        && b[5..9].iter().all(|c| c.is_ascii_digit())
        && b[10..14].iter().all(|c| c.is_ascii_digit())
        && b[15..18].iter().all(|c| c.is_ascii_digit())
        && (b[18].is_ascii_digit() || b[18] == b'X' || b[18] == b'x')
    {
        return Some(clean.to_ascii_uppercase());
    }
    None
}

fn is_middle_initial(tok: &str) -> bool {
    let has_dot = tok.ends_with('.');
    let clean = tok.trim_matches(|c: char| c == '.' || c == '-');
    if clean.is_empty() || !clean.chars().all(|c| c.is_ascii_alphabetic()) {
        return false;
    }
    clean.len() == 1
        || (clean.len() == 2 && (has_dot || clean.chars().all(|c| c.is_ascii_uppercase())))
}

/// Splits a free-text query such as `"Alice Smith Stanford"` or `"Wei Chen, Yale"`
/// into `(author_name, optional_context_hint)`.
pub fn split_name_and_context(query: &str) -> (String, Option<String>) {
    let trimmed = query.trim();
    for sep in [',', '，', '|', '/', ';', '；'] {
        if let Some((left, right)) = trimmed.split_once(sep) {
            let l = left.trim();
            let r = right.trim();
            if !l.is_empty() && !r.is_empty() {
                return (l.to_string(), Some(r.to_string()));
            }
        }
    }

    let tokens: Vec<&str> = trimmed.split_whitespace().collect();
    if tokens.len() >= 3 {
        if tokens.len() == 3 && is_middle_initial(tokens[1]) {
            return (trimmed.to_string(), None);
        }
        let split_at = if tokens.len() >= 4 && is_middle_initial(tokens[1]) {
            3
        } else {
            2
        };
        return (
            tokens[..split_at].join(" "),
            Some(tokens[split_at..].join(" ")),
        );
    }
    (trimmed.to_string(), None)
}

/// Filters out obvious institutional-name pollution in OpenAlex Chinese searches
/// (e.g. institutional entity names returned as authors).
fn looks_like_cjk_institution_noise(display_name: &str) -> bool {
    let trimmed = display_name.trim();
    if !contains_cjk(trimmed) {
        return false;
    }
    let cjk_count = trimmed
        .chars()
        .filter(|c| ('\u{4E00}'..='\u{9FFF}').contains(c))
        .count();
    if cjk_count >= 6 {
        return true;
    }
    for noise in ["大学", "学院", "医院", "研究", "中心", "局", "部", "委", "协会", "公司"] {
        if trimmed.contains(noise) {
            return true;
        }
    }
    false
}

// ============================================================
// Strict Author Name Matching, Affiliation Overlap & Non-Paper Filtering
// ============================================================

/// Confidence tier of matching two academic author names.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum AuthorNameMatch {
    None = 0,
    /// Surname matches and one side is initial(s) compatible with the other side's given name
    /// (e.g. `"X. Chen"` <-> `"Xin Chen"`, `"W.-M. Lin"` / `"WM Lin"` <-> `"Wei-Ming Lin"`).
    InitialOnly = 1,
    /// Surname & exact first name match; one side carries a full Western middle name
    /// (e.g. `"David Miller"` <-> `"David John Miller"`).
    MiddleNameExpanded = 2,
    /// Surname & exact first name match with compatible single-letter middle initial
    /// (e.g. `"David J. Miller"` <-> `"David Miller"` / `"David John Miller"`).
    Strong = 3,
    /// Exact normalized full-name match (case, diacritics, hyphen/space collapse in given name,
    /// `"Last, First"` comma syntax, and 2-token Western/Chinese order swap).
    Exact = 4,
}

/// Context describing a tracked scholar for OpenAlex/PubMed profile and work verification.
#[derive(Debug, Clone, Copy, Default)]
pub struct ScholarMatchContext<'a> {
    pub openalex_id: Option<&'a str>,
    pub name: &'a str,
    pub orcid: Option<&'a str>,
    pub affiliation: Option<&'a str>,
    pub research_focus: Option<&'a str>,
}

fn fold_diacritics_char(c: char) -> char {
    match c {
        'à' | 'á' | 'â' | 'ã' | 'ä' | 'å' | 'ā' | 'ă' | 'ą' | 'À' | 'Á' | 'Â' | 'Ã' | 'Ä'
        | 'Å' | 'Ā' | 'Ă' | 'Ą' => 'a',
        'ç' | 'ć' | 'č' | 'Ç' | 'Ć' | 'Č' => 'c',
        'ď' | 'đ' | 'Ď' | 'Đ' => 'd',
        'è' | 'é' | 'ê' | 'ë' | 'ē' | 'ĕ' | 'ė' | 'ę' | 'ě' | 'È' | 'É' | 'Ê' | 'Ë' | 'Ē'
        | 'Ĕ' | 'Ė' | 'Ę' | 'Ě' => 'e',
        'ğ' | 'ģ' | 'Ğ' | 'Ģ' => 'g',
        'ì' | 'í' | 'î' | 'ï' | 'ĩ' | 'ī' | 'į' | 'ı' | 'Ì' | 'Í' | 'Î' | 'Ï' | 'Ĩ' | 'Ī'
        | 'Į' | 'İ' => 'i',
        'ķ' | 'Ķ' => 'k',
        'ĺ' | 'ļ' | 'ľ' | 'ł' | 'Ĺ' | 'Ļ' | 'Ľ' | 'Ł' => 'l',
        'ñ' | 'ń' | 'ņ' | 'ň' | 'Ñ' | 'Ń' | 'Ņ' | 'Ň' => 'n',
        'ò' | 'ó' | 'ô' | 'õ' | 'ö' | 'ø' | 'ō' | 'ő' | 'Ò' | 'Ó' | 'Ô' | 'Õ' | 'Ö' | 'Ø'
        | 'Ō' | 'Ő' => 'o',
        'ŕ' | 'ŗ' | 'ř' | 'Ŕ' | 'Ŗ' | 'Ř' => 'r',
        'ś' | 'ş' | 'š' | 'Ś' | 'Ş' | 'Š' => 's',
        'ţ' | 'ť' | 'Ţ' | 'Ť' => 't',
        'ù' | 'ú' | 'û' | 'ü' | 'ũ' | 'ū' | 'ů' | 'ű' | 'ų' | 'Ù' | 'Ú' | 'Û' | 'Ü' | 'Ũ'
        | 'Ū' | 'Ů' | 'Ű' | 'Ų' => 'u',
        'ý' | 'ÿ' | 'Ý' | 'Ÿ' => 'y',
        'ź' | 'ż' | 'ž' | 'Ź' | 'Ż' | 'Ž' => 'z',
        '\u{2010}' | '\u{2011}' | '\u{2012}' | '\u{2013}' | '\u{2014}' | '\u{2015}'
        | '\u{2212}' | '\u{FE58}' | '\u{FE63}' | '\u{FF0D}' => '-',
        _ => c.to_ascii_lowercase(),
    }
}

pub fn fold_latin_ascii(s: &str) -> String {
    s.chars().map(fold_diacritics_char).collect()
}

fn alpha_only_folded(s: &str) -> String {
    s.chars()
        .map(fold_diacritics_char)
        .filter(|c| c.is_ascii_alphanumeric())
        .collect()
}

fn normalize_cjk_exact(s: &str) -> String {
    s.chars()
        .filter(|c| !c.is_whitespace() && !c.is_ascii_punctuation() && *c != '·' && *c != '・')
        .flat_map(|c| c.to_lowercase())
        .collect()
}

#[derive(Debug, Clone)]
struct ParsedNameForm {
    given_parts: Vec<String>,
    given_joined: String,
    surname: String,
    has_hyphen_in_given: bool,
    single_token_allcaps_initials: bool,
    strict_only: bool,
}

impl ParsedNameForm {
    fn is_initials_only(&self) -> bool {
        if self.given_parts.is_empty() {
            return false;
        }
        self.given_parts.iter().all(|p| p.len() == 1)
            || (self.given_parts.len() == 1 && self.single_token_allcaps_initials)
    }

    fn initials_chars(&self) -> Vec<char> {
        if self.given_parts.len() == 1 && self.single_token_allcaps_initials {
            self.given_parts[0].chars().collect()
        } else {
            self.given_parts
                .iter()
                .filter_map(|p| p.chars().next())
                .collect()
        }
    }
}

fn is_name_suffix(tok_lc: &str) -> bool {
    matches!(
        tok_lc,
        "jr" | "sr" | "ii" | "iii" | "iv" | "md" | "phd" | "dr" | "prof"
    )
}

fn is_surname_particle(tok_lc: &str) -> bool {
    matches!(
        tok_lc,
        "van" | "von" | "de" | "del" | "della" | "der" | "den" | "la" | "le" | "da" | "di" | "du"
            | "st" | "saint" | "mc" | "mac"
    )
}

fn clean_raw_name_tokens(raw: &str) -> Vec<(String, bool)> {
    // Normalize unicode dashes -> '-', dots -> space (so "M.K. Weber" & "David J.Miller" tokenize cleanly)
    let normalized_dashes: String = raw
        .chars()
        .map(|c| match c {
            '\u{2010}' | '\u{2011}' | '\u{2012}' | '\u{2013}' | '\u{2014}' | '\u{2015}'
            | '\u{2212}' | '\u{FE58}' | '\u{FE63}' | '\u{FF0D}' => '-',
            '.' => ' ',
            _ => c,
        })
        .collect();

    let mut alpha_count = 0usize;
    let mut upper_count = 0usize;
    for c in normalized_dashes.chars() {
        if c.is_alphabetic() {
            alpha_count += 1;
            if c.is_uppercase() {
                upper_count += 1;
            }
        }
    }
    let whole_all_caps = alpha_count >= 2 && alpha_count == upper_count;

    let mut out: Vec<(String, bool)> = Vec::new();
    for piece in normalized_dashes.split_whitespace() {
        let trimmed = piece.trim_matches(|c: char| !c.is_alphanumeric() && c != '-');
        let trimmed = trimmed.trim_matches('-');
        if trimmed.is_empty() {
            continue;
        }
        let is_2char_allcaps_init = !whole_all_caps
            && trimmed.len() == 2
            && trimmed.chars().all(|c| c.is_ascii_uppercase());
        let folded = fold_latin_ascii(trimmed);
        let cleaned: String = folded
            .chars()
            .filter(|c| c.is_ascii_alphanumeric() || *c == '-')
            .collect();
        let cleaned = cleaned.trim_matches('-').to_string();
        if !cleaned.is_empty() {
            out.push((cleaned, is_2char_allcaps_init));
        }
    }
    while out.len() >= 3 && is_name_suffix(&out.last().unwrap().0) {
        out.pop();
    }
    while out.len() >= 3 && matches!(out.first().unwrap().0.as_str(), "dr" | "prof") {
        out.remove(0);
    }
    out
}

fn build_name_form(
    given_raw: &[(String, bool)],
    surname_raw: &str,
    strict_only: bool,
) -> Option<ParsedNameForm> {
    let surname = alpha_only_folded(surname_raw);
    if surname.is_empty() || given_raw.is_empty() {
        return None;
    }
    let mut given_parts: Vec<String> = Vec::new();
    let mut has_hyphen = false;
    for (tok, _) in given_raw {
        if tok.contains('-') {
            has_hyphen = true;
            for sub in tok.split('-') {
                let clean = alpha_only_folded(sub);
                if !clean.is_empty() {
                    given_parts.push(clean);
                }
            }
        } else {
            let clean = alpha_only_folded(tok);
            if !clean.is_empty() {
                given_parts.push(clean);
            }
        }
    }
    if given_parts.is_empty() {
        return None;
    }
    let single_token_allcaps_initials = given_raw.len() == 1 && given_raw[0].1;
    let given_joined = given_parts.concat();
    Some(ParsedNameForm {
        given_parts,
        given_joined,
        surname,
        has_hyphen_in_given: has_hyphen,
        single_token_allcaps_initials,
        strict_only,
    })
}

fn parse_latin_name_forms(raw: &str) -> Vec<ParsedNameForm> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || contains_cjk(trimmed) {
        return Vec::new();
    }

    // Comma-separated "Last, First [Middle]" form is unambiguous
    if let Some((left, right)) = trimmed.split_once(',') {
        let left_toks = clean_raw_name_tokens(left);
        let right_toks = clean_raw_name_tokens(right);
        if !left_toks.is_empty() && !right_toks.is_empty() {
            let surname_joined: String = left_toks.iter().map(|(s, _)| s.as_str()).collect();
            let mut forms = Vec::new();
            if let Some(f) = build_name_form(&right_toks, &surname_joined, false) {
                forms.push(f);
            }
            return forms;
        }
    }

    let tokens = clean_raw_name_tokens(trimmed);
    if tokens.len() < 2 {
        return Vec::new();
    }

    let mut forms = Vec::new();
    match tokens.as_slice() {
        [t0, t1] => {
            // Standard Western / Pinyin: "First Last" — a surname is never a 1-letter initial ("F")
            // or a mixed-case 2-letter ALL-CAPS initial pair ("DJ", "WM", "MK").
            if t1.0.len() >= 2 && !t1.1 {
                if let Some(f) = build_name_form(&[t0.clone()], &t1.0, false) {
                    forms.push(f);
                }
            }
            // Chinese / PubMed reversed order: "Last First" or "Last Initials" (e.g. "Chen Xin", "Weber F", "Miller DJ")
            if !t1.0.is_empty() && !t0.1 && t0.0.len() >= 2 {
                if let Some(f) = build_name_form(&[t1.clone()], &t0.0, false) {
                    forms.push(f);
                }
            }
        }
        _ => {
            let last_idx = tokens.len() - 1;
            // Standard Western: given = tokens[..last], surname = tokens[last]
            if let Some(f) = build_name_form(&tokens[..last_idx], &tokens[last_idx].0, false) {
                forms.push(f);
            }
            // Compound European surname with particle (e.g. "Jan van der Berg")
            if tokens.len() >= 3 && is_surname_particle(&tokens[last_idx - 1].0) {
                let mut start = last_idx - 1;
                while start > 1 && is_surname_particle(&tokens[start - 1].0) {
                    start -= 1;
                }
                let compound_surname: String =
                    tokens[start..].iter().map(|(s, _)| s.as_str()).collect();
                if let Some(f) = build_name_form(&tokens[..start], &compound_surname, false) {
                    forms.push(f);
                }
            }
            // 3-token Chinese/PubMed reversed order: "Lin Wei Ming" or "Weber Martin K"
            if tokens.len() == 3 && !tokens[0].0.contains('-') && tokens[0].0.len() >= 2 {
                let is_last_first_mi = tokens[2].0.len() == 1 && tokens[1].0.len() >= 2;
                if let Some(f) = build_name_form(&tokens[1..], &tokens[0].0, !is_last_first_mi) {
                    forms.push(f);
                }
            }
        }
    }

    forms
}

fn initials_match_full(inits: &[char], full: &ParsedNameForm) -> bool {
    if inits.is_empty() || full.given_parts.is_empty() {
        return false;
    }
    match inits.len() {
        1 => full.given_parts[0].starts_with(inits[0]),
        2 => {
            if full.given_parts.len() >= 2 {
                full.given_parts[0].starts_with(inits[0])
                    && full.given_parts[1].starts_with(inits[1])
            } else {
                let word = &full.given_parts[0];
                // Joined 2-syllable Pinyin like "weiming" (WM), "meiling" (ML), "xinyi" (XY).
                // Must NOT match short 1-syllable names like "xin" against "XY"!
                word.starts_with(inits[0])
                    && word.len() >= 5
                    && word[1..].chars().any(|c| c == inits[1])
            }
        }
        n => {
            full.given_parts.len() >= n
                && inits
                    .iter()
                    .zip(full.given_parts.iter())
                    .all(|(ch, part)| part.starts_with(*ch))
        }
    }
}

fn compare_name_forms(a: &ParsedNameForm, b: &ParsedNameForm) -> AuthorNameMatch {
    if a.surname != b.surname {
        return AuthorNameMatch::None;
    }
    let a_init = a.is_initials_only();
    let b_init = b.is_initials_only();

    if a_init && b_init {
        return if a.initials_chars() == b.initials_chars() {
            AuthorNameMatch::InitialOnly
        } else {
            AuthorNameMatch::None
        };
    }

    if a_init || b_init {
        if a.strict_only || b.strict_only {
            return AuthorNameMatch::None;
        }
        let (init_form, full_form) = if a_init { (a, b) } else { (b, a) };
        return if initials_match_full(&init_form.initials_chars(), full_form) {
            AuthorNameMatch::InitialOnly
        } else {
            AuthorNameMatch::None
        };
    }

    // Both sides have full given names:
    // 1. Exact joined match (handles "Wei-Ming" == "Weiming" == "Wei Ming")
    if a.given_joined == b.given_joined {
        return AuthorNameMatch::Exact;
    }

    if a.strict_only || b.strict_only {
        return AuthorNameMatch::None;
    }

    // Hyphenated compound given names (e.g. "Xin-Yi", "Ming-Xin", "Wei-Ping") are ONE given name,
    // never "first + optional middle initial".
    if a.has_hyphen_in_given || b.has_hyphen_in_given {
        return AuthorNameMatch::None;
    }

    // 2. Same exact first name + compatible single-letter middle initial
    //    (e.g. "David J" <-> "David John", "David J" <-> "David", "Martin K" <-> "Martin")
    if a.given_parts[0] == b.given_parts[0] {
        let first_len = a.given_parts[0].len();
        match (a.given_parts.len(), b.given_parts.len()) {
            (1, 2) | (2, 1) => {
                let extra = if a.given_parts.len() == 2 {
                    &a.given_parts[1]
                } else {
                    &b.given_parts[1]
                };
                if extra.len() == 1 {
                    return AuthorNameMatch::Strong;
                }
                // Full Western middle name (e.g. "David Miller" <-> "David John Miller").
                // Rejects short Pinyin pairs like "Xin" vs "Xin Yi" / "Xin De" / "Wei" vs "Wei Ping".
                if first_len >= 4 && extra.len() >= 4 {
                    return AuthorNameMatch::MiddleNameExpanded;
                }
            }
            (2, 2) => {
                let ma = &a.given_parts[1];
                let mb = &b.given_parts[1];
                if (ma.len() == 1 && mb.starts_with(ma.as_str()))
                    || (mb.len() == 1 && ma.starts_with(mb.as_str()))
                {
                    return AuthorNameMatch::Strong;
                }
            }
            _ => {
                if a.given_parts.len() >= 2 && b.given_parts.len() >= 2 {
                    let ma = &a.given_parts[1];
                    let mb = &b.given_parts[1];
                    if ma == mb
                        || (ma.len() == 1 && mb.starts_with(ma.as_str()))
                        || (mb.len() == 1 && ma.starts_with(mb.as_str()))
                    {
                        return AuthorNameMatch::Strong;
                    }
                }
            }
        }
    }

    AuthorNameMatch::None
}

/// Strictly matches two academic author names without prefix/substring collisions.
/// - `"Xin Chen"` matches `"Xin Chen"`, `"Chen Xin"`, `"Chen, Xin"`, `"XIN CHEN"` (`Exact`),
///   and `"X. Chen"` (`InitialOnly`).
/// - `"Xin Chen"` NEVER matches `"Xinyi Chen"`, `"Xin-Yi Chen"`, `"Xin Yi Chen"`,
///   `"Shuchang Chen"`, `"Yuxin Chen"`, `"Ming-Xin Chen"`, `"Lixin Chen"`, or `"X. Y. Chen"`.
/// - Handles hyphenation (`"Wei-Ming Lin"` == `"Weiming Lin"`),
///   middle initials (`"David J. Miller"` <-> `"David Miller"` / `"David John Miller"`),
///   and CJK exact matching.
pub fn match_author_names(a: &str, b: &str) -> AuthorNameMatch {
    let ta = a.trim();
    let tb = b.trim();
    if ta.is_empty() || tb.is_empty() {
        return AuthorNameMatch::None;
    }

    let a_cjk = contains_cjk(ta);
    let b_cjk = contains_cjk(tb);
    if a_cjk || b_cjk {
        if a_cjk && b_cjk && normalize_cjk_exact(ta) == normalize_cjk_exact(tb) {
            return AuthorNameMatch::Exact;
        }
        return AuthorNameMatch::None;
    }

    let forms_a = parse_latin_name_forms(ta);
    let forms_b = parse_latin_name_forms(tb);
    if forms_a.is_empty() || forms_b.is_empty() {
        let sa = alpha_only_folded(ta);
        let sb = alpha_only_folded(tb);
        if !sa.is_empty() && sa == sb {
            return AuthorNameMatch::Exact;
        }
        return AuthorNameMatch::None;
    }

    let mut best = AuthorNameMatch::None;
    for fa in &forms_a {
        for fb in &forms_b {
            let m = compare_name_forms(fa, fb);
            if m > best {
                best = m;
                if best == AuthorNameMatch::Exact {
                    return best;
                }
            }
        }
    }
    best
}

/// Extracts an embedded Latin person name from a mixed CJK+Latin scholar name
/// (e.g. `"陈新 (Xin Chen)"`, `"林伟明 · Wei-Ming Lin"`, `"陈新 / Xin Chen"` -> `Some("Xin Chen")`).
/// Returns `Some(trimmed)` when input is already Latin-only, or `None` for pure CJK names.
pub fn extract_latin_name_from_scholar(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if !contains_cjk(trimmed) {
        return Some(trimmed.to_string());
    }

    let latin_only: String = trimmed
        .chars()
        .map(|c| {
            if c.is_ascii_alphabetic() || matches!(c, ' ' | '-' | '.' | ',') {
                c
            } else if matches!(
                c,
                '\u{2010}'
                    | '\u{2011}'
                    | '\u{2012}'
                    | '\u{2013}'
                    | '\u{2014}'
                    | '\u{2015}'
                    | '\u{2212}'
                    | '\u{FE58}'
                    | '\u{FE63}'
                    | '\u{FF0D}'
            ) {
                '-'
            } else {
                ' '
            }
        })
        .collect();

    let tokens: Vec<String> = latin_only
        .split_whitespace()
        .map(|t| t.trim_matches(|c: char| !c.is_ascii_alphabetic() && c != '-' && c != '.'))
        .map(|t| t.trim_matches('-'))
        .filter(|t| !t.is_empty() && t.chars().any(|c| c.is_ascii_alphabetic()))
        .map(String::from)
        .collect();

    // Require at least 2 name tokens (ignoring pure suffix like "MD"/"PhD") so "陈新 MD" stays None
    let meaningful_count = tokens
        .iter()
        .filter(|t| !is_name_suffix(&t.trim_matches('.').to_ascii_lowercase()))
        .count();
    if meaningful_count < 2 {
        return None;
    }
    Some(tokens.join(" "))
}

/// Returns `true` if `raw` is a full Latin person name (2+ tokens, not initials-only).
pub fn is_full_latin_name(raw: &str) -> bool {
    let forms = parse_latin_name_forms(raw);
    !forms.is_empty() && forms.iter().any(|f| !f.is_initials_only())
}

/// Matches a queried scholar name against an OpenAlex author's `display_name` and `name_alternatives`.
/// Crucial anti-pollution guard: if `display_name` is already a full Latin name that explicitly
/// contradicts `query_name` (e.g. `display_name = "Xinyi Chen"` vs `query = "Xin Chen"`),
/// initial-only alternatives like `"X. Chen"` in `name_alternatives` are NOT allowed to rescue it.
pub fn match_scholar_to_openalex_author(
    query_name: &str,
    display_name: &str,
    name_alternatives: &[String],
) -> AuthorNameMatch {
    let disp_match = match_author_names(query_name, display_name);
    if disp_match >= AuthorNameMatch::MiddleNameExpanded {
        return disp_match;
    }

    if !contains_cjk(query_name) && is_full_latin_name(display_name) && disp_match == AuthorNameMatch::None {
        return AuthorNameMatch::None;
    }

    let mut best = disp_match;
    for alt in name_alternatives {
        let m = match_author_names(query_name, alt);
        if m > best {
            best = m;
        }
    }
    best
}

// ============================================================
// Institution Anchor Extraction, Affiliation Overlap & Domain Checks
// ============================================================

fn strip_affiliation_email_local(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let lower = trimmed.to_ascii_lowercase();
    let cut_pos = [
        "electronic address:",
        "e-mail:",
        "email:",
        "; email",
        ". email",
    ]
    .iter()
    .filter_map(|m| lower.find(m))
    .min();
    let without_email = match cut_pos {
        Some(pos) => &trimmed[..pos],
        None => trimmed,
    };
    without_email
        .trim()
        .trim_end_matches(|c: char| matches!(c, '.' | ',' | ';' | ':'))
        .trim()
        .to_string()
}

/// Extracts up to 3 concise institution queries (e.g. `"Pacific General Hospital"`, `"Stanford University"`)
/// from a verbose affiliation string like `"Department of Oncology, Pacific General Hospital, Stanford University, Palo Alto, USA"`.
pub fn extract_institution_search_queries(raw_affiliation: &str) -> Vec<String> {
    let cleaned = strip_affiliation_email_local(raw_affiliation);
    if cleaned.is_empty() {
        return Vec::new();
    }

    const INST_HINTS: &[&str] = &[
        "university",
        "universite",
        "hospital",
        "hopital",
        "college",
        "institute",
        "medical",
        "clinic",
        "academy",
        "school of medicine",
        "scripps",
        "mayo",
        "harvard",
        "stanford",
        "yale",
        "oxford",
        "cambridge",
        "mit",
        "inserm",
        "nih",
        "cnrs",
        "west china",
        "peking union",
        "tsinghua",
        "fudan",
        "peking",
    ];

    let mut primary: Vec<String> = Vec::new();
    let mut secondary: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();

    for raw_seg in cleaned.split([',', ';', '|', '/']) {
        let seg = raw_seg
            .trim()
            .trim_end_matches("...")
            .trim_matches(|c: char| matches!(c, '.' | ',' | ';' | ':'))
            .trim();
        if seg.len() < 4 || seg.chars().all(|c| c.is_ascii_digit() || c.is_whitespace()) {
            continue;
        }
        let lc = fold_latin_ascii(seg);
        let is_dept = lc.starts_with("department of ")
            || lc.starts_with("dept of ")
            || lc.starts_with("dept. of ")
            || lc.starts_with("division of ")
            || lc.starts_with("section of ")
            || lc.starts_with("service de ")
            || lc.starts_with("key laboratory")
            || lc.starts_with("state key laboratory");
        if is_dept {
            continue;
        }
        if INST_HINTS.iter().any(|h| lc.contains(h)) {
            if seen.insert(lc.clone()) {
                primary.push(seg.to_string());
            }
            // If segment has "... Affiliated Hospital of X University", also extract "X University".
            // Slice `lc` (not `seg`) so multi-byte UTF-8 diacritics/dashes never cause byte-offset panics.
            if let Some(pos) = lc.find(" of ") {
                let tail_lc = lc[pos + 4..].trim();
                if tail_lc.len() >= 6
                    && INST_HINTS.iter().any(|h| tail_lc.contains(h))
                    && seen.insert(tail_lc.to_string())
                {
                    secondary.push(tail_lc.to_string());
                }
            }
        }
    }

    let mut out = primary;
    out.extend(secondary);
    if out.is_empty() && cleaned.split_whitespace().count() <= 6 {
        out.push(cleaned);
    }
    out.truncate(3);
    out
}

pub fn distinctive_institution_tokens(aff: &str) -> HashSet<String> {
    const STOP: &[&str] = &[
        "department",
        "dept",
        "division",
        "section",
        "service",
        "center",
        "centre",
        "school",
        "faculty",
        "college",
        "institute",
        "institution",
        "medicine",
        "medical",
        "health",
        "clinical",
        "science",
        "sciences",
        "research",
        "laboratory",
        "lab",
        "key",
        "state",
        "national",
        "provincial",
        "municipal",
        "public",
        "china",
        "chinese",
        "usa",
        "france",
        "australia",
        "germany",
        "japan",
        "korea",
        "canada",
        "italy",
        "spain",
        "united",
        "states",
        "kingdom",
        "california",
        "of",
        "the",
        "and",
        "for",
        "in",
        "at",
        "to",
        "de",
        "du",
        "la",
        "le",
        "affiliated",
        "first",
        "second",
        "third",
        "fourth",
        "fifth",
        "sixth",
        "people",
        "peoples",
        "general",
        "hospital",
        "hopital",
        "university",
        "universite",
        "clinic",
        "academy",
        "surgery",
        "surgical",
        "orthopedic",
        "orthopedics",
        "orthopaedic",
        "orthopaedics",
        "sports",
        "rehabilitation",
        "road",
        "street",
        "avenue",
        "district",
        "city",
        "province",
    ];
    let clean = strip_affiliation_email_local(aff);
    fold_latin_ascii(&clean)
        .split(|c: char| !c.is_ascii_alphanumeric())
        .map(String::from)
        .filter(|w| {
            w.len() >= 3
                && !STOP.contains(&w.as_str())
                && !w.chars().all(|c| c.is_ascii_digit())
        })
        .collect()
}

/// Computes normalized overlap score (0.0..=1.0) between two affiliation strings,
/// handling verbose department+city strings vs concise OpenAlex institution names.
pub fn affiliation_overlap_score(a: &str, b: &str) -> f64 {
    let ca = fold_latin_ascii(&strip_affiliation_email_local(a));
    let cb = fold_latin_ascii(&strip_affiliation_email_local(b));
    if ca.is_empty() || cb.is_empty() {
        return 0.0;
    }

    // 1. Direct multi-word institution anchor containment (require >= 2 words so bare city names never falsely score 1.0)
    let anchors_a = extract_institution_search_queries(a);
    let anchors_b = extract_institution_search_queries(b);
    for aa in &anchors_a {
        let la = fold_latin_ascii(aa);
        if la.len() >= 8 && la.split_whitespace().count() >= 2 && cb.contains(&la) {
            return 1.0;
        }
    }
    for ab in &anchors_b {
        let lb = fold_latin_ascii(ab);
        if lb.len() >= 8 && lb.split_whitespace().count() >= 2 && ca.contains(&lb) {
            return 1.0;
        }
    }

    // 2. Distinctive token overlap
    let ta = distinctive_institution_tokens(a);
    let tb = distinctive_institution_tokens(b);
    if ta.is_empty() || tb.is_empty() {
        return 0.0;
    }
    let inter = ta.intersection(&tb).count() as f64;
    if inter == 0.0 {
        return 0.0;
    }
    let min_len = ta.len().min(tb.len()) as f64;
    let mut score = inter / min_len;

    // Penalize single-city-token overlap when one side is a Medical University / Hospital
    // and the other is a non-medical comprehensive university (e.g. "Department of Cardiology,
    // Harbor Medical University" vs "Harbor University"). Genuine same-university hospitals
    // (e.g. "Stanford University Hospital" vs "Stanford University") already returned 1.0 in Step 1.
    if inter == 1.0 && (ta.len() == 1 || tb.len() == 1) {
        let a_med = ca.contains("medical") || ca.contains("hospital") || ca.contains("medicine");
        let b_med = cb.contains("medical") || cb.contains("hospital") || cb.contains("medicine");
        if a_med != b_med {
            score *= 0.35;
        }
    }
    score
}

/// Returns `true` when affiliation / research focus text clearly denotes a biomedical/clinical scholar.
pub fn text_suggests_biomedical(text: &str) -> bool {
    let lc = fold_latin_ascii(text);
    const HINTS: &[&str] = &[
        "hospital",
        "medical",
        "medicine",
        "clinic",
        "clinical",
        "orthop",
        "sports medicine",
        "arthroscop",
        "arthroplast",
        "osteoarthr",
        "rotator cuff",
        "menisc",
        "cartilage",
        "synov",
        "chondroc",
        "surgery",
        "surgical",
        "oncolog",
        "cardiolog",
        "neurolog",
        "immunolog",
        "dermatol",
        "nephrol",
        "hepatol",
        "endocrinol",
        "hematol",
        "gastroenterol",
        "pulmonol",
        "pediatr",
        "gynecol",
        "obstetr",
        "ophthalm",
        "anesthes",
        "radiolog",
        "patholog",
        "pharmacol",
        "rheumatol",
        "biomed",
        "cancer",
        "tumor",
        "tumour",
        "bone",
        "spine",
        "trauma",
        "musculoskeletal",
        "医院",
        "医科",
        "医学",
        "骨科",
        "运动医学",
        "临床",
        "外科",
        "内科",
    ];
    HINTS.iter().any(|h| lc.contains(h))
}

/// Detects non-paper data/code repositories (Figshare, Zenodo, Dryad, GitHub, etc.)
/// while explicitly preserving academic preprint servers (bioRxiv, medRxiv, arXiv, Research Square, etc.).
pub fn is_excluded_data_or_code_repository(venue: &str, doi: &str, url: &str) -> bool {
    let v_lc = venue.trim().to_ascii_lowercase();
    let d_lc = strip_doi_prefix(doi).to_ascii_lowercase();
    let u_lc = url.trim().to_ascii_lowercase();

    if v_lc.contains("preprint")
        || v_lc.contains("biorxiv")
        || v_lc.contains("medrxiv")
        || v_lc.contains("arxiv")
        || v_lc.contains("research square")
        || v_lc.contains("ssrn")
    {
        return false;
    }

    const REPO_VENUES: &[&str] = &[
        "figshare",
        "zenodo",
        "dryad",
        "mendeley data",
        "harvard dataverse",
        "dataverse",
        "code ocean",
        "ieee dataport",
        "science data bank",
        "github",
        "gitlab",
        "bitbucket",
        "kaggle",
        "open science framework",
        "osf.io",
    ];
    if REPO_VENUES.iter().any(|r| v_lc.contains(r)) {
        return true;
    }

    const REPO_DOI_PREFIXES: &[&str] = &[
        "10.6084/m9.figshare",
        "10.6084/m9.",
        "10.5281/zenodo",
        "10.5061/dryad",
        "10.17632/",
        "10.7910/dvn",
        "10.24433/co.",
        "10.21227/",
    ];
    if REPO_DOI_PREFIXES.iter().any(|p| d_lc.starts_with(p)) {
        return true;
    }

    const REPO_URL_HOSTS: &[&str] = &[
        "figshare.com",
        "zenodo.org",
        "datadryad.org",
        "data.mendeley.com",
        "dataverse.harvard.edu",
        "codeocean.com",
        "github.com/",
        "gitlab.com/",
    ];
    if REPO_URL_HOSTS.iter().any(|h| u_lc.contains(h)) {
        return true;
    }

    false
}

/// Returns `true` when an OpenAlex work JSON represents a non-paper artifact (dataset, software/code,
/// paratext, Figshare/Zenodo repository upload, conference abstract, erratum, retracted entry, etc.).
pub fn is_excluded_non_paper_work(w: &Value) -> bool {
    if w.get("is_paratext").and_then(Value::as_bool) == Some(true) {
        return true;
    }
    if w.get("is_retracted").and_then(Value::as_bool) == Some(true) {
        return true;
    }

    let work_type = w
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    if matches!(
        work_type.as_str(),
        "dataset"
            | "software"
            | "paratext"
            | "supplementary-materials"
            | "peer-review"
            | "erratum"
            | "retraction"
            | "grant"
            | "component"
            | "libguides"
            | "standard"
            | "conference-abstract"
            | "proceedings-abstract"
            | "other"
    ) {
        return true;
    }

    let type_crossref = w
        .get("type_crossref")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    if matches!(
        type_crossref.as_str(),
        "dataset"
            | "software"
            | "component"
            | "peer-review"
            | "grant"
            | "proceedings-abstract"
            | "other"
    ) {
        return true;
    }

    let venue = w
        .pointer("/primary_location/source/display_name")
        .or_else(|| w.pointer("/best_oa_location/source/display_name"))
        .or_else(|| w.pointer("/host_venue/display_name"))
        .and_then(Value::as_str)
        .unwrap_or_default();
    let doi = w.get("doi").and_then(Value::as_str).unwrap_or_default();
    let url = w
        .pointer("/primary_location/landing_page_url")
        .and_then(Value::as_str)
        .unwrap_or_default();

    if is_excluded_data_or_code_repository(venue, doi, url) {
        return true;
    }

    let src_type = w
        .pointer("/primary_location/source/type")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_ascii_lowercase();
    if src_type == "repository" {
        let v_lc = venue.to_ascii_lowercase();
        let is_preprint_or_archive = v_lc.contains("arxiv")
            || v_lc.contains("biorxiv")
            || v_lc.contains("medrxiv")
            || v_lc.contains("chemrxiv")
            || v_lc.contains("research square")
            || v_lc.contains("ssrn")
            || v_lc.contains("preprint")
            || v_lc.contains("authorea")
            || v_lc.contains("pubmed")
            || v_lc.contains("pmc")
            || v_lc.contains("hal");
        if !is_preprint_or_archive {
            let title_lc = w
                .get("display_name")
                .or_else(|| w.get("title"))
                .and_then(Value::as_str)
                .unwrap_or_default()
                .trim()
                .to_ascii_lowercase();
            if title_lc.starts_with("codes of ")
                || title_lc.starts_with("code of ")
                || title_lc.starts_with("code for ")
                || title_lc.starts_with("source code ")
                || title_lc.starts_with("dataset for ")
                || title_lc.starts_with("data from:")
                || title_lc.starts_with("supplementary ")
                || title_lc.starts_with("additional file ")
            {
                return true;
            }
        }
    }

    false
}

/// Validates whether an OpenAlex work JSON actually belongs to the tracked scholar:
/// 1. Rejects non-paper items (Figshare, Zenodo, dataset, software, paratext, etc.).
/// 2. Checks the FULL `authorships` array (before display truncation) for strict author name
///    or ORCID match (rejecting e.g. `Xinyi Chen` / `Shuchang Chen` when tracking `Xin Chen`).
/// 3. Checks author-level affiliation compatibility when both scholar & work authorship declare
///    comparable institutions (catching OpenAlex homonym merges across unrelated universities).
pub fn work_matches_tracked_scholar(w: &Value, ctx: &ScholarMatchContext<'_>) -> bool {
    if is_excluded_non_paper_work(w) {
        return false;
    }

    let target_name = ctx.name.trim();
    let effective_latin_name = extract_latin_name_from_scholar(target_name);
    let pure_cjk_name = !target_name.is_empty() && effective_latin_name.is_none();
    let target_oa = ctx
        .openalex_id
        .map(short_openalex_id)
        .filter(|s| !s.is_empty());
    let target_orcid = ctx
        .orcid
        .map(short_orcid)
        .filter(|s| !s.is_empty());
    let target_aff = ctx
        .affiliation
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let target_aff_tokens = target_aff
        .map(distinctive_institution_tokens)
        .unwrap_or_default();

    if target_name.is_empty() && target_orcid.is_none() {
        return true;
    }

    let Some(authorships) = w.get("authorships").and_then(Value::as_array) else {
        return false;
    };
    if authorships.is_empty() {
        return false;
    }

    let mut matched_any = false;
    for a in authorships {
        let au_oa = a
            .pointer("/author/id")
            .and_then(Value::as_str)
            .map(short_openalex_id)
            .unwrap_or_default();
        let au_orcid = a
            .pointer("/author/orcid")
            .and_then(Value::as_str)
            .map(short_orcid)
            .unwrap_or_default();
        let au_disp = a
            .pointer("/author/display_name")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .trim();
        let au_raw = a
            .get("raw_author_name")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .trim();

        // Exact ORCID match on this authorship is authoritative
        if let Some(ref t_orcid) = target_orcid {
            if !au_orcid.is_empty() && au_orcid.eq_ignore_ascii_case(t_orcid) {
                return true;
            }
        }

        let mut au_affs: Vec<&str> = Vec::new();
        if let Some(insts) = a.get("institutions").and_then(Value::as_array) {
            for inst in insts {
                if let Some(dn) = inst.get("display_name").and_then(Value::as_str) {
                    if !dn.trim().is_empty() {
                        au_affs.push(dn.trim());
                    }
                }
            }
        }
        if let Some(raw_affs) = a.get("raw_affiliation_strings").and_then(Value::as_array) {
            for ra in raw_affs {
                if let Some(s) = ra.as_str() {
                    if !s.trim().is_empty() {
                        au_affs.push(s.trim());
                    }
                }
            }
        }

        let combined_au_aff = au_affs.join("; ");
        let au_aff_tokens = distinctive_institution_tokens(&combined_au_aff);
        let comparable_affs = !target_aff_tokens.is_empty() && !au_aff_tokens.is_empty();

        let aff_overlap = if comparable_affs {
            let t_aff = target_aff.unwrap_or_default();
            au_affs
                .iter()
                .map(|aff| affiliation_overlap_score(t_aff, aff))
                .fold(affiliation_overlap_score(t_aff, &combined_au_aff), f64::max)
        } else {
            0.0
        };

        // Pure CJK scholar name (e.g. "陈新" without embedded Latin name): OpenAlex English works
        // list Latin author names and often omit per-work ORCID. Accept the authorship matching the
        // verified `author.id` (or exact CJK name), while still rejecting conflicting ORCID/affiliations.
        if pure_cjk_name {
            let cjk_name_hit = match_author_names(target_name, au_raw) == AuthorNameMatch::Exact
                || match_author_names(target_name, au_disp) == AuthorNameMatch::Exact;
            let oa_id_hit = target_oa
                .as_deref()
                .is_some_and(|tid| !au_oa.is_empty() && au_oa.eq_ignore_ascii_case(tid));
            if !cjk_name_hit && !oa_id_hit {
                continue;
            }
            if let Some(ref t_orcid) = target_orcid {
                if !au_orcid.is_empty() && !au_orcid.eq_ignore_ascii_case(t_orcid) {
                    if comparable_affs && aff_overlap >= 0.5 {
                        matched_any = true;
                        break;
                    }
                    continue;
                }
            }
            if comparable_affs && aff_overlap < 0.45 {
                continue;
            }
            matched_any = true;
            break;
        }

        // Latin (or mixed CJK+Latin like "陈新 (Xin Chen)") name matching:
        let latin_target = effective_latin_name.as_deref().unwrap_or(target_name);
        let m_raw = if !au_raw.is_empty() {
            match_author_names(latin_target, au_raw)
                .max(match_author_names(target_name, au_raw))
        } else {
            AuthorNameMatch::None
        };
        let m_disp = if !au_disp.is_empty() {
            match_author_names(latin_target, au_disp)
                .max(match_author_names(target_name, au_disp))
        } else {
            AuthorNameMatch::None
        };

        if !latin_target.is_empty()
            && !contains_cjk(latin_target)
            && !au_raw.is_empty()
            && is_full_latin_name(au_raw)
            && m_raw == AuthorNameMatch::None
        {
            continue;
        }
        if !latin_target.is_empty()
            && !contains_cjk(latin_target)
            && au_raw.is_empty()
            && is_full_latin_name(au_disp)
            && m_disp == AuthorNameMatch::None
        {
            continue;
        }

        let best_name = m_raw.max(m_disp);
        if best_name == AuthorNameMatch::None {
            continue;
        }

        if let Some(ref t_orcid) = target_orcid {
            if !au_orcid.is_empty() && !au_orcid.eq_ignore_ascii_case(t_orcid) {
                if best_name >= AuthorNameMatch::Strong && comparable_affs && aff_overlap >= 0.5 {
                    matched_any = true;
                    break;
                }
                continue;
            }
        }

        let only_initial_evidence = best_name == AuthorNameMatch::InitialOnly
            || (!au_raw.is_empty() && m_raw == AuthorNameMatch::InitialOnly);

        if comparable_affs {
            if aff_overlap >= 0.45 {
                matched_any = true;
                break;
            }
            continue;
        } else if !only_initial_evidence {
            matched_any = true;
            break;
        } else if target_aff.is_none() {
            matched_any = true;
            break;
        }
    }

    if matched_any {
        return true;
    }

    // OpenAlex hard-caps `authorships` at 100 entries for mega-consortium papers.
    if authorships.len() >= 100 && ctx.openalex_id.map(short_openalex_id).is_some_and(|s| !s.is_empty()) {
        return true;
    }

    false
}

/// Verifies whether an OpenAlex author profile genuinely corresponds to a tracked scholar.
/// - When `allow_orcid_conflict == false` (new auto-binding / search merge): requires positive
///   affiliation confirmation when the scholar has an affiliation, rejects conflicting ORCIDs,
///   and rejects unverified cross-script CJK->Latin bindings.
/// - When `allow_orcid_conflict == true` (sanity-checking an already-stored `openalex_id`):
///   only rejects on positive evidence of mismatch (contradicting Latin/CJK name, conflicting
///   comparable institution, conflicting ORCID without strong affiliation confirmation, or
///   explicit non-biomedical topics for a clinical scholar). Never unbinds a valid scholar
///   merely because OpenAlex lacks affiliation/topic metadata or because the user saved a CJK
///   display name while OpenAlex stores the Romanized name.
pub fn verify_openalex_profile_for_scholar(
    profile: &OpenAlexAuthorEnriched,
    ctx: &ScholarMatchContext<'_>,
    allow_orcid_conflict: bool,
) -> bool {
    let verifying_existing = allow_orcid_conflict;
    let target_orcid = ctx.orcid.map(short_orcid).filter(|s| !s.is_empty());
    let profile_orcid = short_orcid(&profile.candidate.orcid);

    // 1. ORCID check
    if let Some(ref t_orcid) = target_orcid {
        if !profile_orcid.is_empty() {
            if profile_orcid.eq_ignore_ascii_case(t_orcid) {
                return true;
            }
            if !allow_orcid_conflict {
                return false;
            }
        }
    }

    // 2. Strict name check (handles pure Latin, pure CJK, and mixed "陈新 (Xin Chen)")
    let target_name = ctx.name.trim();
    if !target_name.is_empty() {
        if let Some(latin_name) = extract_latin_name_from_scholar(target_name) {
            let name_match = match_scholar_to_openalex_author(
                &latin_name,
                &profile.candidate.display_name,
                &profile.name_alternatives,
            );
            if name_match < AuthorNameMatch::MiddleNameExpanded {
                return false;
            }
        } else {
            let profile_has_cjk = contains_cjk(&profile.candidate.display_name);
            let cjk_exact = match_scholar_to_openalex_author(
                target_name,
                &profile.candidate.display_name,
                &profile.name_alternatives,
            ) >= AuthorNameMatch::Exact
                || profile.name_alternatives.iter().any(|alt| {
                    contains_cjk(alt) && normalize_cjk_exact(alt) == normalize_cjk_exact(target_name)
                });
            if profile_has_cjk && !cjk_exact {
                return false;
            }
            if !verifying_existing && !cjk_exact {
                return false;
            }
        }
    }

    // 3. Affiliation check: distinguish explicit institution conflict vs sparse OpenAlex metadata
    let target_aff = ctx.affiliation.map(str::trim).filter(|s| !s.is_empty());
    let target_aff_tokens = target_aff
        .map(distinctive_institution_tokens)
        .unwrap_or_default();
    let profile_has_comparable_aff = profile
        .all_affiliations
        .iter()
        .any(|a| !distinctive_institution_tokens(a).is_empty());
    let best_aff_overlap = if let Some(t_aff) = target_aff {
        profile
            .all_affiliations
            .iter()
            .map(|a| affiliation_overlap_score(t_aff, a))
            .fold(0.0f64, f64::max)
    } else {
        0.0
    };

    if !target_aff_tokens.is_empty() {
        if profile_has_comparable_aff {
            if best_aff_overlap < 0.5 {
                return false;
            }
        } else if !verifying_existing {
            return false;
        }
    }

    // 4. Biomedical domain sanity check for clinical/medical scholars
    let mut ctx_domain_text = String::new();
    if let Some(a) = target_aff {
        ctx_domain_text.push_str(a);
        ctx_domain_text.push(' ');
    }
    if let Some(f) = ctx.research_focus {
        ctx_domain_text.push_str(f);
    }
    if text_suggests_biomedical(&ctx_domain_text)
        && !profile.is_biomedical
        && (!profile.candidate.topics.is_empty() || !verifying_existing)
    {
        let focus_hit = ctx.research_focus.is_some_and(|rf| {
            let rf_lc = fold_latin_ascii(rf);
            profile.candidate.topics.iter().any(|t| {
                let t_lc = fold_latin_ascii(t);
                t_lc.split_whitespace()
                    .any(|w| w.len() >= 5 && rf_lc.contains(w))
            })
        });
        if !focus_hit {
            return false;
        }
    }

    // 5. Conflicting ORCID on existing binding requires strong affiliation confirmation
    if let Some(ref t_orcid) = target_orcid {
        if !profile_orcid.is_empty() && !profile_orcid.eq_ignore_ascii_case(t_orcid) {
            return !target_aff_tokens.is_empty()
                && profile_has_comparable_aff
                && best_aff_overlap >= 0.6;
        }
    }

    true
}

/// Reconstructs plaintext abstract from OpenAlex's `abstract_inverted_index` JSON object.
pub fn reconstruct_abstract(inverted_index: &Value) -> String {
    let Some(map) = inverted_index.as_object() else {
        return String::new();
    };
    if map.is_empty() {
        return String::new();
    }

    let mut tokens: Vec<(usize, &str)> = Vec::new();
    for (word, positions) in map {
        if let Some(arr) = positions.as_array() {
            for pos in arr {
                if let Some(idx) = pos.as_u64() {
                    tokens.push((idx as usize, word.as_str()));
                }
            }
        }
    }
    tokens.sort_unstable_by_key(|(idx, _)| *idx);
    tokens
        .into_iter()
        .map(|(_, w)| w)
        .collect::<Vec<_>>()
        .join(" ")
}

/// Computes local relevance score (0..=100), matched topic names, and best-matching topic ID.
pub fn score_relevance(
    title: &str,
    abstract_text: &str,
    topics: &[(String, String, Vec<String>)],
    global_keywords: &[String],
) -> (i64, Vec<String>, Option<String>) {
    let title_lc = title.to_lowercase();
    let abstract_lc = abstract_text.to_lowercase();

    let mut score: i64 = 20;
    let mut matched_topics: Vec<String> = Vec::new();
    let mut seen_topics: HashSet<String> = HashSet::new();
    let mut best_topic_id: Option<String> = None;
    let mut best_topic_hits: i64 = 0;
    let mut matched_keywords: HashSet<String> = HashSet::new();

    for (topic_id, topic_name, keywords) in topics {
        let mut topic_points = 0i64;
        for kw in keywords {
            let kw_lc = kw.trim().to_lowercase();
            if kw_lc.is_empty() {
                continue;
            }
            let in_title = title_lc.contains(&kw_lc);
            let in_abs = abstract_lc.contains(&kw_lc);
            if in_title || in_abs {
                if in_title {
                    topic_points += 24;
                } else {
                    topic_points += 12;
                }
                if matched_keywords.insert(kw_lc) {
                    score += if in_title { 22 } else { 11 };
                }
            }
        }
        // Also check topic name itself (useful for Chinese or concise English topic names)
        let name_lc = topic_name.trim().to_lowercase();
        if !name_lc.is_empty() && (title_lc.contains(&name_lc) || abstract_lc.contains(&name_lc)) {
            topic_points += 18;
            if matched_keywords.insert(name_lc) {
                score += 18;
            }
        }
        if topic_points > 0 {
            if seen_topics.insert(topic_name.clone()) {
                matched_topics.push(topic_name.clone());
            }
            if topic_points > best_topic_hits {
                best_topic_hits = topic_points;
                best_topic_id = Some(topic_id.clone());
            }
        }
    }

    for kw in global_keywords {
        let kw_lc = kw.trim().to_lowercase();
        if kw_lc.is_empty() || matched_keywords.contains(&kw_lc) {
            continue;
        }
        if title_lc.contains(&kw_lc) {
            matched_keywords.insert(kw_lc);
            score += 18;
        } else if abstract_lc.contains(&kw_lc) {
            matched_keywords.insert(kw_lc);
            score += 9;
        }
    }

    (score.clamp(0, 100), matched_topics, best_topic_id)
}

fn parse_work_value(w: &Value) -> Option<OpenAlexWorkRecord> {
    let raw_id = w.get("id").and_then(Value::as_str).unwrap_or_default();
    let title = w
        .get("display_name")
        .or_else(|| w.get("title"))
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim()
        .to_string();
    if title.is_empty() {
        return None;
    }

    let doi = w
        .get("doi")
        .and_then(Value::as_str)
        .map(strip_doi_prefix)
        .unwrap_or_default();

    let external_id = if !raw_id.is_empty() {
        short_openalex_id(raw_id)
    } else if !doi.is_empty() {
        format!("doi:{}", doi.to_lowercase())
    } else {
        return None;
    };

    let authors: Vec<String> = w
        .get("authorships")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|a| a.pointer("/author/display_name").and_then(Value::as_str))
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .take(15)
                .collect()
        })
        .unwrap_or_default();

    let venue = w
        .pointer("/primary_location/source/display_name")
        .or_else(|| w.pointer("/best_oa_location/source/display_name"))
        .or_else(|| w.pointer("/host_venue/display_name"))
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim()
        .to_string();

    let year = w.get("publication_year").and_then(Value::as_i64);
    let published_date = w
        .get("publication_date")
        .and_then(Value::as_str)
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .or_else(|| year.map(|y| format!("{y}-01-01")))
        .unwrap_or_default();

    let url = w
        .pointer("/primary_location/landing_page_url")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .map(|s| s.trim().to_string())
        .or_else(|| {
            if !doi.is_empty() {
                Some(format!("https://doi.org/{doi}"))
            } else if !raw_id.is_empty() {
                Some(raw_id.to_string())
            } else {
                None
            }
        })
        .unwrap_or_default();

    let pdf_url = w
        .pointer("/open_access/oa_url")
        .or_else(|| w.pointer("/best_oa_location/pdf_url"))
        .or_else(|| w.pointer("/primary_location/pdf_url"))
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim()
        .to_string();

    let abstract_text = w
        .get("abstract_inverted_index")
        .map(reconstruct_abstract)
        .unwrap_or_default();

    Some(OpenAlexWorkRecord {
        external_id,
        title,
        authors,
        venue,
        year,
        published_date,
        doi,
        url,
        pdf_url,
        abstract_text,
    })
}

fn parse_author_enriched(
    item: &Value,
    affiliation_hint: Option<&str>,
) -> Option<OpenAlexAuthorEnriched> {
    let openalex_id = item
        .get("id")
        .and_then(Value::as_str)
        .map(short_openalex_id)
        .unwrap_or_default();
    if openalex_id.is_empty() {
        return None;
    }

    let display_name = item
        .get("display_name")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim()
        .to_string();
    if display_name.is_empty() || looks_like_cjk_institution_noise(&display_name) {
        return None;
    }

    let mut all_affiliations: Vec<String> = Vec::new();
    let mut seen_affs: HashSet<String> = HashSet::new();
    if let Some(arr) = item.get("last_known_institutions").and_then(Value::as_array) {
        for inst in arr {
            if let Some(name) = inst.get("display_name").and_then(Value::as_str) {
                let clean = name.trim().to_string();
                if !clean.is_empty() && seen_affs.insert(clean.to_ascii_lowercase()) {
                    all_affiliations.push(clean);
                }
            }
        }
    }
    if let Some(arr) = item.get("affiliations").and_then(Value::as_array) {
        for aff in arr {
            if let Some(name) = aff.pointer("/institution/display_name").and_then(Value::as_str) {
                let clean = name.trim().to_string();
                if !clean.is_empty() && seen_affs.insert(clean.to_ascii_lowercase()) {
                    all_affiliations.push(clean);
                }
            }
        }
    }

    // Prefer an affiliation matching the user's affiliation hint (handles verbose hospital/dept strings)
    let affiliation = affiliation_hint
        .map(str::trim)
        .filter(|h| !h.is_empty())
        .and_then(|hint| {
            let hint_lc = hint.to_ascii_lowercase();
            all_affiliations
                .iter()
                .find(|a| a.to_ascii_lowercase().contains(&hint_lc))
                .cloned()
                .or_else(|| {
                    all_affiliations
                        .iter()
                        .map(|a| (affiliation_overlap_score(hint, a), a))
                        .filter(|(score, _)| *score >= 0.45)
                        .max_by(|x, y| x.0.total_cmp(&y.0))
                        .map(|(_, a)| a.clone())
                })
        })
        .or_else(|| all_affiliations.first().cloned())
        .unwrap_or_default();

    let orcid = item
        .get("orcid")
        .and_then(Value::as_str)
        .map(short_orcid)
        .unwrap_or_default();
    let h_index = item
        .pointer("/summary_stats/h_index")
        .and_then(Value::as_i64)
        .unwrap_or(0);
    let works_count = item
        .get("works_count")
        .and_then(Value::as_i64)
        .unwrap_or(0);
    let citations_count = item
        .get("cited_by_count")
        .and_then(Value::as_i64)
        .unwrap_or(0);

    let mut is_biomedical = false;
    let mut topics: Vec<String> = Vec::new();
    if let Some(arr) = item.get("topics").and_then(Value::as_array) {
        for t in arr.iter().take(6) {
            if let Some(domain) = t.pointer("/domain/display_name").and_then(Value::as_str) {
                let d_lc = domain.to_ascii_lowercase();
                if d_lc.contains("health") || d_lc.contains("life") {
                    is_biomedical = true;
                }
            }
            if let Some(field) = t.pointer("/field/display_name").and_then(Value::as_str) {
                let f_lc = field.to_ascii_lowercase();
                if f_lc.contains("medicine")
                    || f_lc.contains("immunology")
                    || f_lc.contains("biochem")
                    || f_lc.contains("neuroscience")
                    || f_lc.contains("pharmacology")
                    || f_lc.contains("health")
                {
                    is_biomedical = true;
                }
            }
            if let Some(name) = t.get("display_name").and_then(Value::as_str) {
                if topics.len() < 5 {
                    topics.push(name.to_string());
                }
            }
        }
    }
    if topics.is_empty() {
        topics = item
            .get("x_concepts")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(|t| t.get("display_name").and_then(Value::as_str))
                    .map(String::from)
                    .take(5)
                    .collect()
            })
            .unwrap_or_default();
    }

    let name_alternatives: Vec<String> = item
        .get("display_name_alternatives")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .take(10)
                .collect()
        })
        .unwrap_or_default();

    Some(OpenAlexAuthorEnriched {
        candidate: OpenAlexAuthorCandidate {
            openalex_id,
            display_name,
            affiliation,
            orcid,
            h_index,
            works_count,
            citations_count,
            topics,
        },
        all_affiliations,
        name_alternatives,
        is_biomedical,
    })
}

async fn fetch_openalex_json(client: &Client, url: &str) -> Result<Value> {
    let resp = client
        .get(url)
        .send()
        .await
        .context("Failed to reach OpenAlex API")?;
    let status = resp.status();
    if !status.is_success() {
        let body = resp.text().await.unwrap_or_default();
        if status.as_u16() == 429 {
            return Err(anyhow!(
                "OpenAlex 今日匿名配额受限 (HTTP 429)，建议在设置中填写 OpenAlex 邮箱或切换 PubMed 医学检索"
            ));
        }
        let snippet: String = body.chars().take(180).collect();
        return Err(anyhow!("OpenAlex API failed with HTTP {status}: {snippet}"));
    }
    resp.json()
        .await
        .context("Failed to parse OpenAlex JSON response")
}

async fn lookup_institution_ids(
    client: &Client,
    institution_query: &str,
    mailto: Option<&str>,
) -> Vec<String> {
    let trimmed = institution_query.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }

    // Verbose affiliation strings return 0 results if passed verbatim to `/institutions?search=`.
    // Extract concise institution anchors first and query up to 2 anchors cleanly.
    let mut queries = extract_institution_search_queries(trimmed);
    if queries.is_empty() {
        queries.push(trimmed.to_string());
    }

    let mut ids: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for q in queries.into_iter().take(2) {
        let base = format!(
            "https://api.openalex.org/institutions?search={}&per-page=3",
            urlencoding::encode(&q)
        );
        let url = append_mailto(&base, mailto);
        if let Ok(body) = fetch_openalex_json(client, &url).await {
            if let Some(arr) = body.get("results").and_then(Value::as_array) {
                for inst in arr {
                    if let Some(raw_id) = inst.get("id").and_then(Value::as_str) {
                        let short = short_openalex_id(raw_id);
                        if short.starts_with('I') && seen.insert(short.clone()) {
                            ids.push(short);
                            if ids.len() >= 5 {
                                return ids;
                            }
                        }
                    }
                }
            }
        }
    }
    ids
}

/// Discovers author IDs via `/works?search=...` when `/authors?search=` returns too few results
/// (e.g. `"Jane Smith genomics"` or `"Wei Chen robotics"`).
/// Uses strict author name matching (never substring `.contains`) and ignores non-paper items.
async fn discover_authors_via_works(
    client: &Client,
    full_query: &str,
    name_hint: &str,
    mailto: Option<&str>,
) -> Vec<OpenAlexAuthorEnriched> {
    let clean_hint = name_hint.trim();
    if clean_hint.is_empty() {
        return Vec::new();
    }
    let base = format!(
        "https://api.openalex.org/works?search={}&filter=is_paratext:false&sort=cited_by_count:desc&per-page=12",
        urlencoding::encode(full_query)
    );
    let url = append_mailto(&base, mailto);
    let Ok(body) = fetch_openalex_json(client, &url).await else {
        return Vec::new();
    };

    let mut author_ids: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    if let Some(works) = body.get("results").and_then(Value::as_array) {
        for w in works {
            if is_excluded_non_paper_work(w) {
                continue;
            }
            if let Some(authorships) = w.get("authorships").and_then(Value::as_array) {
                for a in authorships {
                    let disp = a
                        .pointer("/author/display_name")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .trim();
                    let raw = a
                        .get("raw_author_name")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .trim();
                    let m_disp = match_author_names(clean_hint, disp);
                    let m_raw = match_author_names(clean_hint, raw);
                    let best = m_disp.max(m_raw);
                    if best >= AuthorNameMatch::MiddleNameExpanded {
                        if let Some(raw_id) = a.pointer("/author/id").and_then(Value::as_str) {
                            let short = short_openalex_id(raw_id);
                            if short.starts_with('A') && seen.insert(short.clone()) {
                                author_ids.push(short);
                                if author_ids.len() >= 8 {
                                    break;
                                }
                            }
                        }
                    }
                }
            }
            if author_ids.len() >= 8 {
                break;
            }
        }
    }

    if author_ids.is_empty() {
        return Vec::new();
    }
    let filter_ids = author_ids.join("|");
    let fetch_url = append_mailto(
        &format!(
            "https://api.openalex.org/authors?filter=openalex_id:{}&per-page=10",
            urlencoding::encode(&filter_ids)
        ),
        mailto,
    );
    let Ok(authors_body) = fetch_openalex_json(client, &fetch_url).await else {
        return Vec::new();
    };
    authors_body
        .get("results")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|item| parse_author_enriched(item, None))
                .collect()
        })
        .unwrap_or_default()
}

fn insert_enriched_authors(
    map: &mut HashMap<String, OpenAlexAuthorEnriched>,
    items: Vec<OpenAlexAuthorEnriched>,
) {
    for item in items {
        map.entry(item.candidate.openalex_id.clone())
            .or_insert(item);
    }
}

fn count_strict_name_matches(
    collected: &HashMap<String, OpenAlexAuthorEnriched>,
    name_part: &str,
) -> usize {
    if contains_cjk(name_part) {
        return collected.len();
    }
    collected
        .values()
        .filter(|e| {
            match_scholar_to_openalex_author(
                name_part,
                &e.candidate.display_name,
                &e.name_alternatives,
            ) >= AuthorNameMatch::MiddleNameExpanded
        })
        .count()
}

/// Enhanced OpenAlex author search supporting cross-disciplinary scholar disambiguation:
/// 1. Direct ORCID lookup (`0000-0002-...`, returning primary highest-works profile first).
/// 2. Explicit or inline `Name + Institution / Specialty` queries (`"Jane Smith Stanford"`,
///    `"Wei Chen robotics"`) via extracted institution anchor resolution and strict `/works` discovery.
/// 3. Strict person-name disambiguation rejecting prefix/substring collisions (`Xinyi Chen`,
///    `Yuxin Chen`, `Shuchang Chen` are NEVER matched to `Xin Chen`).
/// 4. Multi-affiliation overlap scoring, biomedical-domain prioritization, and CJK bridge.
pub async fn search_authors_enhanced(
    query: &str,
    affiliation: Option<&str>,
    mailto: Option<&str>,
) -> Result<Vec<OpenAlexAuthorEnriched>> {
    let trimmed = query.trim();
    if trimmed.is_empty() {
        return Ok(Vec::new());
    }
    let client = build_client(20, mailto)?;

    // 1. Direct ORCID lookup
    if let Some(orcid) = extract_orcid_like(trimmed) {
        let url = append_mailto(
            &format!(
                "https://api.openalex.org/authors?filter=orcid:{}&per-page=5",
                urlencoding::encode(&orcid)
            ),
            mailto,
        );
        let body = fetch_openalex_json(&client, &url).await?;
        let mut out: Vec<OpenAlexAuthorEnriched> = body
            .get("results")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(|item| parse_author_enriched(item, affiliation))
                    .collect()
            })
            .unwrap_or_default();
        out.sort_by(|a, b| {
            b.candidate
                .works_count
                .cmp(&a.candidate.works_count)
                .then_with(|| b.candidate.citations_count.cmp(&a.candidate.citations_count))
        });
        return Ok(out);
    }

    let explicit_aff = affiliation.map(str::trim).filter(|s| !s.is_empty());
    let (name_part, inline_context) = if explicit_aff.is_some() {
        (trimmed.to_string(), None)
    } else {
        split_name_and_context(trimmed)
    };
    let effective_context = explicit_aff.map(String::from).or(inline_context);

    let mut collected: HashMap<String, OpenAlexAuthorEnriched> = HashMap::new();

    // 2. If we have an institution/context hint (explicit OR inline like "Alice Smith Stanford"),
    // resolve clean institution anchors first and query `search=name&filter=affiliations.institution.id:...`
    if let Some(ref ctx) = effective_context {
        let inst_ids = lookup_institution_ids(&client, ctx, mailto).await;
        if !inst_ids.is_empty() {
            let filter_inst = inst_ids.join("|");
            let base = format!(
                "https://api.openalex.org/authors?search={}&filter=affiliations.institution.id:{}&sort=cited_by_count:desc&per-page=25",
                urlencoding::encode(&name_part),
                urlencoding::encode(&filter_inst)
            );
            let url = append_mailto(&base, mailto);
            if let Ok(body) = fetch_openalex_json(&client, &url).await {
                let parsed: Vec<OpenAlexAuthorEnriched> = body
                    .get("results")
                    .and_then(Value::as_array)
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|it| parse_author_enriched(it, Some(ctx)))
                            .collect()
                    })
                    .unwrap_or_default();
                insert_enriched_authors(&mut collected, parsed);
            }
        }

        if count_strict_name_matches(&collected, &name_part) < 4 {
            let anchor_ctx = extract_institution_search_queries(ctx)
                .into_iter()
                .next()
                .unwrap_or_else(|| ctx.clone());
            let via_works = discover_authors_via_works(
                &client,
                &format!("{name_part} {anchor_ctx}"),
                &name_part,
                mailto,
            )
            .await;
            insert_enriched_authors(&mut collected, via_works);
        }
    }

    // 3. Standard author name search (using `name_part` instead of raw `Name + Institution`!)
    if count_strict_name_matches(&collected, &name_part) < 6 {
        let base = format!(
            "https://api.openalex.org/authors?search={}&per-page=25",
            urlencoding::encode(&name_part)
        );
        let url = append_mailto(&base, mailto);
        match fetch_openalex_json(&client, &url).await {
            Ok(body) => {
                let parsed: Vec<OpenAlexAuthorEnriched> = body
                    .get("results")
                    .and_then(Value::as_array)
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|it| parse_author_enriched(it, effective_context.as_deref()))
                            .collect()
                    })
                    .unwrap_or_default();
                insert_enriched_authors(&mut collected, parsed);
            }
            Err(e) if collected.is_empty() => return Err(e),
            Err(_) => {}
        }
    }

    // 4. Chinese scholar bridge: if query contains CJK and OpenAlex returned Chinese profiles with
    // Latin `display_name_alternatives`, look up the Latin profile so SCI papers & citations appear!
    if contains_cjk(&name_part) {
        let latin_alts: Vec<String> = collected
            .values()
            .flat_map(|e| e.name_alternatives.iter())
            .filter(|alt| {
                !contains_cjk(alt)
                    && alt.split_whitespace().count() >= 2
                    && alt.chars().all(|c| c.is_ascii_alphabetic() || c == ' ' || c == '-' || c == '.')
            })
            .take(2)
            .cloned()
            .collect();
        for alt in latin_alts {
            let url = append_mailto(
                &format!(
                    "https://api.openalex.org/authors?search={}&sort=cited_by_count:desc&per-page=5",
                    urlencoding::encode(&alt)
                ),
                mailto,
            );
            if let Ok(body) = fetch_openalex_json(&client, &url).await {
                let parsed: Vec<OpenAlexAuthorEnriched> = body
                    .get("results")
                    .and_then(Value::as_array)
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|it| parse_author_enriched(it, effective_context.as_deref()))
                            .collect()
                    })
                    .unwrap_or_default();
                insert_enriched_authors(&mut collected, parsed);
            }
        }
    }

    // Strict name filtering & context-aware ranking
    let is_cjk_query = contains_cjk(&name_part);
    let query_is_full_latin = !is_cjk_query && is_full_latin_name(&name_part);
    let ctx_ref = effective_context.as_deref();
    let ctx_lc = ctx_ref.map(fold_latin_ascii);
    let ctx_biomedical = ctx_ref.is_some_and(text_suggests_biomedical);

    let mut ranked: Vec<(i64, OpenAlexAuthorEnriched)> = collected
        .into_values()
        .filter_map(|entry| {
            let name_match = if is_cjk_query {
                AuthorNameMatch::Exact
            } else {
                match_scholar_to_openalex_author(
                    &name_part,
                    &entry.candidate.display_name,
                    &entry.name_alternatives,
                )
            };

            if !is_cjk_query {
                if query_is_full_latin {
                    if name_match < AuthorNameMatch::MiddleNameExpanded {
                        return None;
                    }
                } else if name_match == AuthorNameMatch::None {
                    return None;
                }
            }

            let mut score = (entry.candidate.citations_count.min(200_000) / 100)
                + (entry.candidate.works_count.min(2_000) * 2)
                + (entry.candidate.h_index * 5);

            score += match name_match {
                AuthorNameMatch::Exact => 3_000,
                AuthorNameMatch::Strong => 2_200,
                AuthorNameMatch::MiddleNameExpanded => 1_200,
                AuthorNameMatch::InitialOnly => 0,
                AuthorNameMatch::None => 0,
            };

            if let (Some(ctx), Some(ref c_lc)) = (ctx_ref, &ctx_lc) {
                let best_aff = entry
                    .all_affiliations
                    .iter()
                    .map(|a| {
                        let a_lc = fold_latin_ascii(a);
                        if a_lc.contains(c_lc.as_str())
                            || (c_lc.contains(a_lc.as_str()) && a_lc.len() >= 8)
                        {
                            1.0
                        } else {
                            affiliation_overlap_score(ctx, a)
                        }
                    })
                    .fold(0.0f64, f64::max);
                if best_aff >= 0.8 {
                    score += 12_000;
                } else if best_aff >= 0.45 {
                    score += 9_000;
                }

                let topic_hit = entry.candidate.topics.iter().any(|t| {
                    let t_lc = fold_latin_ascii(t);
                    t_lc.contains(c_lc.as_str())
                        || c_lc
                            .split_whitespace()
                            .any(|w| w.len() >= 5 && t_lc.contains(w))
                });
                if topic_hit {
                    score += 6_000;
                }
            }
            if entry.is_biomedical {
                score += if ctx_biomedical { 1_500 } else { 200 };
            }
            if !entry.candidate.orcid.is_empty() {
                score += 150;
            }
            Some((score, entry))
        })
        .collect();

    ranked.sort_by(|a, b| b.0.cmp(&a.0));
    Ok(ranked.into_iter().take(12).map(|(_, e)| e).collect())
}

/// Backward-compatible OpenAlex author search (upgraded with Name+Affiliation splitting,
/// ORCID lookup, CJK noise filtering, and expanded pagination).
pub async fn search_authors(
    query: &str,
    mailto: Option<&str>,
) -> Result<Vec<OpenAlexAuthorCandidate>> {
    let enriched = search_authors_enhanced(query, None, mailto).await?;
    Ok(enriched.into_iter().map(|e| e.candidate).collect())
}

/// Fetches OpenAlex author records matching an explicit affiliation filter.
pub async fn search_authors_with_affiliation(
    query: &str,
    affiliation: Option<&str>,
    mailto: Option<&str>,
) -> Result<Vec<OpenAlexAuthorCandidate>> {
    let enriched = search_authors_enhanced(query, affiliation, mailto).await?;
    Ok(enriched.into_iter().map(|e| e.candidate).collect())
}

/// Looks up all OpenAlex author profiles associated with an ORCID (sorted by works_count desc).
pub async fn fetch_authors_by_orcid(
    orcid: &str,
    affiliation_hint: Option<&str>,
    mailto: Option<&str>,
) -> Result<Vec<OpenAlexAuthorEnriched>> {
    let clean = short_orcid(orcid);
    if clean.is_empty() {
        return Ok(Vec::new());
    }
    let client = build_client(15, mailto)?;
    let url = append_mailto(
        &format!(
            "https://api.openalex.org/authors?filter=orcid:{}&per-page=5",
            urlencoding::encode(&clean)
        ),
        mailto,
    );
    let body = fetch_openalex_json(&client, &url).await?;
    let mut list: Vec<OpenAlexAuthorEnriched> = body
        .get("results")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|item| parse_author_enriched(item, affiliation_hint))
                .collect()
        })
        .unwrap_or_default();

    list.sort_by(|a, b| {
        let aff_score = |e: &OpenAlexAuthorEnriched| -> i64 {
            affiliation_hint
                .map(|h| {
                    let ov = e
                        .all_affiliations
                        .iter()
                        .map(|af| affiliation_overlap_score(h, af))
                        .fold(0.0f64, f64::max);
                    if ov >= 0.5 { 1 } else { 0 }
                })
                .unwrap_or(0)
        };
        aff_score(b)
            .cmp(&aff_score(a))
            .then_with(|| b.candidate.works_count.cmp(&a.candidate.works_count))
            .then_with(|| b.candidate.citations_count.cmp(&a.candidate.citations_count))
    });
    Ok(list)
}

/// Looks up the primary OpenAlex author profile by ORCID (preferring highest works_count).
pub async fn fetch_author_by_orcid(
    orcid: &str,
    mailto: Option<&str>,
) -> Result<Option<OpenAlexAuthorCandidate>> {
    let list = fetch_authors_by_orcid(orcid, None, mailto).await?;
    Ok(list.into_iter().next().map(|e| e.candidate))
}

/// Fetches a single enriched OpenAlex author profile by ID for identity verification.
pub async fn fetch_author_enriched_by_id(
    openalex_id: &str,
    affiliation_hint: Option<&str>,
    mailto: Option<&str>,
) -> Result<Option<OpenAlexAuthorEnriched>> {
    let short_id = short_openalex_id(openalex_id);
    if short_id.is_empty() {
        return Ok(None);
    }
    let client = build_client(20, mailto)?;
    let url = append_mailto(
        &format!(
            "https://api.openalex.org/authors/{}",
            urlencoding::encode(&short_id)
        ),
        mailto,
    );
    let body = fetch_openalex_json(&client, &url).await?;
    Ok(parse_author_enriched(&body, affiliation_hint))
}

/// Strictly resolves a verified OpenAlex author profile for a tracked scholar:
/// 1. ORCID-first lookup (selects primary highest-works profile for that exact ORCID).
/// 2. If no ORCID (or ORCID absent in OpenAlex), requires an affiliation hint and runs
///    `search_authors_enhanced` + `verify_openalex_profile_for_scholar(..., allow_orcid_conflict=false)`.
/// 3. Returns `Ok(None)` when no high-confidence match exists (preserving PubMed-only scholars).
pub async fn resolve_verified_openalex_author(
    ctx: &ScholarMatchContext<'_>,
    mailto: Option<&str>,
) -> Result<Option<OpenAlexAuthorEnriched>> {
    let clean_orcid = ctx.orcid.map(short_orcid).filter(|s| !s.is_empty());
    if let Some(ref orcid) = clean_orcid {
        if let Ok(by_orcid) = fetch_authors_by_orcid(orcid, ctx.affiliation, mailto).await {
            if let Some(best) = by_orcid.into_iter().next() {
                return Ok(Some(best));
            }
        }
    }

    let clean_name = ctx.name.trim();
    let clean_aff = ctx.affiliation.map(str::trim).filter(|s| !s.is_empty());
    if clean_name.is_empty() || clean_aff.is_none() {
        return Ok(None);
    }

    let search_name = extract_latin_name_from_scholar(clean_name)
        .unwrap_or_else(|| clean_name.to_string());
    let candidates = search_authors_enhanced(&search_name, clean_aff, mailto).await?;
    Ok(candidates
        .into_iter()
        .find(|cand| verify_openalex_profile_for_scholar(cand, ctx, false)))
}

pub async fn fetch_author_metrics(
    openalex_id: &str,
    mailto: Option<&str>,
) -> Result<OpenAlexAuthorMetrics> {
    let short_id = short_openalex_id(openalex_id);
    let client = build_client(20, mailto)?;
    let url = append_mailto(
        &format!(
            "https://api.openalex.org/authors/{}",
            urlencoding::encode(&short_id)
        ),
        mailto,
    );
    let body = fetch_openalex_json(&client, &url).await?;
    Ok(OpenAlexAuthorMetrics {
        h_index: body
            .pointer("/summary_stats/h_index")
            .and_then(Value::as_i64)
            .unwrap_or(0),
        works_count: body.get("works_count").and_then(Value::as_i64).unwrap_or(0),
        citations_count: body
            .get("cited_by_count")
            .and_then(Value::as_i64)
            .unwrap_or(0),
        affiliation: body
            .pointer("/last_known_institutions/0/display_name")
            .or_else(|| body.pointer("/affiliations/0/institution/display_name"))
            .and_then(Value::as_str)
            .map(|s| s.to_string()),
        orcid: body
            .get("orcid")
            .and_then(Value::as_str)
            .map(short_orcid)
            .filter(|s| !s.is_empty()),
    })
}

const SCHOLAR_WORK_TYPE_FILTER: &str = "article|review|preprint|book-chapter|book|letter";

/// Fetches recent scholarly works for an OpenAlex author ID, filtering out datasets,
/// software/code repositories (Figshare/Zenodo/Dryad/etc.), paratext, and retracted items.
pub async fn fetch_author_works(
    openalex_id: &str,
    from_date: &str,
    mailto: Option<&str>,
) -> Result<Vec<OpenAlexWorkRecord>> {
    let short_id = short_openalex_id(openalex_id);
    let client = build_client(22, mailto)?;
    let base = format!(
        "https://api.openalex.org/works?filter=author.id:{},from_publication_date:{},is_paratext:false,type:{}&sort=publication_date:desc&per-page=25",
        urlencoding::encode(&short_id),
        urlencoding::encode(from_date),
        SCHOLAR_WORK_TYPE_FILTER
    );
    let url = append_mailto(&base, mailto);

    let body = fetch_openalex_json(&client, &url).await?;
    let results = body
        .get("results")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();

    Ok(results
        .iter()
        .filter(|w| !is_excluded_non_paper_work(w))
        .filter_map(parse_work_value)
        .take(15)
        .collect())
}

/// Fetches recent scholarly works for an OpenAlex author ID AND strictly validates every work
/// against the tracked scholar's name, ORCID, and affiliation on the FULL `authorships` list.
pub async fn fetch_author_works_for_scholar(
    openalex_id: &str,
    ctx: &ScholarMatchContext<'_>,
    from_date: &str,
    mailto: Option<&str>,
) -> Result<Vec<OpenAlexWorkRecord>> {
    let short_id = short_openalex_id(openalex_id);
    let client = build_client(22, mailto)?;
    let base = format!(
        "https://api.openalex.org/works?filter=author.id:{},from_publication_date:{},is_paratext:false,type:{}&sort=publication_date:desc&per-page=25",
        urlencoding::encode(&short_id),
        urlencoding::encode(from_date),
        SCHOLAR_WORK_TYPE_FILTER
    );
    let url = append_mailto(&base, mailto);

    let body = fetch_openalex_json(&client, &url).await?;
    let results = body
        .get("results")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();

    let effective_ctx = ScholarMatchContext {
        openalex_id: Some(&short_id),
        ..*ctx
    };

    Ok(results
        .iter()
        .filter(|w| work_matches_tracked_scholar(w, &effective_ctx))
        .filter_map(parse_work_value)
        .take(15)
        .collect())
}

/// Detects a DOI in arbitrary text/URL (e.g. `10.1038/s41586-024-00001-x`).
pub fn extract_doi(input: &str) -> Option<String> {
    let trimmed = input.trim();
    if let Some(pos) = trimmed.find("10.") {
        let rest = &trimmed[pos..];
        let candidate: String = rest
            .chars()
            .take_while(|c| !c.is_whitespace() && !matches!(c, '"' | '\'' | '<' | '>' | ')'))
            .collect();
        let cleaned = candidate.trim_end_matches(|c| matches!(c, '.' | ',' | ';' | ':'));
        if let Some(slash) = cleaned.find('/') {
            let prefix_digits = &cleaned[3..slash];
            if prefix_digits.len() >= 4
                && prefix_digits.chars().all(|c| c.is_ascii_digit())
                && slash + 1 < cleaned.len()
            {
                return Some(cleaned.to_string());
            }
        }
    }
    None
}

/// Detects an arXiv identifier in a URL or string (e.g. `2405.12345` or `2405.12345v2`).
pub fn extract_arxiv_id(input: &str) -> Option<String> {
    let lower = input.to_ascii_lowercase();
    for marker in ["arxiv.org/abs/", "arxiv.org/pdf/", "arxiv:"] {
        if let Some(pos) = lower.find(marker) {
            let start = pos + marker.len();
            let rest = &input[start..];
            let token: String = rest
                .chars()
                .take_while(|c| !c.is_whitespace() && !matches!(c, '?' | '#' | '"' | '\''))
                .collect();
            let cleaned = token
                .trim_end_matches(".pdf")
                .trim_end_matches('/')
                .to_string();
            if cleaned.len() >= 7 && cleaned.chars().next().is_some_and(|c| c.is_ascii_digit()) {
                return Some(cleaned);
            }
        }
    }
    None
}

/// Fast (6s timeout) lookup for quick paper capture by DOI, arXiv ID, or OpenAlex Work URL.
/// Gracefully returns `None` if offline, unmatched, or input is a plain title.
/// (PubMed URL / PMID / PMCID resolution is handled by `crate::pubmed::lookup_paper_by_input`.)
pub async fn lookup_paper_by_input(
    url_or_title: &str,
    mailto: Option<&str>,
) -> Option<OpenAlexWorkRecord> {
    let client = build_client(6, mailto).ok()?;

    // 1. DOI lookup via OpenAlex
    if let Some(doi) = extract_doi(url_or_title) {
        let endpoint = append_mailto(
            &format!(
                "https://api.openalex.org/works/https://doi.org/{}",
                urlencoding::encode(&doi)
            ),
            mailto,
        );
        if let Ok(resp) = client.get(&endpoint).send().await {
            if resp.status().is_success() {
                if let Ok(val) = resp.json::<Value>().await {
                    if let Some(rec) = parse_work_value(&val) {
                        return Some(rec);
                    }
                }
            }
        }
    }

    // 2. arXiv lookup (via DataCite arXiv DOI on OpenAlex, then arXiv Atom XML fallback)
    if let Some(arxiv_id) = extract_arxiv_id(url_or_title) {
        let base_id = arxiv_id
            .split('v')
            .next()
            .unwrap_or(&arxiv_id)
            .to_string();
        let doi_url = format!("10.48550/arXiv.{base_id}");
        let endpoint = append_mailto(
            &format!(
                "https://api.openalex.org/works/https://doi.org/{}",
                urlencoding::encode(&doi_url)
            ),
            mailto,
        );
        if let Ok(resp) = client.get(&endpoint).send().await {
            if resp.status().is_success() {
                if let Ok(val) = resp.json::<Value>().await {
                    if let Some(mut rec) = parse_work_value(&val) {
                        if rec.url.is_empty() {
                            rec.url = format!("https://arxiv.org/abs/{arxiv_id}");
                        }
                        if rec.pdf_url.is_empty() {
                            rec.pdf_url = format!("https://arxiv.org/pdf/{arxiv_id}.pdf");
                        }
                        return Some(rec);
                    }
                }
            }
        }
        if let Some(rec) = fetch_arxiv_atom(&client, &arxiv_id).await {
            return Some(rec);
        }
    }

    // 3. Direct OpenAlex work URL (e.g., https://openalex.org/W2741809807)
    if url_or_title.to_lowercase().contains("openalex.org/w") {
        let short_id = short_openalex_id(url_or_title);
        if short_id.starts_with('W') {
            let endpoint = append_mailto(
                &format!(
                    "https://api.openalex.org/works/{}",
                    urlencoding::encode(&short_id)
                ),
                mailto,
            );
            if let Ok(resp) = client.get(&endpoint).send().await {
                if resp.status().is_success() {
                    if let Ok(val) = resp.json::<Value>().await {
                        return parse_work_value(&val);
                    }
                }
            }
        }
    }

    None
}

async fn fetch_arxiv_atom(client: &Client, arxiv_id: &str) -> Option<OpenAlexWorkRecord> {
    let url = format!(
        "https://export.arxiv.org/api/query?id_list={}",
        urlencoding::encode(arxiv_id)
    );
    let text = client.get(&url).send().await.ok()?.text().await.ok()?;
    let entry_start = text.find("<entry>")?;
    let entry_end = text[entry_start..].find("</entry>")? + entry_start;
    let entry = &text[entry_start..entry_end];

    let title = extract_xml_tag(entry, "title")?
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    if title.is_empty() {
        return None;
    }

    let summary = extract_xml_tag(entry, "summary")
        .unwrap_or_default()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let published_raw = extract_xml_tag(entry, "published").unwrap_or_default();
    let published_date = published_raw.chars().take(10).collect::<String>();
    let year = published_date.get(0..4).and_then(|s| s.parse::<i64>().ok());

    let mut authors = Vec::new();
    let mut cursor = entry;
    while let Some(pos) = cursor.find("<name>") {
        let after = &cursor[pos + 6..];
        if let Some(end) = after.find("</name>") {
            let name = after[..end].trim();
            if !name.is_empty() {
                authors.push(name.to_string());
            }
            cursor = &after[end + 7..];
        } else {
            break;
        }
    }

    Some(OpenAlexWorkRecord {
        external_id: format!("arxiv:{}", arxiv_id.to_lowercase()),
        title,
        authors,
        venue: "arXiv".to_string(),
        year,
        published_date,
        doi: format!(
            "10.48550/arXiv.{}",
            arxiv_id.split('v').next().unwrap_or(arxiv_id)
        ),
        url: format!("https://arxiv.org/abs/{arxiv_id}"),
        pdf_url: format!("https://arxiv.org/pdf/{arxiv_id}.pdf"),
        abstract_text: summary,
    })
}

fn extract_xml_tag(xml: &str, tag: &str) -> Option<String> {
    let open = format!("<{tag}>");
    let close = format!("</{tag}>");
    let start = xml.find(&open)? + open.len();
    let end = xml[start..].find(&close)? + start;
    Some(xml[start..end].trim().to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn test_reconstruct_abstract() {
        let idx = json!({
            "Sparse": [0],
            "attention": [1],
            "accelerates": [2],
            "long": [3, 6],
            "context": [4],
            "and": [5],
            "sequences.": [7]
        });
        assert_eq!(
            reconstruct_abstract(&idx),
            "Sparse attention accelerates long context and long sequences."
        );
        assert_eq!(reconstruct_abstract(&Value::Null), "");
    }

    #[test]
    fn test_extract_doi_and_arxiv() {
        assert_eq!(
            extract_doi("https://doi.org/10.1038/s41586-024-07123-4"),
            Some("10.1038/s41586-024-07123-4".to_string())
        );
        assert_eq!(
            extract_doi("Check paper 10.1126/science.abc1234."),
            Some("10.1126/science.abc1234".to_string())
        );
        assert_eq!(
            extract_arxiv_id("https://arxiv.org/abs/2405.12345v2"),
            Some("2405.12345v2".to_string())
        );
        assert_eq!(
            extract_arxiv_id("https://arxiv.org/pdf/2501.00123.pdf"),
            Some("2501.00123".to_string())
        );
        assert_eq!(extract_doi("Just a normal paper title"), None);
        assert_eq!(short_orcid("https://orcid.org/0000-0000-0000-0000"), "");
    }

    #[test]
    fn test_split_name_and_context_and_noise() {
        assert_eq!(
            split_name_and_context("Alice Smith Stanford"),
            ("Alice Smith".to_string(), Some("Stanford".to_string()))
        );
        assert_eq!(
            split_name_and_context("Mary B. Johnson"),
            ("Mary B. Johnson".to_string(), None)
        );
        assert_eq!(
            split_name_and_context("Wei Chen, Yale University"),
            ("Wei Chen".to_string(), Some("Yale University".to_string()))
        );
        assert_eq!(
            split_name_and_context("Wei Li MIT"),
            ("Wei Li".to_string(), Some("MIT".to_string()))
        );
        assert!(looks_like_cjk_institution_noise(
            "某研究院重点实验室中心"
        ));
        assert!(!looks_like_cjk_institution_noise("李明"));
        assert!(!looks_like_cjk_institution_noise("欧阳明"));
    }

    #[test]
    fn test_score_relevance() {
        let topics = vec![
            (
                "t1".to_string(),
                "高效基础模型".to_string(),
                vec![
                    "foundation model".to_string(),
                    "sparse attention".to_string(),
                ],
            ),
            (
                "t2".to_string(),
                "单细胞组学".to_string(),
                vec!["single-cell RNA-seq".to_string()],
            ),
        ];
        let (score, matched, best_id) = score_relevance(
            "Single-cell RNA-seq foundation model with sparse attention",
            "We benchmark multimodal representation learning at scale.",
            &topics,
            &["multimodal".to_string()],
        );
        assert!(score >= 80, "expected high score, got {score}");
        assert_eq!(matched.len(), 2);
        assert_eq!(best_id.as_deref(), Some("t1"));
    }

    #[test]
    fn test_strict_author_name_matching_rejects_prefix_and_sibling_collisions() {
        assert_eq!(match_author_names("Xin Chen", "Xin Chen"), AuthorNameMatch::Exact);
        assert_eq!(match_author_names("Xin Chen", "XIN CHEN"), AuthorNameMatch::Exact);
        assert_eq!(match_author_names("Xin Chen", "xin chen"), AuthorNameMatch::Exact);
        assert_eq!(match_author_names("Xin Chen", "Chen Xin"), AuthorNameMatch::Exact);
        assert_eq!(match_author_names("Xin Chen", "Chen, Xin"), AuthorNameMatch::Exact);
        assert_eq!(match_author_names("Xin Chen", "X. Chen"), AuthorNameMatch::InitialOnly);
        assert_eq!(match_author_names("Xin Chen", "Chen, X."), AuthorNameMatch::InitialOnly);

        // Must NEVER match different given names sharing prefix/substring
        assert_eq!(match_author_names("Xin Chen", "Xinyi Chen"), AuthorNameMatch::None);
        assert_eq!(match_author_names("Xin Chen", "Xin-Yi Chen"), AuthorNameMatch::None);
        assert_eq!(match_author_names("Xin Chen", "Xin Yi Chen"), AuthorNameMatch::None);
        assert_eq!(match_author_names("Xin Chen", "Xin De Chen"), AuthorNameMatch::None);
        assert_eq!(match_author_names("Xin Chen", "Shuchang Chen"), AuthorNameMatch::None);
        assert_eq!(match_author_names("Xin Chen", "Yuxin Chen"), AuthorNameMatch::None);
        assert_eq!(match_author_names("Xin Chen", "Ming-Xin Chen"), AuthorNameMatch::None);
        assert_eq!(match_author_names("Xin Chen", "Lixin Chen"), AuthorNameMatch::None);
        assert_eq!(match_author_names("Xin Chen", "X. Y. Chen"), AuthorNameMatch::None);
        assert_eq!(match_author_names("Xin Chen", "XY Chen"), AuthorNameMatch::None);
        assert_eq!(match_author_names("Xin Chen", "Chen XY"), AuthorNameMatch::None);

        // Hyphenation, middle initials, order, and abbreviations
        assert_eq!(match_author_names("Wei-Ming Lin", "Weiming Lin"), AuthorNameMatch::Exact);
        assert_eq!(match_author_names("Wei-Ming Lin", "Wei Ming Lin"), AuthorNameMatch::Exact);
        assert_eq!(match_author_names("Wei-Ming Lin", "Lin Weiming"), AuthorNameMatch::Exact);
        assert_eq!(match_author_names("Wei-Ming Lin", "Lin, Wei-Ming"), AuthorNameMatch::Exact);
        assert_eq!(match_author_names("Wei-Ming Lin", "W.-M. Lin"), AuthorNameMatch::InitialOnly);
        assert_eq!(match_author_names("Wei-Ming Lin", "WM Lin"), AuthorNameMatch::InitialOnly);
        assert_eq!(match_author_names("David J Miller", "David J. Miller"), AuthorNameMatch::Exact);
        assert_eq!(match_author_names("David J Miller", "David John Miller"), AuthorNameMatch::Strong);
        assert_eq!(match_author_names("David J Miller", "David Miller"), AuthorNameMatch::Strong);
        assert_eq!(match_author_names("David Miller", "David John Miller"), AuthorNameMatch::MiddleNameExpanded);
        assert_eq!(match_author_names("David J Miller", "Miller DJ"), AuthorNameMatch::InitialOnly);
        assert_eq!(match_author_names("Martin K Weber", "Martin Weber"), AuthorNameMatch::Strong);
        assert_eq!(match_author_names("Martin K Weber", "Weber, Martin K."), AuthorNameMatch::Exact);
        assert_eq!(match_author_names("Wei Lin", "LIN, Wei"), AuthorNameMatch::Exact);
        assert_eq!(match_author_names("Wei Lin", "Wei-Ping Lin"), AuthorNameMatch::None);

        // Anti-pollution guard: OpenAlex profile "Xinyi Chen" with abbreviated alias "X. Chen"
        // MUST NOT match query "Xin Chen"
        let xinyi_alts = vec![
            "Chen, X.".to_string(),
            "X Chen".to_string(),
            "X Y Chen".to_string(),
            "X. Chen".to_string(),
            "Xin-Yi Chen".to_string(),
            "Xinyi Chen".to_string(),
        ];
        assert_eq!(
            match_scholar_to_openalex_author("Xin Chen", "Xinyi Chen", &xinyi_alts),
            AuthorNameMatch::None
        );
    }

    #[test]
    fn test_institution_extraction_and_affiliation_overlap() {
        let full_aff = "Department of Oncology, Pacific General Hospital, Stanford University, Palo Alto, USA";
        let queries = extract_institution_search_queries(full_aff);
        assert!(queries.iter().any(|q| q.contains("Pacific General Hospital")));
        assert!(queries.iter().any(|q| q.contains("Stanford University")));

        assert!(affiliation_overlap_score(full_aff, "Pacific General Hospital of Stanford University") >= 0.9);
        assert!(affiliation_overlap_score(full_aff, "Stanford University") >= 0.9);
        assert_eq!(affiliation_overlap_score(full_aff, "Northern Polytechnic Institute"), 0.0);
        assert_eq!(affiliation_overlap_score(full_aff, "Mayo Clinic"), 0.0);

        let med_univ = "Department of Cardiology, The First Affiliated Hospital of Harbor Medical University, Harbor City";
        assert!(affiliation_overlap_score(med_univ, "Harbor Medical University") >= 0.9);
        assert!(affiliation_overlap_score(med_univ, "Harbor University") < 0.45);
        assert_eq!(affiliation_overlap_score(med_univ, "Eastern Tech University"), 0.0);
        // Same-university hospital must still match its parent comprehensive university via Step 1 anchor
        assert!(
            affiliation_overlap_score(
                "Department of Cardiology, Stanford University Hospital, Palo Alto",
                "Stanford University"
            ) >= 0.9
        );
    }

    #[test]
    fn test_extract_institution_search_queries_utf8_diacritics_and_dashes() {
        let paris = "Hôpital Saint-Antoine of Sorbonne University, Paris, France";
        let q_paris = extract_institution_search_queries(paris);
        assert!(q_paris.iter().any(|q| q.contains("Hôpital Saint-Antoine")));
        assert!(q_paris.iter().any(|q| q.eq_ignore_ascii_case("sorbonne university")));

        let berlin = "Charité – Universitätsmedizin Berlin, Clinic of Rheumatology and Clinical Immunology of Freie Universität Berlin";
        let q_berlin = extract_institution_search_queries(berlin);
        assert!(!q_berlin.is_empty());

        let saclay = "Université Paris-Saclay, Faculté de Médecine, Hôpital Bicêtre of Assistance Publique Hôpitaux de Paris";
        let q_saclay = extract_institution_search_queries(saclay);
        assert!(q_saclay.iter().any(|q| q.contains("Université Paris-Saclay")));

        assert!(
            affiliation_overlap_score(
                "Hôpital Saint-Antoine, Sorbonne Université, Paris",
                "Hopital Saint-Antoine, Sorbonne University"
            ) >= 0.8
        );
    }

    #[test]
    fn test_non_paper_filtering_and_work_scholar_verification() {
        let xin_chen = ScholarMatchContext {
            openalex_id: Some("A5100001001"),
            name: "Xin Chen",
            orcid: Some("0000-0002-5000-1189"),
            affiliation: Some("Department of Oncology, Pacific General Hospital, Stanford University, USA"),
            research_focus: Some("Immunotherapy / Tumor Microenvironment"),
        };

        let figshare_code = json!({
            "id": "https://openalex.org/W7200000001",
            "display_name": "Codes of PV-Refined framework",
            "type": "software",
            "is_paratext": false,
            "doi": "https://doi.org/10.6084/m9.figshare.32681988",
            "primary_location": {
                "source": { "display_name": "Figshare", "type": "repository" }
            },
            "authorships": [
                { "raw_author_name": "Xinyi Chen", "author": { "id": "https://openalex.org/A5060000001", "display_name": "Xinyi Chen" } },
                { "raw_author_name": "Shuchang Chen", "author": { "id": "https://openalex.org/A5000000002", "display_name": "Shuchang Chen" } }
            ]
        });
        assert!(is_excluded_non_paper_work(&figshare_code));
        assert!(!work_matches_tracked_scholar(&figshare_code, &xin_chen));

        let zenodo_dataset = json!({
            "id": "https://openalex.org/W9999999",
            "display_name": "Summary statistics archive",
            "type": "article",
            "doi": "https://doi.org/10.5281/zenodo.1234567",
            "primary_location": { "source": { "display_name": "Zenodo", "type": "repository" } }
        });
        assert!(is_excluded_non_paper_work(&zenodo_dataset));

        let conf_abstract = json!({
            "id": "https://openalex.org/W7169840471",
            "display_name": "Abstract B049: Preliminary study",
            "type": "conference-abstract",
            "primary_location": { "source": { "display_name": "Clinical Cancer Research" } }
        });
        assert!(is_excluded_non_paper_work(&conf_abstract));

        let paratext = json!({
            "id": "https://openalex.org/W888888",
            "display_name": "Front Cover",
            "type": "article",
            "is_paratext": true
        });
        assert!(is_excluded_non_paper_work(&paratext));

        let valid_paper = json!({
            "id": "https://openalex.org/W7000001",
            "display_name": "Checkpoint blockade remodeling in solid tumors",
            "type": "article",
            "primary_location": { "source": { "display_name": "Nature Medicine" } },
            "authorships": [
                {
                    "raw_author_name": "Xin Chen",
                    "author": { "id": "https://openalex.org/A5100001001", "display_name": "Xin Chen" },
                    "institutions": [{ "display_name": "Pacific General Hospital" }],
                    "raw_affiliation_strings": ["Department of Oncology, Pacific General Hospital, Stanford University"]
                }
            ]
        });
        assert!(!is_excluded_non_paper_work(&valid_paper));
        assert!(work_matches_tracked_scholar(&valid_paper, &xin_chen));

        let biorxiv_preprint = json!({
            "id": "https://openalex.org/W7000002",
            "display_name": "Single-cell atlas of myeloid reprogramming",
            "type": "preprint",
            "type_crossref": "posted-content",
            "primary_location": { "source": { "display_name": "bioRxiv (Cold Spring Harbor Laboratory)", "type": "repository" } },
            "authorships": [
                {
                    "raw_author_name": "Xin Chen",
                    "author": { "id": "https://openalex.org/A5100001001", "display_name": "Xin Chen" },
                    "institutions": [{ "display_name": "Stanford University" }]
                }
            ]
        });
        assert!(!is_excluded_non_paper_work(&biorxiv_preprint));
        assert!(work_matches_tracked_scholar(&biorxiv_preprint, &xin_chen));

        // Homonym pollution from unrelated institution -> rejected
        let polluted_homonym = json!({
            "id": "https://openalex.org/W7000003",
            "display_name": "Unrelated industrial chemistry study",
            "type": "article",
            "primary_location": { "source": { "display_name": "Journal of Applied Chemistry" } },
            "authorships": [
                {
                    "raw_author_name": "X Chen",
                    "author": { "id": "https://openalex.org/A5100001001", "display_name": "Xin Chen" },
                    "institutions": [{ "display_name": "Northern Polytechnic Institute" }]
                }
            ]
        });
        assert!(!work_matches_tracked_scholar(&polluted_homonym, &xin_chen));

        // Wrong-author journal paper (Xinyi Chen) -> rejected by strict name check
        let xinyi_journal = json!({
            "id": "https://openalex.org/W7204591545",
            "display_name": "Cohort study of maternal nutrition",
            "type": "article",
            "primary_location": { "source": { "display_name": "BMC Medicine" } },
            "authorships": [
                {
                    "raw_author_name": "Xinyi Chen",
                    "author": { "id": "https://openalex.org/A5060000001", "display_name": "Xinyi Chen" },
                    "institutions": [{ "display_name": "Stanford University" }]
                }
            ]
        });
        assert!(!work_matches_tracked_scholar(&xinyi_journal, &xin_chen));
    }

    #[test]
    fn test_cjk_and_mixed_scholar_name_openalex_matching() {
        assert_eq!(extract_latin_name_from_scholar("陈新"), None);
        assert_eq!(extract_latin_name_from_scholar("陈新 MD"), None);
        assert_eq!(
            extract_latin_name_from_scholar("陈新 (Xin Chen)").as_deref(),
            Some("Xin Chen")
        );
        assert_eq!(
            extract_latin_name_from_scholar("林伟明 · Wei-Ming Lin").as_deref(),
            Some("Wei-Ming Lin")
        );
        assert_eq!(
            extract_latin_name_from_scholar("陈新 / Xin Chen").as_deref(),
            Some("Xin Chen")
        );

        let cjk_xin = ScholarMatchContext {
            openalex_id: Some("A5100001001"),
            name: "陈新",
            orcid: Some("0000-0002-5000-1189"),
            affiliation: Some("Pacific General Hospital, Stanford University"),
            research_focus: Some("Oncology"),
        };
        let english_work_no_orcid = json!({
            "id": "https://openalex.org/W7100001",
            "display_name": "Clinical outcomes of targeted immunotherapy",
            "type": "article",
            "primary_location": { "source": { "display_name": "Lancet Oncology" } },
            "authorships": [
                {
                    "raw_author_name": "Xin Chen",
                    "author": { "id": "https://openalex.org/A5100001001", "display_name": "Xin Chen" },
                    "institutions": [{ "display_name": "Pacific General Hospital" }]
                }
            ]
        });
        assert!(work_matches_tracked_scholar(&english_work_no_orcid, &cjk_xin));

        let english_no_inst = json!({
            "id": "https://openalex.org/W7100002",
            "display_name": "Biomarker validation study",
            "type": "article",
            "primary_location": { "source": { "display_name": "Nature Cancer" } },
            "authorships": [
                {
                    "raw_author_name": "Xin Chen",
                    "author": { "id": "https://openalex.org/A5100001001", "display_name": "Xin Chen" }
                }
            ]
        });
        assert!(work_matches_tracked_scholar(&english_no_inst, &cjk_xin));

        let polluted = json!({
            "id": "https://openalex.org/W7100003",
            "display_name": "Unrelated industrial process",
            "type": "article",
            "primary_location": { "source": { "display_name": "Industrial Engineering" } },
            "authorships": [
                {
                    "raw_author_name": "Xin Chen",
                    "author": { "id": "https://openalex.org/A5100001001", "display_name": "Xin Chen" },
                    "institutions": [{ "display_name": "Northern Polytechnic Institute" }]
                }
            ]
        });
        assert!(!work_matches_tracked_scholar(&polluted, &cjk_xin));

        let mixed_xin = ScholarMatchContext {
            openalex_id: None,
            name: "陈新 (Xin Chen)",
            orcid: Some("0000-0002-5000-1189"),
            affiliation: Some("Pacific General Hospital, Stanford University"),
            research_focus: Some("Oncology"),
        };
        assert!(work_matches_tracked_scholar(&english_work_no_orcid, &mixed_xin));

        let xinyi_work = json!({
            "id": "https://openalex.org/W7100004",
            "display_name": "Unrelated cohort study",
            "type": "article",
            "primary_location": { "source": { "display_name": "BMC Medicine" } },
            "authorships": [
                {
                    "raw_author_name": "Xinyi Chen",
                    "author": { "id": "https://openalex.org/A5060000001", "display_name": "Xinyi Chen" },
                    "institutions": [{ "display_name": "Pacific General Hospital" }]
                }
            ]
        });
        assert!(!work_matches_tracked_scholar(&xinyi_work, &mixed_xin));
    }

    #[test]
    fn test_verify_openalex_profile_rejects_homonyms_and_preserves_sparse_existing_bindings() {
        let xin_ctx = ScholarMatchContext {
            openalex_id: Some("A5100001001"),
            name: "Xin Chen",
            orcid: Some("0000-0002-5000-1189"),
            affiliation: Some("Department of Oncology, Pacific General Hospital, Stanford University"),
            research_focus: Some("Immunotherapy"),
        };
        let wrong_xinyi = OpenAlexAuthorEnriched {
            candidate: OpenAlexAuthorCandidate {
                openalex_id: "A5060000001".into(),
                display_name: "Xinyi Chen".into(),
                affiliation: "Mayo Clinic".into(),
                orcid: "0000-0002-1800-4562".into(),
                h_index: 34,
                works_count: 175,
                citations_count: 3457,
                topics: vec!["Lymphoma Diagnosis and Treatment".into()],
            },
            all_affiliations: vec!["Mayo Clinic".into()],
            name_alternatives: vec!["X. Chen".into(), "Chen, X.".into(), "Xinyi Chen".into()],
            is_biomedical: true,
        };
        let real_xin = OpenAlexAuthorEnriched {
            candidate: OpenAlexAuthorCandidate {
                openalex_id: "A5100001001".into(),
                display_name: "Xin Chen".into(),
                affiliation: "Pacific General Hospital".into(),
                orcid: "0000-0002-5000-1189".into(),
                h_index: 25,
                works_count: 135,
                citations_count: 1748,
                topics: vec!["Cancer Immunotherapy".into()],
            },
            all_affiliations: vec!["Stanford University".into(), "Pacific General Hospital".into()],
            name_alternatives: vec!["Xin Chen".into()],
            is_biomedical: true,
        };
        assert!(!verify_openalex_profile_for_scholar(&wrong_xinyi, &xin_ctx, false));
        assert!(!verify_openalex_profile_for_scholar(&wrong_xinyi, &xin_ctx, true));
        assert!(verify_openalex_profile_for_scholar(&real_xin, &xin_ctx, false));

        // Non-biomedical homonym (Organic Electronics) must be rejected for medical scholar
        let wei_ctx = ScholarMatchContext {
            openalex_id: None,
            name: "Wei Lin",
            orcid: Some("0000-0001-9100-2985"),
            affiliation: Some("Department of Cardiology, Harbor Medical University"),
            research_focus: Some("Heart Failure"),
        };
        let wrong_oled = OpenAlexAuthorEnriched {
            candidate: OpenAlexAuthorCandidate {
                openalex_id: "A5100009999".into(),
                display_name: "Wei Lin".into(),
                affiliation: "Eastern Tech University".into(),
                orcid: "0000-0001-7000-6408".into(),
                h_index: 120,
                works_count: 1500,
                citations_count: 90000,
                topics: vec!["Organic Light-Emitting Diodes Research".into()],
            },
            all_affiliations: vec!["Eastern Tech University".into()],
            name_alternatives: vec!["Wei Lin".into()],
            is_biomedical: false,
        };
        assert!(!verify_openalex_profile_for_scholar(&wrong_oled, &wei_ctx, false));
        assert!(!verify_openalex_profile_for_scholar(&wrong_oled, &wei_ctx, true));

        // Sparse OpenAlex profile (empty affiliations & empty topics) with matching name:
        // preserved when verifying existing binding, rejected for brand-new auto-binding
        let xin_no_orcid = ScholarMatchContext {
            orcid: None,
            ..xin_ctx
        };
        let sparse_profile = OpenAlexAuthorEnriched {
            candidate: OpenAlexAuthorCandidate {
                openalex_id: "A5100001001".into(),
                display_name: "Xin Chen".into(),
                affiliation: String::new(),
                orcid: String::new(),
                h_index: 5,
                works_count: 12,
                citations_count: 90,
                topics: Vec::new(),
            },
            all_affiliations: Vec::new(),
            name_alternatives: vec!["Xin Chen".into()],
            is_biomedical: false,
        };
        assert!(verify_openalex_profile_for_scholar(&sparse_profile, &xin_no_orcid, true));
        assert!(!verify_openalex_profile_for_scholar(&sparse_profile, &xin_no_orcid, false));

        // Existing binding with conflicting ORCID & empty affiliations must still be rejected
        let sparse_wrong_orcid = OpenAlexAuthorEnriched {
            candidate: OpenAlexAuthorCandidate {
                orcid: "0000-0009-9999-9999".into(),
                ..sparse_profile.candidate.clone()
            },
            ..sparse_profile.clone()
        };
        assert!(!verify_openalex_profile_for_scholar(&sparse_wrong_orcid, &xin_ctx, true));

        // Pure CJK scholar with existing Latin OpenAlex binding: preserved when matching/sparse,
        // rejected on explicit institution conflict or contradicting CJK name
        let cjk_ctx = ScholarMatchContext {
            openalex_id: Some("A5100001001"),
            name: "陈新",
            orcid: None,
            affiliation: Some("Pacific General Hospital, Stanford University"),
            research_focus: Some("Oncology"),
        };
        let valid_latin_no_orcid = OpenAlexAuthorEnriched {
            candidate: OpenAlexAuthorCandidate {
                orcid: String::new(),
                ..real_xin.candidate.clone()
            },
            ..real_xin
        };
        assert!(verify_openalex_profile_for_scholar(&valid_latin_no_orcid, &cjk_ctx, true));
        assert!(verify_openalex_profile_for_scholar(&sparse_profile, &cjk_ctx, true));
        assert!(!verify_openalex_profile_for_scholar(&valid_latin_no_orcid, &cjk_ctx, false));
        assert!(!verify_openalex_profile_for_scholar(&wrong_xinyi, &cjk_ctx, true));

        let wrong_cjk = OpenAlexAuthorEnriched {
            candidate: OpenAlexAuthorCandidate {
                display_name: "陈新怡".into(),
                ..valid_latin_no_orcid.candidate.clone()
            },
            ..valid_latin_no_orcid
        };
        assert!(!verify_openalex_profile_for_scholar(&wrong_cjk, &cjk_ctx, true));
    }

    #[test]
    fn test_extract_arxiv_id_unicode_casefold_safe() {
        // Characters whose Unicode `.to_lowercase()` changes UTF-8 byte length:
        // 'İ' (U+0130, 2 bytes -> 3 bytes), 'ẞ' (U+1E9E, 3 bytes -> 2 bytes), 'K' (U+212A, 3 bytes -> 1 byte)
        assert_eq!(
            extract_arxiv_id("İ arXiv:2401.12345"),
            Some("2401.12345".to_string())
        );
        assert_eq!(
            extract_arxiv_id("ẞ https://ARXIV.ORG/abs/2405.98765v2"),
            Some("2405.98765v2".to_string())
        );
        assert_eq!(
            extract_arxiv_id("K https://arxiv.org/pdf/2311.00123.pdf"),
            Some("2311.00123".to_string())
        );
        assert_eq!(extract_arxiv_id("İẞK no arxiv link here"), None);
    }
}
