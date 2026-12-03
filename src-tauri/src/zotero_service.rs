use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, UNIX_EPOCH};

use anyhow::{anyhow, Context, Result};
use base64::Engine as _;
use rusqlite::{params, Connection, OpenFlags};
use uuid::Uuid;

use crate::db;
use crate::state::AppState;
use crate::zotero_models::{
    PendingAnnotationPayload, PendingDeleteAnnotationPayload, PendingNotePayload,
    SaveClipImageInput, SaveClipImageResult, ZoteroAnnotation, ZoteroAnnotationPosition,
    ZoteroAttachment, ZoteroCollection, ZoteroItemDetail, ZoteroItemFilter, ZoteroItemSummary,
    ZoteroNote, ZoteroPendingWrite, ZoteroPendingWriteType, ZoteroStatus,
};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x08000000;

const SNAPSHOT_FILE: &str = "zotero_snapshot.sqlite";
const SNAPSHOT_META: &str = "zotero_snapshot.meta";

// ============================================================
// Process, Local API & Snapshot Helpers
// ============================================================

pub fn get_zotero_dir(state: &AppState) -> Result<PathBuf> {
    let conn = state.lock_db()?;
    let dir = db::get_setting(&conn, "zotero_dir")?
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(db::detect_default_zotero_dir);
    Ok(PathBuf::from(dir))
}

pub fn is_zotero_process_running() -> bool {
    #[cfg(windows)]
    {
        let mut cmd = std::process::Command::new("tasklist");
        cmd.args(["/FI", "IMAGENAME eq zotero.exe", "/FO", "CSV", "/NH"]);
        cmd.creation_flags(CREATE_NO_WINDOW);
        match cmd.output() {
            Ok(out) => {
                let text = String::from_utf8_lossy(&out.stdout).to_ascii_lowercase();
                text.contains("zotero.exe")
            }
            Err(_) => false,
        }
    }
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    {
        std::process::Command::new("pgrep")
            .args(["-ix", "zotero"])
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .map(|st| st.success())
            .unwrap_or(false)
    }
    #[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
    {
        false
    }
}

pub async fn probe_zotero_local_api() -> bool {
    let client = match reqwest::Client::builder()
        .timeout(Duration::from_millis(800))
        .build()
    {
        Ok(c) => c,
        Err(_) => return false,
    };
    match client
        .get("http://127.0.0.1:23119/api/users/0/items?limit=1")
        .send()
        .await
    {
        Ok(resp) => resp.status().is_success(),
        Err(_) => false,
    }
}

pub fn invalidate_snapshot_cache(cache_dir: &Path) {
    let _ = fs::remove_file(cache_dir.join(SNAPSHOT_META));
}

fn file_signature(path: &Path) -> String {
    match fs::metadata(path) {
        Ok(meta) => {
            let mtime = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_nanos())
                .unwrap_or(0);
            format!("{}:{}", meta.len(), mtime)
        }
        Err(_) => "missing".to_string(),
    }
}

/// Safely copies live `zotero.sqlite` (+ `-wal`/`-shm` if present) into Orion's cache directory.
/// NEVER opens the live `zotero.sqlite` directly for reading, guaranteeing zero lock interference.
pub async fn ensure_snapshot(state: &AppState, force_refresh: bool) -> Result<PathBuf> {
    let _guard = state.zotero_lock.lock().await;
    let zotero_dir = get_zotero_dir(state)?;
    let live_db = zotero_dir.join("zotero.sqlite");
    if !live_db.exists() {
        return Err(anyhow!(
            "Zotero 数据库不存在: {}（请在设置中确认 Zotero 数据目录）",
            live_db.display()
        ));
    }

    let live_wal = zotero_dir.join("zotero.sqlite-wal");
    let live_shm = zotero_dir.join("zotero.sqlite-shm");

    let sig = format!(
        "{}|{}|{}",
        live_db.display(),
        file_signature(&live_db),
        file_signature(&live_wal)
    );

    let snap_db = state.cache_dir.join(SNAPSHOT_FILE);
    let snap_wal = state.cache_dir.join(format!("{SNAPSHOT_FILE}-wal"));
    let snap_shm = state.cache_dir.join(format!("{SNAPSHOT_FILE}-shm"));
    let snap_meta = state.cache_dir.join(SNAPSHOT_META);

    if !force_refresh && snap_db.exists() {
        if let Ok(cached_sig) = fs::read_to_string(&snap_meta) {
            if cached_sig.trim() == sig {
                return Ok(snap_db);
            }
        }
    }

    fs::create_dir_all(&state.cache_dir)?;

    // Copy main sqlite + optional wal/shm cleanly into cache
    fs::copy(&live_db, &snap_db).with_context(|| {
        format!(
            "无法复制 Zotero 数据库快照: {} -> {}",
            live_db.display(),
            snap_db.display()
        )
    })?;

    if live_wal.exists() {
        let _ = fs::copy(&live_wal, &snap_wal);
    } else {
        let _ = fs::remove_file(&snap_wal);
    }

    if live_shm.exists() {
        let _ = fs::copy(&live_shm, &snap_shm);
    } else {
        let _ = fs::remove_file(&snap_shm);
    }

    let _ = fs::write(&snap_meta, &sig);
    let now = db::now_iso();
    if let Ok(mut guard) = state.zotero_last_snapshot_at.lock() {
        *guard = Some(now);
    }

    Ok(snap_db)
}

