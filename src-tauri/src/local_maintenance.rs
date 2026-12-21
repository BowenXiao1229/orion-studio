use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::ErrorKind;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use anyhow::{anyhow, Context, Result};
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, State};
use tokio::sync::{oneshot, Mutex as AsyncMutex};

use crate::autostart::{AutoStartBackend, SystemAutoStart};
use crate::db;
use crate::folder_sync;
use crate::state::AppState;
use crate::webdav_sync;

// ============================================================
// Category ID Constants (Grounded in Real Orion Storage Dirs)
// ============================================================

pub const CAT_UPDATES: &str = "updates";
pub const CAT_TEMP_FILES: &str = "temp_files";
pub const CAT_ZOTERO_SNAPSHOT: &str = "zotero_snapshot";
pub const CAT_ORPHAN_AVATARS: &str = "orphan_avatars";
pub const CAT_ORPHAN_LAB_MEDIA: &str = "orphan_lab_media";
pub const CAT_ORPHAN_EXPENSE_MEDIA: &str = "orphan_expense_media";
pub const CAT_ORPHAN_CLIP_MEDIA: &str = "orphan_clip_media";
pub const CAT_OA_PDFS: &str = "oa_pdfs";
pub const CAT_PRE_SYNC_BACKUPS: &str = "pre_sync_backups";

// Storage usage breakdown category keys (every file in data_dir / cache_dir maps to exactly one)
pub const USAGE_CAT_DATABASE: &str = "database";
pub const USAGE_CAT_LAB_MEDIA: &str = "lab_media";
pub const USAGE_CAT_EXPENSE_MEDIA: &str = "expense_media";
pub const USAGE_CAT_CLIP_MEDIA: &str = "clip_media";
pub const USAGE_CAT_AVATARS: &str = "avatars";
pub const USAGE_CAT_OA_PDFS: &str = "oa_pdfs";
pub const USAGE_CAT_ZOTERO_SNAPSHOT: &str = "zotero_snapshot";
pub const USAGE_CAT_BACKUPS: &str = "backups";
pub const USAGE_CAT_UPDATES_TEMP: &str = "updates_temp";
pub const USAGE_CAT_OTHER: &str = "other";

const KNOWN_CATEGORY_IDS: &[&str] = &[
    CAT_UPDATES,
    CAT_TEMP_FILES,
    CAT_ZOTERO_SNAPSHOT,
    CAT_ORPHAN_AVATARS,
    CAT_ORPHAN_LAB_MEDIA,
    CAT_ORPHAN_EXPENSE_MEDIA,
    CAT_ORPHAN_CLIP_MEDIA,
    CAT_OA_PDFS,
    CAT_PRE_SYNC_BACKUPS,
];

const MAX_SAMPLE_FILES_PER_CATEGORY: usize = 5;

const ZOTERO_SNAPSHOT_FILENAMES: &[&str] = &[
    "zotero_snapshot.sqlite",
    "zotero_snapshot.sqlite-wal",
    "zotero_snapshot.sqlite-shm",
    "zotero_snapshot.sqlite-journal",
    "zotero_snapshot.meta",
];

