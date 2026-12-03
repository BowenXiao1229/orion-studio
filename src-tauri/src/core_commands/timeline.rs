use anyhow::{anyhow, Result};
use rusqlite::{params, Connection, Row};
use tauri::State;
use uuid::Uuid;

use crate::core_models::{TimelineEvent, TimelineEventInput};
use crate::db;
use crate::state::AppState;

pub fn map_timeline_row(row: &Row<'_>) -> rusqlite::Result<TimelineEvent> {
    let tier_tags_json: String = row.get(8)?;
    let tier_tags: Vec<String> = serde_json::from_str(&tier_tags_json).unwrap_or_default();
    let starred_int: i64 = row.get(10)?;
    Ok(TimelineEvent {
        id: row.get(0)?,
        event_type: row.get(1)?,
        title: row.get(2)?,
        subtitle: row.get(3)?,
        target_date: row.get(4)?,
        end_date: row.get(5)?,
        research_line: row.get(6)?,
        venue: row.get(7)?,
        tier_tags,
        acceptance_rate: row.get(9)?,
        starred: starred_int != 0,
        status: row.get(11)?,
        progress: row.get(12)?,
        notes: row.get(13)?,
        linked_idea_id: row.get(14)?,
        linked_lab_id: row.get(15)?,
        created_at: row.get(16)?,
        updated_at: row.get(17)?,
    })
}

fn timeline_get_by_id(conn: &Connection, id: &str) -> Result<TimelineEvent> {
    conn.query_row(
        "SELECT id, event_type, title, subtitle, target_date, end_date, research_line,
                venue, tier_tags_json, acceptance_rate, starred, status, progress,
                notes, linked_idea_id, linked_lab_id, created_at, updated_at
         FROM timeline_events WHERE id = ?1",
        params![id],
        map_timeline_row,
    )
    .map_err(|e| anyhow!("Timeline event not found ({id}): {e}"))
}

pub fn timeline_list_inner(
    conn: &Connection,
    event_type: Option<&str>,
    research_line: Option<&str>,
) -> Result<Vec<TimelineEvent>> {
    let mut sql = String::from(
        "SELECT id, event_type, title, subtitle, target_date, end_date, research_line,
                venue, tier_tags_json, acceptance_rate, starred, status, progress,
                notes, linked_idea_id, linked_lab_id, created_at, updated_at
         FROM timeline_events
         WHERE 1=1",
    );
    let mut values: Vec<rusqlite::types::Value> = Vec::new();

    if let Some(et) = event_type
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != "all")
    {
        sql.push_str(" AND event_type = ?");
        values.push(rusqlite::types::Value::Text(et.to_string()));
    }
    if let Some(rl) = research_line
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != "all")
    {
        sql.push_str(" AND research_line = ?");
        values.push(rusqlite::types::Value::Text(rl.to_string()));
    }

    sql.push_str(" ORDER BY target_date ASC, starred DESC, created_at DESC");

    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map(rusqlite::params_from_iter(values), map_timeline_row)?;
    let mut out = Vec::new();
    for r in rows {
        out.push(r?);
    }
    Ok(out)
}

