use std::collections::HashSet;
use std::fs;
use std::path::{Component, Path, PathBuf};

use anyhow::{anyhow, Context, Result};
use base64::Engine as _;
use rusqlite::Connection;
use uuid::Uuid;

use crate::core_models::LabNoteImage;
use crate::db;
use crate::scholar_avatar::detect_image_extension;

pub const MIN_LAB_IMAGE_BYTES: usize = 32;
pub const MAX_LAB_IMAGE_BYTES: usize = 15 * 1024 * 1024;

/// Resolves `<data_dir>/media/lab_notes` next to `orion.db`.
pub fn resolve_lab_notes_media_dir(db_path: &Path) -> PathBuf {
    db_path
        .parent()
        .unwrap_or_else(|| Path::new("."))
        .join("media")
        .join("lab_notes")
}

/// Resolves a stored image path (absolute local path OR portable POSIX relative path like
/// `media/lab_notes/ln_xxx.png`) to a concrete local filesystem path.
pub fn resolve_lab_image_path(db_path: &Path, raw_path: &str) -> PathBuf {
    let trimmed = raw_path.trim();
    let candidate = Path::new(trimmed);
    if candidate.is_absolute() {
        return candidate.to_path_buf();
    }
    let data_dir = db_path.parent().unwrap_or_else(|| Path::new("."));
    let mut joined = data_dir.to_path_buf();
    for segment in trimmed.split(['/', '\\']) {
        if !segment.is_empty() && segment != "." && segment != ".." {
            joined.push(segment);
        }
    }
    joined
}

fn data_dir_from_media_dir(media_dir: &Path) -> PathBuf {
    // media_dir is `<data_dir>/media/lab_notes`
    media_dir
        .parent()
        .and_then(|p| p.parent())
        .unwrap_or(media_dir)
        .to_path_buf()
}

fn resolve_candidate_against_media_dir(media_dir: &Path, raw_path: &str) -> PathBuf {
    let trimmed = raw_path.trim();
    let p = Path::new(trimmed);
    if p.is_absolute() {
        return p.to_path_buf();
    }
    // If stored as just a filename `ln_xxx.png`, resolve directly in media_dir;
    // if stored as `media/lab_notes/ln_xxx.png`, resolve from `<data_dir>`.
    if !trimmed.contains('/') && !trimmed.contains('\\') {
        return media_dir.join(trimmed);
    }
    let data_dir = data_dir_from_media_dir(media_dir);
    let mut joined = data_dir;
    for seg in trimmed.split(['/', '\\']) {
        if !seg.is_empty() && seg != "." && seg != ".." {
            joined.push(seg);
        }
    }
    joined
}

/// Validates image payload size and magic bytes (PNG, JPEG, WebP, GIF).
pub fn validate_lab_image_bytes(bytes: &[u8]) -> Result<&'static str> {
    if bytes.len() < MIN_LAB_IMAGE_BYTES {
        return Err(anyhow!(
            "图片数据过小（{} 字节），请确认图片有效",
            bytes.len()
        ));
    }
    if bytes.len() > MAX_LAB_IMAGE_BYTES {
        return Err(anyhow!(
            "图片体积超过最大限制 {} MB",
            MAX_LAB_IMAGE_BYTES / (1024 * 1024)
        ));
    }
    detect_image_extension(bytes)
        .ok_or_else(|| anyhow!("不支持的图片格式（仅支持 PNG、JPEG、WebP、GIF）"))
}