/// Opens our disposable snapshot copy in query-only mode.
/// Using READ_WRITE + `PRAGMA query_only = ON` on the *cache copy* ensures copied WAL frames
/// are safely recovered by SQLite without ever touching the live Zotero folder.
pub fn open_snapshot_conn(snapshot_path: &Path) -> Result<Connection> {
    let conn = Connection::open_with_flags(
        snapshot_path,
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .or_else(|_| {
        Connection::open_with_flags(
            snapshot_path,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )
    })
    .with_context(|| format!("无法打开 Zotero 快照: {}", snapshot_path.display()))?;
    let _ = conn.execute_batch("PRAGMA query_only = ON; PRAGMA busy_timeout = 2000;");
    Ok(conn)
}

// ============================================================
// Pure Parsing & Resolution Helpers
// ============================================================

pub fn extract_year(raw_date: Option<&str>) -> String {
    let Some(raw) = raw_date else {
        return String::new();
    };
    let trimmed = raw.trim();
    if trimmed.len() >= 4 && trimmed.as_bytes()[..4].iter().all(|b| b.is_ascii_digit()) {
        return trimmed[..4].to_string();
    }
    // Fallback: scan for first 4-digit year token (19xx or 20xx)
    let bytes = trimmed.as_bytes();
    if bytes.len() >= 4 {
        for i in 0..=bytes.len() - 4 {
            if bytes[i..i + 4].iter().all(|b| b.is_ascii_digit()) {
                let y = &trimmed[i..i + 4];
                if y.starts_with("19") || y.starts_with("20") {
                    return y.to_string();
                }
            }
        }
    }
    String::new()
}

pub fn resolve_attachment_path(
    zotero_dir: &Path,
    attachment_key: &str,
    link_mode: Option<i64>,
    raw_path: Option<&str>,
) -> Option<PathBuf> {
    let path_str = raw_path?.trim();
    if path_str.is_empty() {
        return None;
    }

    if let Some(filename) = path_str.strip_prefix("storage:") {
        let candidate = zotero_dir.join("storage").join(attachment_key).join(filename);
        if candidate.exists() {
            return Some(candidate);
        }
        // Fallback: if filename has encoding/whitespace mismatch, find first PDF inside storage/<key>
        let dir = zotero_dir.join("storage").join(attachment_key);
        if let Ok(entries) = fs::read_dir(&dir) {
            for entry in entries.flatten() {
                let p = entry.path();
                if p.is_file()
                    && p.extension()
                        .and_then(|e| e.to_str())
                        .map(|e| e.eq_ignore_ascii_case("pdf"))
                        .unwrap_or(false)
                {
                    return Some(p);
                }
            }
        }
        return Some(candidate);
    }

    if let Some(rel) = path_str.strip_prefix("attachments:") {
        let candidate = zotero_dir.join(rel);
        return Some(candidate);
    }

    // Linked file (linkMode == 2) or absolute path
    if link_mode == Some(2) || Path::new(path_str).is_absolute() {
        return Some(PathBuf::from(path_str));
    }

    None
}

pub fn annotation_type_int_to_str(t: i64) -> &'static str {
    match t {
        1 => "highlight",
        2 => "note",
        3 => "image",
        4 => "ink",
        5 => "underline",
        6 => "text",
        _ => "highlight",
    }
}

pub fn annotation_type_str_to_int(s: &str) -> i64 {
    match s.trim().to_ascii_lowercase().as_str() {
        "highlight" => 1,
        "note" => 2,
        "image" => 3,
        "ink" => 4,
        "underline" => 5,
        "text" => 6,
        _ => 1,
    }
}

pub fn read_fulltext_cache(zotero_dir: &Path, attachment_key: &str, max_chars: usize) -> Option<String> {
    let ft_path = zotero_dir
        .join("storage")
        .join(attachment_key)
        .join(".zotero-ft-cache");
    if !ft_path.exists() {
        return None;
    }
    let raw = fs::read_to_string(&ft_path).ok()?;
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.chars().count() <= max_chars {
        Some(trimmed.to_string())
    } else {
        let truncated: String = trimmed.chars().take(max_chars).collect();
        Some(format!("{truncated}\n\n[...全文缓存已截断...]"))
    }
}

// ============================================================
// Pending Writes Lookup Helpers (from orion.db)
// ============================================================

pub fn load_pending_writes(
    orion_conn: &Connection,
    item_key: Option<&str>,
    status_filter: Option<&str>,
) -> Result<Vec<ZoteroPendingWrite>> {
    let mut sql = String::from(
        "SELECT id, write_type, target_item_key, target_attachment_key, payload_json,
                status, zotero_created_key, error_message, created_at, synced_at
         FROM zotero_pending_writes WHERE 1=1",
    );
    let mut bind_vals: Vec<String> = Vec::new();
    if let Some(k) = item_key {
        sql.push_str(" AND target_item_key = ?");
        bind_vals.push(k.to_string());
    }
    if let Some(st) = status_filter {
        sql.push_str(" AND status = ?");
        bind_vals.push(st.to_string());
    }
    sql.push_str(" ORDER BY created_at ASC");

    let mut stmt = orion_conn.prepare(&sql)?;
    let rows = stmt.query_map(rusqlite::params_from_iter(bind_vals.iter()), |r| {
        Ok(ZoteroPendingWrite {
            id: r.get(0)?,
            write_type: r.get(1)?,
            target_item_key: r.get(2)?,
            target_attachment_key: r.get(3)?,
            payload_json: r.get(4)?,
            status: r.get(5)?,
            zotero_created_key: r.get(6)?,
            error_message: r.get(7)?,
            created_at: r.get(8)?,
            synced_at: r.get(9)?,
        })
    })?;

    let mut out = Vec::new();
    for r in rows {
        out.push(r?);
    }
    Ok(out)
}

pub fn count_pending_writes(orion_conn: &Connection) -> Result<i64> {
    let cnt: i64 = orion_conn.query_row(
        "SELECT COUNT(*) FROM zotero_pending_writes WHERE status = 'pending'",
        [],
        |r| r.get(0),
    )?;
    Ok(cnt)
}

