use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::time::Duration;

use anyhow::{anyhow, Context, Result};
use chrono::Utc;
use rusqlite::{params, Connection, ErrorCode, OpenFlags, OptionalExtension};
use serde_json::json;
use uuid::Uuid;

use crate::db;
use crate::state::AppState;
use crate::zotero_models::{
    CreateAnnotationInput, CreateNoteInput, DeleteAnnotationInput, DeleteAnnotationResult,
    PendingAnnotationPayload, PendingDeleteAnnotationPayload, PendingNotePayload,
    UpdateAnnotationInput, ZoteroAnnotation, ZoteroAnnotationPosition, ZoteroFlushResult,
    ZoteroNote, ZoteroPendingWrite, ZoteroPendingWriteType,
};
use crate::zotero_service;

const ZOTERO_KEY_ALPHABET: &[u8; 32] = b"23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
const MAX_ORION_BACKUPS: usize = 5;

// ============================================================
// Pure Formatting, Key Generation & Backup Utilities
// ============================================================

pub fn now_zotero_utc() -> String {
    Utc::now().format("%Y-%m-%d %H:%M:%S").to_string()
}

/// Generates an 8-char uppercase Zotero key from Zotero's unambiguous 32-char Base32 alphabet.
/// Uses OS CSPRNG via `Uuid::new_v4()` with zero modulo bias (`256 % 32 == 0`).
pub fn generate_zotero_key_raw() -> String {
    let bytes = Uuid::new_v4();
    bytes.as_bytes()[..8]
        .iter()
        .map(|&b| ZOTERO_KEY_ALPHABET[(b & 0x1F) as usize] as char)
        .collect()
}

pub fn generate_unique_zotero_key(conn: &Connection, library_id: i64) -> Result<String> {
    for _ in 0..64 {
        let key = generate_zotero_key_raw();
        let exists: bool = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM items WHERE libraryID = ?1 AND key = ?2)",
            params![library_id, &key],
            |r| r.get(0),
        )?;
        if !exists {
            return Ok(key);
        }
    }
    Err(anyhow!("无法生成唯一的 Zotero 8 位对象键"))
}

/// Computes Zotero 7 `itemAnnotations.sortIndex`: `PPPPP|CCCCCC|TTTTT`
/// - `PPPPP`: 5-digit 0-based page index
/// - `CCCCCC`: 6-digit char offset on page (000000 if unknown)
/// - `TTTTT`: 5-digit top-down Y offset (`round(page_height_pt - max_y)`) so reading order sorts top-to-bottom.
pub fn compute_sort_index(
    page_index: i64,
    char_offset: Option<u32>,
    page_height_pt: f64,
    position: &ZoteroAnnotationPosition,
) -> String {
    let page = page_index.clamp(0, 99_999) as u32;
    let char_off = char_offset.unwrap_or(0).min(999_999);
    let max_y = position
        .rects
        .iter()
        .map(|r| r[1].max(r[3]))
        .fold(f64::NEG_INFINITY, f64::max);

    let top_offset = if max_y.is_finite() && page_height_pt > 0.0 {
        (page_height_pt - max_y).round().clamp(0.0, 99_999.0) as u32
    } else {
        0
    };

    format!("{page:05}|{char_off:06}|{top_offset:05}")
}

fn escape_html(input: &str) -> String {
    let mut out = String::with_capacity(input.len() + 16);
    for ch in input.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            _ => out.push(ch),
        }
    }
    out
}

fn format_inline_markdown(line: &str) -> String {
    let escaped = escape_html(line);
    // Bold **text**
    let mut result = String::new();
    let mut rest = escaped.as_str();
    while let Some(start) = rest.find("**") {
        result.push_str(&rest[..start]);
        let after = &rest[start + 2..];
        if let Some(end) = after.find("**") {
            result.push_str("<strong>");
            result.push_str(&after[..end]);
            result.push_str("</strong>");
            rest = &after[end + 2..];
        } else {
            result.push_str("**");
            rest = after;
        }
    }
    result.push_str(rest);
    result
}

fn markdown_to_simple_html(md: &str) -> String {
    let mut html = String::new();
    let mut in_ul = false;
    let mut in_code = false;
    let mut code_buf = String::new();

    for raw_line in md.lines() {
        let trimmed = raw_line.trim();
        if trimmed.starts_with("```") {
            if in_ul {
                html.push_str("</ul>");
                in_ul = false;
            }
            if in_code {
                html.push_str("<pre><code>");
                html.push_str(&escape_html(&code_buf));
                html.push_str("</code></pre>");
                code_buf.clear();
                in_code = false;
            } else {
                in_code = true;
            }
            continue;
        }

        if in_code {
            code_buf.push_str(raw_line);
            code_buf.push('\n');
            continue;
        }

        if trimmed.is_empty() {
            if in_ul {
                html.push_str("</ul>");
                in_ul = false;
            }
            continue;
        }

        if let Some(item) = trimmed
            .strip_prefix("- ")
            .or_else(|| trimmed.strip_prefix("* "))
            .or_else(|| trimmed.strip_prefix("• "))
        {
            if !in_ul {
                html.push_str("<ul>");
                in_ul = true;
            }
            html.push_str("<li>");
            html.push_str(&format_inline_markdown(item));
            html.push_str("</li>");
            continue;
        }

        if in_ul {
            html.push_str("</ul>");
            in_ul = false;
        }

        if let Some(h) = trimmed.strip_prefix("### ") {
            html.push_str("<h3>");
            html.push_str(&format_inline_markdown(h));
            html.push_str("</h3>");
        } else if let Some(h) = trimmed.strip_prefix("## ") {
            html.push_str("<h2>");
            html.push_str(&format_inline_markdown(h));
            html.push_str("</h2>");
        } else if let Some(h) = trimmed.strip_prefix("# ") {
            html.push_str("<h1>");
            html.push_str(&format_inline_markdown(h));
            html.push_str("</h1>");
        } else if let Some(q) = trimmed.strip_prefix("> ") {
            html.push_str("<blockquote><p>");
            html.push_str(&format_inline_markdown(q));
            html.push_str("</p></blockquote>");
        } else {
            html.push_str("<p>");
            html.push_str(&format_inline_markdown(trimmed));
            html.push_str("</p>");
        }
    }

    if in_ul {
        html.push_str("</ul>");
    }
    if in_code {
        html.push_str("<pre><code>");
        html.push_str(&escape_html(&code_buf));
        html.push_str("</code></pre>");
    }
    if html.is_empty() {
        html.push_str("<p></p>");
    }
    html
}

/// Wraps note content into the exact Zotero 7 ProseMirror HTML envelope (`zotero-note znv1`).
pub fn wrap_zotero_note_html(title: &str, content: &str, is_html: bool) -> (String, String) {
    let clean_title: String = title
        .trim()
        .replace(['\r', '\n'], " ")
        .chars()
        .take(120)
        .collect();

    let body_inner = if is_html {
        let t = content.trim();
        if t.contains("class=\"zotero-note znv1\"") {
            return (
                if clean_title.is_empty() {
                    "Orion 笔记".to_string()
                } else {
                    clean_title
                },
                t.to_string(),
            );
        }
        t.to_string()
    } else {
        markdown_to_simple_html(content)
    };

    let escaped_title = escape_html(&clean_title);
    let trimmed_body = body_inner.trim_start();
    let already_has_title_heading = !escaped_title.is_empty()
        && (trimmed_body.starts_with(&format!("<h1>{escaped_title}</h1>"))
            || trimmed_body.starts_with(&format!("<h2>{escaped_title}</h2>")));

    let heading_html = if !escaped_title.is_empty() && !already_has_title_heading {
        format!("<h2>{escaped_title}</h2>")
    } else {
        String::new()
    };

    let wrapped = format!(
        r#"<div class="zotero-note znv1"><div data-schema-version="9">{heading_html}{body_inner}</div></div>"#
    );

    let effective_title = if !clean_title.is_empty() {
        clean_title
    } else {
        content
            .lines()
            .find(|l| !l.trim().is_empty())
            .unwrap_or("Orion 笔记")
            .trim()
            .chars()
            .take(120)
            .collect()
    };

    (effective_title, wrapped)
}

