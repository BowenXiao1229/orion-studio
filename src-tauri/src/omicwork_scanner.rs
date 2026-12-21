use std::collections::HashSet;
use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};

use anyhow::{anyhow, Result};
use base64::Engine as _;
use rusqlite::Connection;

use crate::omicwork_core::{
    build_session_detail, is_absolute_or_rooted, is_windows_drive_path, lexically_normalize_path,
    load_session_record, next_node_id, normalize_task_dir, normalize_workspace_path, now_iso_ms,
    refresh_asset_stats, same_asset_path, save_session_record, strip_windows_verbatim_prefix,
    system_time_to_iso, to_file_uri, validate_session_id,
};
use crate::omicwork_models::{
    BioAssetItem, ClearScannedOutcome, FilePreviewResult, ResultItem, ScanWorkspaceOutcome,
    ScanWorkspaceSummary, TablePreviewResult, MAX_INLINE_IMAGE_BYTES, MAX_INLINE_TEXT_BYTES,
    MAX_SCAN_DEPTH, MAX_SCAN_FILES, MAX_TABLE_PAGE_SIZE, MAX_TABLE_PARSE_BYTES,
};

// ============================================================
// Bioinfo File Classification
// ============================================================

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BioFileClassification {
    pub category: String,
    pub role: String,
    pub extension: String,
    pub language: Option<String>,
    pub preview_kind: String,
    pub mime_type: String,
}

const COMPOUND_DATA_EXTENSIONS: &[&str] = &[
    ".vcf.gz",
    ".fastq.gz",
    ".fq.gz",
    ".mtx.gz",
    ".bed.gz",
    ".gtf.gz",
    ".gff.gz",
    ".gff3.gz",
    ".csv.gz",
    ".tsv.gz",
];

const DATA_EXTENSIONS: &[&str] = &[
    ".csv",
    ".tsv",
    ".tab",
    ".txt",
    ".xlsx",
    ".xls",
    ".rds",
    ".rdata",
    ".rda",
    ".h5ad",
    ".h5",
    ".loom",
    ".parquet",
    ".feather",
    ".vcf",
    ".bed",
    ".gtf",
    ".gff",
    ".gff3",
    ".fastq",
    ".fq",
    ".bam",
    ".sam",
    ".mtx",
    ".vcf.gz",
    ".fastq.gz",
    ".fq.gz",
    ".mtx.gz",
    ".bed.gz",
    ".gtf.gz",
    ".gff.gz",
    ".gff3.gz",
    ".csv.gz",
    ".tsv.gz",
];

pub const SKIPPED_SCAN_DIRS: &[&str] = &[
    ".git",
    "node_modules",
    ".venv",
    "venv",
    "__pycache__",
    "renv",
    ".rproj.user",
    "target",
    "dist",
    "build",
    ".next",
    ".cache",
    ".pytest_cache",
    ".mypy_cache",
    ".ipynb_checkpoints",
    ".snakemake",
    "work",
];

const SKIPPED_SCAN_FILES: &[&str] = &[".ds_store", "thumbs.db", "desktop.ini"];

const MAX_TABLE_COLUMNS: usize = 64;
const MAX_CELL_CHARS: usize = 500;

pub fn extract_bio_extension(file_path: &Path) -> String {
    let base = file_path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();

    for compound in COMPOUND_DATA_EXTENSIONS {
        if base.ends_with(compound) {
            return (*compound).to_string();
        }
    }
    if let Some(dot_idx) = base.rfind('.') {
        if dot_idx > 0 {
            return base[dot_idx..].to_string();
        }
    }
    String::new()
}

fn infer_data_role(base_lower: &str, ext: &str) -> &'static str {
    if matches!(
        ext,
        ".h5ad" | ".h5" | ".loom" | ".mtx" | ".mtx.gz" | ".rds" | ".rdata" | ".rda"
    ) {
        return "matrix";
    }
    if ["meta", "sample", "clinical", "pheno", "coldata", "design"]
        .iter()
        .any(|kw| base_lower.contains(kw))
    {
        return "metadata";
    }
    if ["clean", "filter", "norm", "qc", "processed"]
        .iter()
        .any(|kw| base_lower.contains(kw))
    {
        return "cleaned_data";
    }
    "raw_data"
}

fn infer_data_preview_kind(ext: &str) -> (&'static str, &'static str) {
    match ext {
        ".csv" => ("table", "text/csv"),
        ".tsv" | ".tab" => ("table", "text/tab-separated-values"),
        ".txt" | ".bed" | ".gtf" | ".gff" | ".gff3" | ".vcf" | ".sam" => ("text", "text/plain"),
        _ => ("binary", "application/octet-stream"),
    }
}

