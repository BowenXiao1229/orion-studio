use anyhow::{anyhow, Result};
use rusqlite::{params, Connection, Row};
use tauri::State;
use uuid::Uuid;

use crate::core_models::{Idea, IdeaInput, IdeaPatch};
use crate::db;
use crate::state::AppState;

fn map_idea_row(row: &Row<'_>) -> rusqlite::Result<Idea> {
    let tags_json: String = row.get(5)?;
    let tags: Vec<String> = serde_json::from_str(&tags_json).unwrap_or_default();
    Ok(Idea {
        id: row.get(0)?,
        title: row.get(1)?,
        content: row.get(2)?,
        status: row.get(3)?,
        research_line: row.get(4)?,
        tags,
        source: row.get(6)?,
        priority: row.get(7)?,
        linked_zotero_key: row.get(8)?,
        linked_lab_id: row.get(9)?,
        organized_markdown: row.get(10)?,
        image_path: row.get(11)?,
        created_at: row.get(12)?,
        updated_at: row.get(13)?,
    })
}

fn idea_get_by_id(conn: &Connection, id: &str) -> Result<Idea> {
    conn.query_row(
        "SELECT id, title, content, status, research_line, tags_json, source, priority,
                linked_zotero_key, linked_lab_id, organized_markdown, image_path, created_at, updated_at
         FROM ideas WHERE id = ?1",
        params![id],
        map_idea_row,
    )
    .map_err(|e| anyhow!("Idea not found ({id}): {e}"))
}

pub fn idea_list_inner(
    conn: &Connection,
    status: Option<&str>,
    search: Option<&str>,
    research_line: Option<&str>,
) -> Result<Vec<Idea>> {
    let mut sql = String::from(
        "SELECT id, title, content, status, research_line, tags_json, source, priority,
                linked_zotero_key, linked_lab_id, organized_markdown, image_path, created_at, updated_at
         FROM ideas
         WHERE 1=1",
    );
    let mut values: Vec<rusqlite::types::Value> = Vec::new();

    if let Some(st) = status.map(str::trim).filter(|s| !s.is_empty() && *s != "all") {
        sql.push_str(" AND status = ?");
        values.push(rusqlite::types::Value::Text(st.to_string()));
    }
    if let Some(rl) = research_line
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != "all")
    {
        sql.push_str(" AND research_line = ?");
        values.push(rusqlite::types::Value::Text(rl.to_string()));
    }
    if let Some(q) = search.map(str::trim).filter(|s| !s.is_empty()) {
        let like = format!("%{q}%");
        sql.push_str(
            " AND (title LIKE ? OR content LIKE ? OR tags_json LIKE ? OR research_line LIKE ? OR organized_markdown LIKE ?)",
        );
        for _ in 0..5 {
            values.push(rusqlite::types::Value::Text(like.clone()));
        }
    }

    sql.push_str(" ORDER BY updated_at DESC, created_at DESC");

    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map(rusqlite::params_from_iter(values), map_idea_row)?;
    let mut out = Vec::new();
    for r in rows {
        out.push(r?);
    }
    Ok(out)
}

pub fn idea_create_inner(conn: &Connection, payload: IdeaInput) -> Result<Idea> {
    let title = payload.title.trim().to_string();
    if title.is_empty() {
        return Err(anyhow!("Idea title cannot be empty"));
    }
    let id = Uuid::new_v4().to_string();
    let now = db::now_iso();
    let status = payload
        .status
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("inbox");
    let priority = payload
        .priority
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("medium");
    let tags_json = serde_json::to_string(&payload.tags.unwrap_or_default())?;
    let image_path = payload
        .image_path
        .as_deref()
        .map(str::trim)
        .unwrap_or_default()
        .to_string();

    conn.execute(
        "INSERT INTO ideas (
            id, title, content, status, research_line, tags_json, source, priority,
            linked_zotero_key, linked_lab_id, organized_markdown, image_path, created_at, updated_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, '', ?11, ?12, ?12)",
        params![
            id,
            title,
            payload.content.unwrap_or_default(),
            status,
            payload.research_line.unwrap_or_default().trim(),
            tags_json,
            payload.source.unwrap_or_default().trim(),
            priority,
            payload
                .linked_zotero_key
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty()),
            payload
                .linked_lab_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty()),
            image_path,
            now
        ],
    )?;

    idea_get_by_id(conn, &id)
}