/// Decodes a `data:image/*;base64,...` URI into raw image bytes with strict size cap.
pub fn decode_lab_image_data_uri(data_uri: &str) -> Result<Vec<u8>> {
    let trimmed = data_uri.trim();
    let lower = trimmed.to_ascii_lowercase();
    if !lower.starts_with("data:image/") {
        return Err(anyhow!("图片数据格式无效，需要 data:image/*;base64 载荷"));
    }
    let comma_idx = trimmed
        .find(',')
        .ok_or_else(|| anyhow!("无效的 Data URI：缺少逗号分隔符"))?;
    let header_part = &lower[..comma_idx];
    if !header_part.contains(";base64") {
        return Err(anyhow!("仅支持 Base64 编码的图片 Data URI"));
    }

    let b64_payload: String = trimmed[comma_idx + 1..]
        .chars()
        .filter(|c| !c.is_whitespace())
        .collect();
    if b64_payload.is_empty() {
        return Err(anyhow!("图片 Base64 内容为空"));
    }

    let max_b64_len = (MAX_LAB_IMAGE_BYTES / 3 + 2) * 4;
    if b64_payload.len() > max_b64_len {
        return Err(anyhow!(
            "图片体积超过最大限制 {} MB",
            MAX_LAB_IMAGE_BYTES / (1024 * 1024)
        ));
    }

    base64::engine::general_purpose::STANDARD
        .decode(b64_payload.as_bytes())
        .map_err(|e| anyhow!("图片 Base64 解码失败: {e}"))
}