pub fn pending_write_to_annotation(pw: &ZoteroPendingWrite) -> Option<ZoteroAnnotation> {
    if pw.write_type != "annotation" {
        return None;
    }
    let payload: PendingAnnotationPayload = serde_json::from_str(&pw.payload_json).ok()?;
    Some(ZoteroAnnotation {
        key: format!("pending:{}", pw.id),
        pending_write_id: Some(pw.id.clone()),
        sync_status: "pending".to_string(),
        parent_attachment_key: payload.parent_attachment_key,
        annotation_type: payload.annotation_type,
        text: payload.text,
        comment: payload.comment,
        color: payload.color,
        page_label: payload.page_label,
        sort_index: payload.sort_index,
        position: payload.position,
        date_added: pw.created_at.clone(),
        date_modified: pw.created_at.clone(),
    })
}

pub fn pending_write_to_note(pw: &ZoteroPendingWrite) -> Option<ZoteroNote> {
    if pw.write_type != "note" {
        return None;
    }
    let payload: PendingNotePayload = serde_json::from_str(&pw.payload_json).ok()?;
    Some(ZoteroNote {
        key: format!("pending:{}", pw.id),
        pending_write_id: Some(pw.id.clone()),
        sync_status: "pending".to_string(),
        parent_item_key: payload.parent_item_key,
        title: payload.title,
        note_html: payload.note_html,
        tags: payload.tags,
        date_added: pw.created_at.clone(),
        date_modified: pw.created_at.clone(),
    })
}

// ============================================================
// Public Zotero Read Service Operations
// ============================================================

pub async fn get_status(state: &AppState) -> Result<ZoteroStatus> {
    let zotero_dir = get_zotero_dir(state)?;
    let live_db = zotero_dir.join("zotero.sqlite");
    let db_exists = live_db.exists();

    let proc_running = is_zotero_process_running();
    let local_api_online = probe_zotero_local_api().await;
    let zotero_running = proc_running || local_api_online;

    let (pending_writes_count, web_api_ready) = {
        let conn = state.lock_db()?;
        let pending = count_pending_writes(&conn)?;
        let settings = db::load_app_settings(&conn)?;
        let api_ready = settings.zotero_web_api_enabled
            && !settings.zotero_user_id.trim().is_empty()
            && settings.zotero_api_key_set;
        (pending, api_ready)
    };

    let write_mode = if web_api_ready {
        "web_api"
    } else if !zotero_running && db_exists {
        "direct_sqlite"
    } else {
        "queued"
    }
    .to_string();

    let (total_items, total_collections) = if db_exists {
        match ensure_snapshot(state, false).await {
            Ok(snap) => {
                if let Ok(conn) = open_snapshot_conn(&snap) {
                    let items_cnt: i64 = conn
                        .query_row(
                            "SELECT COUNT(*) FROM items i
                             JOIN itemTypes it ON i.itemTypeID = it.itemTypeID
                             LEFT JOIN deletedItems d ON i.itemID = d.itemID
                             WHERE i.libraryID = 1 AND d.itemID IS NULL
                               AND it.typeName NOT IN ('attachment','note','annotation')",
                            [],
                            |r| r.get(0),
                        )
                        .unwrap_or(0);
                    let col_cnt: i64 = conn
                        .query_row(
                            "SELECT COUNT(*) FROM collections WHERE libraryID = 1",
                            [],
                            |r| r.get(0),
                        )
                        .unwrap_or(0);
                    (items_cnt, col_cnt)
                } else {
                    (0, 0)
                }
            }
            Err(_) => (0, 0),
        }
    } else {
        (0, 0)
    };

    let last_snapshot_at = state
        .zotero_last_snapshot_at
        .lock()
        .ok()
        .and_then(|g| g.clone());

    Ok(ZoteroStatus {
        zotero_dir: zotero_dir.to_string_lossy().into_owned(),
        db_exists,
        zotero_running,
        local_api_online,
        write_mode,
        pending_writes_count,
        total_items,
        total_collections,
        last_snapshot_at,
    })
}

pub async fn list_collections(state: &AppState) -> Result<Vec<ZoteroCollection>> {
    let snap = ensure_snapshot(state, false).await?;
    let conn = open_snapshot_conn(&snap)?;

    let mut stmt = conn.prepare(
        "SELECT
           c.collectionID,
           c.key,
           c.collectionName,
           pc.key AS parentKey,
           (
             SELECT COUNT(DISTINCT ci.itemID)
             FROM collectionItems ci
             JOIN items i ON ci.itemID = i.itemID
             JOIN itemTypes it ON i.itemTypeID = it.itemTypeID
             LEFT JOIN deletedItems d ON i.itemID = d.itemID
             WHERE ci.collectionID = c.collectionID
               AND d.itemID IS NULL
               AND it.typeName NOT IN ('attachment', 'note', 'annotation')
           ) AS itemCount
         FROM collections c
         LEFT JOIN collections pc ON c.parentCollectionID = pc.collectionID
         WHERE c.libraryID = 1
         ORDER BY c.collectionName COLLATE NOCASE ASC",
    )?;

    let rows = stmt.query_map([], |r| {
        Ok(ZoteroCollection {
            collection_id: r.get(0)?,
            key: r.get(1)?,
            name: r.get(2)?,
            parent_key: r.get(3)?,
            item_count: r.get(4)?,
        })
    })?;

    let mut out = Vec::new();
    for r in rows {
        out.push(r?);
    }
    Ok(out)
}