// ============================================================
// Public DTOs (Tauri v2 camelCase JSON Contract)
// ============================================================

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CacheCategoryItem {
    pub id: String,
    pub label_zh: String,
    pub label_en: String,
    pub description_zh: String,
    pub description_en: String,
    pub file_count: usize,
    pub bytes: u64,
    pub default_selected: bool,
    pub sample_files: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UnusedCacheScanReport {
    pub total_bytes: u64,
    pub total_files: usize,
    pub scanned_at: String,
    pub data_dir: String,
    pub cache_dir: String,
    pub categories: Vec<CacheCategoryItem>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UnusedCacheCleanResult {
    pub freed_bytes: u64,
    pub deleted_files: usize,
    pub skipped_files: usize,
    pub errors: Vec<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalDataResetResult {
    pub deleted_files: usize,
    pub freed_bytes: u64,
    pub cleared_tables: Vec<String>,
    pub warnings: Vec<String>,
    pub reinitialized: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct StorageUsageCategory {
    pub key: String,
    pub label_zh: String,
    pub label_en: String,
    pub bytes: u64,
    pub file_count: usize,
    pub percentage: f64,
    pub reclaimable_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LocalStorageUsageReport {
    pub total_bytes: u64,
    pub total_files: usize,
    pub reclaimable_bytes: u64,
    pub scanned_at: String,
    pub data_dir: String,
    pub cache_dir: String,
    pub categories: Vec<StorageUsageCategory>,
}

// ============================================================
// Path Normalization, Containment & Symlink Guards
// ============================================================

fn strip_verbatim_prefix(raw: &str) -> &str {
    raw.strip_prefix(r"\\?\")
        .or_else(|| raw.strip_prefix("//?/"))
        .unwrap_or(raw)
}

fn normalize_path_key(path: &Path) -> String {
    let raw = path.to_string_lossy();
    let clean = strip_verbatim_prefix(&raw).replace('\\', "/");
    let trimmed = clean.trim_end_matches('/');
    if cfg!(windows) {
        trimmed.to_ascii_lowercase()
    } else {
        trimmed.to_string()
    }
}

fn normalize_name_key(name: &str) -> String {
    if cfg!(windows) {
        name.to_ascii_lowercase()
    } else {
        name.to_string()
    }
}

fn comparable_components(path: &Path) -> Vec<String> {
    let raw = path.to_string_lossy();
    let clean = strip_verbatim_prefix(&raw);
    Path::new(clean)
        .components()
        .filter_map(|c| {
            let s = c.as_os_str().to_string_lossy();
            if s.is_empty() || matches!(c, Component::CurDir) {
                return None;
            }
            if cfg!(windows) {
                Some(s.to_ascii_lowercase())
            } else {
                Some(s.into_owned())
            }
        })
        .collect()
}

fn components_strictly_inside(root_comps: &[String], target_comps: &[String]) -> bool {
    !root_comps.is_empty()
        && target_comps.len() > root_comps.len()
        && root_comps
            .iter()
            .zip(target_comps.iter())
            .all(|(r, t)| r == t)
}

fn components_inside_or_equal(root_comps: &[String], target_comps: &[String]) -> bool {
    !root_comps.is_empty()
        && target_comps.len() >= root_comps.len()
        && root_comps
            .iter()
            .zip(target_comps.iter())
            .all(|(r, t)| r == t)
}

/// Verifies that no intermediate path component strictly below `root` up to `target` (exclusive of
/// `target` itself) is a symlink/junction.
fn ensure_no_symlink_ancestors_under_root(root: &Path, target: &Path) -> Result<()> {
    let rel_from_raw = strip_path_prefix_case_aware(root, target);
    let rel_opt = rel_from_raw.or_else(|| {
        fs::canonicalize(root)
            .ok()
            .and_then(|cr| strip_path_prefix_case_aware(&cr, target))
    });

    if let Some(rel_components) = rel_opt {
        let base = if strip_path_prefix_case_aware(root, target).is_some() {
            root.to_path_buf()
        } else {
            fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf())
        };
        if rel_components.len() > 1 {
            let mut cur = base;
            for comp in &rel_components[..rel_components.len() - 1] {
                cur.push(comp);
                if let Ok(meta) = fs::symlink_metadata(&cur) {
                    if meta.file_type().is_symlink() {
                        return Err(anyhow!(
                            "拒绝穿过符号链接目录进行操作: {}",
                            cur.display()
                        ));
                    }
                }
            }
        }
    }
    Ok(())
}

fn strip_path_prefix_case_aware(prefix: &Path, path: &Path) -> Option<Vec<std::ffi::OsString>> {
    let prefix_comps = comparable_components(prefix);
    let raw = path.to_string_lossy();
    let clean = strip_verbatim_prefix(&raw);
    let path_items: Vec<(String, std::ffi::OsString)> = Path::new(clean)
        .components()
        .filter_map(|c| {
            let s = c.as_os_str().to_string_lossy();
            if s.is_empty() || matches!(c, Component::CurDir) {
                return None;
            }
            let key = if cfg!(windows) {
                s.to_ascii_lowercase()
            } else {
                s.into_owned()
            };
            Some((key, c.as_os_str().to_os_string()))
        })
        .collect();

    if prefix_comps.is_empty() || path_items.len() < prefix_comps.len() {
        return None;
    }
    if prefix_comps
        .iter()
        .zip(path_items.iter())
        .all(|(p, (k, _))| p == k)
    {
        Some(
            path_items[prefix_comps.len()..]
                .iter()
                .map(|(_, os)| os.clone())
                .collect(),
        )
    } else {
        None
    }
}

/// Validates that `target` is strictly contained within one of `allowed_roots` (`data_dir` or
/// `cache_dir`), contains no `..` traversal components, is never equal to a root itself, and does
/// not escape via a symlinked directory.
///
/// - For regular files/directories, returns the canonicalized path inside the allowed root.
/// - For a symlink itself (only when its parent lives inside an allowed root), returns the raw
///   symlink path without dereferencing its target so callers unlink ONLY the symlink itself.
pub fn validate_path_inside_roots(target: &Path, allowed_roots: &[&Path]) -> Result<PathBuf> {
    if target.as_os_str().is_empty() {
        return Err(anyhow!("目标路径为空"));
    }
    if target
        .components()
        .any(|c| matches!(c, Component::ParentDir))
    {
        return Err(anyhow!(
            "拒绝包含路径穿越（'..'）的路径: {}",
            target.display()
        ));
    }

    let meta = fs::symlink_metadata(target)
        .with_context(|| format!("目标路径不存在或无法访问: {}", target.display()))?;

    let canonical_roots: Vec<(&Path, PathBuf, Vec<String>)> = allowed_roots
        .iter()
        .filter_map(|&root| {
            let canon = fs::canonicalize(root).ok()?;
            let comps = comparable_components(&canon);
            if comps.is_empty() {
                None
            } else {
                Some((root, canon, comps))
            }
        })
        .collect();

    if canonical_roots.is_empty() {
        return Err(anyhow!("无法解析应用本地数据目录边界"));
    }

    if meta.file_type().is_symlink() {
        let parent = target
            .parent()
            .ok_or_else(|| anyhow!("符号链接缺少父目录: {}", target.display()))?;
        let canon_parent = fs::canonicalize(parent)
            .with_context(|| format!("无法解析符号链接父目录: {}", parent.display()))?;
        let parent_comps = comparable_components(&canon_parent);

        for (raw_root, _, root_comps) in &canonical_roots {
            if components_inside_or_equal(root_comps, &parent_comps) {
                ensure_no_symlink_ancestors_under_root(raw_root, target)?;
                return Ok(target.to_path_buf());
            }
        }
        return Err(anyhow!(
            "路径越界：符号链接位于 Orion Studio 本地目录之外: {}",
            target.display()
        ));
    }

    let canon_target = fs::canonicalize(target)
        .with_context(|| format!("无法规范化目标路径: {}", target.display()))?;
    let target_comps = comparable_components(&canon_target);

    // Never allow deleting any allowed root directory itself (e.g. data_dir OR cache_dir even when
    // cache_dir is a child of data_dir).
    if canonical_roots
        .iter()
        .any(|(_, _, root_comps)| root_comps == &target_comps)
    {
        return Err(anyhow!(
            "拒绝删除应用数据根目录或缓存根目录本身: {}",
            target.display()
        ));
    }

    for (raw_root, _, root_comps) in &canonical_roots {
        if components_strictly_inside(root_comps, &target_comps) {
            ensure_no_symlink_ancestors_under_root(raw_root, target)?;
            return Ok(canon_target);
        }
    }

    Err(anyhow!(
        "路径越界：拒绝访问 Orion Studio 本地目录之外的路径: {}",
        target.display()
    ))
}

/// Returns `true` if `candidate` refers to the active SQLite database file or its live journal /
/// WAL / SHM companion files (`orion.db`, `orion.db-wal`, `orion.db-shm`, `orion.db-journal`).
pub fn is_protected_sqlite_file(db_path: &Path, candidate: &Path) -> bool {
    let Some(db_parent) = db_path.parent() else {
        return false;
    };
    let Some(db_name) = db_path.file_name().and_then(|n| n.to_str()) else {
        return false;
    };
    let protected_paths = [
        db_parent.join(db_name),
        db_parent.join(format!("{db_name}-wal")),
        db_parent.join(format!("{db_name}-shm")),
        db_parent.join(format!("{db_name}-journal")),
    ];

    let cand_norm = normalize_path_key(candidate);
    let cand_canon = fs::canonicalize(candidate).ok();

    for prot in &protected_paths {
        if normalize_path_key(prot) == cand_norm {
            return true;
        }
        if let (Some(ref cc), Ok(pc)) = (&cand_canon, fs::canonicalize(prot)) {
            if cc == &pc {
                return true;
            }
        }
    }
    false
}

fn relative_display_path(path: &Path, data_dir: &Path, cache_dir: &Path) -> String {
    if let Some(parts) = strip_path_prefix_case_aware(data_dir, path).or_else(|| {
        fs::canonicalize(data_dir)
            .ok()
            .and_then(|cd| strip_path_prefix_case_aware(&cd, path))
    }) {
        if !parts.is_empty() {
            return parts
                .iter()
                .map(|p| p.to_string_lossy().into_owned())
                .collect::<Vec<_>>()
                .join("/");
        }
    }

    if let Some(parts) = strip_path_prefix_case_aware(cache_dir, path).or_else(|| {
        fs::canonicalize(cache_dir)
            .ok()
            .and_then(|cc| strip_path_prefix_case_aware(&cc, path))
    }) {
        if !parts.is_empty() {
            return format!(
                "cache/{}",
                parts
                    .iter()
                    .map(|p| p.to_string_lossy().into_owned())
                    .collect::<Vec<_>>()
                    .join("/")
            );
        }
    }

    path.file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| path.to_string_lossy().into_owned())
}

// ============================================================
// Active Referenced Media Index (Zero False Positives)
// ============================================================

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
enum MediaScope {
    LabNotes,
    Expenses,
    Clips,
    Avatars,
}

#[derive(Debug, Default)]
struct ReferencedMediaIndex {
    canonical_paths: HashSet<PathBuf>,
    normalized_paths: HashSet<String>,
    relative_paths: HashSet<String>,
    scoped_filenames: HashMap<MediaScope, HashSet<String>>,
    lab_text_blobs: Vec<String>,
    expense_text_blobs: Vec<String>,
    clip_text_blobs: Vec<String>,
}

fn is_url_or_data_uri(raw: &str) -> bool {
    let lower = raw.to_ascii_lowercase();
    lower.starts_with("http://")
        || lower.starts_with("https://")
        || lower.starts_with("data:")
        || lower.starts_with("blob:")
}

fn is_token_boundary_before(ch: Option<char>) -> bool {
    match ch {
        None => true,
        Some(c) => !(c.is_ascii_alphanumeric() || c == '_' || c == '-'),
    }
}

fn is_token_boundary_after(ch: Option<char>) -> bool {
    match ch {
        None => true,
        Some(c) => !(c.is_ascii_alphanumeric() || c == '_' || c == '-' || c == '.'),
    }
}

fn contains_filename_token(haystack_lower: &str, filename_lower: &str) -> bool {
    if filename_lower.is_empty() || haystack_lower.len() < filename_lower.len() {
        return false;
    }
    let mut start = 0usize;
    while let Some(rel) = haystack_lower[start..].find(filename_lower) {
        let match_start = start + rel;
        let match_end = match_start + filename_lower.len();
        let before = haystack_lower[..match_start].chars().next_back();
        let after = haystack_lower[match_end..].chars().next();
        if is_token_boundary_before(before) && is_token_boundary_after(after) {
            return true;
        }
        // Advance past the current UTF-8 character safely
        let step = haystack_lower[match_start..]
            .chars()
            .next()
            .map(char::len_utf8)
            .unwrap_or(1);
        start = match_start + step;
    }
    false
}

fn scope_base_dirs(scope: MediaScope, data_dir: &Path, cache_dir: &Path) -> Vec<PathBuf> {
    match scope {
        MediaScope::LabNotes => vec![data_dir.join("media").join("lab_notes")],
        MediaScope::Expenses => vec![data_dir.join("media").join("expenses")],
        MediaScope::Clips => {
            let primary = data_dir.join("media").join("clips");
            let legacy = cache_dir.join("clips");
            if normalize_path_key(&primary) == normalize_path_key(&legacy) {
                vec![primary]
            } else {
                vec![primary, legacy]
            }
        }
        MediaScope::Avatars => vec![cache_dir.join("avatars")],
    }
}

fn infer_scope_from_rel_or_path(raw: &str, fallback: MediaScope) -> MediaScope {
    let lower = raw.replace('\\', "/").to_ascii_lowercase();
    if lower.contains("/media/lab_notes/") || lower.starts_with("media/lab_notes/") {
        MediaScope::LabNotes
    } else if lower.contains("/media/expenses/") || lower.starts_with("media/expenses/") {
        MediaScope::Expenses
    } else if lower.contains("/media/clips/")
        || lower.starts_with("media/clips/")
        || lower.contains("/cache/clips/")
        || lower.starts_with("cache/clips/")
    {
        MediaScope::Clips
    } else if lower.contains("/cache/avatars/")
        || lower.starts_with("cache/avatars/")
        || lower.contains("/avatars/")
    {
        MediaScope::Avatars
    } else {
        fallback
    }
}

impl ReferencedMediaIndex {
    fn insert_resolved_path(&mut self, candidate: &Path) {
        self.normalized_paths.insert(normalize_path_key(candidate));
        if let Ok(canon) = fs::canonicalize(candidate) {
            self.canonical_paths.insert(canon);
        }
    }

    fn add_media_path(&mut self, raw: &str, scope: MediaScope, data_dir: &Path, cache_dir: &Path) {
        let trimmed = raw.trim();
        if trimmed.is_empty() || is_url_or_data_uri(trimmed) {
            return;
        }

        let effective_scope = infer_scope_from_rel_or_path(trimmed, scope);

        // 1. Portable relative path via folder_sync's cross-OS normalizer
        if let Some(rel) = folder_sync::normalize_path_for_sync(trimmed, data_dir) {
            self.relative_paths.insert(normalize_name_key(&rel));
            if let Ok(local_under_data) =
                folder_sync::resolve_rel_path_to_local_pathbuf(&rel, data_dir)
            {
                self.insert_resolved_path(&local_under_data);
            }
            if let Some(after_cache) = rel.strip_prefix("cache/") {
                let mut local_under_cache = cache_dir.to_path_buf();
                for seg in after_cache.split('/') {
                    if !seg.is_empty() && seg != "." && seg != ".." {
                        local_under_cache.push(seg);
                    }
                }
                self.insert_resolved_path(&local_under_cache);
            }
            if let Some(fname) = Path::new(&rel).file_name().and_then(|n| n.to_str()) {
                self.scoped_filenames
                    .entry(effective_scope)
                    .or_default()
                    .insert(normalize_name_key(fname));
            }
        }

        // 2. Direct path resolution (absolute, relative with slashes, or bare filename)
        let raw_path = Path::new(trimmed);
        if raw_path.is_absolute() {
            self.insert_resolved_path(raw_path);
            let managed_dirs = scope_base_dirs(effective_scope, data_dir, cache_dir);
            let raw_key = normalize_path_key(raw_path);
            let in_managed_dir = managed_dirs.iter().any(|dir| {
                let dir_key = normalize_path_key(dir);
                raw_key.len() > dir_key.len()
                    && raw_key.starts_with(&dir_key)
                    && raw_key.as_bytes().get(dir_key.len()) == Some(&b'/')
            });
            if in_managed_dir {
                if let Some(fname) = raw_path.file_name().and_then(|n| n.to_str()) {
                    self.scoped_filenames
                        .entry(effective_scope)
                        .or_default()
                        .insert(normalize_name_key(fname));
                }
            }
        } else if !trimmed.contains('/') && !trimmed.contains('\\') {
            // Bare filename stored in DB column
            self.scoped_filenames
                .entry(effective_scope)
                .or_default()
                .insert(normalize_name_key(trimmed));
            for base_dir in scope_base_dirs(effective_scope, data_dir, cache_dir) {
                self.insert_resolved_path(&base_dir.join(trimmed));
            }
        } else {
            // Relative path containing separators
            let posix = trimmed.replace('\\', "/");
            let stripped = posix.trim_start_matches("./");
            let mut under_data = data_dir.to_path_buf();
            for seg in stripped.split('/') {
                if !seg.is_empty() && seg != "." && seg != ".." {
                    under_data.push(seg);
                }
            }
            self.insert_resolved_path(&under_data);

            if let Some(after_cache) = stripped
                .strip_prefix("cache/")
                .or_else(|| stripped.strip_prefix("Cache/"))
            {
                let mut under_cache = cache_dir.to_path_buf();
                for seg in after_cache.split('/') {
                    if !seg.is_empty() && seg != "." && seg != ".." {
                        under_cache.push(seg);
                    }
                }
                self.insert_resolved_path(&under_cache);
            }

            if let Some(fname) = Path::new(stripped).file_name().and_then(|n| n.to_str()) {
                self.scoped_filenames
                    .entry(effective_scope)
                    .or_default()
                    .insert(normalize_name_key(fname));
            }
        }
    }

    fn is_referenced(
        &self,
        scope: MediaScope,
        file_path: &Path,
        data_dir: &Path,
        cache_dir: &Path,
    ) -> bool {
        if self.normalized_paths.contains(&normalize_path_key(file_path)) {
            return true;
        }
        if let Ok(canon) = fs::canonicalize(file_path) {
            if self.canonical_paths.contains(&canon) {
                return true;
            }
        }
        let rel_display = relative_display_path(file_path, data_dir, cache_dir);
        if self.relative_paths.contains(&normalize_name_key(&rel_display)) {
            return true;
        }

        if let Some(fname) = file_path.file_name().and_then(|n| n.to_str()) {
            let fname_key = normalize_name_key(fname);
            if self
                .scoped_filenames
                .get(&scope)
                .is_some_and(|set| set.contains(&fname_key))
            {
                return true;
            }

            let fname_lower = fname.to_lowercase();
            let text_blobs: &[String] = match scope {
                MediaScope::LabNotes => &self.lab_text_blobs,
                MediaScope::Expenses => &self.expense_text_blobs,
                MediaScope::Clips => &self.clip_text_blobs,
                MediaScope::Avatars => &[],
            };
            if text_blobs
                .iter()
                .any(|blob| contains_filename_token(blob, &fname_lower))
            {
                return true;
            }
        }

        false
    }
}

fn table_exists(conn: &Connection, table: &str) -> bool {
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1)",
        rusqlite::params![table],
        |row| row.get::<_, bool>(0),
    )
    .unwrap_or(false)
}

fn table_has_column(conn: &Connection, table: &str, column: &str) -> bool {
    let escaped = table.replace('"', "\"\"");
    let sql = format!("PRAGMA table_info(\"{escaped}\")");
    let Ok(mut stmt) = conn.prepare(&sql) else {
        return false;
    };
    let Ok(rows) = stmt.query_map([], |row| row.get::<_, String>(1)) else {
        return false;
    };
    let found = rows.flatten().any(|col| col.eq_ignore_ascii_case(column));
    found
}

fn collect_referenced_media(
    conn: &Connection,
    data_dir: &Path,
    cache_dir: &Path,
) -> Result<ReferencedMediaIndex> {
    let mut index = ReferencedMediaIndex::default();

    // 1. lab_daily_notes (images_json + content text)
    if table_exists(conn, "lab_daily_notes") {
        let has_images = table_has_column(conn, "lab_daily_notes", "images_json");
        let sql = if has_images {
            "SELECT content, images_json FROM lab_daily_notes"
        } else {
            "SELECT content, '[]' FROM lab_daily_notes"
        };
        let mut stmt = conn.prepare(sql)?;
        let rows = stmt.query_map([], |r| {
            Ok((
                r.get::<_, Option<String>>(0)?.unwrap_or_default(),
                r.get::<_, Option<String>>(1)?.unwrap_or_default(),
            ))
        })?;
        for row in rows {
            let (content, images_json) = row?;
            let trimmed_content = content.trim();
            if !trimmed_content.is_empty() {
                index.lab_text_blobs.push(trimmed_content.to_lowercase());
            }
            let trimmed_json = images_json.trim();
            if trimmed_json.is_empty() || trimmed_json == "[]" {
                continue;
            }
            if let Ok(val) = serde_json::from_str::<Value>(trimmed_json) {
                if let Some(arr) = val.as_array() {
                    for item in arr {
                        if let Some(p) = item.get("path").and_then(Value::as_str) {
                            index.add_media_path(p, MediaScope::LabNotes, data_dir, cache_dir);
                        } else if let Some(p) = item.as_str() {
                            index.add_media_path(p, MediaScope::LabNotes, data_dir, cache_dir);
                        }
                    }
                }
            }
        }
    }

    // 2. lab_logs (check text & step_checks_json for any referenced media filenames)
    if table_exists(conn, "lab_logs") {
        let mut stmt = conn.prepare(
            "SELECT observations, conclusions, next_actions, step_checks_json FROM lab_logs",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok((
                r.get::<_, Option<String>>(0)?.unwrap_or_default(),
                r.get::<_, Option<String>>(1)?.unwrap_or_default(),
                r.get::<_, Option<String>>(2)?.unwrap_or_default(),
                r.get::<_, Option<String>>(3)?.unwrap_or_default(),
            ))
        })?;
        for row in rows {
            let (obs, conc, next, steps) = row?;
            for text in [obs, conc, next, steps] {
                let t = text.trim();
                if !t.is_empty() && t != "[]" {
                    index.lab_text_blobs.push(t.to_lowercase());
                }
            }
        }
    }

    // 3. lab_sops (check text & steps_json for any referenced media filenames)
    if table_exists(conn, "lab_sops") {
        let mut stmt = conn.prepare(
            "SELECT summary, objective, principle, sample_types, reagents_or_env, steps_json FROM lab_sops",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok((
                r.get::<_, Option<String>>(0)?.unwrap_or_default(),
                r.get::<_, Option<String>>(1)?.unwrap_or_default(),
                r.get::<_, Option<String>>(2)?.unwrap_or_default(),
                r.get::<_, Option<String>>(3)?.unwrap_or_default(),
                r.get::<_, Option<String>>(4)?.unwrap_or_default(),
                r.get::<_, Option<String>>(5)?.unwrap_or_default(),
            ))
        })?;
        for row in rows {
            let (summary, objective, principle, sample_types, reagents, steps) = row?;
            for text in [summary, objective, principle, sample_types, reagents, steps] {
                let t = text.trim();
                if !t.is_empty() && t != "[]" {
                    index.lab_text_blobs.push(t.to_lowercase());
                }
            }
        }
    }

    // 4. expenses (image_path + delivery_note_path + notes)
    if table_exists(conn, "expenses") {
        let has_dn = table_has_column(conn, "expenses", "delivery_note_path");
        let sql = if has_dn {
            "SELECT image_path, delivery_note_path, notes FROM expenses"
        } else {
            "SELECT image_path, '', notes FROM expenses"
        };
        let mut stmt = conn.prepare(sql)?;
        let rows = stmt.query_map([], |r| {
            Ok((
                r.get::<_, Option<String>>(0)?.unwrap_or_default(),
                r.get::<_, Option<String>>(1)?.unwrap_or_default(),
                r.get::<_, Option<String>>(2)?.unwrap_or_default(),
            ))
        })?;
        for row in rows {
            let (img, dn, notes) = row?;
            index.add_media_path(&img, MediaScope::Expenses, data_dir, cache_dir);
            index.add_media_path(&dn, MediaScope::Expenses, data_dir, cache_dir);
            let t = notes.trim();
            if !t.is_empty() {
                index.expense_text_blobs.push(t.to_lowercase());
            }
        }
    }

    // 5. scholars (avatar_url)
    if table_exists(conn, "scholars") && table_has_column(conn, "scholars", "avatar_url") {
        let mut stmt = conn.prepare(
            "SELECT avatar_url FROM scholars WHERE avatar_url IS NOT NULL AND TRIM(avatar_url) != ''",
        )?;
        let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
        for row in rows {
            let avatar_url = row?;
            index.add_media_path(&avatar_url, MediaScope::Avatars, data_dir, cache_dir);
        }
    }

    // 6. zotero_messages (quoted_image_path)
    if table_exists(conn, "zotero_messages")
        && table_has_column(conn, "zotero_messages", "quoted_image_path")
    {
        let mut stmt = conn.prepare(
            "SELECT quoted_image_path FROM zotero_messages WHERE quoted_image_path IS NOT NULL AND TRIM(quoted_image_path) != ''",
        )?;
        let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
        for row in rows {
            let clip_path = row?;
            index.add_media_path(&clip_path, MediaScope::Clips, data_dir, cache_dir);
        }
    }

    // 7. ideas (image_path + content + organized_markdown)
    if table_exists(conn, "ideas") {
        let has_img = table_has_column(conn, "ideas", "image_path");
        let sql = if has_img {
            "SELECT image_path, content, organized_markdown FROM ideas"
        } else {
            "SELECT '', content, organized_markdown FROM ideas"
        };
        let mut stmt = conn.prepare(sql)?;
        let rows = stmt.query_map([], |r| {
            Ok((
                r.get::<_, Option<String>>(0)?.unwrap_or_default(),
                r.get::<_, Option<String>>(1)?.unwrap_or_default(),
                r.get::<_, Option<String>>(2)?.unwrap_or_default(),
            ))
        })?;
        for row in rows {
            let (img, content, organized) = row?;
            index.add_media_path(&img, MediaScope::Clips, data_dir, cache_dir);
            for text in [content, organized] {
                let t = text.trim();
                if !t.is_empty() {
                    index.clip_text_blobs.push(t.to_lowercase());
                }
            }
        }
    }

    Ok(index)
}

// ============================================================
// Cache Scanning & Targeted Cleanup Core
// ============================================================

#[derive(Debug, Clone)]
struct ScannedFileEntry {
    path: PathBuf,
    rel_display: String,
    bytes: u64,
}

#[derive(Debug, Clone)]
struct CategoryMeta {
    id: &'static str,
    label_zh: &'static str,
    label_en: &'static str,
    description_zh: &'static str,
    description_en: &'static str,
    default_selected: bool,
}

struct InternalScanPlan {
    report: UnusedCacheScanReport,
    files_by_category: HashMap<String, Vec<ScannedFileEntry>>,
    prune_dirs_by_category: HashMap<String, Vec<PathBuf>>,
}

/// Checks if an in-app update download/verification is currently running.
pub fn is_update_download_active(slot: &Mutex<Option<Arc<AtomicBool>>>) -> bool {
    slot.lock().map(|g| g.is_some()).unwrap_or(true)
}

/// Signals cancellation to an in-progress update download if one exists.
/// Returns `true` if an active download was found and signalled.
pub fn trigger_update_cancel(slot: &Mutex<Option<Arc<AtomicBool>>>) -> bool {
    if let Ok(guard) = slot.lock() {
        if let Some(flag) = guard.as_ref() {
            flag.store(true, Ordering::SeqCst);
            return true;
        }
    }
    false
}

/// Cancels all active AI/Codex runs and any in-progress Codex login process.
pub async fn cancel_active_codex_tasks(
    active_codex_runs: &AsyncMutex<HashMap<String, oneshot::Sender<()>>>,
    active_codex_login: &AsyncMutex<Option<(String, oneshot::Sender<()>)>>,
) -> usize {
    let mut cancelled = 0usize;
    {
        let mut runs = active_codex_runs.lock().await;
        for (_, tx) in runs.drain() {
            let _ = tx.send(());
            cancelled += 1;
        }
    }
    {
        let mut login = active_codex_login.lock().await;
        if let Some((_, tx)) = login.take() {
            let _ = tx.send(());
            cancelled += 1;
        }
    }
    cancelled
}