pub fn timeline_upsert_inner(
    conn: &Connection,
    payload: TimelineEventInput,
) -> Result<TimelineEvent> {
    let title = payload.title.trim().to_string();
    if title.is_empty() {
        return Err(anyhow!("Timeline event title cannot be empty"));
    }
    let target_date = payload.target_date.trim().to_string();
    if target_date.is_empty() {
        return Err(anyhow!("Timeline targetDate cannot be empty"));
    }

    let now = db::now_iso();
    let event_type = if payload.event_type.trim().is_empty() {
        "milestone"
    } else {
        payload.event_type.trim()
    };
    let status = payload
        .status
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("planned");
    let progress = payload.progress.unwrap_or(0).clamp(0, 100);
    let starred_int = if payload.starred.unwrap_or(false) { 1 } else { 0 };
    let tier_tags_json = serde_json::to_string(&payload.tier_tags.unwrap_or_default())?;
    let end_date = payload
        .end_date
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);
    let linked_idea_id = payload
        .linked_idea_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);
    let linked_lab_id = payload
        .linked_lab_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);

    let target_id = payload
        .id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);

    if let Some(ref existing_id) = target_id {
        let exists: bool = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM timeline_events WHERE id = ?1)",
            params![existing_id],
            |r| r.get(0),
        )?;
        if exists {
            conn.execute(
                "UPDATE timeline_events
                 SET event_type = ?1, title = ?2, subtitle = ?3, target_date = ?4, end_date = ?5,
                     research_line = ?6, venue = ?7, tier_tags_json = ?8, acceptance_rate = ?9,
                     starred = ?10, status = ?11, progress = ?12, notes = ?13,
                     linked_idea_id = ?14, linked_lab_id = ?15, updated_at = ?16
                 WHERE id = ?17",
                params![
                    event_type,
                    title,
                    payload.subtitle.unwrap_or_default().trim(),
                    target_date,
                    end_date,
                    payload.research_line.unwrap_or_default().trim(),
                    payload.venue.unwrap_or_default().trim(),
                    tier_tags_json,
                    payload.acceptance_rate.unwrap_or_default().trim(),
                    starred_int,
                    status,
                    progress,
                    payload.notes.unwrap_or_default(),
                    linked_idea_id,
                    linked_lab_id,
                    now,
                    existing_id
                ],
            )?;
            return timeline_get_by_id(conn, existing_id);
        }
    }

    let id = target_id.unwrap_or_else(|| Uuid::new_v4().to_string());
    conn.execute(
        "INSERT INTO timeline_events (
            id, event_type, title, subtitle, target_date, end_date, research_line,
            venue, tier_tags_json, acceptance_rate, starred, status, progress,
            notes, linked_idea_id, linked_lab_id, created_at, updated_at
         ) VALUES (
            ?1, ?2, ?3, ?4, ?5, ?6, ?7,
            ?8, ?9, ?10, ?11, ?12, ?13,
            ?14, ?15, ?16, ?17, ?17
         )",
        params![
            id,
            event_type,
            title,
            payload.subtitle.unwrap_or_default().trim(),
            target_date,
            end_date,
            payload.research_line.unwrap_or_default().trim(),
            payload.venue.unwrap_or_default().trim(),
            tier_tags_json,
            payload.acceptance_rate.unwrap_or_default().trim(),
            starred_int,
            status,
            progress,
            payload.notes.unwrap_or_default(),
            linked_idea_id,
            linked_lab_id,
            now
        ],
    )?;

    timeline_get_by_id(conn, &id)
}

pub fn timeline_delete_inner(conn: &Connection, id: &str) -> Result<()> {
    let deleted = conn.execute("DELETE FROM timeline_events WHERE id = ?1", params![id])?;
    if deleted > 0 {
        db::record_sync_tombstone(conn, "timeline_events", id);
    }
    Ok(())
}

#[tauri::command]
pub fn timeline_list(
    state: State<'_, AppState>,
    event_type: Option<String>,
    research_line: Option<String>,
) -> Result<Vec<TimelineEvent>, String> {
    let conn = state.lock_db().map_err(|e| e.to_string())?;
    timeline_list_inner(&conn, event_type.as_deref(), research_line.as_deref())
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn timeline_upsert(
    state: State<'_, AppState>,
    payload: TimelineEventInput,
) -> Result<TimelineEvent, String> {
    let conn = state.lock_db().map_err(|e| e.to_string())?;
    timeline_upsert_inner(&conn, payload).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn timeline_delete(state: State<'_, AppState>, id: String) -> Result<(), String> {
    let conn = state.lock_db().map_err(|e| e.to_string())?;
    timeline_delete_inner(&conn, &id).map_err(|e| e.to_string())
}