/// Creates a timestamped pre-write backup of `zotero.sqlite` and retains at most 5 Orion backups.
pub fn ensure_session_backup(zotero_dir: &Path, backed_up_flag: &std::sync::atomic::AtomicBool) -> Result<Option<PathBuf>> {
    if backed_up_flag.load(Ordering::SeqCst) {
        return Ok(None);
    }
    let live_db = zotero_dir.join("zotero.sqlite");
    if !live_db.exists() {
        return Err(anyhow!("Zotero 数据库不存在: {}", live_db.display()));
    }

    let stamp = Utc::now().format("%Y%m%d-%H%M%S");
    let backup_path = zotero_dir.join(format!("zotero.sqlite.orion-backup-{stamp}.bak"));
    fs::copy(&live_db, &backup_path).with_context(|| {
        format!(
            "创建 Zotero 写前备份失败: {} -> {}",
            live_db.display(),
            backup_path.display()
        )
    })?;

    // Prune older Orion backups, retaining MAX_ORION_BACKUPS newest
    if let Ok(entries) = fs::read_dir(zotero_dir) {
        let mut backups: Vec<PathBuf> = entries
            .flatten()
            .map(|e| e.path())
            .filter(|p| {
                p.file_name()
                    .and_then(|n| n.to_str())
                    .map(|n| n.starts_with("zotero.sqlite.orion-backup-") && n.ends_with(".bak"))
                    .unwrap_or(false)
            })
            .collect();
        backups.sort();
        if backups.len() > MAX_ORION_BACKUPS {
            let to_remove = backups.len() - MAX_ORION_BACKUPS;
            for old in backups.into_iter().take(to_remove) {
                let _ = fs::remove_file(old);
            }
        }
    }

    backed_up_flag.store(true, Ordering::SeqCst);
    Ok(Some(backup_path))
}

fn is_sqlite_lock_err(err: &anyhow::Error) -> bool {
    if let Some(rusqlite::Error::SqliteFailure(ffi, _)) = err.downcast_ref::<rusqlite::Error>() {
        return matches!(
            ffi.code,
            ErrorCode::DatabaseBusy | ErrorCode::DatabaseLocked
        );
    }
    let msg = err.to_string().to_ascii_lowercase();
    msg.contains("database is locked") || msg.contains("database table is locked") || msg.contains("busy")
}

// ============================================================
// Low-Level Direct SQLite Write Primitives (tested on temp DB!)
// ============================================================

fn attach_tags_tx(conn: &Connection, item_id: i64, tags: &[String]) -> Result<()> {
    for raw in tags {
        let tag = raw.trim();
        if tag.is_empty() {
            continue;
        }
        let norm = tag.to_lowercase();
        conn.execute(
            "INSERT OR IGNORE INTO tags (name, nameNormalized) VALUES (?1, ?2)",
            params![tag, norm],
        )?;
        conn.execute(
            "INSERT OR IGNORE INTO itemTags (itemID, tagID, type)
             SELECT ?1, tagID, 0 FROM tags WHERE name = ?2",
            params![item_id, tag],
        )?;
    }
    Ok(())
}

/// Inserts a native Zotero 7 PDF annotation directly into an open SQLite connection (inside an active tx).
/// Verified invariants:
/// - `items`: `version = 0, synced = 0, clientVersion = 0`, UTC timestamps
/// - `itemAnnotations`: `parentItemID` = attachment `itemID`, `isExternal = 0`
/// - ZERO `itemData` rows, ZERO `syncCache` rows
pub fn insert_annotation_in_tx(
    conn: &Connection,
    payload: &PendingAnnotationPayload,
) -> Result<(String, String)> {
    let ann_item_type_id: i64 = conn
        .query_row(
            "SELECT itemTypeID FROM itemTypes WHERE typeName = 'annotation'",
            [],
            |r| r.get(0),
        )
        .context("Zotero 数据库缺少 annotation itemType")?;

    let (parent_attachment_id, library_id): (i64, i64) = conn
        .query_row(
            "SELECT a.itemID, i.libraryID
             FROM itemAttachments a
             JOIN items i ON a.itemID = i.itemID
             WHERE i.key = ?1",
            params![&payload.parent_attachment_key],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .with_context(|| {
            format!(
                "Zotero 数据库中未找到 PDF 附件 key={}",
                payload.parent_attachment_key
            )
        })?;

    let key = generate_unique_zotero_key(conn, library_id)?;
    let now = now_zotero_utc();

    conn.execute(
        "INSERT INTO items (
           itemTypeID, dateAdded, dateModified, clientDateModified,
           libraryID, key, version, synced, clientVersion
         ) VALUES (?1, ?2, ?2, ?2, ?3, ?4, 0, 0, 0)",
        params![ann_item_type_id, &now, library_id, &key],
    )?;
    let new_item_id = conn.last_insert_rowid();

    let type_int = zotero_service::annotation_type_str_to_int(&payload.annotation_type);
    let pos_json = serde_json::to_string(&payload.position)?;
    let text_norm = payload.text.as_deref().map(|s| s.to_lowercase());
    let comment_norm = payload.comment.as_deref().map(|s| s.to_lowercase());

    conn.execute(
        "INSERT INTO itemAnnotations (
           itemID, parentItemID, type, authorName, text, comment, color,
           pageLabel, sortIndex, position, isExternal, textNormalized, commentNormalized
         ) VALUES (?1, ?2, ?3, NULL, ?4, ?5, ?6, ?7, ?8, ?9, 0, ?10, ?11)",
        params![
            new_item_id,
            parent_attachment_id,
            type_int,
            payload.text.as_deref(),
            payload.comment.as_deref(),
            &payload.color,
            &payload.page_label,
            &payload.sort_index,
            pos_json,
            text_norm.as_deref(),
            comment_norm.as_deref(),
        ],
    )?;

    attach_tags_tx(conn, new_item_id, &payload.tags)?;

    Ok((key, now))
}

/// Inserts a native Zotero 7 child note directly into an open SQLite connection (inside an active tx).
/// Verified invariants:
/// - `items`: `version = 0, synced = 0, clientVersion = 0`, UTC timestamps
/// - `itemNotes`: `parentItemID` = bibliographic parent paper `itemID`
/// - ZERO `itemData` rows, ZERO `syncCache` rows
pub fn insert_note_in_tx(conn: &Connection, payload: &PendingNotePayload) -> Result<(String, String)> {
    let note_item_type_id: i64 = conn
        .query_row(
            "SELECT itemTypeID FROM itemTypes WHERE typeName = 'note'",
            [],
            |r| r.get(0),
        )
        .context("Zotero 数据库缺少 note itemType")?;

    let (parent_item_id, library_id): (i64, i64) = conn
        .query_row(
            "SELECT itemID, libraryID FROM items WHERE key = ?1",
            params![&payload.parent_item_key],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .with_context(|| {
            format!(
                "Zotero 数据库中未找到父文献 key={}",
                payload.parent_item_key
            )
        })?;

    let key = generate_unique_zotero_key(conn, library_id)?;
    let now = now_zotero_utc();

    conn.execute(
        "INSERT INTO items (
           itemTypeID, dateAdded, dateModified, clientDateModified,
           libraryID, key, version, synced, clientVersion
         ) VALUES (?1, ?2, ?2, ?2, ?3, ?4, 0, 0, 0)",
        params![note_item_type_id, &now, library_id, &key],
    )?;
    let new_item_id = conn.last_insert_rowid();

    conn.execute(
        "INSERT INTO itemNotes (itemID, parentItemID, note, title) VALUES (?1, ?2, ?3, ?4)",
        params![new_item_id, parent_item_id, &payload.note_html, &payload.title],
    )?;

    attach_tags_tx(conn, new_item_id, &payload.tags)?;

    Ok((key, now))
}