fn collect_regular_files_recursive(
    dir: &Path,
    data_dir: &Path,
    cache_dir: &Path,
    db_path: &Path,
    allowed_roots: &[&Path],
    seen_keys: &mut HashSet<String>,
    out: &mut Vec<ScannedFileEntry>,
) {
    let Ok(dir_meta) = fs::symlink_metadata(dir) else {
        return;
    };
    if dir_meta.file_type().is_symlink() || !dir_meta.is_dir() {
        return;
    }

    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };

    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if meta.file_type().is_symlink() {
            // Never traverse or count external symlink targets during cache scan.
            continue;
        }
        if meta.is_dir() {
            collect_regular_files_recursive(
                &path,
                data_dir,
                cache_dir,
                db_path,
                allowed_roots,
                seen_keys,
                out,
            );
        } else if meta.is_file() {
            if is_protected_sqlite_file(db_path, &path) {
                continue;
            }
            let Ok(safe_path) = validate_path_inside_roots(&path, allowed_roots) else {
                continue;
            };
            let dedup_key = normalize_path_key(&safe_path);
            if !seen_keys.insert(dedup_key) {
                continue;
            }
            out.push(ScannedFileEntry {
                rel_display: relative_display_path(&path, data_dir, cache_dir),
                path,
                bytes: meta.len(),
            });
        }
    }
}

fn is_stray_cache_temp_filename(filename: &str) -> bool {
    let lower = filename.to_ascii_lowercase();
    if ZOTERO_SNAPSHOT_FILENAMES
        .iter()
        .any(|z| z.eq_ignore_ascii_case(&lower))
    {
        return false;
    }
    lower.starts_with("patrol_rag_schema_")
        || lower.starts_with("scholar_ai_schema_")
        || lower.starts_with("avatar_schema_")
        || lower.ends_with(".tmp")
        || lower.ends_with(".part")
}

fn is_pre_sync_backup_filename(filename: &str) -> bool {
    let lower = filename.to_ascii_lowercase();
    lower.starts_with("pre-sync-")
        && (lower.ends_with(".db")
            || lower.ends_with(".db-wal")
            || lower.ends_with(".db-shm")
            || lower.ends_with(".db-journal"))
}

fn build_scan_plan(
    refs: &ReferencedMediaIndex,
    data_dir: &Path,
    cache_dir: &Path,
    db_path: &Path,
    update_download_active: bool,
) -> InternalScanPlan {
    let allowed_roots: [&Path; 2] = [data_dir, cache_dir];
    let mut seen_keys: HashSet<String> = HashSet::new();
    let mut files_by_category: HashMap<String, Vec<ScannedFileEntry>> = HashMap::new();
    let mut prune_dirs_by_category: HashMap<String, Vec<PathBuf>> = HashMap::new();

    // 1. updates (`<cache_dir>/updates`)
    let updates_dir = cache_dir.join("updates");
    let mut update_files = Vec::new();
    collect_regular_files_recursive(
        &updates_dir,
        data_dir,
        cache_dir,
        db_path,
        &allowed_roots,
        &mut seen_keys,
        &mut update_files,
    );
    files_by_category.insert(CAT_UPDATES.to_string(), update_files);
    prune_dirs_by_category.insert(CAT_UPDATES.to_string(), vec![updates_dir]);

    // 2. temp_files (`<cache_dir>/pdf_exports` + stray AI schema / .tmp / .part files in `<cache_dir>`)
    let pdf_exports_dir = cache_dir.join("pdf_exports");
    let mut temp_files = Vec::new();
    collect_regular_files_recursive(
        &pdf_exports_dir,
        data_dir,
        cache_dir,
        db_path,
        &allowed_roots,
        &mut seen_keys,
        &mut temp_files,
    );
    if let Ok(entries) = fs::read_dir(cache_dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            let Ok(meta) = fs::symlink_metadata(&path) else {
                continue;
            };
            if meta.file_type().is_symlink() || !meta.is_file() {
                continue;
            }
            let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            if !is_stray_cache_temp_filename(name) || is_protected_sqlite_file(db_path, &path) {
                continue;
            }
            let Ok(safe_path) = validate_path_inside_roots(&path, &allowed_roots) else {
                continue;
            };
            if seen_keys.insert(normalize_path_key(&safe_path)) {
                temp_files.push(ScannedFileEntry {
                    rel_display: relative_display_path(&path, data_dir, cache_dir),
                    path,
                    bytes: meta.len(),
                });
            }
        }
    }
    files_by_category.insert(CAT_TEMP_FILES.to_string(), temp_files);
    prune_dirs_by_category.insert(CAT_TEMP_FILES.to_string(), vec![pdf_exports_dir]);

    // 3. zotero_snapshot (`<cache_dir>/zotero_snapshot.sqlite*` & `.meta`)
    let mut snapshot_files = Vec::new();
    for name in ZOTERO_SNAPSHOT_FILENAMES {
        let path = cache_dir.join(name);
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if meta.file_type().is_symlink() || !meta.is_file() {
            continue;
        }
        if is_protected_sqlite_file(db_path, &path) {
            continue;
        }
        let Ok(safe_path) = validate_path_inside_roots(&path, &allowed_roots) else {
            continue;
        };
        if seen_keys.insert(normalize_path_key(&safe_path)) {
            snapshot_files.push(ScannedFileEntry {
                rel_display: relative_display_path(&path, data_dir, cache_dir),
                path,
                bytes: meta.len(),
            });
        }
    }
    files_by_category.insert(CAT_ZOTERO_SNAPSHOT.to_string(), snapshot_files);

    // 4. orphan_avatars (`<cache_dir>/avatars` not referenced by `scholars.avatar_url`)
    let avatars_dir = cache_dir.join("avatars");
    let mut all_avatar_files = Vec::new();
    let mut avatar_seen = HashSet::new();
    collect_regular_files_recursive(
        &avatars_dir,
        data_dir,
        cache_dir,
        db_path,
        &allowed_roots,
        &mut avatar_seen,
        &mut all_avatar_files,
    );
    let mut orphan_avatars = Vec::new();
    for file in all_avatar_files {
        if refs.is_referenced(MediaScope::Avatars, &file.path, data_dir, cache_dir) {
            continue;
        }
        if let Ok(safe_path) = validate_path_inside_roots(&file.path, &allowed_roots) {
            if seen_keys.insert(normalize_path_key(&safe_path)) {
                orphan_avatars.push(file);
            }
        }
    }
    files_by_category.insert(CAT_ORPHAN_AVATARS.to_string(), orphan_avatars);
    prune_dirs_by_category.insert(CAT_ORPHAN_AVATARS.to_string(), vec![avatars_dir]);

    // 5. orphan_lab_media (`<data_dir>/media/lab_notes` not referenced by lab_daily_notes/lab_logs/lab_sops)
    let lab_media_dir = data_dir.join("media").join("lab_notes");
    let mut all_lab_files = Vec::new();
    let mut lab_seen = HashSet::new();
    collect_regular_files_recursive(
        &lab_media_dir,
        data_dir,
        cache_dir,
        db_path,
        &allowed_roots,
        &mut lab_seen,
        &mut all_lab_files,
    );
    let mut orphan_lab_media = Vec::new();
    for file in all_lab_files {
        if refs.is_referenced(MediaScope::LabNotes, &file.path, data_dir, cache_dir) {
            continue;
        }
        if let Ok(safe_path) = validate_path_inside_roots(&file.path, &allowed_roots) {
            if seen_keys.insert(normalize_path_key(&safe_path)) {
                orphan_lab_media.push(file);
            }
        }
    }
    files_by_category.insert(CAT_ORPHAN_LAB_MEDIA.to_string(), orphan_lab_media);
    prune_dirs_by_category.insert(CAT_ORPHAN_LAB_MEDIA.to_string(), vec![lab_media_dir]);

    // 6. orphan_expense_media (`<data_dir>/media/expenses` not referenced by expenses)
    let expense_media_dir = data_dir.join("media").join("expenses");
    let mut all_expense_files = Vec::new();
    let mut exp_seen = HashSet::new();
    collect_regular_files_recursive(
        &expense_media_dir,
        data_dir,
        cache_dir,
        db_path,
        &allowed_roots,
        &mut exp_seen,
        &mut all_expense_files,
    );
    let mut orphan_expense_media = Vec::new();
    for file in all_expense_files {
        if refs.is_referenced(MediaScope::Expenses, &file.path, data_dir, cache_dir) {
            continue;
        }
        if let Ok(safe_path) = validate_path_inside_roots(&file.path, &allowed_roots) {
            if seen_keys.insert(normalize_path_key(&safe_path)) {
                orphan_expense_media.push(file);
            }
        }
    }
    files_by_category.insert(CAT_ORPHAN_EXPENSE_MEDIA.to_string(), orphan_expense_media);
    prune_dirs_by_category.insert(
        CAT_ORPHAN_EXPENSE_MEDIA.to_string(),
        vec![expense_media_dir],
    );

    // 7. orphan_clip_media (`<data_dir>/media/clips` + legacy `<cache_dir>/clips` not referenced by zotero_messages/ideas)
    let clip_dirs = scope_base_dirs(MediaScope::Clips, data_dir, cache_dir);
    let mut all_clip_files = Vec::new();
    let mut clip_seen = HashSet::new();
    for clip_dir in &clip_dirs {
        collect_regular_files_recursive(
            clip_dir,
            data_dir,
            cache_dir,
            db_path,
            &allowed_roots,
            &mut clip_seen,
            &mut all_clip_files,
        );
    }
    let mut orphan_clip_media = Vec::new();
    for file in all_clip_files {
        if refs.is_referenced(MediaScope::Clips, &file.path, data_dir, cache_dir) {
            continue;
        }
        if let Ok(safe_path) = validate_path_inside_roots(&file.path, &allowed_roots) {
            if seen_keys.insert(normalize_path_key(&safe_path)) {
                orphan_clip_media.push(file);
            }
        }
    }
    files_by_category.insert(CAT_ORPHAN_CLIP_MEDIA.to_string(), orphan_clip_media);
    prune_dirs_by_category.insert(CAT_ORPHAN_CLIP_MEDIA.to_string(), clip_dirs);

    // 8. oa_pdfs (`<cache_dir>/oa_pdfs`, opt-in: default_selected = false)
    let oa_pdfs_dir = cache_dir.join("oa_pdfs");
    let mut oa_pdf_files = Vec::new();
    collect_regular_files_recursive(
        &oa_pdfs_dir,
        data_dir,
        cache_dir,
        db_path,
        &allowed_roots,
        &mut seen_keys,
        &mut oa_pdf_files,
    );
    files_by_category.insert(CAT_OA_PDFS.to_string(), oa_pdf_files);
    prune_dirs_by_category.insert(CAT_OA_PDFS.to_string(), vec![oa_pdfs_dir]);

    // 9. pre_sync_backups (`<data_dir>/backups/pre-sync-*.db*`, opt-in: default_selected = false)
    let backups_dir = folder_sync::backups_dir_for(data_dir);
    let mut backup_files = Vec::new();
    if let Ok(entries) = fs::read_dir(&backups_dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            let Ok(meta) = fs::symlink_metadata(&path) else {
                continue;
            };
            if meta.file_type().is_symlink() || !meta.is_file() {
                continue;
            }
            let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            if !is_pre_sync_backup_filename(name) || is_protected_sqlite_file(db_path, &path) {
                continue;
            }
            let Ok(safe_path) = validate_path_inside_roots(&path, &allowed_roots) else {
                continue;
            };
            if seen_keys.insert(normalize_path_key(&safe_path)) {
                backup_files.push(ScannedFileEntry {
                    rel_display: relative_display_path(&path, data_dir, cache_dir),
                    path,
                    bytes: meta.len(),
                });
            }
        }
    }
    files_by_category.insert(CAT_PRE_SYNC_BACKUPS.to_string(), backup_files);

    let metas = [
        CategoryMeta {
            id: CAT_UPDATES,
            label_zh: "残留更新安装包",
            label_en: "Stale Update Installers",
            description_zh: "软件内更新下载后遗留在本地的安装包与临时文件，清理不影响当前已安装版本。",
            description_en: "Downloaded installer binaries and partial files left in the update cache; safe to remove.",
            default_selected: !update_download_active,
        },
        CategoryMeta {
            id: CAT_TEMP_FILES,
            label_zh: "导出与 AI 临时缓存",
            label_en: "Export & AI Temp Files",
            description_zh: "PDF 报告渲染生成的临时浏览器配置/HTML 文件以及 AI 任务临时 Schema 缓存。",
            description_en: "Temporary HTML/browser profiles from PDF exports and stray AI schema files.",
            default_selected: true,
        },
        CategoryMeta {
            id: CAT_ZOTERO_SNAPSHOT,
            label_zh: "Zotero 本地只读快照",
            label_en: "Zotero Read-Only Snapshot",
            description_zh: "Orion 为避免锁库而复制的 Zotero 数据库本地只读副本，清除后下次打开阅读器会自动重建，绝不触碰外部 Zotero 文库。",
            description_en: "Disposable local copy of zotero.sqlite used for lock-free reading; rebuilt automatically without touching your Zotero library.",
            default_selected: true,
        },
        CategoryMeta {
            id: CAT_ORPHAN_AVATARS,
            label_zh: "孤立/候选学者头像缓存",
            label_en: "Unused Scholar Avatar Cache",
            description_zh: "搜索预览生成的临时候选头像或已删除学者遗留的头像缓存，当前关注学者的头像会被完整保留。",
            description_en: "Preview avatars from searches or removed scholars; active scholar avatars are always preserved.",
            default_selected: true,
        },
        CategoryMeta {
            id: CAT_ORPHAN_LAB_MEDIA,
            label_zh: "孤立实验图片媒体",
            label_en: "Orphaned Lab Note Images",
            description_zh: "不再被任何实验随手记、实验记录或 SOP 引用的孤立图片文件。",
            description_en: "Local lab image files no longer referenced by any daily note, experiment log, or SOP.",
            default_selected: true,
        },
        CategoryMeta {
            id: CAT_ORPHAN_EXPENSE_MEDIA,
            label_zh: "孤立经费凭证与图片",
            label_en: "Orphaned Expense Media",
            description_zh: "不再被任何经费账目引用的商品图片与送货单附件。",
            description_en: "Product images and delivery notes no longer referenced by any expense record.",
            default_selected: true,
        },
        CategoryMeta {
            id: CAT_ORPHAN_CLIP_MEDIA,
            label_zh: "孤立文献剪藏截图",
            label_en: "Orphaned PDF Clip Images",
            description_zh: "不再被任何文献 AI 对话或灵感记录引用的 PDF 框选截图。",
            description_en: "Cropped PDF region images no longer referenced by any Zotero chat message or idea.",
            default_selected: true,
        },
        CategoryMeta {
            id: CAT_OA_PDFS,
            label_zh: "开放获取 PDF 缓存",
            label_en: "Cached Open-Access PDFs",
            description_zh: "通过开放获取检索下载到默认缓存目录的论文 PDF，清除后可随时重新下载。",
            description_en: "Open-access paper PDFs downloaded into the default cache folder; can be re-downloaded anytime.",
            default_selected: false,
        },
        CategoryMeta {
            id: CAT_PRE_SYNC_BACKUPS,
            label_zh: "同步前本地备份快照",
            label_en: "Pre-Sync Local Backups",
            description_zh: "跨设备同步前自动生成的本地 SQLite 回滚快照，清除不影响当前数据库与远端同步。",
            description_en: "Automatic local SQLite rollback backups created before sync; clearing does not affect current or remote data.",
            default_selected: false,
        },
    ];

    let mut categories: Vec<CacheCategoryItem> = Vec::new();
    let mut total_bytes: u64 = 0;
    let mut total_files: usize = 0;

    for meta in metas {
        if let Some(files) = files_by_category.get_mut(meta.id) {
            if files.is_empty() {
                continue;
            }
            files.sort_by(|a, b| {
                b.bytes
                    .cmp(&a.bytes)
                    .then_with(|| a.rel_display.cmp(&b.rel_display))
            });
            let cat_bytes: u64 = files.iter().fold(0u64, |acc, f| acc.saturating_add(f.bytes));
            let cat_files = files.len();
            let sample_files: Vec<String> = files
                .iter()
                .take(MAX_SAMPLE_FILES_PER_CATEGORY)
                .map(|f| f.rel_display.clone())
                .collect();

            total_bytes = total_bytes.saturating_add(cat_bytes);
            total_files = total_files.saturating_add(cat_files);

            categories.push(CacheCategoryItem {
                id: meta.id.to_string(),
                label_zh: meta.label_zh.to_string(),
                label_en: meta.label_en.to_string(),
                description_zh: meta.description_zh.to_string(),
                description_en: meta.description_en.to_string(),
                file_count: cat_files,
                bytes: cat_bytes,
                default_selected: meta.default_selected,
                sample_files,
            });
        }
    }

    categories.sort_by(|a, b| b.bytes.cmp(&a.bytes).then_with(|| a.id.cmp(&b.id)));

    InternalScanPlan {
        report: UnusedCacheScanReport {
            total_bytes,
            total_files,
            scanned_at: db::now_iso(),
            data_dir: strip_verbatim_prefix(&data_dir.to_string_lossy()).to_string(),
            cache_dir: strip_verbatim_prefix(&cache_dir.to_string_lossy()).to_string(),
            categories,
        },
        files_by_category,
        prune_dirs_by_category,
    }
}