pub async fn list_items(
    state: &AppState,
    filter: Option<ZoteroItemFilter>,
) -> Result<Vec<ZoteroItemSummary>> {
    let filter = filter.unwrap_or_default();
    let zotero_dir = get_zotero_dir(state)?;
    let snap = ensure_snapshot(state, false).await?;

    // Fetch pending counts per paper key from orion.db
    let pending_counts: HashMap<String, (i64, i64, i64)> = {
        let orion_conn = state.lock_db()?;
        let pending = load_pending_writes(&orion_conn, None, Some("pending"))?;
        let mut map: HashMap<String, (i64, i64, i64)> = HashMap::new();
        for pw in pending {
            let entry = map.entry(pw.target_item_key).or_insert((0, 0, 0));
            if pw.write_type == ZoteroPendingWriteType::Annotation.as_str() {
                entry.0 += 1;
            } else if pw.write_type == ZoteroPendingWriteType::DeleteAnnotation.as_str() {
                entry.0 -= 1;
            } else if pw.write_type == ZoteroPendingWriteType::Note.as_str() {
                entry.1 += 1;
            }
            entry.2 += 1;
        }
        map
    };

    let conn = open_snapshot_conn(&snap)?;

    // Batch-load creators for all non-deleted items
    let mut creators_map: HashMap<i64, Vec<String>> = HashMap::new();
    {
        let mut stmt = conn.prepare(
            "SELECT ic.itemID, c.firstName, c.lastName, c.fieldMode
             FROM itemCreators ic
             JOIN creators c ON ic.creatorID = c.creatorID
             ORDER BY ic.itemID ASC, ic.orderIndex ASC",
        )?;
        let rows = stmt.query_map([], |r| {
            let item_id: i64 = r.get(0)?;
            let first: String = r.get::<_, Option<String>>(1)?.unwrap_or_default();
            let last: String = r.get::<_, Option<String>>(2)?.unwrap_or_default();
            let field_mode: i64 = r.get::<_, Option<i64>>(3)?.unwrap_or(0);
            let display = if field_mode == 1 || first.trim().is_empty() {
                last.trim().to_string()
            } else if last.trim().is_empty() {
                first.trim().to_string()
            } else {
                format!("{} {}", first.trim(), last.trim())
            };
            Ok((item_id, display))
        })?;
        for row in rows {
            let (id, name) = row?;
            if !name.is_empty() {
                creators_map.entry(id).or_default().push(name);
            }
        }
    }

    // Batch-load tags
    let mut tags_map: HashMap<i64, Vec<String>> = HashMap::new();
    {
        let mut stmt = conn.prepare(
            "SELECT it.itemID, t.name
             FROM itemTags it
             JOIN tags t ON it.tagID = t.tagID
             ORDER BY t.name COLLATE NOCASE ASC",
        )?;
        let rows = stmt.query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)))?;
        for row in rows {
            let (id, tag) = row?;
            tags_map.entry(id).or_default().push(tag);
        }
    }

    // Optional collection membership filter (include subcollections recursively!)
    let allowed_item_ids: Option<HashSet<i64>> = if let Some(ref col_key) = filter.collection_key {
        let trimmed = col_key.trim();
        if trimmed.is_empty() {
            None
        } else {
            let mut stmt = conn.prepare(
                "WITH RECURSIVE subcols(id) AS (
                   SELECT collectionID FROM collections WHERE key = ?1 AND libraryID = 1
                   UNION ALL
                   SELECT c.collectionID FROM collections c JOIN subcols sc ON c.parentCollectionID = sc.id
                 )
                 SELECT DISTINCT ci.itemID FROM collectionItems ci WHERE ci.collectionID IN (SELECT id FROM subcols)",
            )?;
            let ids = stmt
                .query_map(params![trimmed], |r| r.get::<_, i64>(0))?
                .filter_map(|r| r.ok())
                .collect::<HashSet<i64>>();
            Some(ids)
        }
    } else {
        None
    };

    // Main bibliographic query
    let mut stmt = conn.prepare(
        "SELECT
           i.itemID,
           i.key,
           it.typeName AS itemType,
           i.dateAdded,
           i.dateModified,
           (SELECT v.value FROM itemData id JOIN fields f ON id.fieldID=f.fieldID JOIN itemDataValues v ON id.valueID=v.valueID WHERE id.itemID=i.itemID AND f.fieldName='title') AS title,
           (SELECT v.value FROM itemData id JOIN fields f ON id.fieldID=f.fieldID JOIN itemDataValues v ON id.valueID=v.valueID WHERE id.itemID=i.itemID AND f.fieldName='date') AS rawDate,
           (SELECT v.value FROM itemData id JOIN fields f ON id.fieldID=f.fieldID JOIN itemDataValues v ON id.valueID=v.valueID WHERE id.itemID=i.itemID AND f.fieldName IN ('publicationTitle','proceedingsTitle','bookTitle') LIMIT 1) AS venue,
           (SELECT v.value FROM itemData id JOIN fields f ON id.fieldID=f.fieldID JOIN itemDataValues v ON id.valueID=v.valueID WHERE id.itemID=i.itemID AND f.fieldName='DOI') AS doi,
           (SELECT v.value FROM itemData id JOIN fields f ON id.fieldID=f.fieldID JOIN itemDataValues v ON id.valueID=v.valueID WHERE id.itemID=i.itemID AND f.fieldName='abstractNote') AS abstractNote,
           (SELECT v.value FROM itemData id JOIN fields f ON id.fieldID=f.fieldID JOIN itemDataValues v ON id.valueID=v.valueID WHERE id.itemID=i.itemID AND f.fieldName='url') AS url,
           (SELECT pi.key FROM itemAttachments a JOIN items pi ON a.itemID=pi.itemID LEFT JOIN deletedItems da ON pi.itemID=da.itemID
            WHERE a.parentItemID=i.itemID AND da.itemID IS NULL AND a.contentType='application/pdf' AND a.linkMode IN (0,1,2)
            ORDER BY a.itemID ASC LIMIT 1) AS primaryPdfKey,
           (SELECT a.linkMode FROM itemAttachments a JOIN items pi ON a.itemID=pi.itemID LEFT JOIN deletedItems da ON pi.itemID=da.itemID
            WHERE a.parentItemID=i.itemID AND da.itemID IS NULL AND a.contentType='application/pdf' AND a.linkMode IN (0,1,2)
            ORDER BY a.itemID ASC LIMIT 1) AS primaryPdfLinkMode,
           (SELECT a.path FROM itemAttachments a JOIN items pi ON a.itemID=pi.itemID LEFT JOIN deletedItems da ON pi.itemID=da.itemID
            WHERE a.parentItemID=i.itemID AND da.itemID IS NULL AND a.contentType='application/pdf' AND a.linkMode IN (0,1,2)
            ORDER BY a.itemID ASC LIMIT 1) AS primaryPdfPath,
           (SELECT COUNT(*) FROM itemAnnotations an JOIN itemAttachments a ON an.parentItemID=a.itemID LEFT JOIN deletedItems dan ON an.itemID=dan.itemID
            WHERE a.parentItemID=i.itemID AND dan.itemID IS NULL) AS annotationCount,
           (SELECT COUNT(*) FROM itemNotes n LEFT JOIN deletedItems dn ON n.itemID=dn.itemID
            WHERE n.parentItemID=i.itemID AND dn.itemID IS NULL) AS noteCount
         FROM items i
         JOIN itemTypes it ON i.itemTypeID = it.itemTypeID
         LEFT JOIN deletedItems d ON i.itemID = d.itemID
         WHERE i.libraryID = 1
           AND d.itemID IS NULL
           AND it.typeName NOT IN ('attachment', 'note', 'annotation')
         ORDER BY i.dateModified DESC",
    )?;

    let search_lower = filter
        .search
        .as_deref()
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty());
    let tag_filter = filter
        .tag
        .as_deref()
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty());
    let pdf_only = filter.pdf_only.unwrap_or(false);

    struct RawItemRow {
        item_id: i64,
        key: String,
        item_type: String,
        date_added: String,
        date_modified: String,
        title: String,
        raw_date: Option<String>,
        venue: String,
        doi: String,
        abstract_note: String,
        url: String,
        primary_pdf_key: Option<String>,
        primary_pdf_link_mode: Option<i64>,
        primary_pdf_path: Option<String>,
        annotation_count: i64,
        note_count: i64,
    }

    let mut results = Vec::new();
    let rows = stmt.query_map([], |r| {
        Ok(RawItemRow {
            item_id: r.get(0)?,
            key: r.get(1)?,
            item_type: r.get(2)?,
            date_added: r.get(3)?,
            date_modified: r.get(4)?,
            title: r.get::<_, Option<String>>(5)?.unwrap_or_default(),
            raw_date: r.get(6)?,
            venue: r.get::<_, Option<String>>(7)?.unwrap_or_default(),
            doi: r.get::<_, Option<String>>(8)?.unwrap_or_default(),
            abstract_note: r.get::<_, Option<String>>(9)?.unwrap_or_default(),
            url: r.get::<_, Option<String>>(10)?.unwrap_or_default(),
            primary_pdf_key: r.get(11)?,
            primary_pdf_link_mode: r.get(12)?,
            primary_pdf_path: r.get(13)?,
            annotation_count: r.get(14)?,
            note_count: r.get(15)?,
        })
    })?;

    for row in rows {
        let RawItemRow {
            item_id,
            key,
            item_type,
            date_added,
            date_modified,
            title,
            raw_date,
            venue,
            doi,
            abstract_note,
            url,
            primary_pdf_key,
            primary_pdf_link_mode,
            primary_pdf_path,
            annotation_count,
            note_count,
        } = row?;

        // Skip Zotero plugin internal metadata items (e.g. Ethereal/ReadingTime "Addon Item")
        if item_type == "computerProgram" && title.eq_ignore_ascii_case("Addon Item") {
            continue;
        }

        if let Some(ref allowed) = allowed_item_ids {
            if !allowed.contains(&item_id) {
                continue;
            }
        }

        if pdf_only && primary_pdf_key.is_none() {
            continue;
        }

        let authors = creators_map.remove(&item_id).unwrap_or_default();
        let tags = tags_map.remove(&item_id).unwrap_or_default();

        if let Some(ref tf) = tag_filter {
            if !tags.iter().any(|t| t.to_ascii_lowercase() == *tf) {
                continue;
            }
        }

        let year = extract_year(raw_date.as_deref());

        if let Some(ref q) = search_lower {
            let matches = title.to_ascii_lowercase().contains(q)
                || venue.to_ascii_lowercase().contains(q)
                || doi.to_ascii_lowercase().contains(q)
                || year.contains(q)
                || abstract_note.to_ascii_lowercase().contains(q)
                || authors.iter().any(|a| a.to_ascii_lowercase().contains(q))
                || tags.iter().any(|t| t.to_ascii_lowercase().contains(q));
            if !matches {
                continue;
            }
        }

        let primary_pdf_file_path = primary_pdf_key.as_deref().and_then(|pk| {
            resolve_attachment_path(
                &zotero_dir,
                pk,
                primary_pdf_link_mode,
                primary_pdf_path.as_deref(),
            )
            .map(|p| p.to_string_lossy().into_owned())
        });

        let (p_ann, p_note, p_total) = pending_counts.get(&key).copied().unwrap_or((0, 0, 0));

        results.push(ZoteroItemSummary {
            item_id,
            key,
            item_type,
            title: if title.is_empty() {
                "(无标题文献)".to_string()
            } else {
                title
            },
            authors,
            year,
            venue,
            doi,
            abstract_note,
            url,
            tags,
            date_added,
            date_modified,
            primary_pdf_key,
            primary_pdf_file_path,
            annotation_count: (annotation_count + p_ann).max(0),
            note_count: (note_count + p_note).max(0),
            pending_writes_count: p_total,
        });
    }

    let offset = filter.offset.unwrap_or(0);
    let results: Vec<ZoteroItemSummary> = if offset > 0 || filter.limit.is_some() {
        let iter = results.into_iter().skip(offset);
        match filter.limit {
            Some(lim) => iter.take(lim).collect(),
            None => iter.collect(),
        }
    } else {
        results
    };

    Ok(results)
}