/// Safely deletes a Zotero 7 PDF annotation inside an active SQLite transaction.
/// - Local-only unsynced annotations (`version == 0 && synced == 0`): cleanly cascade-delete from `itemTags`, `itemAnnotations`, and `items`.
/// - Synced annotations (`version > 0 || synced != 0`): Zotero-native soft-delete via `deletedItems` + `items.synced = 0`, preserving full Zotero cloud sync consistency.
pub fn delete_annotation_in_tx(conn: &Connection, key: &str) -> Result<bool> {
    let existing: Option<(i64, i64, i64)> = conn
        .query_row(
            "SELECT i.itemID, i.version, i.synced
             FROM items i
             JOIN itemAnnotations an ON i.itemID = an.itemID
             LEFT JOIN deletedItems d ON i.itemID = d.itemID
             WHERE i.key = ?1 AND d.itemID IS NULL",
            params![key],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()?;

    let Some((item_id, version, synced)) = existing else {
        return Ok(false);
    };

    if version == 0 && synced == 0 {
        conn.execute("DELETE FROM itemTags WHERE itemID = ?1", params![item_id])?;
        conn.execute(
            "DELETE FROM itemAnnotations WHERE itemID = ?1",
            params![item_id],
        )?;
        conn.execute("DELETE FROM items WHERE itemID = ?1", params![item_id])?;
    } else {
        let now = now_zotero_utc();
        conn.execute(
            "INSERT OR IGNORE INTO deletedItems (itemID, dateDeleted) VALUES (?1, ?2)",
            params![item_id, &now],
        )?;
        conn.execute(
            "UPDATE items SET synced = 0, dateModified = ?1, clientDateModified = ?1 WHERE itemID = ?2",
            params![&now, item_id],
        )?;
    }

    Ok(true)
}

fn open_live_zotero_rw(db_path: &Path) -> Result<Connection> {
    let conn = Connection::open_with_flags(
        db_path,
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .with_context(|| format!("无法以读写模式打开 Zotero 数据库: {}", db_path.display()))?;
    conn.execute_batch("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 1000;")?;
    Ok(conn)
}

fn finalize_wal_checkpoint(conn: &Connection) {
    let _ = conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);");
}

// ============================================================
// Optional Zotero Web API v3 Live Write Path
// ============================================================

struct WebApiCreds {
    user_id: String,
    api_key: String,
}

fn load_web_api_creds(state: &AppState) -> Result<Option<WebApiCreds>> {
    let conn = state.lock_db()?;
    let enabled = db::get_setting(&conn, "zotero_web_api_enabled")?
        .map(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "true" | "1"))
        .unwrap_or(false);
    if !enabled {
        return Ok(None);
    }
    let user_id = db::get_setting(&conn, "zotero_user_id")?
        .unwrap_or_default()
        .trim()
        .to_string();
    let api_key = db::get_setting(&conn, "zotero_api_key")?
        .unwrap_or_default()
        .trim()
        .to_string();
    if user_id.is_empty() || api_key.is_empty() {
        return Ok(None);
    }
    Ok(Some(WebApiCreds { user_id, api_key }))
}

async fn web_api_create_annotation(
    creds: &WebApiCreds,
    payload: &PendingAnnotationPayload,
) -> Result<String> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(15))
        .build()?;
    let url = format!("https://api.zotero.org/users/{}/items", creds.user_id);
    let pos_json = serde_json::to_string(&payload.position)?;
    let tags: Vec<serde_json::Value> = payload.tags.iter().map(|t| json!({ "tag": t })).collect();

    let body = json!([{
        "itemType": "annotation",
        "parentItem": payload.parent_attachment_key,
        "annotationType": payload.annotation_type,
        "annotationText": payload.text.as_deref().unwrap_or(""),
        "annotationComment": payload.comment.as_deref().unwrap_or(""),
        "annotationColor": payload.color,
        "annotationPageLabel": payload.page_label,
        "annotationSortIndex": payload.sort_index,
        "annotationPosition": pos_json,
        "tags": tags
    }]);

    let resp = client
        .post(&url)
        .header("Zotero-API-Key", &creds.api_key)
        .header("Zotero-API-Version", "3")
        .json(&body)
        .send()
        .await?;

    if !resp.status().is_success() {
        return Err(anyhow!("Zotero Web API 返回错误状态码 {}", resp.status()));
    }
    let parsed: serde_json::Value = resp.json().await?;
    let key = parsed["success"]["0"]
        .as_str()
        .ok_or_else(|| anyhow!("Zotero Web API 未返回新建批注 key"))?;
    Ok(key.to_string())
}

async fn web_api_create_note(creds: &WebApiCreds, payload: &PendingNotePayload) -> Result<String> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(15))
        .build()?;
    let url = format!("https://api.zotero.org/users/{}/items", creds.user_id);
    let tags: Vec<serde_json::Value> = payload.tags.iter().map(|t| json!({ "tag": t })).collect();

    let body = json!([{
        "itemType": "note",
        "parentItem": payload.parent_item_key,
        "note": payload.note_html,
        "tags": tags
    }]);

    let resp = client
        .post(&url)
        .header("Zotero-API-Key", &creds.api_key)
        .header("Zotero-API-Version", "3")
        .json(&body)
        .send()
        .await?;

    if !resp.status().is_success() {
        return Err(anyhow!("Zotero Web API 返回错误状态码 {}", resp.status()));
    }
    let parsed: serde_json::Value = resp.json().await?;
    let key = parsed["success"]["0"]
        .as_str()
        .ok_or_else(|| anyhow!("Zotero Web API 未返回新建笔记 key"))?;
    Ok(key.to_string())
}

async fn web_api_delete_annotation(creds: &WebApiCreds, key: &str) -> Result<()> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(15))
        .build()?;
    let url = format!("https://api.zotero.org/users/{}/items/{}", creds.user_id, key);

    let get_resp = client
        .get(&url)
        .header("Zotero-API-Key", &creds.api_key)
        .header("Zotero-API-Version", "3")
        .send()
        .await?;

    if get_resp.status().as_u16() == 404 {
        return Ok(());
    }
    if !get_resp.status().is_success() {
        return Err(anyhow!(
            "Zotero Web API 查询批注版本失败 ({})",
            get_resp.status()
        ));
    }

    let version_hdr = get_resp
        .headers()
        .get("Last-Modified-Version")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);

    let version = if let Some(v) = version_hdr {
        v
    } else {
        let parsed: serde_json::Value = get_resp.json().await?;
        parsed["version"]
            .as_i64()
            .map(|n| n.to_string())
            .unwrap_or_else(|| "0".to_string())
    };

    let del_resp = client
        .delete(&url)
        .header("Zotero-API-Key", &creds.api_key)
        .header("Zotero-API-Version", "3")
        .header("If-Unmodified-Since-Version", &version)
        .send()
        .await?;

    let status = del_resp.status();
    if status.is_success() || status.as_u16() == 404 {
        Ok(())
    } else {
        Err(anyhow!("Zotero Web API 删除批注失败 ({status})"))
    }
}