/// Core testable cache scan routine operating on an open SQLite connection and explicit directories.
pub fn scan_unused_cache_core(
    conn: &Connection,
    data_dir: &Path,
    cache_dir: &Path,
    db_path: &Path,
    update_download_active: bool,
) -> Result<UnusedCacheScanReport> {
    let refs = collect_referenced_media(conn, data_dir, cache_dir)?;
    Ok(build_scan_plan(&refs, data_dir, cache_dir, db_path, update_download_active).report)
}

fn prune_empty_subdirs_within(dir: &Path, allowed_roots: &[&Path]) {
    let Ok(meta) = fs::symlink_metadata(dir) else {
        return;
    };
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };

    for entry in entries.flatten() {
        let child = entry.path();
        let Ok(cmeta) = fs::symlink_metadata(&child) else {
            continue;
        };
        if cmeta.file_type().is_symlink() || !cmeta.is_dir() {
            continue;
        }
        prune_empty_subdirs_within(&child, allowed_roots);
        if let Ok(safe_child) = validate_path_inside_roots(&child, allowed_roots) {
            let _ = fs::remove_dir(&safe_child);
        }
    }
}

fn clean_unused_cache_with_refs(
    refs: &ReferencedMediaIndex,
    data_dir: &Path,
    cache_dir: &Path,
    db_path: &Path,
    category_ids: Option<&[String]>,
    update_download_active: bool,
) -> (UnusedCacheCleanResult, bool) {
    let plan = build_scan_plan(refs, data_dir, cache_dir, db_path, update_download_active);
    let allowed_roots: [&Path; 2] = [data_dir, cache_dir];

    let mut result = UnusedCacheCleanResult::default();
    let mut zotero_snapshot_deleted = false;

    let selected_ids: Vec<String> = match category_ids {
        None => plan.report.categories.iter().map(|c| c.id.clone()).collect(),
        Some(ids) if ids.is_empty() => plan.report.categories.iter().map(|c| c.id.clone()).collect(),
        Some(ids) => {
            let mut dedup = HashSet::new();
            let mut out = Vec::new();
            for raw in ids {
                let clean = raw.trim();
                if clean.is_empty() {
                    continue;
                }
                if !KNOWN_CATEGORY_IDS.contains(&clean) {
                    result.errors.push(format!(
                        "未知缓存分类: {clean} / Unknown cache category: {clean}"
                    ));
                    continue;
                }
                if dedup.insert(clean.to_string()) {
                    out.push(clean.to_string());
                }
            }
            out
        }
    };

    for cat_id in selected_ids {
        let Some(files) = plan.files_by_category.get(&cat_id) else {
            continue;
        };
        if files.is_empty() {
            continue;
        }

        if cat_id == CAT_UPDATES && update_download_active {
            result.skipped_files = result.skipped_files.saturating_add(files.len());
            result.errors.push(
                "检测到正在下载软件更新，已跳过更新安装包缓存目录 / Skipped updates cache while an update download is in progress".to_string(),
            );
            continue;
        }

        for file in files {
            if is_protected_sqlite_file(db_path, &file.path) {
                result.skipped_files += 1;
                result.errors.push(format!(
                    "已保护活跃数据库文件，跳过: {}",
                    file.rel_display
                ));
                continue;
            }
            let safe_path = match validate_path_inside_roots(&file.path, &allowed_roots) {
                Ok(p) => p,
                Err(err) => {
                    result.skipped_files += 1;
                    result.errors.push(format!("{}: {err}", file.rel_display));
                    continue;
                }
            };
            match fs::remove_file(&safe_path) {
                Ok(()) => {
                    result.deleted_files += 1;
                    result.freed_bytes = result.freed_bytes.saturating_add(file.bytes);
                    if cat_id == CAT_ZOTERO_SNAPSHOT {
                        zotero_snapshot_deleted = true;
                    }
                }
                Err(e) if e.kind() == ErrorKind::NotFound => {
                    result.skipped_files += 1;
                }
                Err(e) => {
                    result.skipped_files += 1;
                    result.errors.push(format!("{}: {e}", file.rel_display));
                }
            }
        }

        if let Some(prune_dirs) = plan.prune_dirs_by_category.get(&cat_id) {
            for dir in prune_dirs {
                prune_empty_subdirs_within(dir, &allowed_roots);
            }
        }
    }

    (result, zotero_snapshot_deleted)
}

/// Core testable cache cleanup routine operating on an open SQLite connection and explicit dirs.
pub fn clean_unused_cache_core(
    conn: &Connection,
    data_dir: &Path,
    cache_dir: &Path,
    db_path: &Path,
    category_ids: Option<&[String]>,
    update_download_active: bool,
) -> Result<UnusedCacheCleanResult> {
    let refs = collect_referenced_media(conn, data_dir, cache_dir)?;
    let (res, _) = clean_unused_cache_with_refs(
        &refs,
        data_dir,
        cache_dir,
        db_path,
        category_ids,
        update_download_active,
    );
    Ok(res)
}

// ============================================================
// Full Local Data Reset Core (Strict Remote/External Safety)
// ============================================================

fn sqlite_bundle_total_bytes(db_path: &Path) -> u64 {
    let Some(parent) = db_path.parent() else {
        return 0;
    };
    let Some(name) = db_path.file_name().and_then(|n| n.to_str()) else {
        return 0;
    };
    [
        parent.join(name),
        parent.join(format!("{name}-wal")),
        parent.join(format!("{name}-shm")),
        parent.join(format!("{name}-journal")),
    ]
    .iter()
    .filter_map(|p| fs::metadata(p).ok())
    .filter(|m| m.is_file())
    .fold(0u64, |acc, m| acc.saturating_add(m.len()))
}

/// Belt-and-suspenders guard: explicitly disables auto-sync and clears all local sync configs
/// BEFORE dropping tables so no concurrent reader can ever see an active sync target.
fn disable_all_sync_configs(conn: &Connection) -> Result<()> {
    if !table_exists(conn, "app_settings") {
        return Ok(());
    }
    db::set_setting(conn, folder_sync::SETTING_SYNC_AUTO_SYNC, "false")?;
    db::set_setting(conn, folder_sync::SETTING_SYNC_FOLDER_PATH, "")?;
    db::set_setting(conn, webdav_sync::SETTING_WEBDAV_AUTO_SYNC, "false")?;
    db::set_setting(conn, webdav_sync::SETTING_WEBDAV_URL, "")?;
    db::set_setting(conn, webdav_sync::SETTING_WEBDAV_USERNAME, "")?;
    db::set_setting(conn, webdav_sync::SETTING_WEBDAV_PASSWORD, "")?;
    db::set_setting(conn, webdav_sync::SETTING_WEBDAV_VERIFIED_AT, "")?;
    db::set_setting(conn, webdav_sync::SETTING_SYNC_PROVIDER, "folder")?;
    Ok(())
}

fn unlink_symlink_only(path: &Path) -> std::io::Result<()> {
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(first_err) => match fs::remove_dir(path) {
            Ok(()) => Ok(()),
            Err(_) => Err(first_err),
        },
    }
}

fn is_same_dir_as_any_root(candidate: &Path, allowed_roots: &[&Path]) -> bool {
    let Ok(canon_cand) = fs::canonicalize(candidate) else {
        return false;
    };
    let cand_comps = comparable_components(&canon_cand);
    allowed_roots.iter().any(|&root| {
        fs::canonicalize(root)
            .ok()
            .map(|cr| comparable_components(&cr) == cand_comps)
            .unwrap_or(false)
    })
}

fn purge_dir_contents_safely(
    dir: &Path,
    db_path: &Path,
    allowed_roots: &[&Path],
    deleted_files: &mut usize,
    freed_bytes: &mut u64,
    warnings: &mut Vec<String>,
) {
    let Ok(dir_meta) = fs::symlink_metadata(dir) else {
        return;
    };
    if dir_meta.file_type().is_symlink() || !dir_meta.is_dir() {
        return;
    }

    let entries = match fs::read_dir(dir) {
        Ok(it) => it,
        Err(e) => {
            warnings.push(format!("无法读取目录 {}: {e}", dir.display()));
            return;
        }
    };

    for entry in entries.flatten() {
        let path = entry.path();
        if is_protected_sqlite_file(db_path, &path) {
            continue;
        }

        let meta = match fs::symlink_metadata(&path) {
            Ok(m) => m,
            Err(e) if e.kind() == ErrorKind::NotFound => continue,
            Err(e) => {
                warnings.push(format!("无法读取文件元数据 {}: {e}", path.display()));
                continue;
            }
        };

        // If this child directory is itself an allowed root (e.g. `<data_dir>/cache`), preserve
        // the empty directory shell while safely purging all of its contents.
        if !meta.file_type().is_symlink() && meta.is_dir() && is_same_dir_as_any_root(&path, allowed_roots)
        {
            purge_dir_contents_safely(
                &path,
                db_path,
                allowed_roots,
                deleted_files,
                freed_bytes,
                warnings,
            );
            continue;
        }

        let safe_path = match validate_path_inside_roots(&path, allowed_roots) {
            Ok(p) => p,
            Err(err) => {
                warnings.push(format!("跳过越界路径 {}: {err}", path.display()));
                continue;
            }
        };

        if meta.file_type().is_symlink() {
            // Unlink ONLY the symlink itself; NEVER follow or delete target files.
            match unlink_symlink_only(&safe_path) {
                Ok(()) => *deleted_files += 1,
                Err(e) if e.kind() == ErrorKind::NotFound => {}
                Err(e) => warnings.push(format!("删除符号链接失败 {}: {e}", path.display())),
            }
        } else if meta.is_dir() {
            purge_dir_contents_safely(
                &safe_path,
                db_path,
                allowed_roots,
                deleted_files,
                freed_bytes,
                warnings,
            );
            if let Err(e) = fs::remove_dir(&safe_path) {
                if e.kind() != ErrorKind::NotFound {
                    warnings.push(format!("清理空目录失败 {}: {e}", path.display()));
                }
            }
        } else if meta.is_file() {
            let size = meta.len();
            match fs::remove_file(&safe_path) {
                Ok(()) => {
                    *deleted_files += 1;
                    *freed_bytes = freed_bytes.saturating_add(size);
                }
                Err(e) if e.kind() == ErrorKind::NotFound => {}
                Err(e) => warnings.push(format!("删除本地文件失败 {}: {e}", path.display())),
            }
        }
    }
}

/// Core testable full local-data reset routine:
/// 1. Disables & wipes all sync configs in SQLite before resetting tables (prevents auto-sync from
///    ever pushing an empty DB over remote WebDAV or external local sync folders).
/// 2. Drops and re-initializes all SQLite tables in-place (fresh default settings + built-in SOPs)
///    and reclaims disk space via WAL truncation + `VACUUM`.
/// 3. Purges all local attachments, avatars, updates, snapshots, exports, and pre-sync backups
///    strictly inside `data_dir` and `cache_dir` (preserving only live `orion.db*` and recreating
///    empty `cache_dir`; never following symlinks and never touching external Zotero or sync dirs).
/// 4. Best-effort disables OS launch-at-startup via `autostart_backend`.
pub fn reset_all_local_data_core(
    conn: &mut Connection,
    db_path: &Path,
    data_dir: &Path,
    cache_dir: &Path,
    autostart_backend: &dyn AutoStartBackend,
) -> Result<LocalDataResetResult> {
    let mut warnings: Vec<String> = Vec::new();

    // 1. Immediately disable all sync configurations in DB first.
    disable_all_sync_configs(conn)?;

    // 2. Measure live DB bundle size, reset schema & seed clean initial state in-place, and compact.
    let db_bytes_before = sqlite_bundle_total_bytes(db_path);
    let cleared_tables = db::reset_database(conn)?;
    let db_bytes_after = sqlite_bundle_total_bytes(db_path);
    let db_reclaimed_bytes = db_bytes_before.saturating_sub(db_bytes_after);

    // 3. Verify fresh DB state is immediately readable and has zero active sync configs.
    let _fresh_settings = db::load_app_settings(conn)
        .context("重置后校验默认设置失败 / Failed to verify fresh settings after reset")?;

    // 4. Purge all non-DB local files & directories strictly inside data_dir (and cache_dir if separate).
    let allowed_roots: [&Path; 2] = [data_dir, cache_dir];
    let mut deleted_files: usize = 0;
    let mut freed_bytes: u64 = db_reclaimed_bytes;

    purge_dir_contents_safely(
        data_dir,
        db_path,
        &allowed_roots,
        &mut deleted_files,
        &mut freed_bytes,
        &mut warnings,
    );

    // If cache_dir lives outside data_dir (e.g. custom setup/test), purge its contents too.
    let cache_is_inside_data = fs::canonicalize(data_dir)
        .ok()
        .zip(fs::canonicalize(cache_dir).ok())
        .map(|(cd, cc)| {
            let d_comps = comparable_components(&cd);
            let c_comps = comparable_components(&cc);
            components_inside_or_equal(&d_comps, &c_comps)
        })
        .unwrap_or(false);

    if !cache_is_inside_data && cache_dir.exists() {
        purge_dir_contents_safely(
            cache_dir,
            db_path,
            &allowed_roots,
            &mut deleted_files,
            &mut freed_bytes,
            &mut warnings,
        );
    }

    // 5. Recreate empty cache_dir so subsequent runtime operations have a valid cache root.
    if let Err(e) = fs::create_dir_all(cache_dir) {
        warnings.push(format!(
            "重建空缓存目录失败 ({}): {e}",
            cache_dir.display()
        ));
    }

    // 6. Best-effort disable OS auto-start so OS state matches reset `auto_start = false`.
    if let Err(e) = autostart_backend.set_enabled(false) {
        warnings.push(format!("关闭系统开机自启失败（不影响本地数据清除）: {e}"));
    }

    Ok(LocalDataResetResult {
        deleted_files,
        freed_bytes,
        cleared_tables,
        warnings,
        reinitialized: true,
    })
}

// ============================================================
// Full Software Storage Usage Breakdown (Zero Double-Counting)
// ============================================================

struct UsageCategorySpec {
    key: &'static str,
    label_zh: &'static str,
    label_en: &'static str,
    omit_when_empty: bool,
}

const USAGE_CATEGORY_SPECS: &[UsageCategorySpec] = &[
    UsageCategorySpec {
        key: USAGE_CAT_DATABASE,
        label_zh: "核心数据库",
        label_en: "Core Database",
        omit_when_empty: false,
    },
    UsageCategorySpec {
        key: USAGE_CAT_LAB_MEDIA,
        label_zh: "实验图片媒体",
        label_en: "Lab Images & Media",
        omit_when_empty: false,
    },
    UsageCategorySpec {
        key: USAGE_CAT_EXPENSE_MEDIA,
        label_zh: "经费凭证附件",
        label_en: "Expense Receipts & Images",
        omit_when_empty: false,
    },
    UsageCategorySpec {
        key: USAGE_CAT_CLIP_MEDIA,
        label_zh: "文献剪藏截图",
        label_en: "Paper Clip Screenshots",
        omit_when_empty: false,
    },
    UsageCategorySpec {
        key: USAGE_CAT_AVATARS,
        label_zh: "学者头像缓存",
        label_en: "Scholar Avatars",
        omit_when_empty: false,
    },
    UsageCategorySpec {
        key: USAGE_CAT_OA_PDFS,
        label_zh: "OA 论文 PDF",
        label_en: "Cached OA PDFs",
        omit_when_empty: false,
    },
    UsageCategorySpec {
        key: USAGE_CAT_ZOTERO_SNAPSHOT,
        label_zh: "Zotero 阅读快照",
        label_en: "Zotero Reader Snapshot",
        omit_when_empty: false,
    },
    UsageCategorySpec {
        key: USAGE_CAT_BACKUPS,
        label_zh: "同步备份快照",
        label_en: "Pre-Sync Backups",
        omit_when_empty: false,
    },
    UsageCategorySpec {
        key: USAGE_CAT_UPDATES_TEMP,
        label_zh: "更新与临时缓存",
        label_en: "Updates & Temp Cache",
        omit_when_empty: false,
    },
    UsageCategorySpec {
        key: USAGE_CAT_OTHER,
        label_zh: "其他应用文件",
        label_en: "Other App Files",
        omit_when_empty: true,
    },
];