pub async fn get_item_detail(state: &AppState, item_key: &str) -> Result<ZoteroItemDetail> {
    let zotero_dir = get_zotero_dir(state)?;
    let snap = ensure_snapshot(state, false).await?;

    let pending_writes = {
        let orion_conn = state.lock_db()?;
        load_pending_writes(&orion_conn, Some(item_key), Some("pending"))?
    };

    let conn = open_snapshot_conn(&snap)?;

    // 1. Load core item metadata
    let (item_id, item_type, date_added, date_modified): (i64, String, String, String) = conn
        .query_row(
            "SELECT i.itemID, it.typeName, i.dateAdded, i.dateModified
             FROM items i
             JOIN itemTypes it ON i.itemTypeID = it.itemTypeID
             LEFT JOIN deletedItems d ON i.itemID = d.itemID
             WHERE i.key = ?1 AND i.libraryID = 1 AND d.itemID IS NULL",
            params![item_key],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .with_context(|| format!("未在 Zotero 库中找到文献 key={item_key}"))?;

    let mut fields_map: HashMap<String, String> = HashMap::new();
    {
        let mut stmt = conn.prepare(
            "SELECT f.fieldName, v.value
             FROM itemData id
             JOIN fields f ON id.fieldID = f.fieldID
             JOIN itemDataValues v ON id.valueID = v.valueID
             WHERE id.itemID = ?1",
        )?;
        let rows = stmt.query_map(params![item_id], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
        })?;
        for r in rows {
            let (k, v) = r?;
            fields_map.insert(k, v);
        }
    }

    let mut authors = Vec::new();
    {
        let mut stmt = conn.prepare(
            "SELECT c.firstName, c.lastName, c.fieldMode
             FROM itemCreators ic
             JOIN creators c ON ic.creatorID = c.creatorID
             WHERE ic.itemID = ?1
             ORDER BY ic.orderIndex ASC",
        )?;
        let rows = stmt.query_map(params![item_id], |r| {
            let first: String = r.get::<_, Option<String>>(0)?.unwrap_or_default();
            let last: String = r.get::<_, Option<String>>(1)?.unwrap_or_default();
            let mode: i64 = r.get::<_, Option<i64>>(2)?.unwrap_or(0);
            let name = if mode == 1 || first.trim().is_empty() {
                last.trim().to_string()
            } else if last.trim().is_empty() {
                first.trim().to_string()
            } else {
                format!("{} {}", first.trim(), last.trim())
            };
            Ok(name)
        })?;
        for r in rows {
            let n = r?;
            if !n.is_empty() {
                authors.push(n);
            }
        }
    }

    let mut tags = Vec::new();
    {
        let mut stmt = conn.prepare(
            "SELECT t.name FROM itemTags it JOIN tags t ON it.tagID = t.tagID
             WHERE it.itemID = ?1 ORDER BY t.name COLLATE NOCASE ASC",
        )?;
        let rows = stmt.query_map(params![item_id], |r| r.get::<_, String>(0))?;
        for r in rows {
            tags.push(r?);
        }
    }

    // 2. Load attachments (filter out linkMode=4 embedded note images)
    let mut attachments = Vec::new();
    {
        let mut stmt = conn.prepare(
            "SELECT i.itemID, i.key, a.linkMode, a.contentType, a.path
             FROM itemAttachments a
             JOIN items i ON a.itemID = i.itemID
             LEFT JOIN deletedItems d ON i.itemID = d.itemID
             WHERE a.parentItemID = ?1 AND d.itemID IS NULL AND IFNULL(a.linkMode, 0) != 4
             ORDER BY CASE WHEN a.contentType = 'application/pdf' THEN 0 ELSE 1 END, i.itemID ASC",
        )?;
        let rows = stmt.query_map(params![item_id], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, Option<i64>>(2)?,
                r.get::<_, Option<String>>(3)?.unwrap_or_default(),
                r.get::<_, Option<String>>(4)?,
            ))
        })?;
        for r in rows {
            let (att_id, att_key, link_mode, content_type, raw_path) = r?;
            let resolved =
                resolve_attachment_path(&zotero_dir, &att_key, link_mode, raw_path.as_deref());
            let exists_on_disk = resolved.as_ref().map(|p| p.exists()).unwrap_or(false);
            let filename = raw_path
                .as_deref()
                .map(|p| p.strip_prefix("storage:").unwrap_or(p))
                .and_then(|p| Path::new(p).file_name().and_then(|f| f.to_str()))
                .unwrap_or(&att_key)
                .to_string();
            let has_fulltext_cache = zotero_dir
                .join("storage")
                .join(&att_key)
                .join(".zotero-ft-cache")
                .exists();

            attachments.push(ZoteroAttachment {
                item_id: att_id,
                key: att_key,
                filename,
                content_type,
                absolute_path: resolved.map(|p| p.to_string_lossy().into_owned()),
                exists_on_disk,
                has_fulltext_cache,
            });
        }
    }

    // 3. Load all annotations across all PDF attachments of this paper
    let pending_deleted_keys: HashSet<String> = pending_writes
        .iter()
        .filter(|pw| pw.write_type == ZoteroPendingWriteType::DeleteAnnotation.as_str())
        .filter_map(|pw| serde_json::from_str::<PendingDeleteAnnotationPayload>(&pw.payload_json).ok())
        .map(|p| p.key)
        .collect();

    let mut annotations = Vec::new();
    {
        let mut stmt = conn.prepare(
            "SELECT
               i.key, i.dateAdded, i.dateModified, i.synced,
               pa.key AS parentAttachmentKey,
               an.type, an.text, an.comment, an.color, an.pageLabel, an.sortIndex, an.position
             FROM itemAnnotations an
             JOIN items i ON an.itemID = i.itemID
             JOIN itemAttachments a ON an.parentItemID = a.itemID
             JOIN items pa ON a.itemID = pa.itemID
             LEFT JOIN deletedItems d ON i.itemID = d.itemID
             LEFT JOIN deletedItems da ON pa.itemID = da.itemID
             WHERE a.parentItemID = ?1 AND d.itemID IS NULL AND da.itemID IS NULL
             ORDER BY an.sortIndex ASC",
        )?;
        let rows = stmt.query_map(params![item_id], |r| {
            let key: String = r.get(0)?;
            let d_add: String = r.get(1)?;
            let d_mod: String = r.get(2)?;
            let synced: i64 = r.get(3)?;
            let parent_att_key: String = r.get(4)?;
            let ann_type_int: i64 = r.get(5)?;
            let text: Option<String> = r.get(6)?;
            let comment: Option<String> = r.get(7)?;
            let color: String = r
                .get::<_, Option<String>>(8)?
                .unwrap_or_else(|| "#ffd400".to_string());
            let page_label: String = r.get::<_, Option<String>>(9)?.unwrap_or_default();
            let sort_index: String = r.get(10)?;
            let pos_raw: String = r.get(11)?;

            let position: ZoteroAnnotationPosition = serde_json::from_str(&pos_raw).unwrap_or(
                ZoteroAnnotationPosition {
                    page_index: 0,
                    rects: Vec::new(),
                },
            );

            Ok(ZoteroAnnotation {
                key,
                pending_write_id: None,
                sync_status: if synced == 1 {
                    "synced".to_string()
                } else {
                    "unsynced_local".to_string()
                },
                parent_attachment_key: parent_att_key,
                annotation_type: annotation_type_int_to_str(ann_type_int).to_string(),
                text,
                comment,
                color,
                page_label,
                sort_index,
                position,
                date_added: d_add,
                date_modified: d_mod,
            })
        })?;
        for r in rows {
            let ann = r?;
            if !pending_deleted_keys.contains(&ann.key) {
                annotations.push(ann);
            }
        }
    }

    // Merge pending local annotations
    for pw in &pending_writes {
        if let Some(ann) = pending_write_to_annotation(pw) {
            annotations.push(ann);
        }
    }
    annotations.sort_by(|a, b| a.sort_index.cmp(&b.sort_index));

    // 4. Load child notes
    let mut notes = Vec::new();
    {
        let mut stmt = conn.prepare(
            "SELECT i.itemID, i.key, i.dateAdded, i.dateModified, i.synced, n.title, n.note
             FROM itemNotes n
             JOIN items i ON n.itemID = i.itemID
             LEFT JOIN deletedItems d ON i.itemID = d.itemID
             WHERE n.parentItemID = ?1 AND d.itemID IS NULL
             ORDER BY i.dateModified DESC",
        )?;
        let rows = stmt.query_map(params![item_id], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, i64>(4)?,
                r.get::<_, Option<String>>(5)?.unwrap_or_default(),
                r.get::<_, Option<String>>(6)?.unwrap_or_default(),
            ))
        })?;
        for r in rows {
            let (note_id, key, d_add, d_mod, synced, title, note_html) = r?;
            let mut note_tags = Vec::new();
            let mut tstmt = conn.prepare(
                "SELECT t.name FROM itemTags it JOIN tags t ON it.tagID = t.tagID WHERE it.itemID = ?1",
            )?;
            let trows = tstmt.query_map(params![note_id], |tr| tr.get::<_, String>(0))?;
            for tr in trows {
                note_tags.push(tr?);
            }
            notes.push(ZoteroNote {
                key,
                pending_write_id: None,
                sync_status: if synced == 1 {
                    "synced".to_string()
                } else {
                    "unsynced_local".to_string()
                },
                parent_item_key: item_key.to_string(),
                title,
                note_html,
                tags: note_tags,
                date_added: d_add,
                date_modified: d_mod,
            });
        }
    }

    // Merge pending local notes (newest first)
    for pw in pending_writes.iter().rev() {
        if let Some(note) = pending_write_to_note(pw) {
            notes.insert(0, note);
        }
    }

    // 5. Primary PDF & fulltext cache excerpt
    let primary_pdf = attachments
        .iter()
        .find(|a| a.content_type == "application/pdf");
    let fulltext_excerpt = primary_pdf
        .and_then(|att| read_fulltext_cache(&zotero_dir, &att.key, 6000));

    let title = fields_map
        .get("title")
        .cloned()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "(无标题文献)".to_string());
    let venue = fields_map
        .get("publicationTitle")
        .or_else(|| fields_map.get("proceedingsTitle"))
        .or_else(|| fields_map.get("bookTitle"))
        .cloned()
        .unwrap_or_default();

    let summary = ZoteroItemSummary {
        item_id,
        key: item_key.to_string(),
        item_type,
        title,
        authors,
        year: extract_year(fields_map.get("date").map(|s| s.as_str())),
        venue,
        doi: fields_map.get("DOI").cloned().unwrap_or_default(),
        abstract_note: fields_map.get("abstractNote").cloned().unwrap_or_default(),
        url: fields_map.get("url").cloned().unwrap_or_default(),
        tags,
        date_added,
        date_modified,
        primary_pdf_key: primary_pdf.map(|a| a.key.clone()),
        primary_pdf_file_path: primary_pdf.and_then(|a| a.absolute_path.clone()),
        annotation_count: annotations.len() as i64,
        note_count: notes.len() as i64,
        pending_writes_count: pending_writes.len() as i64,
    };

    Ok(ZoteroItemDetail {
        summary,
        attachments,
        annotations,
        notes,
        fulltext_excerpt,
    })
}