// ============================================================
// Pending Queue Persistence
// ============================================================

fn enqueue_pending_write(
    state: &AppState,
    write_type: &str,
    target_item_key: &str,
    target_attachment_key: Option<&str>,
    payload_json: &str,
) -> Result<(String, String)> {
    let id = Uuid::new_v4().to_string();
    let now = db::now_iso();
    let conn = state.lock_db()?;
    conn.execute(
        "INSERT INTO zotero_pending_writes (
           id, write_type, target_item_key, target_attachment_key, payload_json,
           status, zotero_created_key, error_message, created_at, synced_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, 'pending', NULL, NULL, ?6, NULL)",
        params![
            &id,
            write_type,
            target_item_key,
            target_attachment_key,
            payload_json,
            &now
        ],
    )?;
    Ok((id, now))
}

// ============================================================
// Public Safe Write-Back API
// ============================================================

pub async fn create_annotation(
    state: &AppState,
    input: CreateAnnotationInput,
) -> Result<ZoteroAnnotation> {
    let sort_index = compute_sort_index(
        input.position.page_index,
        input.char_offset,
        input.page_height_pt,
        &input.position,
    );

    let payload = PendingAnnotationPayload {
        parent_item_key: input.parent_item_key.clone(),
        parent_attachment_key: input.parent_attachment_key.clone(),
        annotation_type: input.annotation_type.clone(),
        text: input.text.clone(),
        comment: input.comment.clone(),
        color: if input.color.trim().is_empty() {
            "#ffd400".to_string()
        } else {
            input.color.clone()
        },
        page_label: if input.page_label.trim().is_empty() {
            (input.position.page_index + 1).to_string()
        } else {
            input.page_label.clone()
        },
        sort_index: sort_index.clone(),
        position: input.position.clone(),
        tags: input.tags.unwrap_or_default(),
    };

    // Path 1: Optional Zotero Web API v3 (works even while Zotero Desktop is running)
    if let Some(creds) = load_web_api_creds(state)? {
        if let Ok(created_key) = web_api_create_annotation(&creds, &payload).await {
            let now = db::now_iso();
            return Ok(ZoteroAnnotation {
                key: created_key,
                pending_write_id: None,
                sync_status: "synced".to_string(),
                parent_attachment_key: payload.parent_attachment_key,
                annotation_type: payload.annotation_type,
                text: payload.text,
                comment: payload.comment,
                color: payload.color,
                page_label: payload.page_label,
                sort_index: payload.sort_index,
                position: payload.position,
                date_added: now.clone(),
                date_modified: now,
            });
        }
    }

    // Path 2: Safe Direct Local SQLite Write-Back (ONLY when Zotero Desktop is closed & unlocked)
    let _guard = state.zotero_lock.lock().await;
    let zotero_dir = zotero_service::get_zotero_dir(state)?;
    let live_db = zotero_dir.join("zotero.sqlite");
    let zotero_running =
        zotero_service::is_zotero_process_running() || zotero_service::probe_zotero_local_api().await;

    if !zotero_running && live_db.exists() {
        let direct_attempt: Result<(String, String)> = (|| {
            let _ = ensure_session_backup(&zotero_dir, &state.zotero_backed_up)?;
            let conn = open_live_zotero_rw(&live_db)?;
            conn.execute_batch("BEGIN IMMEDIATE;")?;
            let res = insert_annotation_in_tx(&conn, &payload);
            match res {
                Ok(pair) => {
                    conn.execute_batch("COMMIT;")?;
                    finalize_wal_checkpoint(&conn);
                    Ok(pair)
                }
                Err(e) => {
                    let _ = conn.execute_batch("ROLLBACK;");
                    Err(e)
                }
            }
        })();

        match direct_attempt {
            Ok((key, now)) => {
                zotero_service::invalidate_snapshot_cache(&state.cache_dir);
                return Ok(ZoteroAnnotation {
                    key,
                    pending_write_id: None,
                    sync_status: "synced".to_string(),
                    parent_attachment_key: payload.parent_attachment_key,
                    annotation_type: payload.annotation_type,
                    text: payload.text,
                    comment: payload.comment,
                    color: payload.color,
                    page_label: payload.page_label,
                    sort_index: payload.sort_index,
                    position: payload.position,
                    date_added: now.clone(),
                    date_modified: now,
                });
            }
            Err(e) if is_sqlite_lock_err(&e) => {
                // Fall through cleanly to Path 3 pending queue
            }
            Err(e) => return Err(e),
        }
    }

    // Path 3: Safe Pending Write Queue in orion.db
    let payload_json = serde_json::to_string(&payload)?;
    let (pw_id, created_at) = enqueue_pending_write(
        state,
        "annotation",
        &payload.parent_item_key,
        Some(&payload.parent_attachment_key),
        &payload_json,
    )?;

    Ok(ZoteroAnnotation {
        key: format!("pending:{pw_id}"),
        pending_write_id: Some(pw_id),
        sync_status: "pending".to_string(),
        parent_attachment_key: payload.parent_attachment_key,
        annotation_type: payload.annotation_type,
        text: payload.text,
        comment: payload.comment,
        color: payload.color,
        page_label: payload.page_label,
        sort_index: payload.sort_index,
        position: payload.position,
        date_added: created_at.clone(),
        date_modified: created_at,
    })
}