fn relative_lowercase_components(
    root: &Path,
    canon_root: Option<&Path>,
    path: &Path,
    canon_path: Option<&Path>,
) -> Option<Vec<String>> {
    let parts = strip_path_prefix_case_aware(root, path)
        .or_else(|| canon_root.and_then(|cr| strip_path_prefix_case_aware(cr, path)))
        .or_else(|| {
            canon_root
                .zip(canon_path)
                .and_then(|(cr, cp)| strip_path_prefix_case_aware(cr, cp))
        })?;
    if parts.is_empty() {
        return None;
    }
    Some(
        parts
            .into_iter()
            .map(|p| p.to_string_lossy().to_ascii_lowercase())
            .collect(),
    )
}

fn classify_storage_file(
    path: &Path,
    canon_path: Option<&Path>,
    db_path: &Path,
    data_dir: &Path,
    canon_data_dir: Option<&Path>,
    cache_dir: &Path,
    canon_cache_dir: Option<&Path>,
    refs: Option<&ReferencedMediaIndex>,
) -> (&'static str, bool) {
    // 1. Active SQLite database bundle (`orion.db`, `-wal`, `-shm`, `-journal`)
    if is_protected_sqlite_file(db_path, path) {
        return (USAGE_CAT_DATABASE, false);
    }

    // 2. Cache-root specific buckets (checked before data_dir since cache_dir usually lives inside data_dir)
    if let Some(cache_parts) =
        relative_lowercase_components(cache_dir, canon_cache_dir, path, canon_path)
    {
        if cache_parts.len() == 1 {
            let name = &cache_parts[0];
            if ZOTERO_SNAPSHOT_FILENAMES
                .iter()
                .any(|z| z.eq_ignore_ascii_case(name))
            {
                return (USAGE_CAT_ZOTERO_SNAPSHOT, true);
            }
            if is_stray_cache_temp_filename(name) {
                return (USAGE_CAT_UPDATES_TEMP, true);
            }
        } else {
            match cache_parts[0].as_str() {
                "avatars" => {
                    let reclaimable = refs
                        .map(|r| !r.is_referenced(MediaScope::Avatars, path, data_dir, cache_dir))
                        .unwrap_or(false);
                    return (USAGE_CAT_AVATARS, reclaimable);
                }
                "oa_pdfs" => return (USAGE_CAT_OA_PDFS, true),
                "clips" => {
                    let reclaimable = refs
                        .map(|r| !r.is_referenced(MediaScope::Clips, path, data_dir, cache_dir))
                        .unwrap_or(false);
                    return (USAGE_CAT_CLIP_MEDIA, reclaimable);
                }
                "updates" | "pdf_exports" => return (USAGE_CAT_UPDATES_TEMP, true),
                _ => {}
            }
        }
    }

    // 3. Data-root specific buckets
    if let Some(data_parts) =
        relative_lowercase_components(data_dir, canon_data_dir, path, canon_path)
    {
        if data_parts.len() >= 2 {
            match data_parts[0].as_str() {
                "media" if data_parts.len() >= 3 => match data_parts[1].as_str() {
                    "lab_notes" => {
                        let reclaimable = refs
                            .map(|r| {
                                !r.is_referenced(MediaScope::LabNotes, path, data_dir, cache_dir)
                            })
                            .unwrap_or(false);
                        return (USAGE_CAT_LAB_MEDIA, reclaimable);
                    }
                    "expenses" => {
                        let reclaimable = refs
                            .map(|r| {
                                !r.is_referenced(MediaScope::Expenses, path, data_dir, cache_dir)
                            })
                            .unwrap_or(false);
                        return (USAGE_CAT_EXPENSE_MEDIA, reclaimable);
                    }
                    "clips" => {
                        let reclaimable = refs
                            .map(|r| !r.is_referenced(MediaScope::Clips, path, data_dir, cache_dir))
                            .unwrap_or(false);
                        return (USAGE_CAT_CLIP_MEDIA, reclaimable);
                    }
                    "avatars" => {
                        return (USAGE_CAT_AVATARS, false);
                    }
                    _ => {}
                },
                "backups" => {
                    let reclaimable =
                        data_parts.len() == 2 && is_pre_sync_backup_filename(&data_parts[1]);
                    return (USAGE_CAT_BACKUPS, reclaimable);
                }
                _ => {}
            }
        }
    }

    // 4. Catch-all for any remaining regular file inside data_dir or cache_dir
    (USAGE_CAT_OTHER, false)
}

fn compute_usage_percentage(bytes: u64, total_bytes: u64) -> f64 {
    if total_bytes == 0 || bytes == 0 {
        return 0.0;
    }
    let raw = (bytes as f64) * 100.0 / (total_bytes as f64);
    ((raw * 100.0).round() / 100.0).clamp(0.0, 100.0)
}

#[allow(clippy::too_many_arguments)]
fn walk_storage_usage_root(
    dir: &Path,
    db_path: &Path,
    data_dir: &Path,
    canon_data_dir: Option<&Path>,
    cache_dir: &Path,
    canon_cache_dir: Option<&Path>,
    refs: Option<&ReferencedMediaIndex>,
    visited_dirs: &mut HashSet<String>,
    seen_files: &mut HashSet<String>,
    buckets: &mut HashMap<&'static str, (u64, usize, u64)>,
) {
    let Ok(dir_meta) = fs::symlink_metadata(dir) else {
        return;
    };
    if dir_meta.file_type().is_symlink() || !dir_meta.is_dir() {
        return;
    }
    let dir_key = fs::canonicalize(dir)
        .map(|p| normalize_path_key(&p))
        .unwrap_or_else(|_| normalize_path_key(dir));
    if !visited_dirs.insert(dir_key) {
        return;
    }

    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };

    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if meta.file_type().is_symlink() {
            // Never follow symlinks or count external targets in Orion Studio disk footprint.
            continue;
        }
        if meta.is_dir() {
            walk_storage_usage_root(
                &path,
                db_path,
                data_dir,
                canon_data_dir,
                cache_dir,
                canon_cache_dir,
                refs,
                visited_dirs,
                seen_files,
                buckets,
            );
        } else if meta.is_file() {
            let canon_path = fs::canonicalize(&path).ok();
            let file_key = canon_path
                .as_deref()
                .map(normalize_path_key)
                .unwrap_or_else(|| normalize_path_key(&path));
            if !seen_files.insert(file_key) {
                continue;
            }
            let bytes = meta.len();
            let (cat_key, is_reclaimable) = classify_storage_file(
                &path,
                canon_path.as_deref(),
                db_path,
                data_dir,
                canon_data_dir,
                cache_dir,
                canon_cache_dir,
                refs,
            );
            let slot = buckets.entry(cat_key).or_insert((0, 0, 0));
            slot.0 = slot.0.saturating_add(bytes);
            slot.1 = slot.1.saturating_add(1);
            if is_reclaimable {
                slot.2 = slot.2.saturating_add(bytes);
            }
        }
    }
}

fn build_storage_usage_report(
    refs: Option<&ReferencedMediaIndex>,
    data_dir: &Path,
    cache_dir: &Path,
    db_path: &Path,
) -> LocalStorageUsageReport {
    let canon_data_dir = fs::canonicalize(data_dir).ok();
    let canon_cache_dir = fs::canonicalize(cache_dir).ok();
    let mut visited_dirs: HashSet<String> = HashSet::new();
    let mut seen_files: HashSet<String> = HashSet::new();
    let mut buckets: HashMap<&'static str, (u64, usize, u64)> = HashMap::new();

    walk_storage_usage_root(
        data_dir,
        db_path,
        data_dir,
        canon_data_dir.as_deref(),
        cache_dir,
        canon_cache_dir.as_deref(),
        refs,
        &mut visited_dirs,
        &mut seen_files,
        &mut buckets,
    );
    walk_storage_usage_root(
        cache_dir,
        db_path,
        data_dir,
        canon_data_dir.as_deref(),
        cache_dir,
        canon_cache_dir.as_deref(),
        refs,
        &mut visited_dirs,
        &mut seen_files,
        &mut buckets,
    );

    let total_bytes: u64 = buckets
        .values()
        .fold(0u64, |acc, (b, _, _)| acc.saturating_add(*b));
    let total_files: usize = buckets
        .values()
        .fold(0usize, |acc, (_, f, _)| acc.saturating_add(*f));
    let reclaimable_bytes: u64 = buckets
        .values()
        .fold(0u64, |acc, (_, _, r)| acc.saturating_add(*r));

    let mut ranked: Vec<(usize, StorageUsageCategory)> = Vec::new();
    for (idx, spec) in USAGE_CATEGORY_SPECS.iter().enumerate() {
        let (bytes, file_count, cat_reclaimable) =
            buckets.get(spec.key).copied().unwrap_or((0, 0, 0));
        if spec.omit_when_empty && bytes == 0 && file_count == 0 {
            continue;
        }
        ranked.push((
            idx,
            StorageUsageCategory {
                key: spec.key.to_string(),
                label_zh: spec.label_zh.to_string(),
                label_en: spec.label_en.to_string(),
                bytes,
                file_count,
                percentage: compute_usage_percentage(bytes, total_bytes),
                reclaimable_bytes: cat_reclaimable,
            },
        ));
    }

    ranked.sort_by(|(idx_a, a), (idx_b, b)| {
        b.bytes
            .cmp(&a.bytes)
            .then_with(|| b.file_count.cmp(&a.file_count))
            .then_with(|| idx_a.cmp(idx_b))
    });

    let categories: Vec<StorageUsageCategory> = ranked.into_iter().map(|(_, cat)| cat).collect();

    LocalStorageUsageReport {
        total_bytes,
        total_files,
        reclaimable_bytes,
        scanned_at: db::now_iso(),
        data_dir: strip_verbatim_prefix(&data_dir.to_string_lossy()).to_string(),
        cache_dir: strip_verbatim_prefix(&cache_dir.to_string_lossy()).to_string(),
        categories,
    }
}

/// Core testable software storage usage scanner operating on explicit directories (and optional DB
/// connection for accurate reclaimable-orphan attribution). Every file under `data_dir` and
/// `cache_dir` is counted strictly once (`sum(category.bytes) == total_bytes`).
pub fn scan_storage_usage_core(
    conn: Option<&Connection>,
    data_dir: &Path,
    cache_dir: &Path,
    db_path: &Path,
) -> Result<LocalStorageUsageReport> {
    let refs = match conn {
        Some(c) => Some(collect_referenced_media(c, data_dir, cache_dir)?),
        None => None,
    };
    Ok(build_storage_usage_report(
        refs.as_ref(),
        data_dir,
        cache_dir,
        db_path,
    ))
}

// ============================================================
// Tauri Commands
// ============================================================

#[tauri::command]
pub async fn storage_get_usage(
    state: State<'_, AppState>,
) -> Result<LocalStorageUsageReport, String> {
    let db_path = state.db_path.clone();
    let data_dir = folder_sync::resolve_data_dir_from_db_path(&db_path);
    let cache_dir = state.cache_dir.clone();

    // Short DB lock ONLY — dropped before filesystem traversal.
    let refs = {
        let conn = state.lock_db().map_err(|e| e.to_string())?;
        collect_referenced_media(&conn, &data_dir, &cache_dir).ok()
    };

    tokio::task::spawn_blocking(move || {
        build_storage_usage_report(refs.as_ref(), &data_dir, &cache_dir, &db_path)
    })
    .await
    .map_err(|e| format!("统计软件存储占用任务异常: {e}"))
}

#[tauri::command]
pub async fn storage_scan_unused_cache(
    state: State<'_, AppState>,
) -> Result<UnusedCacheScanReport, String> {
    let db_path = state.db_path.clone();
    let data_dir = folder_sync::resolve_data_dir_from_db_path(&db_path);
    let cache_dir = state.cache_dir.clone();
    let update_active = is_update_download_active(&state.active_update_cancel);

    // Short DB lock ONLY — dropped before filesystem traversal.
    let refs = {
        let conn = state.lock_db().map_err(|e| e.to_string())?;
        collect_referenced_media(&conn, &data_dir, &cache_dir).map_err(|e| e.to_string())?
    };

    tokio::task::spawn_blocking(move || {
        build_scan_plan(&refs, &data_dir, &cache_dir, &db_path, update_active).report
    })
    .await
    .map_err(|e| format!("扫描本地无用缓存任务异常: {e}"))
}

#[tauri::command]
pub async fn storage_clean_unused_cache(
    state: State<'_, AppState>,
    category_ids: Option<Vec<String>>,
) -> Result<UnusedCacheCleanResult, String> {
    let clean_all = category_ids
        .as_ref()
        .map(|ids| ids.is_empty())
        .unwrap_or(true);
    let needs_zotero_lock = clean_all
        || category_ids
            .as_ref()
            .is_some_and(|ids| ids.iter().any(|s| s.trim() == CAT_ZOTERO_SNAPSHOT));
    let needs_sync_lock = clean_all
        || category_ids
            .as_ref()
            .is_some_and(|ids| ids.iter().any(|s| s.trim() == CAT_PRE_SYNC_BACKUPS));

    // Preserve global lock order: sync_operation_lock -> zotero_lock -> short state.db lock.
    let _sync_guard = if needs_sync_lock {
        Some(folder_sync::sync_operation_lock().lock().await)
    } else {
        None
    };
    let _zotero_guard = if needs_zotero_lock {
        Some(state.zotero_lock.lock().await)
    } else {
        None
    };

    let db_path = state.db_path.clone();
    let data_dir = folder_sync::resolve_data_dir_from_db_path(&db_path);
    let cache_dir = state.cache_dir.clone();
    let update_active = is_update_download_active(&state.active_update_cancel);

    // Collect fresh referenced-media index immediately before cleanup under a short DB lock.
    let refs = {
        let conn = state.lock_db().map_err(|e| e.to_string())?;
        collect_referenced_media(&conn, &data_dir, &cache_dir).map_err(|e| e.to_string())?
    };

    let (result, zotero_snapshot_deleted) = tokio::task::spawn_blocking(move || {
        clean_unused_cache_with_refs(
            &refs,
            &data_dir,
            &cache_dir,
            &db_path,
            category_ids.as_deref(),
            update_active,
        )
    })
    .await
    .map_err(|e| format!("清理无用缓存任务异常: {e}"))?;

    if zotero_snapshot_deleted {
        if let Ok(mut guard) = state.zotero_last_snapshot_at.lock() {
            *guard = None;
        }
    }

    Ok(result)
}