/// Reads PDF bytes for a Zotero attachment key and returns Base64 string.
/// Safely resolves path from Zotero snapshot (preventing path traversal).
pub async fn read_pdf_base64(state: &AppState, attachment_key: &str) -> Result<String> {
    if !attachment_key
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
    {
        return Err(anyhow!("非法的 Zotero 附件键: {attachment_key}"));
    }

    let zotero_dir = get_zotero_dir(state)?;
    let snap = ensure_snapshot(state, false).await?;
    let conn = open_snapshot_conn(&snap)?;

    let (link_mode, raw_path): (Option<i64>, Option<String>) = conn
        .query_row(
            "SELECT a.linkMode, a.path
             FROM itemAttachments a
             JOIN items i ON a.itemID = i.itemID
             WHERE i.key = ?1",
            params![attachment_key],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .with_context(|| format!("未找到附件记录: {attachment_key}"))?;

    let pdf_path = resolve_attachment_path(
        &zotero_dir,
        attachment_key,
        link_mode,
        raw_path.as_deref(),
    )
    .ok_or_else(|| anyhow!("该附件没有本地 PDF 文件路径 ({attachment_key})"))?;

    if !pdf_path.exists() {
        return Err(anyhow!("本地 PDF 文件不存在: {}", pdf_path.display()));
    }

    let bytes = fs::read(&pdf_path)
        .with_context(|| format!("读取 PDF 失败: {}", pdf_path.display()))?;
    Ok(base64::engine::general_purpose::STANDARD.encode(bytes))
}

/// Reads fulltext context (up to `max_chars`) for Codex paper Q&A.
pub async fn load_paper_fulltext_for_codex(
    state: &AppState,
    attachment_key: &str,
    max_chars: usize,
) -> Option<String> {
    let zotero_dir = get_zotero_dir(state).ok()?;
    read_fulltext_cache(&zotero_dir, attachment_key, max_chars)
}

/// Decodes a base64 or `data:image/...;base64,...` image string and validates magic bytes.
pub fn decode_clip_image_base64(raw: &str) -> Result<(Vec<u8>, &'static str, &'static str)> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(anyhow!("图像数据不能为空"));
    }

    let (hint_mime, b64_part) = if let Some(rest) = trimmed.strip_prefix("data:") {
        let Some((header, data)) = rest.split_once(',') else {
            return Err(anyhow!("无效的 data URL 格式"));
        };
        let mime = header.split(';').next().unwrap_or("").trim().to_ascii_lowercase();
        (Some(mime), data.trim())
    } else {
        (None, trimmed)
    };

    let cleaned: String = b64_part.chars().filter(|c| !c.is_whitespace()).collect();
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(&cleaned)
        .context("解码框选截图 Base64 失败")?;

    if bytes.len() < 16 {
        return Err(anyhow!("截图数据过小，无法保存"));
    }
    if bytes.len() > 15 * 1024 * 1024 {
        return Err(anyhow!("截图体积超过 15MB 限制"));
    }

    let (ext, mime) = if bytes.starts_with(&[0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]) {
        ("png", "image/png")
    } else if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        ("jpg", "image/jpeg")
    } else if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        ("webp", "image/webp")
    } else {
        match hint_mime.as_deref() {
            Some("image/jpeg") | Some("image/jpg") => ("jpg", "image/jpeg"),
            Some("image/webp") => ("webp", "image/webp"),
            Some("image/png") => ("png", "image/png"),
            _ => return Err(anyhow!("不支持的图像格式，仅支持 PNG/JPEG/WebP")),
        }
    };

    Ok((bytes, ext, mime))
}