pub fn classify_bio_file(file_path: &Path) -> BioFileClassification {
    let base = file_path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("");
    let base_lower = base.to_ascii_lowercase();
    let ext = extract_bio_extension(file_path);

    if base_lower == "snakefile" {
        return BioFileClassification {
            category: "code".to_string(),
            role: "script".to_string(),
            extension: String::new(),
            language: Some("Snakemake".to_string()),
            preview_kind: "code".to_string(),
            mime_type: "text/plain".to_string(),
        };
    }

    let code_info: Option<(&str, &str, &str)> = match ext.as_str() {
        ".r" => Some(("R", "script", "text/plain")),
        ".rmd" => Some(("Rmd", "notebook", "text/markdown")),
        ".qmd" => Some(("Quarto", "notebook", "text/markdown")),
        ".py" => Some(("Python", "script", "text/x-python")),
        ".ipynb" => Some(("Jupyter", "notebook", "application/json")),
        ".sh" | ".bash" => Some(("Shell", "script", "text/x-shellscript")),
        ".ps1" => Some(("PowerShell", "script", "text/plain")),
        ".smk" => Some(("Snakemake", "script", "text/plain")),
        ".nf" => Some(("Nextflow", "script", "text/plain")),
        ".wdl" => Some(("WDL", "script", "text/plain")),
        ".sql" => Some(("SQL", "script", "text/plain")),
        ".jl" => Some(("Julia", "script", "text/plain")),
        ".pl" => Some(("Perl", "script", "text/plain")),
        _ => None,
    };
    if let Some((lang, role, mime)) = code_info {
        return BioFileClassification {
            category: "code".to_string(),
            role: role.to_string(),
            extension: ext.clone(),
            language: Some(lang.to_string()),
            preview_kind: if ext == ".ipynb" { "json" } else { "code" }.to_string(),
            mime_type: mime.to_string(),
        };
    }

    let image_mime: Option<&str> = match ext.as_str() {
        ".png" => Some("image/png"),
        ".svg" => Some("image/svg+xml"),
        ".jpg" | ".jpeg" => Some("image/jpeg"),
        ".webp" => Some("image/webp"),
        ".gif" => Some("image/gif"),
        ".bmp" => Some("image/bmp"),
        ".tif" | ".tiff" => Some("image/tiff"),
        _ => None,
    };
    if let Some(mime) = image_mime {
        let previewable = ext != ".tif" && ext != ".tiff";
        return BioFileClassification {
            category: "result".to_string(),
            role: "figure".to_string(),
            extension: ext,
            language: None,
            preview_kind: if previewable { "image" } else { "binary" }.to_string(),
            mime_type: mime.to_string(),
        };
    }

    let report_info: Option<(&str, &str, &str)> = match ext.as_str() {
        ".pdf" => Some(("figure", "pdf", "application/pdf")),
        ".html" | ".htm" => Some(("report", "text", "text/html")),
        ".docx" => Some((
            "report",
            "binary",
            "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        )),
        _ => None,
    };
    if let Some((role, pkind, mime)) = report_info {
        return BioFileClassification {
            category: "result".to_string(),
            role: role.to_string(),
            extension: ext,
            language: None,
            preview_kind: pkind.to_string(),
            mime_type: mime.to_string(),
        };
    }

    if DATA_EXTENSIONS.contains(&ext.as_str()) {
        let (pkind, mime) = infer_data_preview_kind(&ext);
        return BioFileClassification {
            category: "data".to_string(),
            role: infer_data_role(&base_lower, &ext).to_string(),
            extension: ext,
            language: None,
            preview_kind: pkind.to_string(),
            mime_type: mime.to_string(),
        };
    }

    let other_text: Option<(&str, &str)> = match ext.as_str() {
        ".md" | ".markdown" => Some(("markdown", "text/markdown")),
        ".json" => Some(("json", "application/json")),
        ".yaml" | ".yml" => Some(("text", "text/yaml")),
        ".toml" | ".ini" | ".cfg" | ".log" => Some(("text", "text/plain")),
        _ => None,
    };
    if let Some((pkind, mime)) = other_text {
        return BioFileClassification {
            category: "file".to_string(),
            role: "other".to_string(),
            extension: ext,
            language: None,
            preview_kind: pkind.to_string(),
            mime_type: mime.to_string(),
        };
    }

    BioFileClassification {
        category: "file".to_string(),
        role: "other".to_string(),
        extension: ext,
        language: None,
        preview_kind: "other".to_string(),
        mime_type: "application/octet-stream".to_string(),
    }
}

// ============================================================
// Path Safety & Containment Helpers
// ============================================================

pub fn has_parent_traversal_segment(raw_path: &str) -> bool {
    raw_path
        .replace('\\', "/")
        .split('/')
        .any(|seg| seg == "..")
}

pub fn from_posix_rel(base_dir: &Path, rel_path: &str) -> PathBuf {
    let normalized = rel_path.replace('\\', "/");
    let mut out = base_dir.to_path_buf();
    for seg in normalized.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        out.push(seg);
    }
    lexically_normalize_path(&out)
}

fn comparable_segments(path: &Path) -> Vec<String> {
    let raw = strip_windows_verbatim_prefix(&path.to_string_lossy()).to_string();
    let norm = lexically_normalize_path(Path::new(&raw));
    let ci = cfg!(windows) || is_windows_drive_path(&raw);
    norm.components()
        .filter_map(|c| match c {
            std::path::Component::RootDir => Some("/".to_string()),
            other => {
                let s = other.as_os_str().to_string_lossy();
                if s.is_empty() {
                    None
                } else if ci {
                    Some(s.to_lowercase())
                } else {
                    Some(s.into_owned())
                }
            }
        })
        .collect()
}

pub fn to_posix_rel(base_dir: &Path, target_path: &Path) -> String {
    let base_raw = strip_windows_verbatim_prefix(&base_dir.to_string_lossy()).to_string();
    let target_raw = strip_windows_verbatim_prefix(&target_path.to_string_lossy()).to_string();
    let base_norm = lexically_normalize_path(Path::new(&base_raw));
    let target_norm = lexically_normalize_path(Path::new(&target_raw));

    let extract = |p: &Path| -> Vec<String> {
        p.components()
            .filter_map(|c| match c {
                std::path::Component::RootDir => Some("/".to_string()),
                other => {
                    let s = other.as_os_str().to_string_lossy();
                    if s.is_empty() {
                        None
                    } else {
                        Some(s.into_owned())
                    }
                }
            })
            .collect()
    };

    let base_comps = extract(&base_norm);
    let target_comps = extract(&target_norm);

    let case_insensitive = cfg!(windows) || is_windows_drive_path(&base_raw);
    let mut prefix_len = 0;
    while prefix_len < base_comps.len() && prefix_len < target_comps.len() {
        let eq = if case_insensitive {
            base_comps[prefix_len].to_lowercase() == target_comps[prefix_len].to_lowercase()
        } else {
            base_comps[prefix_len] == target_comps[prefix_len]
        };
        if !eq {
            break;
        }
        prefix_len += 1;
    }

    if prefix_len == base_comps.len() {
        return target_comps[prefix_len..].join("/");
    }

    let mut rel_parts = vec!["..".to_string(); base_comps.len() - prefix_len];
    rel_parts.extend(target_comps[prefix_len..].iter().cloned());
    rel_parts.join("/")
}

pub fn assert_inside_dir(base_dir: &Path, candidate: &Path) -> Result<PathBuf> {
    let cand_str = candidate.to_string_lossy();
    if cand_str.contains('\0') {
        return Err(anyhow!("Path contains invalid NUL byte."));
    }

    let base_segs = comparable_segments(base_dir);
    let cand_segs = comparable_segments(candidate);

    if base_segs.is_empty()
        || cand_segs.len() < base_segs.len()
        || !base_segs.iter().zip(cand_segs.iter()).all(|(a, b)| a == b)
    {
        return Err(anyhow!(
            "Access denied: path \"{}\" is outside allowed directory \"{}\".",
            candidate.display(),
            base_dir.display()
        ));
    }

    // Also block symlink escape when both paths exist on disk
    if base_dir.exists() && candidate.exists() {
        if let (Ok(real_base), Ok(real_cand)) = (fs::canonicalize(base_dir), fs::canonicalize(candidate))
        {
            let real_base_segs = comparable_segments(&real_base);
            let real_cand_segs = comparable_segments(&real_cand);
            if real_cand_segs.len() < real_base_segs.len()
                || !real_base_segs
                    .iter()
                    .zip(real_cand_segs.iter())
                    .all(|(a, b)| a == b)
            {
                return Err(anyhow!(
                    "Access denied: resolved symlink \"{}\" escapes allowed directory \"{}\".",
                    candidate.display(),
                    base_dir.display()
                ));
            }
        }
    }

    let clean_cand = strip_windows_verbatim_prefix(&cand_str);
    Ok(lexically_normalize_path(Path::new(clean_cand)))
}

pub fn is_path_inside_dir(base_dir: &Path, candidate: &Path) -> bool {
    assert_inside_dir(base_dir, candidate).is_ok()
}

pub fn resolve_inside_dir(base_dir: &Path, rel_or_abs: &str) -> Result<PathBuf> {
    let trimmed = rel_or_abs.trim();
    if trimmed.is_empty() {
        return Err(anyhow!("Path must be non-empty."));
    }
    if trimmed.contains('\0') {
        return Err(anyhow!("Path contains invalid NUL byte."));
    }
    let candidate = if is_absolute_or_rooted(trimmed) {
        lexically_normalize_path(Path::new(trimmed))
    } else {
        if has_parent_traversal_segment(trimmed) {
            return Err(anyhow!(
                "Access denied: path \"{}\" escapes allowed directory \"{}\".",
                rel_or_abs,
                base_dir.display()
            ));
        }
        from_posix_rel(base_dir, trimmed)
    };
    assert_inside_dir(base_dir, &candidate)
}

// ============================================================
// 4-Level Anti-Cross-Talk Scan Scope
// ============================================================

#[derive(Debug, Clone)]
pub struct ResolvedScanScope {
    pub scope_dirs: Vec<String>,
    pub root_only: bool,
    pub label: String,
    pub note: Option<String>,
}

pub fn list_top_level_sub_dirs(workspace_root: &str, max_dirs: usize) -> Vec<String> {
    let root = Path::new(workspace_root);
    if !root.is_dir() {
        return Vec::new();
    }
    let Ok(entries) = fs::read_dir(root) else {
        return Vec::new();
    };
    let mut sub_dirs = Vec::new();
    for entry in entries.flatten() {
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if ft.is_symlink() || !ft.is_dir() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        let lower = name.to_ascii_lowercase();
        if lower.starts_with('.') || SKIPPED_SCAN_DIRS.contains(&lower.as_str()) {
            continue;
        }
        sub_dirs.push(name);
    }
    sub_dirs.sort_by_key(|s| s.to_lowercase());
    sub_dirs.truncate(max_dirs);
    sub_dirs
}

pub fn infer_scope_dirs_from_agent_assets(assets: &[BioAssetItem]) -> Vec<String> {
    let mut inferred = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();

    for asset in assets {
        if asset.source != "agent" || asset.external {
            continue;
        }
        let raw = asset
            .path
            .replace('\\', "/")
            .trim_start_matches("./")
            .to_string();
        if raw.is_empty() || is_absolute_or_rooted(&raw) {
            continue;
        }
        let segments: Vec<&str> = raw.split('/').filter(|s| !s.is_empty()).collect();
        if segments.len() < 2 {
            continue;
        }
        let top_dir = segments[0];
        let lower = top_dir.to_ascii_lowercase();
        if top_dir == "."
            || top_dir == ".."
            || top_dir.starts_with('.')
            || SKIPPED_SCAN_DIRS.contains(&lower.as_str())
        {
            continue;
        }
        let key = if cfg!(windows) {
            lower
        } else {
            top_dir.to_string()
        };
        if seen.insert(key) {
            inferred.push(top_dir.to_string());
        }
    }

    inferred.sort_by_key(|s| s.to_lowercase());
    inferred
}

pub fn is_rel_path_inside_scope_dirs(rel_path: &str, scope_dirs: &[String]) -> bool {
    let norm_rel = rel_path.replace('\\', "/").trim_start_matches("./").to_string();
    let cmp_rel = if cfg!(windows) {
        norm_rel.to_lowercase()
    } else {
        norm_rel
    };

    for dir in scope_dirs {
        let norm_dir = dir
            .replace('\\', "/")
            .trim_start_matches("./")
            .trim_end_matches('/')
            .to_string();
        if norm_dir.is_empty() {
            continue;
        }
        let cmp_dir = if cfg!(windows) {
            norm_dir.to_lowercase()
        } else {
            norm_dir
        };
        if cmp_rel == cmp_dir || cmp_rel.starts_with(&format!("{cmp_dir}/")) {
            return true;
        }
    }
    false
}

fn root_only_hint(language: &str) -> String {
    if language.eq_ignore_ascii_case("en-US") {
        "No task subfolder set; scanned root-level files only. Pick a subfolder or let AI register its first file.".to_string()
    } else {
        "未指定任务子目录，仅扫描工作区根目录文件；可选择具体子目录或让 AI 登记首个文件后再扫描。".to_string()
    }
}

fn no_workspace_hint(language: &str) -> String {
    if language.eq_ignore_ascii_case("en-US") {
        "No workspace is bound to this session.".to_string()
    } else {
        "当前会话未绑定工作区路径，无法扫描文件。".to_string()
    }
}

/// Read-only scope resolution (never throws; used for building session detail metadata).
pub fn resolve_scan_scope_readonly(
    workspace: Option<&str>,
    task_dir: Option<&str>,
    assets: &[BioAssetItem],
    language: &str,
    explicit_sub_dir: Option<&str>,
) -> ResolvedScanScope {
    resolve_scan_scope_strict(workspace, task_dir, assets, language, explicit_sub_dir).unwrap_or_else(
        |_| ResolvedScanScope {
            scope_dirs: Vec::new(),
            root_only: true,
            label: String::new(),
            note: Some(root_only_hint(language)),
        },
    )
}

/// Strict 4-level anti-cross-talk scope resolution:
/// 1. Explicit `sub_dir` (validates existence on disk)
/// 2. Persisted `task_dir`
/// 3. Inferred top-level dirs from `source == "agent"` assets
/// 4. Workspace root only (`max_depth = 0`)
pub fn resolve_scan_scope_strict(
    workspace: Option<&str>,
    task_dir: Option<&str>,
    assets: &[BioAssetItem],
    language: &str,
    explicit_sub_dir: Option<&str>,
) -> Result<ResolvedScanScope> {
    let Some(ws) = workspace.filter(|s| !s.trim().is_empty()) else {
        return Ok(ResolvedScanScope {
            scope_dirs: Vec::new(),
            root_only: true,
            label: String::new(),
            note: Some(no_workspace_hint(language)),
        });
    };
    let ws_path = Path::new(ws);

    // Level 1: explicit sub_dir
    if let Some(raw_sub) = explicit_sub_dir.map(str::trim).filter(|s| !s.is_empty()) {
        let Some(norm_sub) = normalize_task_dir(Some(ws), Some(raw_sub))? else {
            return Ok(ResolvedScanScope {
                scope_dirs: Vec::new(),
                root_only: true,
                label: String::new(),
                note: Some(root_only_hint(language)),
            });
        };
        let abs_dir = resolve_inside_dir(ws_path, &norm_sub)?;
        if !abs_dir.is_dir() {
            return Err(anyhow!(
                "Scan subdirectory does not exist: \"{}\"",
                raw_sub
            ));
        }
        return Ok(ResolvedScanScope {
            scope_dirs: vec![norm_sub.clone()],
            root_only: false,
            label: format!("{norm_sub}/"),
            note: None,
        });
    }

    // Level 2: persisted session task_dir
    if let Some(td) = task_dir.map(str::trim).filter(|s| !s.is_empty()) {
        if let Ok(Some(norm_td)) = normalize_task_dir(Some(ws), Some(td)) {
            if let Ok(abs_dir) = resolve_inside_dir(ws_path, &norm_td) {
                if abs_dir.is_dir() {
                    return Ok(ResolvedScanScope {
                        scope_dirs: vec![norm_td.clone()],
                        root_only: false,
                        label: format!("{norm_td}/"),
                        note: None,
                    });
                }
            }
        }
    }

    // Level 3: inferred from source == "agent" assets
    let inferred = infer_scope_dirs_from_agent_assets(assets);
    let existing_inferred: Vec<String> = inferred
        .into_iter()
        .filter(|dir| {
            resolve_inside_dir(ws_path, dir)
                .map(|p| p.is_dir())
                .unwrap_or(false)
        })
        .collect();
    if !existing_inferred.is_empty() {
        let label = existing_inferred
            .iter()
            .map(|d| format!("{d}/"))
            .collect::<Vec<_>>()
            .join(", ");
        return Ok(ResolvedScanScope {
            scope_dirs: existing_inferred,
            root_only: false,
            label,
            note: None,
        });
    }

    // Level 4: root-only fallback (max_depth = 0)
    Ok(ResolvedScanScope {
        scope_dirs: Vec::new(),
        root_only: true,
        label: String::new(),
        note: Some(root_only_hint(language)),
    })
}

// ============================================================
// Workspace File Walker
// ============================================================

#[derive(Debug, Clone)]
pub struct ScannedWorkspaceFile {
    pub abs_path: PathBuf,
    pub rel_path: String,
    pub name: String,
    pub file_uri: String,
    pub size_bytes: u64,
    pub updated_at: String,
    pub classification: BioFileClassification,
}

pub fn scan_bio_workspace(
    workspace_root: &Path,
    sub_dirs: &[String],
    root_only: bool,
    max_depth: usize,
    max_files: usize,
) -> (Vec<ScannedWorkspaceFile>, bool) {
    if !workspace_root.is_dir() {
        return (Vec::new(), false);
    }

    let effective_depth = if root_only { 0 } else { max_depth };
    let mut files: Vec<ScannedWorkspaceFile> = Vec::new();
    let mut seen_rel: HashSet<String> = HashSet::new();
    let mut truncated = false;

    fn walk(
        root: &Path,
        current: &Path,
        depth: usize,
        max_depth: usize,
        max_files: usize,
        files: &mut Vec<ScannedWorkspaceFile>,
        seen_rel: &mut HashSet<String>,
        truncated: &mut bool,
    ) {
        if *truncated {
            return;
        }
        let Ok(read_dir) = fs::read_dir(current) else {
            return;
        };
        let mut entries: Vec<fs::DirEntry> = read_dir.flatten().collect();
        entries.sort_by_key(|e| e.file_name().to_string_lossy().to_lowercase());

        for entry in entries {
            if *truncated {
                return;
            }
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            if ft.is_symlink() {
                continue;
            }

            let name = entry.file_name().to_string_lossy().into_owned();
            let lower = name.to_ascii_lowercase();

            if ft.is_dir() {
                if lower.starts_with('.') || SKIPPED_SCAN_DIRS.contains(&lower.as_str()) {
                    continue;
                }
                if depth < max_depth {
                    walk(
                        root,
                        &entry.path(),
                        depth + 1,
                        max_depth,
                        max_files,
                        files,
                        seen_rel,
                        truncated,
                    );
                }
                continue;
            }

            if !ft.is_file() {
                continue;
            }
            if SKIPPED_SCAN_FILES.contains(&lower.as_str())
                || lower.ends_with(".tmp")
                || lower.starts_with("~$")
            {
                continue;
            }

            if files.len() >= max_files {
                *truncated = true;
                return;
            }

            let abs_path = entry.path();
            let Ok(verified) = assert_inside_dir(root, &abs_path) else {
                continue;
            };
            let rel_path = to_posix_rel(root, &verified);
            let dedup_key = if cfg!(windows) {
                rel_path.to_lowercase()
            } else {
                rel_path.clone()
            };
            if !seen_rel.insert(dedup_key) {
                continue;
            }

            let Ok(meta) = fs::metadata(&verified) else {
                continue;
            };
            let updated_at = meta
                .modified()
                .map(system_time_to_iso)
                .unwrap_or_else(|_| now_iso_ms());
            let classification = classify_bio_file(&verified);
            files.push(ScannedWorkspaceFile {
                file_uri: to_file_uri(&verified),
                abs_path: verified,
                rel_path,
                name,
                size_bytes: meta.len(),
                updated_at,
                classification,
            });
        }
    }

    if root_only {
        walk(
            workspace_root,
            workspace_root,
            0,
            0,
            max_files,
            &mut files,
            &mut seen_rel,
            &mut truncated,
        );
    } else if !sub_dirs.is_empty() {
        for sub in sub_dirs {
            if truncated {
                break;
            }
            if let Ok(target) = resolve_inside_dir(workspace_root, sub) {
                if target.is_dir() {
                    walk(
                        workspace_root,
                        &target,
                        0,
                        effective_depth,
                        max_files,
                        &mut files,
                        &mut seen_rel,
                        &mut truncated,
                    );
                }
            }
        }
    } else {
        walk(
            workspace_root,
            workspace_root,
            0,
            effective_depth,
            max_files,
            &mut files,
            &mut seen_rel,
            &mut truncated,
        );
    }

    (files, truncated)
}

// ============================================================
// DB-Backed Scan & Clear Commands
// ============================================================

pub fn scan_workspace(
    conn: &Connection,
    session_id: &str,
    sub_dir: Option<&str>,
) -> Result<ScanWorkspaceOutcome> {
    let safe_id = validate_session_id(session_id)?;
    let mut rec = load_session_record(conn, &safe_id)?
        .ok_or_else(|| anyhow!("No OmicWork session found for conversation \"{}\".", safe_id))?;

    if rec.workspace_path.trim().is_empty() {
        return Err(anyhow!(
            "Session \"{}\" has no bound workspace directory to scan.",
            safe_id
        ));
    }

    let scope = resolve_scan_scope_strict(
        Some(&rec.workspace_path),
        rec.task_dir.as_deref(),
        &rec.assets,
        &rec.language,
        sub_dir,
    )?;

    if let Some(raw_sub) = sub_dir.map(str::trim).filter(|s| !s.is_empty()) {
        let _ = raw_sub;
        if scope.scope_dirs.len() == 1 {
            rec.task_dir = Some(scope.scope_dirs[0].clone());
        }
    }

    let ws_path = Path::new(&rec.workspace_path);
    let (scanned_files, truncated) = scan_bio_workspace(
        ws_path,
        &scope.scope_dirs,
        scope.root_only,
        MAX_SCAN_DEPTH,
        MAX_SCAN_FILES,
    );

    // Prune out-of-scope old `scan` items while 100% preserving `agent` assets and their metadata!
    let mut pruned_count = 0usize;
    rec.assets.retain(|asset| {
        if asset.source != "scan" {
            return true;
        }
        if !scope.root_only && !scope.scope_dirs.is_empty() {
            if !is_rel_path_inside_scope_dirs(&asset.path, &scope.scope_dirs) {
                pruned_count += 1;
                return false;
            }
            return true;
        }
        if asset.path.replace('\\', "/").contains('/') {
            pruned_count += 1;
            return false;
        }
        true
    });

    let mut added_count = 0usize;
    let mut updated_count = 0usize;

    for scanned in &scanned_files {
        if let Some(existing) = rec
            .assets
            .iter_mut()
            .find(|a| same_asset_path(&a.path, &scanned.rel_path))
        {
            existing.exists = true;
            existing.size_bytes = scanned.size_bytes;
            existing.updated_at = scanned.updated_at.clone();
            existing.file_uri = scanned.file_uri.clone();
            existing.extension = scanned.classification.extension.clone();
            existing.language = scanned.classification.language.clone();
            existing.preview_kind = scanned.classification.preview_kind.clone();
            updated_count += 1;
        } else {
            let existing_ids: Vec<String> = rec.assets.iter().map(|a| a.id.clone()).collect();
            let id = next_node_id('A', &existing_ids);
            rec.assets.push(BioAssetItem {
                id,
                category: scanned.classification.category.clone(),
                role: scanned.classification.role.clone(),
                name: scanned.name.clone(),
                path: scanned.rel_path.clone(),
                file_uri: scanned.file_uri.clone(),
                description: String::new(),
                depends_on: Vec::new(),
                status: "valid".to_string(),
                stale_reasons: Vec::new(),
                source: "scan".to_string(),
                external: false,
                extension: scanned.classification.extension.clone(),
                language: scanned.classification.language.clone(),
                preview_kind: scanned.classification.preview_kind.clone(),
                exists: true,
                size_bytes: scanned.size_bytes,
                updated_at: scanned.updated_at.clone(),
            });
            added_count += 1;
        }
    }

    refresh_asset_stats(&mut rec);
    rec.updated_at = now_iso_ms();
    save_session_record(conn, &rec)?;
    let session = build_session_detail(conn, &rec)?;

    Ok(ScanWorkspaceOutcome {
        session,
        scan_summary: ScanWorkspaceSummary {
            scanned_count: scanned_files.len(),
            added_count,
            updated_count,
            pruned_count,
            truncated,
            scan_scope_label: scope.label,
            scanned_scope_dirs: scope.scope_dirs,
            root_only: scope.root_only,
            note: scope.note,
        },
    })
}

pub fn clear_scanned_assets(conn: &Connection, session_id: &str) -> Result<ClearScannedOutcome> {
    let safe_id = validate_session_id(session_id)?;
    let mut rec = load_session_record(conn, &safe_id)?
        .ok_or_else(|| anyhow!("No OmicWork session found for conversation \"{}\".", safe_id))?;

    let before = rec.assets.len();
    rec.assets.retain(|a| a.source != "scan");
    let cleared_count = before.saturating_sub(rec.assets.len());

    if cleared_count > 0 {
        rec.updated_at = now_iso_ms();
        save_session_record(conn, &rec)?;
    }

    let session = build_session_detail(conn, &rec)?;
    Ok(ClearScannedOutcome {
        session,
        cleared_count,
    })
}

// ============================================================
// Whitelist Path Guard + File & RFC-4180 Table Previews
// ============================================================

fn normalize_external_key(raw_abs: &str) -> Option<String> {
    let norm = normalize_workspace_path(raw_abs).ok()?;
    if norm.is_empty() {
        return None;
    }
    let posix = norm.replace('\\', "/");
    Some(if cfg!(windows) || is_windows_drive_path(&posix) {
        posix.to_lowercase()
    } else {
        posix
    })
}

fn collect_registered_external_paths(
    assets: &[BioAssetItem],
    results: &[ResultItem],
) -> HashSet<String> {
    let mut set = HashSet::new();
    for a in assets {
        if a.external || is_absolute_or_rooted(&a.path) {
            if let Some(key) = normalize_external_key(&a.path) {
                set.insert(key);
            }
        }
    }
    for r in results {
        for ev in &r.evidences {
            if ev.external || is_absolute_or_rooted(&ev.path) {
                if let Some(key) = normalize_external_key(&ev.path) {
                    set.insert(key);
                }
            }
        }
    }
    set
}

pub fn resolve_authorized_file_path(
    workspace: Option<&str>,
    assets: &[BioAssetItem],
    results: &[ResultItem],
    input_path: &str,
) -> Result<(PathBuf, String)> {
    let trimmed = input_path.trim();
    if trimmed.is_empty() {
        return Err(anyhow!("File path must be non-empty."));
    }
    if trimmed.contains('\0') {
        return Err(anyhow!("File path contains invalid NUL byte."));
    }

    let ws_opt = workspace.filter(|s| !s.trim().is_empty()).map(Path::new);
    let registered_external = collect_registered_external_paths(assets, results);

    if is_absolute_or_rooted(trimmed) {
        if has_parent_traversal_segment(trimmed) {
            return Err(anyhow!(
                "Access denied: path \"{}\" must not contain \"..\" traversal segments.",
                input_path
            ));
        }
        let norm_abs = PathBuf::from(normalize_workspace_path(trimmed)?);

        if let Some(ws_path) = ws_opt {
            if is_path_inside_dir(ws_path, &norm_abs) {
                let verified = assert_inside_dir(ws_path, &norm_abs)?;
                if !verified.exists() {
                    return Err(anyhow!("File not found: {}", input_path));
                }
                if !verified.is_file() {
                    return Err(anyhow!("Target is not a file: {}", input_path));
                }
                let display = to_posix_rel(ws_path, &verified);
                return Ok((verified, display));
            }
        }

        if let Some(key) = normalize_external_key(trimmed) {
            if registered_external.contains(&key) {
                if !norm_abs.exists() {
                    return Err(anyhow!("File not found: {}", input_path));
                }
                if !norm_abs.is_file() {
                    return Err(anyhow!("Target is not a file: {}", input_path));
                }
                let display = norm_abs.to_string_lossy().replace('\\', "/");
                return Ok((norm_abs, display));
            }
        }

        return Err(anyhow!(
            "Access denied: path \"{}\" is outside workspace and not a registered external asset.",
            input_path
        ));
    }

    // Relative path: strictly inside workspace without '..'
    let Some(ws_path) = ws_opt else {
        return Err(anyhow!(
            "Access denied: relative path \"{}\" requires a bound workspace.",
            input_path
        ));
    };
    if has_parent_traversal_segment(trimmed) {
        return Err(anyhow!(
            "Access denied: path \"{}\" escapes allowed workspace directory.",
            input_path
        ));
    }
    let cand = from_posix_rel(ws_path, trimmed);
    let verified = assert_inside_dir(ws_path, &cand)?;
    if !verified.exists() {
        return Err(anyhow!("File not found: {}", input_path));
    }
    if !verified.is_file() {
        return Err(anyhow!("Target is not a file: {}", input_path));
    }
    let display = to_posix_rel(ws_path, &verified);
    Ok((verified, display))
}

fn read_head_utf8(abs_path: &Path, max_bytes: usize) -> Result<(String, bool, u64)> {
    let meta = fs::metadata(abs_path)?;
    let size_bytes = meta.len();
    let truncated = size_bytes > max_bytes as u64;

    let file = File::open(abs_path)?;
    let mut buf = Vec::with_capacity((size_bytes as usize).min(max_bytes));
    file.take(max_bytes as u64).read_to_end(&mut buf)?;

    // If truncated, trim any trailing incomplete UTF-8 multi-byte sequence (1..=3 bytes)
    if truncated && !buf.is_empty() {
        let trim_limit = buf.len().saturating_sub(4);
        while buf.len() > trim_limit {
            if std::str::from_utf8(&buf).is_ok() {
                break;
            }
            let last = *buf.last().unwrap();
            // Continuation byte 10xxxxxx or leading byte 11xxxxxx
            if (last & 0b1000_0000) != 0 {
                buf.pop();
            } else {
                break;
            }
        }
    }

    let text = String::from_utf8_lossy(&buf)
        .trim_start_matches('\u{FEFF}')
        .to_string();
    Ok((text, truncated, size_bytes))
}

pub fn preview_file(
    conn: &Connection,
    session_id: &str,
    path: &str,
) -> Result<FilePreviewResult> {
    let safe_id = validate_session_id(session_id)?;
    let rec = load_session_record(conn, &safe_id)?
        .ok_or_else(|| anyhow!("No OmicWork session found for conversation \"{}\".", safe_id))?;

    let ws_opt = if rec.workspace_path.trim().is_empty() {
        None
    } else {
        Some(rec.workspace_path.as_str())
    };
    let (abs_path, display_path) =
        resolve_authorized_file_path(ws_opt, &rec.assets, &rec.results, path)?;

    let meta = fs::metadata(&abs_path)?;
    let size_bytes = meta.len();
    let classified = classify_bio_file(&abs_path);
    let file_uri = to_file_uri(&abs_path);
    let name = abs_path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or(&display_path)
        .to_string();
    let abs_str = abs_path.to_string_lossy().into_owned();

    if classified.preview_kind == "image" {
        if size_bytes > MAX_INLINE_IMAGE_BYTES {
            return Ok(FilePreviewResult {
                session_id: safe_id,
                workspace: ws_opt.map(str::to_string),
                path: display_path,
                abs_path: abs_str,
                name,
                file_uri,
                kind: "image".to_string(),
                language: None,
                mime_type: classified.mime_type,
                size_bytes,
                truncated: false,
                content: None,
                data_uri: None,
                too_large_for_inline: true,
                message: Some(format!(
                    "Image exceeds {} KiB inline preview cap.",
                    MAX_INLINE_IMAGE_BYTES / 1024
                )),
            });
        }
        let bytes = fs::read(&abs_path)?;
        let b64 = base64::engine::general_purpose::STANDARD.encode(bytes);
        let data_uri = format!("data:{};base64,{}", classified.mime_type, b64);
        return Ok(FilePreviewResult {
            session_id: safe_id,
            workspace: ws_opt.map(str::to_string),
            path: display_path,
            abs_path: abs_str,
            name,
            file_uri,
            kind: "image".to_string(),
            language: None,
            mime_type: classified.mime_type,
            size_bytes,
            truncated: false,
            content: None,
            data_uri: Some(data_uri),
            too_large_for_inline: false,
            message: None,
        });
    }

    if matches!(
        classified.preview_kind.as_str(),
        "markdown" | "code" | "table" | "json" | "text"
    ) {
        let (text, truncated, _) = read_head_utf8(&abs_path, MAX_INLINE_TEXT_BYTES)?;
        return Ok(FilePreviewResult {
            session_id: safe_id,
            workspace: ws_opt.map(str::to_string),
            path: display_path,
            abs_path: abs_str,
            name,
            file_uri,
            kind: classified.preview_kind,
            language: classified.language,
            mime_type: classified.mime_type,
            size_bytes,
            truncated,
            content: Some(text),
            data_uri: None,
            too_large_for_inline: false,
            message: None,
        });
    }

    Ok(FilePreviewResult {
        session_id: safe_id,
        workspace: ws_opt.map(str::to_string),
        path: display_path,
        abs_path: abs_str,
        name,
        file_uri,
        kind: classified.preview_kind,
        language: classified.language,
        mime_type: classified.mime_type,
        size_bytes,
        truncated: false,
        content: None,
        data_uri: None,
        too_large_for_inline: false,
        message: Some("Binary or unsupported file type; open via system app.".to_string()),
    })
}

pub fn detect_delimiter(file_path: &Path, sample_text: &str) -> char {
    let ext = extract_bio_extension(file_path);
    if ext == ".tsv" || ext == ".tab" {
        return '\t';
    }
    if ext == ".csv" {
        return ',';
    }
    let first_line = sample_text.lines().next().unwrap_or("");
    let mut tabs = 0usize;
    let mut commas = 0usize;
    let mut in_quotes = false;
    for ch in first_line.chars() {
        if ch == '"' {
            in_quotes = !in_quotes;
        } else if !in_quotes {
            if ch == '\t' {
                tabs += 1;
            } else if ch == ',' {
                commas += 1;
            }
        }
    }
    if tabs > commas {
        '\t'
    } else {
        ','
    }
}

pub fn parse_rfc4180_table(raw_text: &str, delimiter: char) -> Vec<Vec<String>> {
    let text = raw_text.trim_start_matches('\u{FEFF}');
    let chars: Vec<char> = text.chars().collect();
    let len = chars.len();
    let mut rows: Vec<Vec<String>> = Vec::new();
    let mut row: Vec<String> = Vec::new();
    let mut field = String::new();
    let mut in_quotes = false;
    let mut i = 0;

    while i < len {
        let ch = chars[i];
        if in_quotes {
            if ch == '"' {
                if i + 1 < len && chars[i + 1] == '"' {
                    field.push('"');
                    i += 2;
                    continue;
                } else {
                    in_quotes = false;
                }
            } else {
                field.push(ch);
            }
            i += 1;
            continue;
        }

        if ch == '"' && field.is_empty() {
            in_quotes = true;
        } else if ch == delimiter {
            row.push(std::mem::take(&mut field));
        } else if ch == '\r' {
            if i + 1 < len && chars[i + 1] == '\n' {
                i += 1;
            }
            row.push(std::mem::take(&mut field));
            rows.push(std::mem::take(&mut row));
        } else if ch == '\n' {
            row.push(std::mem::take(&mut field));
            rows.push(std::mem::take(&mut row));
        } else {
            field.push(ch);
        }
        i += 1;
    }

    if !field.is_empty() || !row.is_empty() {
        row.push(field);
        rows.push(row);
    }

    while let Some(last) = rows.last() {
        if last.len() == 1 && last[0].is_empty() {
            rows.pop();
        } else {
            break;
        }
    }

    rows
}

fn clamp_cell(value: &str) -> String {
    if value.chars().count() <= MAX_CELL_CHARS {
        value.to_string()
    } else {
        let prefix: String = value.chars().take(MAX_CELL_CHARS).collect();
        format!("{prefix}…")
    }
}

pub fn preview_table(
    conn: &Connection,
    session_id: &str,
    path: &str,
    page: Option<usize>,
    page_size: Option<usize>,
) -> Result<TablePreviewResult> {
    let safe_id = validate_session_id(session_id)?;
    let rec = load_session_record(conn, &safe_id)?
        .ok_or_else(|| anyhow!("No OmicWork session found for conversation \"{}\".", safe_id))?;

    let ws_opt = if rec.workspace_path.trim().is_empty() {
        None
    } else {
        Some(rec.workspace_path.as_str())
    };
    let (abs_path, display_path) =
        resolve_authorized_file_path(ws_opt, &rec.assets, &rec.results, path)?;

    let clamped_page_size = page_size
        .unwrap_or(MAX_TABLE_PAGE_SIZE)
        .clamp(1, MAX_TABLE_PAGE_SIZE);
    let requested_page = page.unwrap_or(1).max(1);

    let (text, _, _) = read_head_utf8(&abs_path, MAX_TABLE_PARSE_BYTES)?;
    let delimiter = detect_delimiter(&abs_path, &text);
    let parsed = parse_rfc4180_table(&text, delimiter);

    let raw_headers = parsed.first().map(Vec::as_slice).unwrap_or(&[]);
    let truncated_columns = raw_headers.len() > MAX_TABLE_COLUMNS;
    let headers: Vec<String> = raw_headers
        .iter()
        .take(MAX_TABLE_COLUMNS)
        .map(|s| clamp_cell(s))
        .collect();

    let data_rows = if parsed.len() > 1 { &parsed[1..] } else { &[] };
    let total_rows = data_rows.len();
    let total_pages = (total_rows.div_ceil(clamped_page_size)).max(1);
    let safe_page = requested_page.min(total_pages);

    let start_idx = (safe_page - 1) * clamped_page_size;
    let end_idx = (start_idx + clamped_page_size).min(total_rows);

    let page_rows: Vec<Vec<String>> = data_rows[start_idx..end_idx]
        .iter()
        .map(|r| {
            let mut sliced: Vec<String> = r
                .iter()
                .take(MAX_TABLE_COLUMNS)
                .map(|s| clamp_cell(s))
                .collect();
            while sliced.len() < headers.len() {
                sliced.push(String::new());
            }
            sliced
        })
        .collect();

    let name = abs_path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or(&display_path)
        .to_string();

    Ok(TablePreviewResult {
        session_id: safe_id,
        workspace: ws_opt.map(str::to_string),
        path: display_path,
        abs_path: abs_path.to_string_lossy().into_owned(),
        name,
        file_uri: to_file_uri(&abs_path),
        delimiter: delimiter.to_string(),
        headers,
        rows: page_rows,
        page: safe_page,
        page_size: clamped_page_size,
        total_rows,
        total_pages,
        start_row: if total_rows == 0 { 0 } else { start_idx + 1 },
        end_row: if total_rows == 0 { 0 } else { end_idx },
        has_prev: safe_page > 1,
        has_next: safe_page < total_pages,
        truncated_columns,
    })
}

// ============================================================
// Unit Tests
// ============================================================

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db;
    use crate::omicwork_core::{register_assets, status_upsert};
    use crate::omicwork_models::{RegisterAssetInput, StatusInput};
    use uuid::Uuid;

    fn test_conn() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        db::init_db(&conn).unwrap();
        conn
    }

    #[test]
    fn test_classify_bio_file_compound_extensions_and_roles() {
        let vcf = classify_bio_file(Path::new("/data/cohort.vcf.gz"));
        assert_eq!(vcf.category, "data");
        assert_eq!(vcf.extension, ".vcf.gz");
        assert_eq!(vcf.role, "raw_data");

        let h5ad = classify_bio_file(Path::new("/data/adata_sc.h5ad"));
        assert_eq!(h5ad.category, "data");
        assert_eq!(h5ad.role, "matrix");

        let meta = classify_bio_file(Path::new("/data/sample_metadata.csv"));
        assert_eq!(meta.category, "data");
        assert_eq!(meta.role, "metadata");
        assert_eq!(meta.preview_kind, "table");

        let rscript = classify_bio_file(Path::new("/scripts/plot_volcano.R"));
        assert_eq!(rscript.category, "code");
        assert_eq!(rscript.language.as_deref(), Some("R"));

        let snake = classify_bio_file(Path::new("/pipeline/Snakefile"));
        assert_eq!(snake.category, "code");
        assert_eq!(snake.language.as_deref(), Some("Snakemake"));

        let png = classify_bio_file(Path::new("/figs/volcano.png"));
        assert_eq!(png.category, "result");
        assert_eq!(png.role, "figure");
        assert_eq!(png.preview_kind, "image");
    }

    #[test]
    fn test_scoped_scan_anti_crosstalk_prune_and_clear() {
        let conn = test_conn();
        let ws = std::env::temp_dir().join(format!("ow-scan-{}", Uuid::new_v4()));
        fs::create_dir_all(ws.join("task_alpha")).unwrap();
        fs::create_dir_all(ws.join("task_beta")).unwrap();
        fs::create_dir_all(ws.join("node_modules/pkg")).unwrap();

        fs::write(ws.join("root_readme.md"), "# Root").unwrap();
        fs::write(ws.join("task_alpha/analysis.R"), "x <- 1\n").unwrap();
        fs::write(ws.join("task_alpha/deg.tsv"), "gene\tpadj\nTP53\t0.001\n").unwrap();
        fs::write(ws.join("task_beta/other_project.py"), "print('beta')\n").unwrap();
        fs::write(ws.join("node_modules/pkg/index.js"), "ignored").unwrap();

        let ws_str = ws.to_string_lossy().into_owned();

        // 1. Session without taskDir or agent assets -> Level 4 root-only scan!
        status_upsert(
            &conn,
            StatusInput {
                conversation_id: "conv-scan".into(),
                workspace: Some(ws_str.clone()),
                ..Default::default()
            },
        )
        .unwrap();

        let root_scan = scan_workspace(&conn, "conv-scan", None).unwrap();
        assert!(root_scan.scan_summary.root_only);
        assert_eq!(root_scan.scan_summary.scanned_count, 1);
        assert_eq!(root_scan.session.assets.len(), 1);
        assert_eq!(root_scan.session.assets[0].name, "root_readme.md");

        // 2. Register an agent asset in task_alpha -> Level 3 auto-infers task_alpha/, prunes root_readme.md, never touches task_beta!
        register_assets(
            &conn,
            RegisterAssetInput {
                conversation_id: "conv-scan".into(),
                workspace: Some(ws_str.clone()),
                path: Some("task_alpha/analysis.R".into()),
                description: Some("Core R script".into()),
                ..Default::default()
            },
        )
        .unwrap();

        let scoped_scan = scan_workspace(&conn, "conv-scan", None).unwrap();
        assert!(!scoped_scan.scan_summary.root_only);
        assert_eq!(scoped_scan.scan_summary.scanned_scope_dirs, vec!["task_alpha"]);
        assert_eq!(scoped_scan.scan_summary.pruned_count, 1);
        // Must NOT include task_beta/other_project.py or node_modules!
        let paths: Vec<&str> = scoped_scan
            .session
            .assets
            .iter()
            .map(|a| a.path.as_str())
            .collect();
        assert!(paths.contains(&"task_alpha/analysis.R"));
        assert!(paths.contains(&"task_alpha/deg.tsv"));
        assert!(!paths.iter().any(|p| p.contains("task_beta")));
        assert!(!paths.iter().any(|p| p.contains("node_modules")));
        // Agent asset description 100% preserved!
        let r_asset = scoped_scan
            .session
            .assets
            .iter()
            .find(|a| a.path == "task_alpha/analysis.R")
            .unwrap();
        assert_eq!(r_asset.source, "agent");
        assert_eq!(r_asset.description, "Core R script");

        // 3. Clear scanned removes ONLY deg.tsv (scan), keeps analysis.R (agent)
        let cleared = clear_scanned_assets(&conn, "conv-scan").unwrap();
        assert_eq!(cleared.cleared_count, 1);
        assert_eq!(cleared.session.assets.len(), 1);
        assert_eq!(cleared.session.assets[0].path, "task_alpha/analysis.R");

        let _ = fs::remove_dir_all(&ws);
    }

    #[test]
    fn test_preview_whitelist_and_rfc4180_table_pagination() {
        let conn = test_conn();
        let ws = std::env::temp_dir().join(format!("ow-prev-{}", Uuid::new_v4()));
        let ext = std::env::temp_dir().join(format!("ow-prev-ext-{}", Uuid::new_v4()));
        fs::create_dir_all(&ws).unwrap();
        fs::create_dir_all(&ext).unwrap();

        // Build 65-row CSV with quoted commas and escaped quotes
        let mut csv = String::from("\u{FEFF}gene,desc,log2fc\n");
        for i in 1..=65 {
            csv.push_str(&format!("G{i:02},\"pathway, \"\"alpha\"\" #{i}\",{i}.5\n"));
        }
        fs::write(ws.join("results.csv"), &csv).unwrap();

        let ext_ok = ext.join("allowed.txt");
        let ext_secret = ext.join("secret.txt");
        fs::write(&ext_ok, "external allowed content").unwrap();
        fs::write(&ext_secret, "TOP SECRET").unwrap();

        register_assets(
            &conn,
            RegisterAssetInput {
                conversation_id: "conv-prev".into(),
                workspace: Some(ws.to_string_lossy().into_owned()),
                path: Some(ext_ok.to_string_lossy().into_owned()),
                ..Default::default()
            },
        )
        .unwrap();

        // Page 1 (50 rows)
        let p1 = preview_table(&conn, "conv-prev", "results.csv", Some(1), Some(50)).unwrap();
        assert_eq!(p1.delimiter, ",");
        assert_eq!(p1.headers, vec!["gene", "desc", "log2fc"]);
        assert_eq!(p1.total_rows, 65);
        assert_eq!(p1.total_pages, 2);
        assert_eq!(p1.rows.len(), 50);
        assert_eq!(p1.rows[0][1], "pathway, \"alpha\" #1");
        assert!(!p1.has_prev);
        assert!(p1.has_next);

        // Page 2 (15 rows)
        let p2 = preview_table(&conn, "conv-prev", "results.csv", Some(2), Some(50)).unwrap();
        assert_eq!(p2.rows.len(), 15);
        assert_eq!(p2.start_row, 51);
        assert_eq!(p2.end_row, 65);
        assert!(p2.has_prev);
        assert!(!p2.has_next);

        // Registered external file preview succeeds
        let ext_prev = preview_file(&conn, "conv-prev", &ext_ok.to_string_lossy()).unwrap();
        assert_eq!(ext_prev.content.as_deref(), Some("external allowed content"));

        // Unregistered external file is strictly denied!
        assert!(preview_file(&conn, "conv-prev", &ext_secret.to_string_lossy()).is_err());

        // Path traversal is strictly denied!
        assert!(preview_file(&conn, "conv-prev", "../secret.txt").is_err());

        let _ = fs::remove_dir_all(&ws);
        let _ = fs::remove_dir_all(&ext);
    }
}