#[tauri::command]
pub async fn storage_reset_all_local_data(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<LocalDataResetResult, String> {
    // 1. Serialize against any in-flight or queued folder/WebDAV sync so background auto-sync can
    //    NEVER race with the reset or overwrite remote/external sync folders with an empty DB.
    let _sync_guard = folder_sync::sync_operation_lock().lock().await;

    // 2. Serialize against Zotero snapshot refresh so cache/zotero_snapshot.* is not in use.
    let _zotero_guard = state.zotero_lock.lock().await;

    // 3. Cancel any active AI/Codex runs & login flows so they cannot write back to the wiped DB.
    let _ = cancel_active_codex_tasks(&state.active_codex_runs, &state.active_codex_login).await;

    // 4. Signal any active in-app update download to abort and wait briefly for file handles to close.
    let had_active_update = trigger_update_cancel(&state.active_update_cancel);
    if had_active_update {
        for _ in 0..12 {
            if !is_update_download_active(&state.active_update_cancel) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }

    let db_path = state.db_path.clone();
    let data_dir = folder_sync::resolve_data_dir_from_db_path(&db_path);
    let cache_dir = state.cache_dir.clone();

    // 5. Atomically disable sync settings, reset & compact SQLite DB, and purge local data/cache.
    let mut result = {
        let mut conn = state.lock_db().map_err(|e| e.to_string())?;
        reset_all_local_data_core(&mut conn, &db_path, &data_dir, &cache_dir, &SystemAutoStart)
            .map_err(|e| e.to_string())?
    };

    if had_active_update && is_update_download_active(&state.active_update_cancel) {
        result.warnings.push(
            "已触发取消正在进行的软件更新下载；若残留安装包仍被占用，重启后可安全清理".to_string(),
        );
    }

    // 6. Clear Zotero runtime snapshot markers in memory.
    state.zotero_backed_up.store(false, Ordering::SeqCst);
    if let Ok(mut guard) = state.zotero_last_snapshot_at.lock() {
        *guard = None;
    }

    // 7. Reset AutoSyncController baseline to the fresh empty DB, wake scheduler to disabled state,
    //    and emit updated runtime state to the frontend before releasing `_sync_guard`.
    state.auto_sync.record_sync_completed_from_state(&state, None);
    state.auto_sync.notify_config_changed();
    let _ = state.auto_sync.emit_runtime_state(&app, &state);

    Ok(result)
}

// ============================================================
// Comprehensive Unit Tests
// ============================================================

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::params;
    use uuid::Uuid;

    struct TestTempDir(PathBuf);

    impl TestTempDir {
        fn new(tag: &str) -> Self {
            let dir = std::env::temp_dir().join(format!(
                "orion_local_maint_{tag}_{}",
                Uuid::new_v4().simple()
            ));
            fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }

        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for TestTempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    struct MockAutoStart {
        enabled: Mutex<bool>,
    }

    impl MockAutoStart {
        fn new(initial: bool) -> Self {
            Self {
                enabled: Mutex::new(initial),
            }
        }
    }

    impl AutoStartBackend for MockAutoStart {
        fn is_enabled(&self) -> Result<bool> {
            Ok(*self.enabled.lock().unwrap())
        }

        fn set_enabled(&self, enabled: bool) -> Result<()> {
            *self.enabled.lock().unwrap() = enabled;
            Ok(())
        }
    }

    fn setup_file_db(data_dir: &Path) -> (PathBuf, PathBuf, Connection) {
        let cache_dir = data_dir.join("cache");
        fs::create_dir_all(&cache_dir).unwrap();
        let db_path = data_dir.join("orion.db");
        let conn = Connection::open(&db_path).unwrap();
        db::init_db(&conn).unwrap();
        (db_path, cache_dir, conn)
    }

    fn write_bytes(path: &Path, len: usize) {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(path, vec![b'X'; len]).unwrap();
    }

    #[test]
    fn test_scan_and_clean_preserves_referenced_media_and_removes_orphans() {
        let tmp = TestTempDir::new("scan_clean");
        let data_dir = tmp.path().join("OrionStudio");
        let (db_path, cache_dir, conn) = setup_file_db(&data_dir);
        let now = db::now_iso();

        // --- Referenced media files (MUST NEVER be scanned as unused or deleted) ---
        let lab_ref_abs = data_dir.join("media").join("lab_notes").join("ln_ref_abs.png");
        let lab_ref_rel = data_dir.join("media").join("lab_notes").join("ln_ref_rel.jpg");
        let lab_ref_log = data_dir.join("media").join("lab_notes").join("ln_in_log.png");
        let lab_ref_sop = data_dir.join("media").join("lab_notes").join("ln_in_sop.png");
        let exp_ref_img = data_dir.join("media").join("expenses").join("exp_active.jpg");
        let exp_ref_dn = data_dir.join("media").join("expenses").join("dn_active.pdf");
        let clip_ref_msg = data_dir.join("media").join("clips").join("clip_msg.png");
        let clip_ref_idea = data_dir.join("media").join("clips").join("clip_idea.png");
        let avatar_ref = cache_dir.join("avatars").join("scholar_active.jpg");

        for p in [
            &lab_ref_abs,
            &lab_ref_rel,
            &lab_ref_log,
            &lab_ref_sop,
            &exp_ref_img,
            &exp_ref_dn,
            &clip_ref_msg,
            &clip_ref_idea,
            &avatar_ref,
        ] {
            write_bytes(p, 512);
        }

        // Insert DB references in all formats (absolute, portable relative, markdown/text in log & SOP)
        let images_json = serde_json::json!([
            {
                "id": "i1",
                "path": lab_ref_abs.to_string_lossy(),
                "caption": "Abs",
                "createdAt": &now
            },
            {
                "id": "i2",
                "path": "media/lab_notes/ln_ref_rel.jpg",
                "caption": "Rel",
                "createdAt": &now
            }
        ])
        .to_string();
        conn.execute(
            "INSERT INTO lab_daily_notes (id, date, content, mentions_json, images_json, research_line, mood_tag, created_at, updated_at)
             VALUES ('note-1', '2026-12-04', 'Daily note', '[]', ?1, '', '', ?2, ?2)",
            params![images_json, &now],
        )
        .unwrap();

        conn.execute(
            "INSERT INTO lab_logs (id, title, date, observations, created_at, updated_at)
             VALUES ('log-1', 'Western Blot', '2026-12-04', '见结果图ln_in_log.png所示条带清晰', ?1, ?1)",
            params![&now],
        )
        .unwrap();

        conn.execute(
            "INSERT INTO lab_sops (id, category, title, steps_json, created_at, updated_at)
             VALUES ('sop-custom-1', 'wet', 'Custom SOP', '[{\"step\":\"Check reference ln_in_sop.png\"}]', ?1, ?1)",
            params![&now],
        )
        .unwrap();

        conn.execute(
            "INSERT INTO expenses (id, item_name, image_path, delivery_note_path, purchase_date, created_at, updated_at)
             VALUES ('exp-1', 'PBS Buffer', ?1, ?2, '2026-12-04', ?3, ?3)",
            params![
                exp_ref_img.to_string_lossy().as_ref(),
                "media/expenses/dn_active.pdf",
                &now
            ],
        )
        .unwrap();

        conn.execute(
            "INSERT INTO scholars (id, name, avatar_url, created_at, updated_at)
             VALUES ('sch-1', 'Dr. Active', ?1, ?2, ?2)",
            params![avatar_ref.to_string_lossy().as_ref(), &now],
        )
        .unwrap();

        conn.execute(
            "INSERT INTO zotero_sessions (id, zotero_item_key, paper_title, created_at, updated_at)
             VALUES ('zs-1', 'ITEM0001', 'Paper 1', ?1, ?1)",
            params![&now],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO zotero_messages (id, session_id, role, content, quoted_image_path, created_at)
             VALUES ('zm-1', 'zs-1', 'user', 'Explain figure', ?1, ?2)",
            params![clip_ref_msg.to_string_lossy().as_ref(), &now],
        )
        .unwrap();

        conn.execute(
            "INSERT INTO ideas (id, title, image_path, created_at, updated_at)
             VALUES ('idea-1', 'Clip Idea', ?1, ?2, ?2)",
            params!["media/clips/clip_idea.png", &now],
        )
        .unwrap();

        // --- Unreferenced orphan & cache files (SHOULD be scanned and cleaned) ---
        let orphan_lab = data_dir.join("media").join("lab_notes").join("ln_orphan.png");
        let orphan_exp = data_dir.join("media").join("expenses").join("exp_orphan.jpg");
        let orphan_clip = data_dir.join("media").join("clips").join("clip_orphan.png");
        let orphan_avatar = cache_dir.join("avatars").join("cand_preview_99.jpg");
        let update_installer = cache_dir.join("updates").join("OrionStudio_1.6.5_x64-setup.exe");
        let temp_pdf_html = cache_dir
            .join("pdf_exports")
            .join("profile_123")
            .join("temp_report.html");
        let temp_schema = cache_dir.join("patrol_rag_schema_run1.json");
        let zot_snap_db = cache_dir.join("zotero_snapshot.sqlite");
        let zot_snap_meta = cache_dir.join("zotero_snapshot.meta");
        let oa_pdf = cache_dir.join("oa_pdfs").join("paper_oa.pdf");
        let pre_sync_bak = data_dir
            .join("backups")
            .join("pre-sync-20261204-120000-abcdef.db");

        write_bytes(&orphan_lab, 1000);
        write_bytes(&orphan_exp, 2000);
        write_bytes(&orphan_clip, 1500);
        write_bytes(&orphan_avatar, 800);
        write_bytes(&update_installer, 10_000);
        write_bytes(&temp_pdf_html, 600);
        write_bytes(&temp_schema, 400);
        write_bytes(&zot_snap_db, 5000);
        write_bytes(&zot_snap_meta, 100);
        write_bytes(&oa_pdf, 4000);
        write_bytes(&pre_sync_bak, 3000);

        let expected_total_bytes: u64 = 1000 + 2000 + 1500 + 800 + 10_000 + 600 + 400 + 5000 + 100 + 4000 + 3000;

        // 1. Scan all unused caches
        let report = scan_unused_cache_core(&conn, &data_dir, &cache_dir, &db_path, false).unwrap();
        assert_eq!(report.total_files, 11);
        assert_eq!(report.total_bytes, expected_total_bytes);
        assert_eq!(report.categories.len(), 9);

        let cat_map: HashMap<&str, &CacheCategoryItem> = report
            .categories
            .iter()
            .map(|c| (c.id.as_str(), c))
            .collect();
        assert_eq!(cat_map[CAT_UPDATES].file_count, 1);
        assert!(cat_map[CAT_UPDATES].default_selected);
        assert_eq!(cat_map[CAT_TEMP_FILES].file_count, 2);
        assert_eq!(cat_map[CAT_TEMP_FILES].bytes, 1000);
        assert_eq!(cat_map[CAT_ZOTERO_SNAPSHOT].file_count, 2);
        assert_eq!(cat_map[CAT_ORPHAN_AVATARS].file_count, 1);
        assert_eq!(cat_map[CAT_ORPHAN_LAB_MEDIA].file_count, 1);
        assert_eq!(cat_map[CAT_ORPHAN_EXPENSE_MEDIA].file_count, 1);
        assert_eq!(cat_map[CAT_ORPHAN_CLIP_MEDIA].file_count, 1);
        assert!(!cat_map[CAT_OA_PDFS].default_selected);
        assert!(!cat_map[CAT_PRE_SYNC_BACKUPS].default_selected);

        // Verify camelCase JSON contract
        let serialized = serde_json::to_string(&report).unwrap();
        assert!(serialized.contains("\"totalBytes\""));
        assert!(serialized.contains("\"totalFiles\""));
        assert!(serialized.contains("\"scannedAt\""));
        assert!(serialized.contains("\"defaultSelected\""));
        assert!(serialized.contains("\"sampleFiles\""));
        assert!(serialized.contains("\"labelZh\""));
        assert!(serialized.contains("\"labelEn\""));

        // 2. Clean selected default categories only
        let selected = vec![
            CAT_UPDATES.to_string(),
            CAT_TEMP_FILES.to_string(),
            CAT_ORPHAN_AVATARS.to_string(),
            CAT_ORPHAN_LAB_MEDIA.to_string(),
            CAT_ORPHAN_EXPENSE_MEDIA.to_string(),
            CAT_ORPHAN_CLIP_MEDIA.to_string(),
        ];
        let clean_res = clean_unused_cache_core(
            &conn,
            &data_dir,
            &cache_dir,
            &db_path,
            Some(&selected),
            false,
        )
        .unwrap();
        assert_eq!(clean_res.deleted_files, 7);
        assert_eq!(clean_res.freed_bytes, 10_000 + 1000 + 800 + 1000 + 2000 + 1500);
        assert_eq!(clean_res.skipped_files, 0);
        assert!(clean_res.errors.is_empty());

        // Orphan files must be gone
        assert!(!orphan_lab.exists());
        assert!(!orphan_exp.exists());
        assert!(!orphan_clip.exists());
        assert!(!orphan_avatar.exists());
        assert!(!update_installer.exists());
        assert!(!temp_pdf_html.exists());
        assert!(!temp_schema.exists());

        // ALL referenced files MUST STILL EXIST!
        for p in [
            &lab_ref_abs,
            &lab_ref_rel,
            &lab_ref_log,
            &lab_ref_sop,
            &exp_ref_img,
            &exp_ref_dn,
            &clip_ref_msg,
            &clip_ref_idea,
            &avatar_ref,
        ] {
            assert!(p.is_file(), "Referenced media MUST be preserved: {}", p.display());
        }

        // Unselected categories must still exist
        assert!(zot_snap_db.is_file());
        assert!(oa_pdf.is_file());
        assert!(pre_sync_bak.is_file());
        assert!(db_path.is_file());

        // 3. Clean all remaining via empty slice `&[]` (same semantics as `None`)
        let clean_rest = clean_unused_cache_core(
            &conn,
            &data_dir,
            &cache_dir,
            &db_path,
            Some(&[]),
            false,
        )
        .unwrap();
        assert_eq!(clean_rest.deleted_files, 4);
        assert_eq!(clean_rest.freed_bytes, 5000 + 100 + 4000 + 3000);
        assert!(clean_rest.errors.is_empty());

        // 4. Subsequent scan reports zero unused files, while referenced media & DB remain intact
        let after_report =
            scan_unused_cache_core(&conn, &data_dir, &cache_dir, &db_path, false).unwrap();
        assert_eq!(after_report.total_files, 0);
        assert_eq!(after_report.total_bytes, 0);
        assert!(after_report.categories.is_empty());
        assert!(lab_ref_abs.is_file());
        assert!(exp_ref_dn.is_file());
        assert!(avatar_ref.is_file());
        assert!(db_path.is_file());
    }

    #[test]
    fn test_clean_skips_updates_when_download_active() {
        let tmp = TestTempDir::new("active_update");
        let data_dir = tmp.path().join("OrionStudio");
        let (db_path, cache_dir, conn) = setup_file_db(&data_dir);

        let part_file = cache_dir.join("updates").join("OrionStudio_1.6.6.exe.part");
        let temp_file = cache_dir.join("patrol_rag_schema_stale.json");
        write_bytes(&part_file, 4096);
        write_bytes(&temp_file, 256);

        let scan = scan_unused_cache_core(&conn, &data_dir, &cache_dir, &db_path, true).unwrap();
        let upd_cat = scan.categories.iter().find(|c| c.id == CAT_UPDATES).unwrap();
        assert!(
            !upd_cat.default_selected,
            "updates should not be default-selected while a download is active"
        );

        let selected = vec![CAT_UPDATES.to_string(), CAT_TEMP_FILES.to_string()];
        let res = clean_unused_cache_core(
            &conn,
            &data_dir,
            &cache_dir,
            &db_path,
            Some(&selected),
            true,
        )
        .unwrap();

        assert_eq!(res.deleted_files, 1);
        assert_eq!(res.freed_bytes, 256);
        assert_eq!(res.skipped_files, 1);
        assert_eq!(res.errors.len(), 1);
        assert!(part_file.is_file(), "in-progress update file MUST NOT be deleted");
        assert!(!temp_file.exists());
    }

    #[test]
    fn test_path_containment_rejects_traversal_escape_and_protected_db() {
        let tmp = TestTempDir::new("path_guard");
        let data_dir = tmp.path().join("OrionStudio");
        let sibling_evil = tmp.path().join("OrionStudio_evil");
        let (db_path, cache_dir, conn) = setup_file_db(&data_dir);

        let valid_file = cache_dir.join("updates").join("pkg.exe");
        let outside_file = tmp.path().join("outside_secret.txt");
        let sibling_file = sibling_evil.join("sibling_secret.txt");
        write_bytes(&valid_file, 64);
        write_bytes(&outside_file, 64);
        write_bytes(&sibling_file, 64);

        let roots: [&Path; 2] = [&data_dir, &cache_dir];

        // Valid child inside cache_dir succeeds
        assert!(validate_path_inside_roots(&valid_file, &roots).is_ok());

        // Path traversal `..` is rejected
        let traversal = cache_dir.join("..").join("..").join("outside_secret.txt");
        assert!(validate_path_inside_roots(&traversal, &roots).is_err());

        // External file & sibling prefix attack are rejected
        assert!(validate_path_inside_roots(&outside_file, &roots).is_err());
        assert!(validate_path_inside_roots(&sibling_file, &roots).is_err());

        // Root directories themselves cannot be deleted
        assert!(validate_path_inside_roots(&data_dir, &roots).is_err());
        assert!(validate_path_inside_roots(&cache_dir, &roots).is_err());
        assert!(validate_path_inside_roots(Path::new(""), &roots).is_err());

        // Active SQLite files are protected, while backups & snapshots are not
        assert!(is_protected_sqlite_file(&db_path, &db_path));
        assert!(is_protected_sqlite_file(&db_path, &data_dir.join("orion.db-wal")));
        assert!(is_protected_sqlite_file(&db_path, &data_dir.join("orion.db-shm")));
        assert!(is_protected_sqlite_file(&db_path, &data_dir.join("orion.db-journal")));
        assert!(!is_protected_sqlite_file(
            &db_path,
            &data_dir.join("backups").join("pre-sync-1.db")
        ));
        assert!(!is_protected_sqlite_file(
            &db_path,
            &cache_dir.join("zotero_snapshot.sqlite")
        ));

        // Unknown category reports an error without deleting unrelated files
        let bad = vec!["unknown_bucket".to_string()];
        let res = clean_unused_cache_core(&conn, &data_dir, &cache_dir, &db_path, Some(&bad), false)
            .unwrap();
        assert_eq!(res.deleted_files, 0);
        assert_eq!(res.errors.len(), 1);
        assert!(valid_file.is_file());
    }

    #[test]
    fn test_reset_all_local_data_wipes_db_and_files_without_touching_external_sync_or_zotero() {
        let tmp = TestTempDir::new("full_reset");
        let data_dir = tmp.path().join("OrionStudio");
        let external_sync_dir = tmp.path().join("ExternalOneDriveSync");
        let external_zotero_dir = tmp.path().join("ExternalZotero");

        let (db_path, cache_dir, mut conn) = setup_file_db(&data_dir);
        let now = db::now_iso();

        // Populate external sync folder & external Zotero folder (MUST NEVER BE TOUCHED!)
        let sync_manifest = external_sync_dir.join("manifest.json");
        let sync_data = external_sync_dir.join("orion-sync-data.json");
        let sync_media = external_sync_dir.join("media").join("lab_notes").join("keep.png");
        fs::create_dir_all(sync_media.parent().unwrap()).unwrap();
        fs::write(&sync_manifest, b"{\"schemaVersion\":1,\"protected\":true}").unwrap();
        fs::write(&sync_data, b"{\"tables\":{\"ideas\":[{\"id\":\"remote-1\"}]}}").unwrap();
        fs::write(&sync_media, b"REMOTE_PNG_BYTES").unwrap();

        let zotero_live_db = external_zotero_dir.join("zotero.sqlite");
        let zotero_pdf = external_zotero_dir
            .join("storage")
            .join("ABCD1234")
            .join("my_paper.pdf");
        fs::create_dir_all(zotero_pdf.parent().unwrap()).unwrap();
        fs::write(&zotero_live_db, b"LIVE_ZOTERO_SQLITE_BYTES").unwrap();
        fs::write(&zotero_pdf, b"%PDF-1.7-EXTERNAL-ZOTERO").unwrap();

        // Configure active folder sync, WebDAV sync, Zotero dir, secrets, and user data in Orion DB
        db::set_setting(
            &conn,
            folder_sync::SETTING_SYNC_FOLDER_PATH,
            &external_sync_dir.to_string_lossy(),
        )
        .unwrap();
        db::set_setting(&conn, folder_sync::SETTING_SYNC_AUTO_SYNC, "true").unwrap();
        db::set_setting(&conn, webdav_sync::SETTING_SYNC_PROVIDER, "webdav").unwrap();
        db::set_setting(&conn, webdav_sync::SETTING_WEBDAV_URL, "dav.example.com/dav").unwrap();
        db::set_setting(&conn, webdav_sync::SETTING_WEBDAV_USERNAME, "researcher").unwrap();
        db::set_setting(
            &conn,
            webdav_sync::SETTING_WEBDAV_PASSWORD,
            &webdav_sync::obfuscate_local_secret("super-secret-pw"),
        )
        .unwrap();
        db::set_setting(&conn, webdav_sync::SETTING_WEBDAV_AUTO_SYNC, "true").unwrap();
        db::set_setting(&conn, "zotero_dir", &external_zotero_dir.to_string_lossy()).unwrap();
        db::set_setting(&conn, "onboarding_completed", "true").unwrap();
        db::set_setting(&conn, "user_name", "Dr. Tester").unwrap();
        db::set_setting(&conn, "custom_api_key", "sk-secret-key").unwrap();
        db::set_setting(&conn, "auto_start", "true").unwrap();

        conn.execute(
            "INSERT INTO scholars (id, name, created_at, updated_at) VALUES ('s1', 'Prof. A', ?1, ?1)",
            params![&now],
        )
        .unwrap();
        let secret_marker = "ORION_SECRET_PAYLOAD_MARKER_9F8E7D6C";
        let big_payload = secret_marker.repeat(2048);
        conn.execute(
            "INSERT INTO ideas (id, title, content, created_at, updated_at) VALUES ('i1', 'Secret Idea', ?1, ?2, ?2)",
            params![&big_payload, &now],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO expenses (id, item_name, purchase_date, created_at, updated_at) VALUES ('e1', 'Antibody', '2026-12-04', ?1, ?1)",
            params![&now],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO sync_tombstones (table_name, record_id, deleted_at) VALUES ('ideas', 'old-1', ?1)",
            params![&now],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO omicwork_projects (id, name, workspace_path, created_at, updated_at) VALUES ('ow-p1', 'TestProj', 'D:\\TestProj', ?1, ?1)",
            params![&now],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO omicwork_sessions (id, project_id, title, workspace_path, created_at, updated_at) VALUES ('ow-s1', 'ow-p1', 'TestSession', 'D:\\TestProj', ?1, ?1)",
            params![&now],
        )
        .unwrap();

        // Populate local files across data_dir & cache_dir
        let local_files = [
            data_dir.join("media").join("lab_notes").join("ln_1.png"),
            data_dir.join("media").join("expenses").join("exp_1.jpg"),
            data_dir.join("media").join("clips").join("clip_1.png"),
            data_dir.join("backups").join("pre-sync-20261204-010101-123456.db"),
            cache_dir.join("updates").join("OrionStudio_setup.exe"),
            cache_dir.join("avatars").join("scholar_1.jpg"),
            cache_dir.join("oa_pdfs").join("cached.pdf"),
            cache_dir.join("pdf_exports").join("tmp.html"),
            cache_dir.join("zotero_snapshot.sqlite"),
        ];
        for f in &local_files {
            write_bytes(f, 2048);
        }

        let mock_autostart = MockAutoStart::new(true);

        // Execute full local data reset
        let res = reset_all_local_data_core(
            &mut conn,
            &db_path,
            &data_dir,
            &cache_dir,
            &mock_autostart,
        )
        .unwrap();

        assert!(res.reinitialized);
        assert_eq!(res.cleared_tables.len(), 18);
        assert_eq!(res.deleted_files, local_files.len());
        assert!(res.freed_bytes >= (local_files.len() as u64) * 2048);
        assert!(res.warnings.is_empty(), "Unexpected warnings: {:?}", res.warnings);

        // 1. All local non-DB files MUST be removed, while DB and empty cache_dir exist
        for f in &local_files {
            assert!(!f.exists(), "Local file should be deleted: {}", f.display());
        }
        assert!(db_path.is_file());
        assert!(cache_dir.is_dir());
        assert_eq!(fs::read_dir(&cache_dir).unwrap().count(), 0);

        // 2. All user tables MUST be empty; built-in SOPs & default settings cleanly re-seeded
        for table in [
            "scholars",
            "research_topics",
            "scholar_papers",
            "patrol_runs",
            "ideas",
            "timeline_events",
            "zotero_sessions",
            "zotero_messages",
            "zotero_pending_writes",
            "lab_logs",
            "lab_daily_notes",
            "journal_metrics_cache",
            "expenses",
            "sync_tombstones",
            "omicwork_projects",
            "omicwork_sessions",
        ] {
            let count: i64 = conn
                .query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| r.get(0))
                .unwrap();
            assert_eq!(count, 0, "Table '{table}' must be empty after reset");
        }

        let sop_count: i64 = conn
            .query_row("SELECT COUNT(*) FROM lab_sops", [], |r| r.get(0))
            .unwrap();
        assert_eq!(sop_count, 12, "Built-in SOP library (8 wet + 4 dry) should be re-seeded");

        let fresh = db::load_app_settings(&conn).unwrap();
        assert!(!fresh.onboarding_completed);
        assert_eq!(fresh.user_name, "");
        assert!(!fresh.custom_api_key_set);
        assert!(!fresh.auto_start);
        assert!(!mock_autostart.is_enabled().unwrap());

        // 3. CRITICAL: Sync configs MUST be completely cleared/disabled so auto_sync cannot push!
        for sync_key in [
            folder_sync::SETTING_SYNC_FOLDER_PATH,
            folder_sync::SETTING_SYNC_AUTO_SYNC,
            webdav_sync::SETTING_SYNC_PROVIDER,
            webdav_sync::SETTING_WEBDAV_URL,
            webdav_sync::SETTING_WEBDAV_USERNAME,
            webdav_sync::SETTING_WEBDAV_PASSWORD,
            webdav_sync::SETTING_WEBDAV_AUTO_SYNC,
        ] {
            assert_eq!(
                db::get_setting(&conn, sync_key).unwrap(),
                None,
                "Sync setting '{sync_key}' MUST be absent after reset"
            );
        }

        // 4. CRITICAL: WAL must be truncated to 0 bytes & VACUUM must scrub deleted secret text
        //    from orion.db immediately after reset (checked BEFORE any post-reset write).
        let wal_path = data_dir.join("orion.db-wal");
        if wal_path.exists() {
            assert_eq!(
                fs::metadata(&wal_path).unwrap().len(),
                0,
                "orion.db-wal must be truncated to 0 bytes immediately after reset"
            );
        }
        let raw_db_bytes = fs::read(&db_path).unwrap();
        assert!(
            !raw_db_bytes
                .windows(secret_marker.len())
                .any(|w| w == secret_marker.as_bytes()),
            "VACUUM must physically scrub deleted user content from orion.db"
        );

        // 5. Connection MUST remain completely healthy and writable after reset (no lock/WAL errors)
        conn.execute(
            "INSERT INTO ideas (id, title, created_at, updated_at) VALUES ('post-reset-1', 'Fresh Idea', ?1, ?1)",
            params![&now],
        )
        .unwrap();
        let inserted_title: String = conn
            .query_row(
                "SELECT title FROM ideas WHERE id = 'post-reset-1'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(inserted_title, "Fresh Idea");

        // 6. CRITICAL: External sync folder and external Zotero directory MUST BE 100% UNTOUCHED!
        assert_eq!(
            fs::read(&sync_manifest).unwrap(),
            b"{\"schemaVersion\":1,\"protected\":true}"
        );
        assert_eq!(
            fs::read(&sync_data).unwrap(),
            b"{\"tables\":{\"ideas\":[{\"id\":\"remote-1\"}]}}"
        );
        assert_eq!(fs::read(&sync_media).unwrap(), b"REMOTE_PNG_BYTES");
        assert_eq!(fs::read(&zotero_live_db).unwrap(), b"LIVE_ZOTERO_SQLITE_BYTES");
        assert_eq!(fs::read(&zotero_pdf).unwrap(), b"%PDF-1.7-EXTERNAL-ZOTERO");
    }

    #[test]
    fn test_referenced_media_handles_bare_filenames_and_legacy_cache_clips() {
        let tmp = TestTempDir::new("bare_and_legacy");
        let data_dir = tmp.path().join("OrionStudio");
        let (db_path, cache_dir, conn) = setup_file_db(&data_dir);
        let now = db::now_iso();

        let lab_bare = data_dir.join("media").join("lab_notes").join("ln_bare_only.png");
        let legacy_clip_ref = cache_dir.join("clips").join("clip_legacy_ref.png");
        let legacy_clip_orphan = cache_dir.join("clips").join("clip_legacy_orphan.png");
        write_bytes(&lab_bare, 300);
        write_bytes(&legacy_clip_ref, 400);
        write_bytes(&legacy_clip_orphan, 500);

        conn.execute(
            "INSERT INTO lab_daily_notes (id, date, content, mentions_json, images_json, research_line, mood_tag, created_at, updated_at)
             VALUES ('n-bare', '2026-12-04', '', '[]', '[\"ln_bare_only.png\"]', '', '', ?1, ?1)",
            params![&now],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO ideas (id, title, image_path, created_at, updated_at)
             VALUES ('i-legacy', 'Legacy Clip', ?1, ?2, ?2)",
            params![legacy_clip_ref.to_string_lossy().as_ref(), &now],
        )
        .unwrap();

        let scan = scan_unused_cache_core(&conn, &data_dir, &cache_dir, &db_path, false).unwrap();
        assert_eq!(scan.total_files, 1);
        assert_eq!(scan.total_bytes, 500);
        assert_eq!(scan.categories.len(), 1);
        assert_eq!(scan.categories[0].id, CAT_ORPHAN_CLIP_MEDIA);

        let cleaned =
            clean_unused_cache_core(&conn, &data_dir, &cache_dir, &db_path, None, false).unwrap();
        assert_eq!(cleaned.deleted_files, 1);
        assert_eq!(cleaned.freed_bytes, 500);
        assert!(lab_bare.is_file());
        assert!(legacy_clip_ref.is_file());
        assert!(!legacy_clip_orphan.exists());
    }

    #[tokio::test]
    async fn test_cancel_helpers_signal_update_and_codex_tasks() {
        let cancel_slot: Mutex<Option<Arc<AtomicBool>>> = Mutex::new(None);
        assert!(!is_update_download_active(&cancel_slot));
        assert!(!trigger_update_cancel(&cancel_slot));

        let flag = Arc::new(AtomicBool::new(false));
        *cancel_slot.lock().unwrap() = Some(flag.clone());
        assert!(is_update_download_active(&cancel_slot));
        assert!(trigger_update_cancel(&cancel_slot));
        assert!(flag.load(Ordering::SeqCst));

        let runs: AsyncMutex<HashMap<String, oneshot::Sender<()>>> = AsyncMutex::new(HashMap::new());
        let login: AsyncMutex<Option<(String, oneshot::Sender<()>)>> = AsyncMutex::new(None);

        let (tx1, rx1) = oneshot::channel();
        let (tx2, rx2) = oneshot::channel();
        runs.lock().await.insert("run-1".to_string(), tx1);
        *login.lock().await = Some(("login-1".to_string(), tx2));

        let count = cancel_active_codex_tasks(&runs, &login).await;
        assert_eq!(count, 2);
        assert!(rx1.await.is_ok());
        assert!(rx2.await.is_ok());
        assert!(runs.lock().await.is_empty());
        assert!(login.lock().await.is_none());
    }

    #[test]
    fn test_reset_disables_auto_sync_controller_runtime_state() {
        let tmp = TestTempDir::new("auto_sync_disable");
        let data_dir = tmp.path().join("OrionStudio");
        let sync_dir = tmp.path().join("ExternalSync");
        fs::create_dir_all(&sync_dir).unwrap();
        let (db_path, cache_dir, conn) = setup_file_db(&data_dir);

        db::set_setting(
            &conn,
            folder_sync::SETTING_SYNC_FOLDER_PATH,
            &sync_dir.to_string_lossy(),
        )
        .unwrap();
        db::set_setting(&conn, folder_sync::SETTING_SYNC_AUTO_SYNC, "true").unwrap();

        let state = AppState {
            db: Mutex::new(conn),
            db_path: db_path.clone(),
            cache_dir: cache_dir.clone(),
            active_codex_runs: Arc::new(AsyncMutex::new(HashMap::new())),
            active_codex_login: Arc::new(AsyncMutex::new(None)),
            allow_exit: AtomicBool::new(false),
            exiting: AtomicBool::new(false),
            auto_sync: Arc::new(crate::auto_sync::AutoSyncController::new()),
            active_update_cancel: Arc::new(Mutex::new(None)),
            zotero_lock: Arc::new(AsyncMutex::new(())),
            zotero_backed_up: AtomicBool::new(true),
            zotero_last_snapshot_at: Mutex::new(Some("2026-12-04T00:00:00Z".to_string())),
        };

        // Before reset: auto_sync reports enabled = true
        let before = state.auto_sync.get_runtime_state(&state).unwrap();
        assert!(before.enabled);

        let mock_autostart = MockAutoStart::new(true);
        {
            let mut guard = state.lock_db().unwrap();
            let res = reset_all_local_data_core(
                &mut guard,
                &db_path,
                &data_dir,
                &cache_dir,
                &mock_autostart,
            )
            .unwrap();
            assert!(res.reinitialized);
        }
        state.auto_sync.record_sync_completed_from_state(&state, None);
        state.auto_sync.notify_config_changed();

        // After reset: auto_sync MUST be disabled with zero pending changes
        let after = state.auto_sync.get_runtime_state(&state).unwrap();
        assert!(!after.enabled);
        assert_eq!(after.status, "disabled");
        assert!(!after.pending_changes);
        assert!(after.next_push_at.is_none());
        assert!(after.next_poll_at.is_none());
    }

    #[test]
    fn test_storage_usage_categorizes_all_orion_parts_with_zero_double_counting() {
        let tmp = TestTempDir::new("usage_full");
        let data_dir = tmp.path().join("OrionStudio");
        let (db_path, cache_dir, conn) = setup_file_db(&data_dir);
        let now = db::now_iso();

        // Active referenced files
        let lab_active = data_dir.join("media").join("lab_notes").join("ln_active.png");
        let exp_active = data_dir.join("media").join("expenses").join("exp_active.pdf");
        let clip_active = data_dir.join("media").join("clips").join("clip_active.png");
        let avatar_active = cache_dir.join("avatars").join("av_active.jpg");
        write_bytes(&lab_active, 1200);
        write_bytes(&exp_active, 2300);
        write_bytes(&clip_active, 1400);
        write_bytes(&avatar_active, 900);

        let images_json = serde_json::json!([
            { "id": "1", "path": "media/lab_notes/ln_active.png", "caption": "", "createdAt": &now }
        ])
        .to_string();
        conn.execute(
            "INSERT INTO lab_daily_notes (id, date, content, mentions_json, images_json, research_line, mood_tag, created_at, updated_at)
             VALUES ('dn-u1', '2026-12-06', 'gel', '[]', ?1, '', '', ?2, ?2)",
            params![images_json, &now],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO expenses (id, item_name, delivery_note_path, purchase_date, created_at, updated_at)
             VALUES ('exp-u1', 'Kit', 'media/expenses/exp_active.pdf', '2026-12-06', ?1, ?1)",
            params![&now],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO scholars (id, name, avatar_url, created_at, updated_at)
             VALUES ('sch-u1', 'Prof. Test', ?1, ?2, ?2)",
            params![avatar_active.to_string_lossy().as_ref(), &now],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO ideas (id, title, image_path, created_at, updated_at)
             VALUES ('idea-u1', 'Clip', 'media/clips/clip_active.png', ?1, ?1)",
            params![&now],
        )
        .unwrap();

        // Nested & orphan files across every category + `other`
        let lab_orphan_nested = data_dir
            .join("media")
            .join("lab_notes")
            .join("2026")
            .join("12")
            .join("ln_orphan.png");
        let exp_orphan_nested = data_dir
            .join("media")
            .join("expenses")
            .join("sub")
            .join("exp_orphan.jpg");
        let clip_legacy_orphan = cache_dir.join("clips").join("nested").join("clip_old.png");
        let avatar_orphan = cache_dir.join("avatars").join("cand_99.jpg");
        let oa_pdf_nested = cache_dir.join("oa_pdfs").join("doi_10").join("paper.pdf");
        let zot_snap_db = cache_dir.join("zotero_snapshot.sqlite");
        let zot_snap_meta = cache_dir.join("zotero_snapshot.meta");
        let pre_sync_bak = data_dir
            .join("backups")
            .join("pre-sync-20261206-080000-123456.db");
        let custom_bak_nested = data_dir.join("backups").join("archive").join("manual.db");
        let update_exe = cache_dir
            .join("updates")
            .join("v1.6.7")
            .join("OrionStudio_setup.exe");
        let pdf_export_tmp = cache_dir
            .join("pdf_exports")
            .join("profile_a")
            .join("Default")
            .join("report.html");
        let stray_schema = cache_dir.join("patrol_rag_schema_99.json");
        let other_root = data_dir.join("custom_notes.txt");
        let other_cache = cache_dir.join("misc_folder").join("blob.bin");
        let other_media = data_dir.join("media").join("unknown_kind").join("x.dat");

        write_bytes(&lab_orphan_nested, 800);
        write_bytes(&exp_orphan_nested, 700);
        write_bytes(&clip_legacy_orphan, 600);
        write_bytes(&avatar_orphan, 500);
        write_bytes(&oa_pdf_nested, 4000);
        write_bytes(&zot_snap_db, 3000);
        write_bytes(&zot_snap_meta, 200);
        write_bytes(&pre_sync_bak, 2500);
        write_bytes(&custom_bak_nested, 1500);
        write_bytes(&update_exe, 6000);
        write_bytes(&pdf_export_tmp, 450);
        write_bytes(&stray_schema, 350);
        write_bytes(&other_root, 1100);
        write_bytes(&other_cache, 950);
        write_bytes(&other_media, 450);

        let expected_db_bytes = sqlite_bundle_total_bytes(&db_path);
        assert!(expected_db_bytes > 0);

        let usage = scan_storage_usage_core(Some(&conn), &data_dir, &cache_dir, &db_path).unwrap();
        let cache_scan =
            scan_unused_cache_core(&conn, &data_dir, &cache_dir, &db_path, false).unwrap();

        // Invariant 1: Exact sum of categories == total (zero double-counting!)
        let sum_bytes: u64 = usage.categories.iter().map(|c| c.bytes).sum();
        let sum_files: usize = usage.categories.iter().map(|c| c.file_count).sum();
        let sum_reclaimable: u64 = usage.categories.iter().map(|c| c.reclaimable_bytes).sum();
        assert_eq!(sum_bytes, usage.total_bytes);
        assert_eq!(sum_files, usage.total_files);
        assert_eq!(sum_reclaimable, usage.reclaimable_bytes);

        // Invariant 2: Reclaimable bytes match unused cache scanner byte-for-byte
        assert_eq!(usage.reclaimable_bytes, cache_scan.total_bytes);

        // Invariant 3: Exact categorization of every bucket
        let by_key: HashMap<&str, &StorageUsageCategory> = usage
            .categories
            .iter()
            .map(|c| (c.key.as_str(), c))
            .collect();
        assert_eq!(by_key.len(), 10);

        assert_eq!(by_key[USAGE_CAT_DATABASE].bytes, expected_db_bytes);
        assert_eq!(by_key[USAGE_CAT_DATABASE].reclaimable_bytes, 0);

        assert_eq!(by_key[USAGE_CAT_LAB_MEDIA].bytes, 1200 + 800);
        assert_eq!(by_key[USAGE_CAT_LAB_MEDIA].file_count, 2);
        assert_eq!(by_key[USAGE_CAT_LAB_MEDIA].reclaimable_bytes, 800);

        assert_eq!(by_key[USAGE_CAT_EXPENSE_MEDIA].bytes, 2300 + 700);
        assert_eq!(by_key[USAGE_CAT_EXPENSE_MEDIA].file_count, 2);
        assert_eq!(by_key[USAGE_CAT_EXPENSE_MEDIA].reclaimable_bytes, 700);

        assert_eq!(by_key[USAGE_CAT_CLIP_MEDIA].bytes, 1400 + 600);
        assert_eq!(by_key[USAGE_CAT_CLIP_MEDIA].file_count, 2);
        assert_eq!(by_key[USAGE_CAT_CLIP_MEDIA].reclaimable_bytes, 600);

        assert_eq!(by_key[USAGE_CAT_AVATARS].bytes, 900 + 500);
        assert_eq!(by_key[USAGE_CAT_AVATARS].file_count, 2);
        assert_eq!(by_key[USAGE_CAT_AVATARS].reclaimable_bytes, 500);

        assert_eq!(by_key[USAGE_CAT_OA_PDFS].bytes, 4000);
        assert_eq!(by_key[USAGE_CAT_OA_PDFS].file_count, 1);
        assert_eq!(by_key[USAGE_CAT_OA_PDFS].reclaimable_bytes, 4000);

        assert_eq!(by_key[USAGE_CAT_ZOTERO_SNAPSHOT].bytes, 3200);
        assert_eq!(by_key[USAGE_CAT_ZOTERO_SNAPSHOT].file_count, 2);
        assert_eq!(by_key[USAGE_CAT_ZOTERO_SNAPSHOT].reclaimable_bytes, 3200);

        assert_eq!(by_key[USAGE_CAT_BACKUPS].bytes, 2500 + 1500);
        assert_eq!(by_key[USAGE_CAT_BACKUPS].file_count, 2);
        assert_eq!(by_key[USAGE_CAT_BACKUPS].reclaimable_bytes, 2500);

        assert_eq!(by_key[USAGE_CAT_UPDATES_TEMP].bytes, 6000 + 450 + 350);
        assert_eq!(by_key[USAGE_CAT_UPDATES_TEMP].file_count, 3);
        assert_eq!(by_key[USAGE_CAT_UPDATES_TEMP].reclaimable_bytes, 6800);

        assert_eq!(by_key[USAGE_CAT_OTHER].bytes, 1100 + 950 + 450);
        assert_eq!(by_key[USAGE_CAT_OTHER].file_count, 3);
        assert_eq!(by_key[USAGE_CAT_OTHER].reclaimable_bytes, 0);

        // Invariant 4: Categories sorted descending by bytes
        for pair in usage.categories.windows(2) {
            assert!(pair[0].bytes >= pair[1].bytes);
        }

        // Invariant 5: Percentages sum close to 100.0 (within rounding error)
        let pct_sum: f64 = usage.categories.iter().map(|c| c.percentage).sum();
        assert!(
            (pct_sum - 100.0).abs() <= 0.1,
            "Expected percentage sum near 100.0, got {pct_sum}"
        );

        // Invariant 6: Verify camelCase JSON contract
        let json = serde_json::to_string(&usage).unwrap();
        for field in [
            "\"totalBytes\"",
            "\"totalFiles\"",
            "\"reclaimableBytes\"",
            "\"scannedAt\"",
            "\"dataDir\"",
            "\"cacheDir\"",
            "\"fileCount\"",
            "\"percentage\"",
            "\"labelZh\"",
            "\"labelEn\"",
        ] {
            assert!(json.contains(field), "Missing expected JSON field {field}");
        }
    }

    #[test]
    fn test_storage_usage_handles_empty_dirs_and_zero_byte_files() {
        let tmp = TestTempDir::new("usage_empty");
        let missing_data = tmp.path().join("does_not_exist");
        let missing_cache = missing_data.join("cache");
        let missing_db = missing_data.join("orion.db");

        // 1. Nonexistent roots return clean 0 totals and 0.0% across all known categories
        let empty_report =
            scan_storage_usage_core(None, &missing_data, &missing_cache, &missing_db).unwrap();
        assert_eq!(empty_report.total_bytes, 0);
        assert_eq!(empty_report.total_files, 0);
        assert_eq!(empty_report.reclaimable_bytes, 0);
        assert_eq!(empty_report.categories.len(), 9); // `other` omitted when empty
        for cat in &empty_report.categories {
            assert_eq!(cat.bytes, 0);
            assert_eq!(cat.file_count, 0);
            assert_eq!(cat.percentage, 0.0);
        }

        // 2. Existing empty subdirs + a 0-byte file produces no NaN and exact file count
        let data_dir = tmp.path().join("empty_shell");
        let cache_dir = data_dir.join("cache");
        fs::create_dir_all(data_dir.join("media").join("lab_notes")).unwrap();
        fs::create_dir_all(cache_dir.join("updates")).unwrap();
        write_bytes(&data_dir.join("media").join("lab_notes").join("zero.png"), 0);

        let zero_report = scan_storage_usage_core(
            None,
            &data_dir,
            &cache_dir,
            &data_dir.join("orion.db"),
        )
        .unwrap();
        assert_eq!(zero_report.total_bytes, 0);
        assert_eq!(zero_report.total_files, 1);
        let lab_cat = zero_report
            .categories
            .iter()
            .find(|c| c.key == USAGE_CAT_LAB_MEDIA)
            .unwrap();
        assert_eq!(lab_cat.file_count, 1);
        assert_eq!(lab_cat.bytes, 0);
        assert_eq!(lab_cat.percentage, 0.0);
        assert!(!lab_cat.percentage.is_nan());
    }

    #[test]
    fn test_storage_usage_separate_cache_dir_and_exact_percentages() {
        let tmp = TestTempDir::new("usage_separate_cache");
        let data_dir = tmp.path().join("data_root");
        let cache_dir = tmp.path().join("separate_cache_root");
        let db_path = data_dir.join("orion.db");

        // Exact 10,000 bytes distributed across both roots
        write_bytes(&db_path, 4500);
        write_bytes(&data_dir.join("orion.db-wal"), 500); // total DB = 5000 (50.0%)
        write_bytes(&data_dir.join("media").join("lab_notes").join("a.png"), 2500); // 25.0%
        write_bytes(&cache_dir.join("oa_pdfs").join("p.pdf"), 1500); // 15.0%
        write_bytes(&cache_dir.join("updates").join("u.exe"), 1000); // 10.0%

        let report = scan_storage_usage_core(None, &data_dir, &cache_dir, &db_path).unwrap();
        assert_eq!(report.total_bytes, 10_000);
        assert_eq!(report.total_files, 5);
        assert_eq!(report.reclaimable_bytes, 2500); // oa_pdfs + updates

        let by_key: HashMap<&str, &StorageUsageCategory> = report
            .categories
            .iter()
            .map(|c| (c.key.as_str(), c))
            .collect();
        assert_eq!(by_key[USAGE_CAT_DATABASE].bytes, 5000);
        assert_eq!(by_key[USAGE_CAT_DATABASE].file_count, 2);
        assert_eq!(by_key[USAGE_CAT_DATABASE].percentage, 50.0);

        assert_eq!(by_key[USAGE_CAT_LAB_MEDIA].bytes, 2500);
        assert_eq!(by_key[USAGE_CAT_LAB_MEDIA].percentage, 25.0);

        assert_eq!(by_key[USAGE_CAT_OA_PDFS].bytes, 1500);
        assert_eq!(by_key[USAGE_CAT_OA_PDFS].percentage, 15.0);

        assert_eq!(by_key[USAGE_CAT_UPDATES_TEMP].bytes, 1000);
        assert_eq!(by_key[USAGE_CAT_UPDATES_TEMP].percentage, 10.0);

        assert_eq!(by_key[USAGE_CAT_EXPENSE_MEDIA].bytes, 0);
        assert_eq!(by_key[USAGE_CAT_EXPENSE_MEDIA].percentage, 0.0);

        let sum_bytes: u64 = report.categories.iter().map(|c| c.bytes).sum();
        let sum_pct: f64 = report.categories.iter().map(|c| c.percentage).sum();
        assert_eq!(sum_bytes, 10_000);
        assert_eq!(sum_pct, 100.0);
    }

    #[test]
    fn test_storage_usage_same_data_and_cache_dir_no_double_counting() {
        let tmp = TestTempDir::new("usage_same_root");
        let root = tmp.path().join("unified_root");
        let db_path = root.join("orion.db");

        write_bytes(&db_path, 1000);
        write_bytes(&root.join("media").join("lab_notes").join("img.png"), 2000);
        write_bytes(&root.join("avatars").join("av.jpg"), 3000);
        write_bytes(&root.join("misc.txt"), 4000);

        let report = scan_storage_usage_core(None, &root, &root, &db_path).unwrap();
        assert_eq!(report.total_bytes, 10_000);
        assert_eq!(report.total_files, 4);

        let by_key: HashMap<&str, &StorageUsageCategory> = report
            .categories
            .iter()
            .map(|c| (c.key.as_str(), c))
            .collect();
        assert_eq!(by_key[USAGE_CAT_DATABASE].bytes, 1000);
        assert_eq!(by_key[USAGE_CAT_LAB_MEDIA].bytes, 2000);
        assert_eq!(by_key[USAGE_CAT_AVATARS].bytes, 3000);
        assert_eq!(by_key[USAGE_CAT_OTHER].bytes, 4000);
        assert_eq!(
            report.categories.iter().map(|c| c.bytes).sum::<u64>(),
            10_000
        );
    }
}