fn clean_caption(caption: Option<String>) -> Option<String> {
    caption
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

/// Saves validated image bytes into `<media_dir>/ln_<uuid>.<ext>` and returns `LabNoteImage`.
pub fn save_lab_image_bytes(
    media_dir: &Path,
    bytes: &[u8],
    caption: Option<String>,
) -> Result<LabNoteImage> {
    let ext = validate_lab_image_bytes(bytes)?;
    fs::create_dir_all(media_dir).with_context(|| {
        format!(
            "创建随手记图片目录失败: {}",
            media_dir.display()
        )
    })?;

    let id = Uuid::new_v4().to_string();
    let file_name = format!("ln_{}.{ext}", Uuid::new_v4().simple());
    let dest = media_dir.join(file_name);
    fs::write(&dest, bytes)
        .with_context(|| format!("写入随手记图片失败: {}", dest.display()))?;

    Ok(LabNoteImage {
        id,
        path: dest.to_string_lossy().into_owned(),
        caption: clean_caption(caption),
        created_at: db::now_iso(),
    })
}

/// Saves an image either from a Base64 Data URI (paste / drag-and-drop) or from a local file path.
pub fn save_lab_image_from_source(
    media_dir: &Path,
    data_uri: Option<&str>,
    source_path: Option<&str>,
    caption: Option<String>,
) -> Result<LabNoteImage> {
    if let Some(uri) = data_uri.map(str::trim).filter(|s| !s.is_empty()) {
        let bytes = decode_lab_image_data_uri(uri)?;
        return save_lab_image_bytes(media_dir, &bytes, caption);
    }

    if let Some(raw_src) = source_path.map(str::trim).filter(|s| !s.is_empty()) {
        let src = Path::new(raw_src);
        if src.components().any(|c| matches!(c, Component::ParentDir)) {
            return Err(anyhow!("不允许包含路径穿越（'..'）的文件路径"));
        }
        let meta = fs::metadata(src)
            .with_context(|| format!("无法读取本地图片文件: {}", src.display()))?;
        if !meta.is_file() {
            return Err(anyhow!("目标路径不是有效的图片文件: {}", src.display()));
        }
        if meta.len() > MAX_LAB_IMAGE_BYTES as u64 {
            return Err(anyhow!(
                "图片体积超过最大限制 {} MB",
                MAX_LAB_IMAGE_BYTES / (1024 * 1024)
            ));
        }
        let bytes = fs::read(src)
            .with_context(|| format!("读取本地图片失败: {}", src.display()))?;
        return save_lab_image_bytes(media_dir, &bytes, caption);
    }

    Err(anyhow!("请提供 Base64 图片数据或本地图片路径"))
}

fn normalize_path_key(path: &Path) -> String {
    let raw = path.to_string_lossy();
    let stripped = raw.strip_prefix(r"\\?\").unwrap_or(&raw);
    let forward = stripped.replace('\\', "/");
    let trimmed = forward.trim_end_matches('/');
    if cfg!(windows) {
        trimmed.to_ascii_lowercase()
    } else {
        trimmed.to_string()
    }
}

/// Returns true ONLY when `candidate` resolves inside `media_dir` (`<data_dir>/media/lab_notes`).
pub fn is_managed_lab_media_path(media_dir: &Path, candidate: &Path) -> bool {
    if let (Ok(canon_dir), Ok(canon_file)) = (fs::canonicalize(media_dir), fs::canonicalize(candidate)) {
        return canon_file.starts_with(&canon_dir) && canon_file != canon_dir;
    }
    let dir_key = normalize_path_key(media_dir);
    let file_key = normalize_path_key(candidate);
    if dir_key.is_empty() || file_key.len() <= dir_key.len() {
        return false;
    }
    file_key.starts_with(&dir_key) && file_key.as_bytes().get(dir_key.len()) == Some(&b'/')
}

fn lab_notes_has_images_column(conn: &Connection) -> bool {
    let Ok(mut stmt) = conn.prepare("PRAGMA table_info(lab_daily_notes)") else {
        return false;
    };
    let Ok(rows) = stmt.query_map([], |row| row.get::<_, String>(1)) else {
        return false;
    };
    for col in rows.flatten() {
        if col.eq_ignore_ascii_case("images_json") {
            return true;
        }
    }
    false
}

/// Checks whether any saved row in `lab_daily_notes` still references `candidate_path`.
pub fn is_lab_image_referenced(
    conn: &Connection,
    media_dir: &Path,
    candidate_path: &str,
) -> Result<bool> {
    if !lab_notes_has_images_column(conn) {
        return Ok(false);
    }
    let target_resolved = resolve_candidate_against_media_dir(media_dir, candidate_path);
    let target_key = normalize_path_key(&target_resolved);
    let target_canon = fs::canonicalize(&target_resolved).ok();
    let target_name = target_resolved
        .file_name()
        .and_then(|n| n.to_str())
        .map(|s| if cfg!(windows) { s.to_ascii_lowercase() } else { s.to_string() });
    let target_is_managed = is_managed_lab_media_path(media_dir, &target_resolved);

    let mut stmt = conn.prepare(
        "SELECT images_json FROM lab_daily_notes WHERE images_json IS NOT NULL AND images_json != '' AND images_json != '[]'",
    )?;
    let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;

    for row in rows {
        let json_str = row?;
        let Ok(images) = serde_json::from_str::<Vec<LabNoteImage>>(&json_str) else {
            continue;
        };
        for img in images {
            let trimmed = img.path.trim();
            if trimmed.is_empty() {
                continue;
            }
            let img_resolved = resolve_candidate_against_media_dir(media_dir, trimmed);
            if normalize_path_key(&img_resolved) == target_key {
                return Ok(true);
            }
            if let (Some(ref tc), Ok(ic)) = (&target_canon, fs::canonicalize(&img_resolved)) {
                if tc == &ic {
                    return Ok(true);
                }
            }
            if target_is_managed && is_managed_lab_media_path(media_dir, &img_resolved) {
                let img_name = img_resolved
                    .file_name()
                    .and_then(|n| n.to_str())
                    .map(|s| if cfg!(windows) { s.to_ascii_lowercase() } else { s.to_string() });
                if target_name.is_some() && target_name == img_name {
                    return Ok(true);
                }
            }
        }
    }

    Ok(false)
}

/// Best-effort ref-counted cleanup for managed files under `<data_dir>/media/lab_notes/`
/// that are no longer referenced by any `lab_daily_notes.images_json` row.
/// External files outside `media_dir` are NEVER deleted.
pub fn cleanup_unreferenced_lab_images(
    conn: &Connection,
    media_dir: &Path,
    candidate_paths: &[String],
) -> usize {
    let mut removed = 0usize;
    let mut visited = HashSet::new();

    for raw in candidate_paths {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        let resolved = resolve_candidate_against_media_dir(media_dir, trimmed);
        let key = normalize_path_key(&resolved);
        if !visited.insert(key) {
            continue;
        }
        if !is_managed_lab_media_path(media_dir, &resolved) {
            continue;
        }
        if !resolved.is_file() {
            continue;
        }
        let referenced = is_lab_image_referenced(conn, media_dir, trimmed).unwrap_or(true);
        if !referenced && fs::remove_file(&resolved).is_ok() {
            removed += 1;
        }
    }

    removed
}

/// Deletes a single unreferenced image inside `<data_dir>/media/lab_notes/` (e.g. removed from
/// the composer before saving). Returns `Ok(true)` if removed, `Ok(false)` if still referenced
/// by a saved note or not inside the managed directory.
pub fn delete_orphan_lab_image(
    conn: &Connection,
    media_dir: &Path,
    raw_path: &str,
) -> Result<bool> {
    let trimmed = raw_path.trim();
    if trimmed.is_empty() {
        return Ok(false);
    }
    if Path::new(trimmed)
        .components()
        .any(|c| matches!(c, Component::ParentDir))
    {
        return Err(anyhow!("不允许包含路径穿越（'..'）的图片路径"));
    }

    let resolved = resolve_candidate_against_media_dir(media_dir, trimmed);
    if !is_managed_lab_media_path(media_dir, &resolved) {
        return Ok(false);
    }
    if !resolved.is_file() {
        return Ok(false);
    }
    if is_lab_image_referenced(conn, media_dir, trimmed)? {
        return Ok(false);
    }

    fs::remove_file(&resolved)
        .with_context(|| format!("删除临时随手记图片失败: {}", resolved.display()))?;
    Ok(true)
}

/// Reads an image file from disk and encodes it as a `data:<mime>;base64,...` URI for
/// self-contained PDF / JSON exports.
pub fn embed_lab_image_as_data_uri(db_path: &Path, raw_path: &str) -> Option<(String, &'static str)> {
    let trimmed = raw_path.trim();
    if trimmed.is_empty() {
        return None;
    }
    let resolved = resolve_lab_image_path(db_path, trimmed);
    let meta = fs::metadata(&resolved).ok()?;
    if !meta.is_file() || meta.len() < MIN_LAB_IMAGE_BYTES as u64 || meta.len() > MAX_LAB_IMAGE_BYTES as u64 {
        return None;
    }
    let bytes = fs::read(&resolved).ok()?;
    let ext = detect_image_extension(&bytes)?;
    let mime = match ext {
        "jpg" => "image/jpeg",
        "png" => "image/png",
        "webp" => "image/webp",
        "gif" => "image/gif",
        _ => return None,
    };
    let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
    Some((format!("data:{mime};base64,{b64}"), ext))
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::params;

    fn sample_png_bytes() -> Vec<u8> {
        let mut bytes = vec![0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A];
        bytes.resize(128, 0x42);
        bytes
    }

    fn sample_jpg_bytes() -> Vec<u8> {
        let mut bytes = vec![0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, b'J', b'F', b'I', b'F', 0x00, 0x01];
        bytes.resize(128, 0x24);
        bytes
    }

    fn make_temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("orion_lab_media_{tag}_{}", Uuid::new_v4().simple()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn test_save_image_from_data_uri_and_local_file() {
        let root = make_temp_dir("save");
        let media_dir = root.join("media").join("lab_notes");

        // 1. Save PNG via Data URI
        let png_b64 = base64::engine::general_purpose::STANDARD.encode(sample_png_bytes());
        let data_uri = format!("data:image/png;base64,{png_b64}");
        let saved_uri = save_lab_image_from_source(
            &media_dir,
            Some(&data_uri),
            None,
            Some("  WB blot  ".into()),
        )
        .unwrap();
        assert!(!saved_uri.id.is_empty());
        assert_eq!(saved_uri.caption.as_deref(), Some("WB blot"));
        assert!(Path::new(&saved_uri.path).is_file());
        assert!(Path::new(&saved_uri.path)
            .file_name()
            .unwrap()
            .to_string_lossy()
            .starts_with("ln_"));
        assert!(saved_uri.path.ends_with(".png"));

        // 2. Save JPEG via local file path
        let src_jpg = root.join("external_photo.jpg");
        fs::write(&src_jpg, sample_jpg_bytes()).unwrap();
        let saved_file = save_lab_image_from_source(
            &media_dir,
            None,
            Some(&src_jpg.to_string_lossy()),
            None,
        )
        .unwrap();
        assert!(Path::new(&saved_file.path).is_file());
        assert!(saved_file.path.ends_with(".jpg"));
        assert!(is_managed_lab_media_path(&media_dir, Path::new(&saved_file.path)));

        // 3. Reject invalid payloads & path traversal
        assert!(save_lab_image_from_source(&media_dir, Some("data:text/plain;base64,SGVsbG8="), None, None).is_err());
        assert!(save_lab_image_from_source(&media_dir, None, Some("../escape.png"), None).is_err());
        assert!(save_lab_image_from_source(&media_dir, None, None, None).is_err());

        let fake_file = root.join("not_an_image.png");
        fs::write(&fake_file, vec![b'X'; 128]).unwrap();
        assert!(save_lab_image_from_source(&media_dir, None, Some(&fake_file.to_string_lossy()), None).is_err());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn test_ref_counted_cleanup_and_orphan_deletion() {
        let root = make_temp_dir("cleanup");
        let media_dir = root.join("media").join("lab_notes");
        let outside = root.join("outside.png");
        fs::write(&outside, sample_png_bytes()).unwrap();

        let conn = Connection::open_in_memory().unwrap();
        db::init_db(&conn).unwrap();
        let _ = conn.execute(
            "ALTER TABLE lab_daily_notes ADD COLUMN images_json TEXT NOT NULL DEFAULT '[]'",
            [],
        );

        let img_shared = save_lab_image_bytes(&media_dir, &sample_png_bytes(), None).unwrap();
        let img_orphan = save_lab_image_bytes(&media_dir, &sample_jpg_bytes(), None).unwrap();

        let shared_json = serde_json::to_string(&vec![img_shared.clone()]).unwrap();
        let now = db::now_iso();
        conn.execute(
            "INSERT INTO lab_daily_notes (id, date, content, mentions_json, images_json, research_line, mood_tag, created_at, updated_at)
             VALUES (?1, '2026-12-01', 'Note A', '[]', ?2, '', '', ?3, ?3)",
            params!["note-a", &shared_json, &now],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO lab_daily_notes (id, date, content, mentions_json, images_json, research_line, mood_tag, created_at, updated_at)
             VALUES (?1, '2026-12-01', 'Note B', '[]', ?2, '', '', ?3, ?3)",
            params!["note-b", &shared_json, &now],
        )
        .unwrap();

        // Orphan image can be deleted cleanly
        assert!(delete_orphan_lab_image(&conn, &media_dir, &img_orphan.path).unwrap());
        assert!(!Path::new(&img_orphan.path).exists());

        // Referenced image must NOT be deleted by orphan deleter or cleanup
        assert!(!delete_orphan_lab_image(&conn, &media_dir, &img_shared.path).unwrap());
        assert_eq!(
            cleanup_unreferenced_lab_images(&conn, &media_dir, &[img_shared.path.clone()]),
            0
        );
        assert!(Path::new(&img_shared.path).exists());

        // External file outside media_dir must NEVER be deleted
        assert!(!delete_orphan_lab_image(&conn, &media_dir, &outside.to_string_lossy()).unwrap());
        assert_eq!(
            cleanup_unreferenced_lab_images(&conn, &media_dir, &[outside.to_string_lossy().into_owned()]),
            0
        );
        assert!(outside.exists());

        // Delete note A -> still referenced by note B
        conn.execute("DELETE FROM lab_daily_notes WHERE id = 'note-a'", []).unwrap();
        assert_eq!(
            cleanup_unreferenced_lab_images(&conn, &media_dir, &[img_shared.path.clone()]),
            0
        );
        assert!(Path::new(&img_shared.path).exists());

        // Delete note B -> now unreferenced -> cleaned up
        conn.execute("DELETE FROM lab_daily_notes WHERE id = 'note-b'", []).unwrap();
        assert_eq!(
            cleanup_unreferenced_lab_images(&conn, &media_dir, &[img_shared.path.clone()]),
            1
        );
        assert!(!Path::new(&img_shared.path).exists());

        let _ = fs::remove_dir_all(&root);
    }
}