pub async fn update_annotation(
    state: &AppState,
    input: UpdateAnnotationInput,
) -> Result<ZoteroAnnotation> {
    let pending_id = input
        .pending_write_id
        .clone()
        .or_else(|| input.key.strip_prefix("pending:").map(|s| s.to_string()));

    // Case A: Pending write inside orion.db -> freely editable at any time!
    if let Some(pw_id) = pending_id {
        let conn = state.lock_db()?;
        let (payload_json, created_at): (String, String) = conn
            .query_row(
                "SELECT payload_json, created_at FROM zotero_pending_writes
                 WHERE id = ?1 AND write_type = 'annotation' AND status = 'pending'",
                params![&pw_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .context("未找到待回写的本地批注记录")?;

        let mut payload: PendingAnnotationPayload = serde_json::from_str(&payload_json)?;
        if let Some(comment) = input.comment {
            payload.comment = Some(comment);
        }
        if let Some(color) = input.color {
            if !color.trim().is_empty() {
                payload.color = color;
            }
        }
        let updated_json = serde_json::to_string(&payload)?;
        conn.execute(
            "UPDATE zotero_pending_writes SET payload_json = ?1 WHERE id = ?2",
            params![&updated_json, &pw_id],
        )?;

        return Ok(ZoteroAnnotation {
            key: format!("pending:{pw_id}"),
            pending_write_id: Some(pw_id),
            sync_status: "pending".to_string(),
            parent_attachment_key: payload.parent_attachment_key,
            annotation_type: payload.annotation_type,
            text: payload.text,
            comment: payload.comment,
            color: payload.color,
            page_label: payload.page_label,
            sort_index: payload.sort_index,
            position: payload.position,
            date_added: created_at,
            date_modified: db::now_iso(),
        });
    }

    // Case B: Existing Zotero DB annotation -> only allowed when Zotero Desktop is closed
    let _guard = state.zotero_lock.lock().await;
    let zotero_running =
        zotero_service::is_zotero_process_running() || zotero_service::probe_zotero_local_api().await;
    if zotero_running {
        return Err(anyhow!(
            "Zotero 正在运行，为防止数据库冲突，请先关闭 Zotero 后再编辑已同步批注"
        ));
    }

    let zotero_dir = zotero_service::get_zotero_dir(state)?;
    let live_db = zotero_dir.join("zotero.sqlite");
    let _ = ensure_session_backup(&zotero_dir, &state.zotero_backed_up)?;

    let conn = open_live_zotero_rw(&live_db)?;
    conn.execute_batch("BEGIN IMMEDIATE;")?;

    let update_res: Result<ZoteroAnnotation> = (|| {
        let (
            item_id,
            parent_att_key,
            ann_type_int,
            text,
            old_comment,
            old_color,
            page_label,
            sort_index,
            pos_raw,
            date_added,
        ): (
            i64,
            String,
            i64,
            Option<String>,
            Option<String>,
            String,
            String,
            String,
            String,
            String,
        ) = conn
            .query_row(
                "SELECT i.itemID, pa.key, an.type, an.text, an.comment, IFNULL(an.color,'#ffd400'),
                        IFNULL(an.pageLabel,''), an.sortIndex, an.position, i.dateAdded
                 FROM itemAnnotations an
                 JOIN items i ON an.itemID = i.itemID
                 JOIN items pa ON an.parentItemID = pa.itemID
                 WHERE i.key = ?1",
                params![&input.key],
                |r| {
                    Ok((
                        r.get(0)?,
                        r.get(1)?,
                        r.get(2)?,
                        r.get(3)?,
                        r.get(4)?,
                        r.get(5)?,
                        r.get(6)?,
                        r.get(7)?,
                        r.get(8)?,
                        r.get(9)?,
                    ))
                },
            )
            .with_context(|| format!("未找到 Zotero 批注 key={}", input.key))?;

        let new_comment = input.comment.or(old_comment);
        let new_color = input
            .color
            .filter(|c| !c.trim().is_empty())
            .unwrap_or(old_color);
        let comment_norm = new_comment.as_deref().map(|s| s.to_lowercase());
        let now = now_zotero_utc();

        conn.execute(
            "UPDATE itemAnnotations SET comment = ?1, commentNormalized = ?2, color = ?3 WHERE itemID = ?4",
            params![new_comment.as_deref(), comment_norm.as_deref(), &new_color, item_id],
        )?;
        conn.execute(
            "UPDATE items SET synced = 0, dateModified = ?1, clientDateModified = ?1 WHERE itemID = ?2",
            params![&now, item_id],
        )?;

        let position: ZoteroAnnotationPosition = serde_json::from_str(&pos_raw).unwrap_or(
            ZoteroAnnotationPosition {
                page_index: 0,
                rects: Vec::new(),
            },
        );

        Ok(ZoteroAnnotation {
            key: input.key.clone(),
            pending_write_id: None,
            sync_status: "unsynced_local".to_string(),
            parent_attachment_key: parent_att_key,
            annotation_type: zotero_service::annotation_type_int_to_str(ann_type_int).to_string(),
            text,
            comment: new_comment,
            color: new_color,
            page_label,
            sort_index,
            position,
            date_added,
            date_modified: now,
        })
    })();

    match update_res {
        Ok(ann) => {
            conn.execute_batch("COMMIT;")?;
            finalize_wal_checkpoint(&conn);
            zotero_service::invalidate_snapshot_cache(&state.cache_dir);
            Ok(ann)
        }
        Err(e) => {
            let _ = conn.execute_batch("ROLLBACK;");
            Err(e)
        }
    }
}

pub async fn delete_annotation(
    state: &AppState,
    input: DeleteAnnotationInput,
) -> Result<DeleteAnnotationResult> {
    let trimmed_key = input.key.trim().to_string();
    if trimmed_key.is_empty() {
        return Err(anyhow!("批注 key 不能为空"));
    }

    let pending_id = input
        .pending_write_id
        .clone()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| trimmed_key.strip_prefix("pending:").map(|s| s.to_string()));

    // Case A: Pending local annotation -> cancel directly in orion.db
    if let Some(pw_id) = pending_id {
        delete_pending_write(state, &pw_id)?;
        return Ok(DeleteAnnotationResult {
            deleted_key: trimmed_key,
            mode: "cancelled_pending".to_string(),
            pending_write_id: Some(pw_id),
        });
    }

    // Case B, Path 1: Optional Zotero Web API v3
    if let Some(creds) = load_web_api_creds(state)? {
        if web_api_delete_annotation(&creds, &trimmed_key).await.is_ok() {
            return Ok(DeleteAnnotationResult {
                deleted_key: trimmed_key,
                mode: "web_api".to_string(),
                pending_write_id: None,
            });
        }
    }

    // Case B, Path 2: Safe Direct Local SQLite Write-Back (ONLY when Zotero Desktop is closed)
    let _guard = state.zotero_lock.lock().await;
    let zotero_dir = zotero_service::get_zotero_dir(state)?;
    let live_db = zotero_dir.join("zotero.sqlite");
    let zotero_running =
        zotero_service::is_zotero_process_running() || zotero_service::probe_zotero_local_api().await;

    if !zotero_running && live_db.exists() {
        let direct_attempt: Result<bool> = (|| {
            let _ = ensure_session_backup(&zotero_dir, &state.zotero_backed_up)?;
            let conn = open_live_zotero_rw(&live_db)?;
            conn.execute_batch("BEGIN IMMEDIATE;")?;
            match delete_annotation_in_tx(&conn, &trimmed_key) {
                Ok(existed) => {
                    conn.execute_batch("COMMIT;")?;
                    finalize_wal_checkpoint(&conn);
                    Ok(existed)
                }
                Err(e) => {
                    let _ = conn.execute_batch("ROLLBACK;");
                    Err(e)
                }
            }
        })();

        match direct_attempt {
            Ok(_) => {
                zotero_service::invalidate_snapshot_cache(&state.cache_dir);
                return Ok(DeleteAnnotationResult {
                    deleted_key: trimmed_key,
                    mode: "direct_sqlite".to_string(),
                    pending_write_id: None,
                });
            }
            Err(e) if is_sqlite_lock_err(&e) => {
                // Fall through cleanly to Path 3 pending delete queue
            }
            Err(e) => return Err(e),
        }
    }

    // Case B, Path 3: Queue deletion in orion.db (deduplicated per annotation key)
    let existing_queued: Option<String> = {
        let conn = state.lock_db()?;
        let list = zotero_service::load_pending_writes(
            &conn,
            Some(&input.parent_item_key),
            Some("pending"),
        )?;
        list.into_iter().find_map(|pw| {
            if pw.write_type == ZoteroPendingWriteType::DeleteAnnotation.as_str() {
                if let Ok(p) = serde_json::from_str::<PendingDeleteAnnotationPayload>(&pw.payload_json)
                {
                    if p.key == trimmed_key {
                        return Some(pw.id);
                    }
                }
            }
            None
        })
    };

    if let Some(existing_id) = existing_queued {
        return Ok(DeleteAnnotationResult {
            deleted_key: trimmed_key,
            mode: "queued".to_string(),
            pending_write_id: Some(existing_id),
        });
    }

    let payload = PendingDeleteAnnotationPayload {
        key: trimmed_key.clone(),
        parent_item_key: input.parent_item_key.clone(),
    };
    let payload_json = serde_json::to_string(&payload)?;
    let (pw_id, _) = enqueue_pending_write(
        state,
        ZoteroPendingWriteType::DeleteAnnotation.as_str(),
        &input.parent_item_key,
        None,
        &payload_json,
    )?;

    Ok(DeleteAnnotationResult {
        deleted_key: trimmed_key,
        mode: "queued".to_string(),
        pending_write_id: Some(pw_id),
    })
}

pub async fn create_note(state: &AppState, input: CreateNoteInput) -> Result<ZoteroNote> {
    let (effective_title, note_html) = wrap_zotero_note_html(
        &input.title,
        &input.content_markdown_or_html,
        input.is_html.unwrap_or(false),
    );

    let payload = PendingNotePayload {
        parent_item_key: input.parent_item_key.clone(),
        title: effective_title,
        note_html,
        tags: input.tags.unwrap_or_default(),
    };

    // Path 1: Optional Zotero Web API v3
    if let Some(creds) = load_web_api_creds(state)? {
        if let Ok(created_key) = web_api_create_note(&creds, &payload).await {
            let now = db::now_iso();
            return Ok(ZoteroNote {
                key: created_key,
                pending_write_id: None,
                sync_status: "synced".to_string(),
                parent_item_key: payload.parent_item_key,
                title: payload.title,
                note_html: payload.note_html,
                tags: payload.tags,
                date_added: now.clone(),
                date_modified: now,
            });
        }
    }

    // Path 2: Safe Direct Local SQLite Write-Back
    let _guard = state.zotero_lock.lock().await;
    let zotero_dir = zotero_service::get_zotero_dir(state)?;
    let live_db = zotero_dir.join("zotero.sqlite");
    let zotero_running =
        zotero_service::is_zotero_process_running() || zotero_service::probe_zotero_local_api().await;

    if !zotero_running && live_db.exists() {
        let direct_attempt: Result<(String, String)> = (|| {
            let _ = ensure_session_backup(&zotero_dir, &state.zotero_backed_up)?;
            let conn = open_live_zotero_rw(&live_db)?;
            conn.execute_batch("BEGIN IMMEDIATE;")?;
            let res = insert_note_in_tx(&conn, &payload);
            match res {
                Ok(pair) => {
                    conn.execute_batch("COMMIT;")?;
                    finalize_wal_checkpoint(&conn);
                    Ok(pair)
                }
                Err(e) => {
                    let _ = conn.execute_batch("ROLLBACK;");
                    Err(e)
                }
            }
        })();

        match direct_attempt {
            Ok((key, now)) => {
                zotero_service::invalidate_snapshot_cache(&state.cache_dir);
                return Ok(ZoteroNote {
                    key,
                    pending_write_id: None,
                    sync_status: "synced".to_string(),
                    parent_item_key: payload.parent_item_key,
                    title: payload.title,
                    note_html: payload.note_html,
                    tags: payload.tags,
                    date_added: now.clone(),
                    date_modified: now,
                });
            }
            Err(e) if is_sqlite_lock_err(&e) => {
                // Fall through cleanly to Path 3 pending queue
            }
            Err(e) => return Err(e),
        }
    }

    // Path 3: Safe Pending Write Queue in orion.db
    let payload_json = serde_json::to_string(&payload)?;
    let (pw_id, created_at) = enqueue_pending_write(
        state,
        "note",
        &payload.parent_item_key,
        None,
        &payload_json,
    )?;

    Ok(ZoteroNote {
        key: format!("pending:{pw_id}"),
        pending_write_id: Some(pw_id),
        sync_status: "pending".to_string(),
        parent_item_key: payload.parent_item_key,
        title: payload.title,
        note_html: payload.note_html,
        tags: payload.tags,
        date_added: created_at.clone(),
        date_modified: created_at,
    })
}

pub fn delete_pending_write(state: &AppState, pending_write_id: &str) -> Result<()> {
    let conn = state.lock_db()?;
    conn.execute(
        "UPDATE zotero_pending_writes SET status = 'cancelled' WHERE id = ?1 AND status = 'pending'",
        params![pending_write_id],
    )?;
    Ok(())
}

pub fn list_pending_writes(
    state: &AppState,
    item_key: Option<&str>,
) -> Result<Vec<ZoteroPendingWrite>> {
    let conn = state.lock_db()?;
    zotero_service::load_pending_writes(&conn, item_key, Some("pending"))
}

pub async fn flush_pending_writes(state: &AppState) -> Result<ZoteroFlushResult> {
    let pending = {
        let conn = state.lock_db()?;
        zotero_service::load_pending_writes(&conn, None, Some("pending"))?
    };

    if pending.is_empty() {
        return Ok(ZoteroFlushResult {
            flushed: 0,
            failed: 0,
            remaining: 0,
            write_mode_used: "direct_sqlite".to_string(),
            blocked_reason: None,
            backup_path: None,
            errors: Vec::new(),
        });
    }

    // Mode 1: Zotero Web API v3 flush
    if let Some(creds) = load_web_api_creds(state)? {
        let mut flushed = 0usize;
        let mut failed = 0usize;
        let mut errors = Vec::new();
        for pw in &pending {
            let res = if pw.write_type == ZoteroPendingWriteType::Annotation.as_str() {
                match serde_json::from_str::<PendingAnnotationPayload>(&pw.payload_json) {
                    Ok(p) => web_api_create_annotation(&creds, &p).await,
                    Err(e) => Err(anyhow!(e)),
                }
            } else if pw.write_type == ZoteroPendingWriteType::DeleteAnnotation.as_str() {
                match serde_json::from_str::<PendingDeleteAnnotationPayload>(&pw.payload_json) {
                    Ok(p) => web_api_delete_annotation(&creds, &p.key)
                        .await
                        .map(|_| p.key),
                    Err(e) => Err(anyhow!(e)),
                }
            } else {
                match serde_json::from_str::<PendingNotePayload>(&pw.payload_json) {
                    Ok(p) => web_api_create_note(&creds, &p).await,
                    Err(e) => Err(anyhow!(e)),
                }
            };

            let conn = state.lock_db()?;
            match res {
                Ok(created_key) => {
                    conn.execute(
                        "UPDATE zotero_pending_writes
                         SET status = 'synced', zotero_created_key = ?1, error_message = NULL, synced_at = ?2
                         WHERE id = ?3",
                        params![created_key, db::now_iso(), &pw.id],
                    )?;
                    flushed += 1;
                }
                Err(e) => {
                    let msg = e.to_string();
                    conn.execute(
                        "UPDATE zotero_pending_writes SET error_message = ?1 WHERE id = ?2",
                        params![&msg, &pw.id],
                    )?;
                    errors.push(format!("[{}] {}", pw.id, msg));
                    failed += 1;
                }
            }
        }
        let remaining = {
            let conn = state.lock_db()?;
            zotero_service::count_pending_writes(&conn)? as usize
        };
        return Ok(ZoteroFlushResult {
            flushed,
            failed,
            remaining,
            write_mode_used: "web_api".to_string(),
            blocked_reason: None,
            backup_path: None,
            errors,
        });
    }

    // Mode 2: Safe Direct SQLite Replay (requires Zotero Desktop to be closed)
    let _guard = state.zotero_lock.lock().await;
    let zotero_running =
        zotero_service::is_zotero_process_running() || zotero_service::probe_zotero_local_api().await;
    if zotero_running {
        return Ok(ZoteroFlushResult {
            flushed: 0,
            failed: 0,
            remaining: pending.len(),
            write_mode_used: "blocked".to_string(),
            blocked_reason: Some("zotero_running".to_string()),
            backup_path: None,
            errors: vec!["Zotero 桌面端正在运行，请先退出 Zotero 后再执行一键回写".to_string()],
        });
    }

    let zotero_dir = zotero_service::get_zotero_dir(state)?;
    let live_db = zotero_dir.join("zotero.sqlite");
    if !live_db.exists() {
        return Ok(ZoteroFlushResult {
            flushed: 0,
            failed: 0,
            remaining: pending.len(),
            write_mode_used: "blocked".to_string(),
            blocked_reason: Some("db_missing".to_string()),
            backup_path: None,
            errors: vec![format!("未找到 Zotero 数据库: {}", live_db.display())],
        });
    }

    let backup_path = ensure_session_backup(&zotero_dir, &state.zotero_backed_up)?
        .map(|p| p.to_string_lossy().into_owned());

    let zot_conn = match open_live_zotero_rw(&live_db) {
        Ok(c) => c,
        Err(e) => {
            return Ok(ZoteroFlushResult {
                flushed: 0,
                failed: 0,
                remaining: pending.len(),
                write_mode_used: "blocked".to_string(),
                blocked_reason: Some("sqlite_locked".to_string()),
                backup_path,
                errors: vec![e.to_string()],
            });
        }
    };

    if let Err(e) = zot_conn.execute_batch("BEGIN IMMEDIATE;") {
        return Ok(ZoteroFlushResult {
            flushed: 0,
            failed: 0,
            remaining: pending.len(),
            write_mode_used: "blocked".to_string(),
            blocked_reason: Some("sqlite_locked".to_string()),
            backup_path,
            errors: vec![format!("Zotero 数据库被锁定: {e}")],
        });
    }

    let mut succeeded: Vec<(String, String)> = Vec::new();
    let mut failed_items: Vec<(String, String)> = Vec::new();

    for pw in &pending {
        let res: Result<(String, String)> =
            if pw.write_type == ZoteroPendingWriteType::Annotation.as_str() {
                match serde_json::from_str::<PendingAnnotationPayload>(&pw.payload_json) {
                    Ok(p) => insert_annotation_in_tx(&zot_conn, &p),
                    Err(e) => Err(anyhow!("无效的批注 JSON: {e}")),
                }
            } else if pw.write_type == ZoteroPendingWriteType::DeleteAnnotation.as_str() {
                match serde_json::from_str::<PendingDeleteAnnotationPayload>(&pw.payload_json) {
                    Ok(p) => delete_annotation_in_tx(&zot_conn, &p.key)
                        .map(|_| (p.key, now_zotero_utc())),
                    Err(e) => Err(anyhow!("无效的删除批注 JSON: {e}")),
                }
            } else {
                match serde_json::from_str::<PendingNotePayload>(&pw.payload_json) {
                    Ok(p) => insert_note_in_tx(&zot_conn, &p),
                    Err(e) => Err(anyhow!("无效的笔记 JSON: {e}")),
                }
            };

        match res {
            Ok((key, _)) => succeeded.push((pw.id.clone(), key)),
            Err(e) => failed_items.push((pw.id.clone(), e.to_string())),
        }
    }

    if let Err(e) = zot_conn.execute_batch("COMMIT;") {
        let _ = zot_conn.execute_batch("ROLLBACK;");
        return Err(anyhow!("回写事务提交失败: {e}"));
    }
    finalize_wal_checkpoint(&zot_conn);
    drop(zot_conn);

    zotero_service::invalidate_snapshot_cache(&state.cache_dir);

    let synced_now = db::now_iso();
    {
        let orion_conn = state.lock_db()?;
        for (id, key) in &succeeded {
            orion_conn.execute(
                "UPDATE zotero_pending_writes
                 SET status = 'synced', zotero_created_key = ?1, error_message = NULL, synced_at = ?2
                 WHERE id = ?3",
                params![key, &synced_now, id],
            )?;
        }
        for (id, msg) in &failed_items {
            orion_conn.execute(
                "UPDATE zotero_pending_writes
                 SET status = 'failed', error_message = ?1
                 WHERE id = ?2",
                params![msg, id],
            )?;
        }
    }

    let remaining = {
        let orion_conn = state.lock_db()?;
        zotero_service::count_pending_writes(&orion_conn)? as usize
    };

    Ok(ZoteroFlushResult {
        flushed: succeeded.len(),
        failed: failed_items.len(),
        remaining,
        write_mode_used: "direct_sqlite".to_string(),
        blocked_reason: None,
        backup_path,
        errors: failed_items
            .into_iter()
            .map(|(id, m)| format!("[{id}] {m}"))
            .collect(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn create_temp_zotero_db() -> (PathBuf, Connection) {
        let path = std::env::temp_dir().join(format!("orion_test_zot_{}.sqlite", Uuid::new_v4()));
        let conn = Connection::open(&path).unwrap();
        conn.execute_batch(
            "PRAGMA foreign_keys = ON;
             CREATE TABLE libraries (libraryID INTEGER PRIMARY KEY, type TEXT NOT NULL);
             CREATE TABLE itemTypes (itemTypeID INTEGER PRIMARY KEY, typeName TEXT);
             CREATE TABLE items (
               itemID INTEGER PRIMARY KEY,
               itemTypeID INT NOT NULL,
               dateAdded TIMESTAMP NOT NULL,
               dateModified TIMESTAMP NOT NULL,
               clientDateModified TIMESTAMP NOT NULL,
               libraryID INT NOT NULL,
               key TEXT NOT NULL,
               version INT NOT NULL DEFAULT 0,
               synced INT NOT NULL DEFAULT 0,
               clientVersion INT NOT NULL DEFAULT 0,
               UNIQUE(libraryID, key)
             );
             CREATE TABLE itemAttachments (
               itemID INTEGER PRIMARY KEY,
               parentItemID INT,
               linkMode INT,
               contentType TEXT,
               path TEXT,
               FOREIGN KEY (itemID) REFERENCES items(itemID) ON DELETE CASCADE
             );
             CREATE TABLE itemAnnotations (
               itemID INTEGER PRIMARY KEY,
               parentItemID INT NOT NULL,
               type INTEGER NOT NULL,
               authorName TEXT,
               text TEXT,
               comment TEXT,
               color TEXT,
               pageLabel TEXT,
               sortIndex TEXT NOT NULL,
               position TEXT NOT NULL,
               isExternal INT NOT NULL,
               textNormalized TEXT,
               commentNormalized TEXT,
               FOREIGN KEY (itemID) REFERENCES items(itemID) ON DELETE CASCADE,
               FOREIGN KEY (parentItemID) REFERENCES itemAttachments(itemID)
             );
             CREATE TABLE itemNotes (
               itemID INTEGER PRIMARY KEY,
               parentItemID INT,
               note TEXT,
               title TEXT,
               FOREIGN KEY (itemID) REFERENCES items(itemID) ON DELETE CASCADE,
               FOREIGN KEY (parentItemID) REFERENCES items(itemID) ON DELETE CASCADE
             );
             CREATE TABLE tags (tagID INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, nameNormalized TEXT);
             CREATE TABLE itemTags (itemID INT NOT NULL, tagID INT NOT NULL, type INT NOT NULL, PRIMARY KEY(itemID, tagID));
             CREATE TABLE deletedItems (
               itemID INTEGER PRIMARY KEY,
               dateDeleted TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
               FOREIGN KEY (itemID) REFERENCES items(itemID) ON DELETE CASCADE
             );

             INSERT INTO libraries VALUES (1, 'user');
             INSERT INTO itemTypes VALUES (1, 'annotation'), (3, 'attachment'), (22, 'journalArticle'), (28, 'note');
             INSERT INTO items VALUES (10, 22, '2026-01-01 00:00:00', '2026-01-01 00:00:00', '2026-01-01 00:00:00', 1, 'PAPER001', 100, 1, 1);
             INSERT INTO items VALUES (11, 3, '2026-01-01 00:00:00', '2026-01-01 00:00:00', '2026-01-01 00:00:00', 1, 'PDFATT01', 100, 1, 1);
             INSERT INTO itemAttachments VALUES (11, 10, 0, 'application/pdf', 'storage:test.pdf');",
        )
        .unwrap();
        (path, conn)
    }

    #[test]
    fn test_zotero_key_generation_charset_and_length() {
        for _ in 0..50 {
            let k = generate_zotero_key_raw();
            assert_eq!(k.len(), 8);
            assert!(k.bytes().all(|b| ZOTERO_KEY_ALPHABET.contains(&b)));
            assert!(!k.contains('0') && !k.contains('1') && !k.contains('O') && !k.contains('I'));
        }
    }

    #[test]
    fn test_compute_sort_index_top_to_bottom_order() {
        let top_pos = ZoteroAnnotationPosition {
            page_index: 1,
            rects: vec![[50.0, 650.0, 400.0, 662.0]],
        };
        let bottom_pos = ZoteroAnnotationPosition {
            page_index: 1,
            rects: vec![[50.0, 130.0, 400.0, 144.0]],
        };
        let s_top = compute_sort_index(1, Some(120), 792.0, &top_pos);
        let s_bot = compute_sort_index(1, Some(120), 792.0, &bottom_pos);
        assert_eq!(s_top, "00001|000120|00130");
        assert_eq!(s_bot, "00001|000120|00648");
        assert!(s_top < s_bot);
    }

    #[test]
    fn test_wrap_zotero_note_html() {
        let (title, html) = wrap_zotero_note_html(
            "AI 精读总结",
            "## 创新点\n- 提出 **SparseAttn** 结构显著降低长上下文显存占用\n\n普通段落",
            false,
        );
        assert_eq!(title, "AI 精读总结");
        assert!(html.starts_with(r#"<div class="zotero-note znv1"><div data-schema-version="9">"#));
        assert!(html.contains("<h2>AI 精读总结</h2>"));
        assert!(html.contains("<strong>SparseAttn</strong>"));
        assert!(html.contains("<ul><li>"));
    }

    #[test]
    fn test_temp_zotero_sqlite_writeback_annotation_and_note() {
        let (path, conn) = create_temp_zotero_db();

        let ann_payload = PendingAnnotationPayload {
            parent_item_key: "PAPER001".to_string(),
            parent_attachment_key: "PDFATT01".to_string(),
            annotation_type: "highlight".to_string(),
            text: Some("Adaptive sparse routing reduces attention latency across long documents.".to_string()),
            comment: Some("核心结论".to_string()),
            color: "#ffd400".to_string(),
            page_label: "2".to_string(),
            sort_index: "00001|000000|00142".to_string(),
            position: ZoteroAnnotationPosition {
                page_index: 1,
                rects: vec![[72.0, 640.0, 500.0, 650.0]],
            },
            tags: vec!["OrionAI".to_string()],
        };

        conn.execute_batch("BEGIN IMMEDIATE;").unwrap();
        let (ann_key, _) = insert_annotation_in_tx(&conn, &ann_payload).unwrap();
        let (note_title, note_html) = wrap_zotero_note_html("测试笔记", "第一段\n\n第二段", false);
        let note_payload = PendingNotePayload {
            parent_item_key: "PAPER001".to_string(),
            title: note_title,
            note_html,
            tags: vec!["AI精读".to_string()],
        };
        let (note_key, _) = insert_note_in_tx(&conn, &note_payload).unwrap();
        conn.execute_batch("COMMIT;").unwrap();

        assert_eq!(ann_key.len(), 8);
        assert_eq!(note_key.len(), 8);

        let (ver, synced, p_att): (i64, i64, i64) = conn
            .query_row(
                "SELECT i.version, i.synced, an.parentItemID
                 FROM items i JOIN itemAnnotations an ON i.itemID = an.itemID
                 WHERE i.key = ?1",
                params![&ann_key],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert_eq!((ver, synced, p_att), (0, 0, 11));

        let (n_ver, n_synced, n_parent, n_html): (i64, i64, i64, String) = conn
            .query_row(
                "SELECT i.version, i.synced, n.parentItemID, n.note
                 FROM items i JOIN itemNotes n ON i.itemID = n.itemID
                 WHERE i.key = ?1",
                params![&note_key],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .unwrap();
        assert_eq!((n_ver, n_synced, n_parent), (0, 0, 10));
        assert!(n_html.contains("zotero-note znv1"));

        drop(conn);
        let _ = fs::remove_file(path);
    }

    #[test]
    fn test_delete_annotation_in_tx_local_vs_synced() {
        let (path, conn) = create_temp_zotero_db();

        let local_payload = PendingAnnotationPayload {
            parent_item_key: "PAPER001".to_string(),
            parent_attachment_key: "PDFATT01".to_string(),
            annotation_type: "highlight".to_string(),
            text: Some("Local draft highlight".to_string()),
            comment: None,
            color: "#ffd400".to_string(),
            page_label: "1".to_string(),
            sort_index: "00000|000000|00100".to_string(),
            position: ZoteroAnnotationPosition {
                page_index: 0,
                rects: vec![[50.0, 680.0, 300.0, 692.0]],
            },
            tags: vec![],
        };

        conn.execute_batch("BEGIN IMMEDIATE;").unwrap();
        let (local_key, _) = insert_annotation_in_tx(&conn, &local_payload).unwrap();
        conn.execute(
            "INSERT INTO items (itemID, itemTypeID, dateAdded, dateModified, clientDateModified, libraryID, key, version, synced, clientVersion)
             VALUES (25, 1, '2026-01-01 00:00:00', '2026-01-01 00:00:00', '2026-01-01 00:00:00', 1, 'SYNCED01', 12, 1, 1)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO itemAnnotations (itemID, parentItemID, type, text, color, pageLabel, sortIndex, position, isExternal)
             VALUES (25, 11, 1, 'Synced text', '#5fb236', '2', '00001|000000|00100', '{\"pageIndex\":1,\"rects\":[]}', 0)",
            [],
        )
        .unwrap();
        conn.execute_batch("COMMIT;").unwrap();

        conn.execute_batch("BEGIN IMMEDIATE;").unwrap();
        assert!(delete_annotation_in_tx(&conn, &local_key).unwrap());
        assert!(delete_annotation_in_tx(&conn, "SYNCED01").unwrap());
        assert!(!delete_annotation_in_tx(&conn, "SYNCED01").unwrap());
        conn.execute_batch("COMMIT;").unwrap();

        let local_remaining: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM items WHERE key = ?1",
                params![&local_key],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(local_remaining, 0);

        let (synced_flag, deleted_count): (i64, i64) = conn
            .query_row(
                "SELECT i.synced, (SELECT COUNT(*) FROM deletedItems WHERE itemID = i.itemID)
                 FROM items i WHERE i.key = 'SYNCED01'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!((synced_flag, deleted_count), (0, 1));

        drop(conn);
        let _ = fs::remove_file(path);
    }
}