pub fn idea_update_inner(conn: &Connection, id: &str, payload: IdeaPatch) -> Result<Idea> {
    let existing = idea_get_by_id(conn, id)?;
    let title = payload
        .title
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or(existing.title);
    let content = payload.content.unwrap_or(existing.content);
    let status = payload
        .status
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or(existing.status);
    let research_line = payload
        .research_line
        .map(|s| s.trim().to_string())
        .unwrap_or(existing.research_line);
    let tags = payload.tags.unwrap_or(existing.tags);
    let source = payload
        .source
        .map(|s| s.trim().to_string())
        .unwrap_or(existing.source);
    let priority = payload
        .priority
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or(existing.priority);
    let linked_zotero_key = match payload.linked_zotero_key {
        Some(opt) => opt.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()),
        None => existing.linked_zotero_key,
    };
    let linked_lab_id = match payload.linked_lab_id {
        Some(opt) => opt.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()),
        None => existing.linked_lab_id,
    };
    let organized_markdown = payload
        .organized_markdown
        .unwrap_or(existing.organized_markdown);
    let image_path = payload
        .image_path
        .map(|s| s.trim().to_string())
        .unwrap_or(existing.image_path);
    let now = db::now_iso();

    conn.execute(
        "UPDATE ideas
         SET title = ?1, content = ?2, status = ?3, research_line = ?4, tags_json = ?5,
             source = ?6, priority = ?7, linked_zotero_key = ?8, linked_lab_id = ?9,
             organized_markdown = ?10, image_path = ?11, updated_at = ?12
         WHERE id = ?13",
        params![
            title,
            content,
            status,
            research_line,
            serde_json::to_string(&tags)?,
            source,
            priority,
            linked_zotero_key,
            linked_lab_id,
            organized_markdown,
            image_path,
            now,
            id
        ],
    )?;

    idea_get_by_id(conn, id)
}

pub fn idea_delete_inner(conn: &Connection, id: &str) -> Result<()> {
    let deleted = conn.execute("DELETE FROM ideas WHERE id = ?1", params![id])?;
    if deleted > 0 {
        db::record_sync_tombstone(conn, "ideas", id);
    }
    Ok(())
}

#[tauri::command]
pub fn idea_list(
    state: State<'_, AppState>,
    status: Option<String>,
    search: Option<String>,
    research_line: Option<String>,
) -> Result<Vec<Idea>, String> {
    let conn = state.lock_db().map_err(|e| e.to_string())?;
    idea_list_inner(
        &conn,
        status.as_deref(),
        search.as_deref(),
        research_line.as_deref(),
    )
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn idea_create(state: State<'_, AppState>, payload: IdeaInput) -> Result<Idea, String> {
    let conn = state.lock_db().map_err(|e| e.to_string())?;
    idea_create_inner(&conn, payload).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn idea_update(
    state: State<'_, AppState>,
    id: String,
    payload: IdeaPatch,
) -> Result<Idea, String> {
    let conn = state.lock_db().map_err(|e| e.to_string())?;
    idea_update_inner(&conn, &id, payload).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn idea_delete(state: State<'_, AppState>, id: String) -> Result<(), String> {
    let conn = state.lock_db().map_err(|e| e.to_string())?;
    idea_delete_inner(&conn, &id).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_idea_image_path_roundtrip_and_clear() {
        let conn = Connection::open_in_memory().unwrap();
        db::init_db(&conn).unwrap();

        let created = idea_create_inner(
            &conn,
            IdeaInput {
                title: "Figure 2 clip".into(),
                image_path: Some("C:/cache/clips/fig2.png".into()),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(created.image_path, "C:/cache/clips/fig2.png");

        let listed = idea_list_inner(&conn, None, None, None).unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].image_path, "C:/cache/clips/fig2.png");

        let preserved = idea_update_inner(
            &conn,
            &created.id,
            IdeaPatch {
                status: Some("kept".into()),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(preserved.image_path, "C:/cache/clips/fig2.png");

        let cleared = idea_update_inner(
            &conn,
            &created.id,
            IdeaPatch {
                image_path: Some(String::new()),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(cleared.image_path, "");
    }
}