pub fn save_clip_image_to_dir(
    clips_dir: &Path,
    image_base64: &str,
    prefix: Option<&str>,
) -> Result<(PathBuf, &'static str)> {
    let (bytes, ext, mime) = decode_clip_image_base64(image_base64)?;
    fs::create_dir_all(clips_dir)
        .with_context(|| format!("创建截图目录失败: {}", clips_dir.display()))?;

    let safe_prefix: String = prefix
        .unwrap_or("clip")
        .trim()
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
        .take(24)
        .collect();
    let final_prefix = if safe_prefix.is_empty() {
        "clip".to_string()
    } else {
        safe_prefix
    };

    let filename = format!("{}_{}.{}", final_prefix, Uuid::new_v4(), ext);
    let file_path = clips_dir.join(filename);
    fs::write(&file_path, &bytes)
        .with_context(|| format!("写入框选截图失败: {}", file_path.display()))?;
    Ok((file_path, mime))
}

pub fn resolve_media_clips_dir(state: &AppState) -> PathBuf {
    state
        .db_path
        .parent()
        .map(|p| p.join("media").join("clips"))
        .unwrap_or_else(|| state.cache_dir.join("clips"))
}

/// Persists a cropped PDF region PNG/JPEG into persistent `<data_dir>/media/clips/`.
pub fn save_clip_image(state: &AppState, input: SaveClipImageInput) -> Result<SaveClipImageResult> {
    let clips_dir = resolve_media_clips_dir(state);
    let (file_path, _) =
        save_clip_image_to_dir(&clips_dir, &input.image_base64, input.prefix.as_deref())?;
    Ok(SaveClipImageResult {
        file_path: file_path.to_string_lossy().into_owned(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_extract_year_zotero_formats() {
        assert_eq!(extract_year(Some("2025-10-15 2025-10-15")), "2025");
        assert_eq!(extract_year(Some("2022-01-00 2022-01")), "2022");
        assert_eq!(extract_year(Some("1986-11-00 1986-11")), "1986");
        assert_eq!(extract_year(Some("02/2024")), "2024");
        assert_eq!(extract_year(None), "");
    }

    #[test]
    fn test_annotation_type_mapping() {
        assert_eq!(annotation_type_int_to_str(1), "highlight");
        assert_eq!(annotation_type_int_to_str(3), "image");
        assert_eq!(annotation_type_int_to_str(5), "underline");
        assert_eq!(annotation_type_str_to_int("highlight"), 1);
        assert_eq!(annotation_type_str_to_int("underline"), 5);
        assert_eq!(annotation_type_str_to_int("note"), 2);
    }

    #[test]
    fn test_save_clip_image_valid_and_invalid() {
        // Minimal valid 1x1 transparent PNG
        let png_b64 = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
        let dir = std::env::temp_dir().join(format!("orion_clip_test_{}", Uuid::new_v4()));
        let (path, mime) = save_clip_image_to_dir(&dir, png_b64, Some("pdf_p1")).unwrap();
        assert_eq!(mime, "image/png");
        assert!(path.exists());
        assert!(path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap()
            .starts_with("pdf_p1_"));
        let _ = fs::remove_dir_all(&dir);

        assert!(decode_clip_image_base64("").is_err());
        assert!(decode_clip_image_base64("not-base64!!!").is_err());
    }
}
