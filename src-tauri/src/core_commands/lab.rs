use std::fs;
use std::path::Path;

use anyhow::{anyhow, Context, Result};
use rusqlite::{params, Connection, Row};
use tauri::State;
use uuid::Uuid;

use crate::core_models::{
    LabDailyNote, LabDailyNoteInput, LabLog, LabLogInput, LabLogStepCheck, LabMentionRef, LabSop,
    LabSopInput, LabSopStep,
};
use crate::db;
use crate::lab_seed_sops::{self, LabSopSeedReport};
use crate::state::AppState;

fn map_sop_row(row: &Row<'_>) -> rusqlite::Result<LabSop> {
    let tags_json: String = row.get(4)?;
    let steps_json: String = row.get(10)?;
    let tags: Vec<String> = serde_json::from_str(&tags_json).unwrap_or_default();
    let steps: Vec<LabSopStep> = serde_json::from_str(&steps_json).unwrap_or_default();
    Ok(LabSop {
        id: row.get(0)?,
        category: row.get(1)?,
        group_name: row.get(2)?,
        title: row.get(3)?,
        tags,
        summary: row.get(5)?,
        objective: row.get(6)?,
        principle: row.get(7)?,
        sample_types: row.get(8)?,
        reagents_or_env: row.get(9)?,
        steps,
        version: row.get(11)?,
        created_at: row.get(12)?,
        updated_at: row.get(13)?,
    })
}

fn map_log_row(row: &Row<'_>) -> rusqlite::Result<LabLog> {
    let checks_json: String = row.get(6)?;
    let step_checks: Vec<LabLogStepCheck> = serde_json::from_str(&checks_json).unwrap_or_default();
    Ok(LabLog {
        id: row.get(0)?,
        sop_id: row.get(1)?,
        sop_title: row.get(2)?,
        title: row.get(3)?,
        date: row.get(4)?,
        research_line: row.get(5)?,
        step_checks,
        status: row.get(7)?,
        observations: row.get(8)?,
        conclusions: row.get(9)?,
        next_actions: row.get(10)?,
        linked_timeline_id: row.get(11)?,
        created_at: row.get(12)?,
        updated_at: row.get(13)?,
    })
}

fn map_daily_note_row(row: &Row<'_>) -> rusqlite::Result<LabDailyNote> {
    let mentions_json: String = row.get(3)?;
    let mentions: Vec<LabMentionRef> = serde_json::from_str(&mentions_json).unwrap_or_default();
    Ok(LabDailyNote {
        id: row.get(0)?,
        date: row.get(1)?,
        content: row.get(2)?,
        mentions,
        research_line: row.get(4)?,
        mood_tag: row.get(5)?,
        created_at: row.get(6)?,
        updated_at: row.get(7)?,
    })
}

fn lab_sop_get_by_id(conn: &Connection, id: &str) -> Result<LabSop> {
    conn.query_row(
        "SELECT id, category, group_name, title, tags_json, summary, objective, principle,
                sample_types, reagents_or_env, steps_json, version, created_at, updated_at
         FROM lab_sops WHERE id = ?1",
        params![id],
        map_sop_row,
    )
    .map_err(|e| anyhow!("Lab SOP not found ({id}): {e}"))
}

fn lab_log_get_by_id(conn: &Connection, id: &str) -> Result<LabLog> {
    conn.query_row(
        "SELECT l.id, l.sop_id, s.title, l.title, l.date, l.research_line, l.step_checks_json,
                l.status, l.observations, l.conclusions, l.next_actions, l.linked_timeline_id,
                l.created_at, l.updated_at
         FROM lab_logs l
         LEFT JOIN lab_sops s ON l.sop_id = s.id
         WHERE l.id = ?1",
        params![id],
        map_log_row,
    )
    .map_err(|e| anyhow!("Lab log not found ({id}): {e}"))
}

fn lab_daily_note_get_by_id(conn: &Connection, id: &str) -> Result<LabDailyNote> {
    conn.query_row(
        "SELECT id, date, content, mentions_json, research_line, mood_tag, created_at, updated_at
         FROM lab_daily_notes WHERE id = ?1",
        params![id],
        map_daily_note_row,
    )
    .map_err(|e| anyhow!("Lab daily note not found ({id}): {e}"))
}

pub fn lab_sop_list_inner(
    conn: &Connection,
    category: Option<&str>,
    search: Option<&str>,
) -> Result<Vec<LabSop>> {
    let mut sql = String::from(
        "SELECT id, category, group_name, title, tags_json, summary, objective, principle,
                sample_types, reagents_or_env, steps_json, version, created_at, updated_at
         FROM lab_sops
         WHERE 1=1",
    );
    let mut values: Vec<rusqlite::types::Value> = Vec::new();

    if let Some(cat) = category
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != "all")
    {
        sql.push_str(" AND category = ?");
        values.push(rusqlite::types::Value::Text(cat.to_string()));
    }
    if let Some(q) = search.map(str::trim).filter(|s| !s.is_empty()) {
        let like = format!("%{q}%");
        sql.push_str(
            " AND (title LIKE ? OR group_name LIKE ? OR tags_json LIKE ? OR summary LIKE ? OR objective LIKE ? OR principle LIKE ? OR reagents_or_env LIKE ? OR steps_json LIKE ?)",
        );
        for _ in 0..8 {
            values.push(rusqlite::types::Value::Text(like.clone()));
        }
    }

    sql.push_str(" ORDER BY category DESC, group_name ASC, updated_at DESC");

    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map(rusqlite::params_from_iter(values), map_sop_row)?;
    let mut out = Vec::new();
    for r in rows {
        out.push(r?);
    }
    Ok(out)
}

pub fn lab_sop_upsert_inner(conn: &Connection, payload: LabSopInput) -> Result<LabSop> {
    let title = payload.title.trim().to_string();
    if title.is_empty() {
        return Err(anyhow!("SOP title cannot be empty"));
    }

    let now = db::now_iso();
    let category = match payload.category.trim() {
        "dry" => "dry",
        _ => "wet",
    };
    let group_name = payload.group_name.trim().to_string();
    let tags_json = serde_json::to_string(&payload.tags.unwrap_or_default())?;
    let steps_json = serde_json::to_string(&payload.steps)?;
    let version = payload
        .version
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("v1.0")
        .to_string();

    let target_id = payload
        .id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);

    if let Some(ref existing_id) = target_id {
        let exists: bool = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM lab_sops WHERE id = ?1)",
            params![existing_id],
            |r| r.get(0),
        )?;
        if exists {
            conn.execute(
                "UPDATE lab_sops
                 SET category = ?1, group_name = ?2, title = ?3, tags_json = ?4, summary = ?5,
                     objective = ?6, principle = ?7, sample_types = ?8, reagents_or_env = ?9,
                     steps_json = ?10, version = ?11, updated_at = ?12
                 WHERE id = ?13",
                params![
                    category,
                    group_name,
                    title,
                    tags_json,
                    payload.summary.unwrap_or_default(),
                    payload.objective.unwrap_or_default(),
                    payload.principle.unwrap_or_default(),
                    payload.sample_types.unwrap_or_default(),
                    payload.reagents_or_env.unwrap_or_default(),
                    steps_json,
                    version,
                    now,
                    existing_id
                ],
            )?;
            return lab_sop_get_by_id(conn, existing_id);
        }
    }

    let id = target_id.unwrap_or_else(|| Uuid::new_v4().to_string());
    conn.execute(
        "INSERT INTO lab_sops (
            id, category, group_name, title, tags_json, summary, objective, principle,
            sample_types, reagents_or_env, steps_json, version, created_at, updated_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?13)",
        params![
            id,
            category,
            group_name,
            title,
            tags_json,
            payload.summary.unwrap_or_default(),
            payload.objective.unwrap_or_default(),
            payload.principle.unwrap_or_default(),
            payload.sample_types.unwrap_or_default(),
            payload.reagents_or_env.unwrap_or_default(),
            steps_json,
            version,
            now
        ],
    )?;

    lab_sop_get_by_id(conn, &id)
}

pub fn lab_sop_delete_inner(conn: &Connection, id: &str) -> Result<()> {
    conn.execute("DELETE FROM lab_sops WHERE id = ?1", params![id])?;
    Ok(())
}

pub fn lab_sop_sync_builtin_inner(conn: &Connection) -> Result<LabSopSeedReport> {
    lab_seed_sops::import_missing_builtin_sops(conn)
}

pub fn lab_sop_import_markdown_inner(
    conn: &Connection,
    file_paths: Vec<String>,
    default_category: Option<&str>,
) -> Result<Vec<LabSop>> {
    if file_paths.is_empty() {
        return Err(anyhow!("请至少选择一个 Markdown (.md) 文件"));
    }

    let mut imported = Vec::new();
    for raw_path in file_paths {
        let trimmed = raw_path.trim();
        if trimmed.is_empty() {
            continue;
        }
        let path = Path::new(trimmed);
        let content = fs::read_to_string(path)
            .with_context(|| format!("读取 Markdown SOP 文件失败: {}", path.display()))?;
        let stem = path
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("导入实验 SOP");
        let input = lab_seed_sops::parse_markdown_to_sop_input(stem, &content, default_category);
        let saved = lab_sop_upsert_inner(conn, input)?;
        imported.push(saved);
    }

    if imported.is_empty() {
        return Err(anyhow!("未找到可导入的 Markdown 文件"));
    }
    Ok(imported)
}

pub fn lab_log_list_filtered_inner(
    conn: &Connection,
    sop_id: Option<&str>,
    status: Option<&str>,
    date: Option<&str>,
) -> Result<Vec<LabLog>> {
    let mut sql = String::from(
        "SELECT l.id, l.sop_id, s.title, l.title, l.date, l.research_line, l.step_checks_json,
                l.status, l.observations, l.conclusions, l.next_actions, l.linked_timeline_id,
                l.created_at, l.updated_at
         FROM lab_logs l
         LEFT JOIN lab_sops s ON l.sop_id = s.id
         WHERE 1=1",
    );
    let mut values: Vec<rusqlite::types::Value> = Vec::new();

    if let Some(sid) = sop_id.map(str::trim).filter(|s| !s.is_empty() && *s != "all") {
        sql.push_str(" AND l.sop_id = ?");
        values.push(rusqlite::types::Value::Text(sid.to_string()));
    }
    if let Some(st) = status.map(str::trim).filter(|s| !s.is_empty() && *s != "all") {
        sql.push_str(" AND l.status = ?");
        values.push(rusqlite::types::Value::Text(st.to_string()));
    }
    if let Some(dt) = date.map(str::trim).filter(|s| !s.is_empty() && *s != "all") {
        sql.push_str(" AND l.date = ?");
        values.push(rusqlite::types::Value::Text(dt.to_string()));
    }

    sql.push_str(" ORDER BY l.date DESC, l.updated_at DESC");

    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map(rusqlite::params_from_iter(values), map_log_row)?;
    let mut out = Vec::new();
    for r in rows {
        out.push(r?);
    }
    Ok(out)
}

pub fn lab_log_list_inner(
    conn: &Connection,
    sop_id: Option<&str>,
    status: Option<&str>,
) -> Result<Vec<LabLog>> {
    lab_log_list_filtered_inner(conn, sop_id, status, None)
}

pub fn lab_log_upsert_inner(conn: &Connection, payload: LabLogInput) -> Result<LabLog> {
    let title = payload.title.trim().to_string();
    if title.is_empty() {
        return Err(anyhow!("Lab log title cannot be empty"));
    }
    let date = payload.date.trim().to_string();
    if date.is_empty() {
        return Err(anyhow!("Lab log date cannot be empty"));
    }

    let now = db::now_iso();
    let sop_id = payload
        .sop_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);
    let linked_timeline_id = payload
        .linked_timeline_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);
    let status = payload
        .status
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("running");
    let step_checks_json = serde_json::to_string(&payload.step_checks.unwrap_or_default())?;

    let target_id = payload
        .id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);

    if let Some(ref existing_id) = target_id {
        let exists: bool = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM lab_logs WHERE id = ?1)",
            params![existing_id],
            |r| r.get(0),
        )?;
        if exists {
            conn.execute(
                "UPDATE lab_logs
                 SET sop_id = ?1, title = ?2, date = ?3, research_line = ?4, status = ?5,
                     step_checks_json = ?6, observations = ?7, conclusions = ?8,
                     next_actions = ?9, linked_timeline_id = ?10, updated_at = ?11
                 WHERE id = ?12",
                params![
                    sop_id,
                    title,
                    date,
                    payload.research_line.unwrap_or_default().trim(),
                    status,
                    step_checks_json,
                    payload.observations.unwrap_or_default(),
                    payload.conclusions.unwrap_or_default(),
                    payload.next_actions.unwrap_or_default(),
                    linked_timeline_id,
                    now,
                    existing_id
                ],
            )?;
            return lab_log_get_by_id(conn, existing_id);
        }
    }

    let id = target_id.unwrap_or_else(|| Uuid::new_v4().to_string());
    conn.execute(
        "INSERT INTO lab_logs (
            id, sop_id, title, date, research_line, status, step_checks_json,
            observations, conclusions, next_actions, linked_timeline_id,
            created_at, updated_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?12)",
        params![
            id,
            sop_id,
            title,
            date,
            payload.research_line.unwrap_or_default().trim(),
            status,
            step_checks_json,
            payload.observations.unwrap_or_default(),
            payload.conclusions.unwrap_or_default(),
            payload.next_actions.unwrap_or_default(),
            linked_timeline_id,
            now
        ],
    )?;

    lab_log_get_by_id(conn, &id)
}

pub fn lab_log_delete_inner(conn: &Connection, id: &str) -> Result<()> {
    conn.execute("DELETE FROM lab_logs WHERE id = ?1", params![id])?;
    Ok(())
}

pub fn lab_daily_note_list_inner(
    conn: &Connection,
    date: Option<&str>,
    limit: Option<u32>,
) -> Result<Vec<LabDailyNote>> {
    let mut sql = String::from(
        "SELECT id, date, content, mentions_json, research_line, mood_tag, created_at, updated_at
         FROM lab_daily_notes
         WHERE 1=1",
    );
    let mut values: Vec<rusqlite::types::Value> = Vec::new();

    if let Some(dt) = date.map(str::trim).filter(|s| !s.is_empty() && *s != "all") {
        sql.push_str(" AND date = ?");
        values.push(rusqlite::types::Value::Text(dt.to_string()));
    }

    let lim = limit.unwrap_or(200).clamp(1, 500) as i64;
    sql.push_str(" ORDER BY date DESC, created_at DESC LIMIT ?");
    values.push(rusqlite::types::Value::Integer(lim));

    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map(rusqlite::params_from_iter(values), map_daily_note_row)?;
    let mut out = Vec::new();
    for r in rows {
        out.push(r?);
    }
    Ok(out)
}

pub fn lab_daily_note_upsert_inner(
    conn: &Connection,
    payload: LabDailyNoteInput,
) -> Result<LabDailyNote> {
    let date = payload.date.trim().to_string();
    if date.is_empty() {
        return Err(anyhow!("Lab daily note date cannot be empty"));
    }
    let content = payload.content.trim().to_string();
    if content.is_empty() {
        return Err(anyhow!("Lab daily note content cannot be empty"));
    }

    let now = db::now_iso();
    let mentions: Vec<LabMentionRef> = payload
        .mentions
        .unwrap_or_default()
        .into_iter()
        .filter(|m| !m.id.trim().is_empty() && !m.title.trim().is_empty())
        .map(|m| LabMentionRef {
            kind: match m.kind.trim() {
                "sop" => "sop".to_string(),
                _ => "log".to_string(),
            },
            id: m.id.trim().to_string(),
            title: m.title.trim().to_string(),
        })
        .collect();
    let mentions_json = serde_json::to_string(&mentions)?;
    let research_line = payload.research_line.unwrap_or_default().trim().to_string();
    let mood_tag = payload.mood_tag.unwrap_or_default().trim().to_string();

    let target_id = payload
        .id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);

    if let Some(ref existing_id) = target_id {
        let exists: bool = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM lab_daily_notes WHERE id = ?1)",
            params![existing_id],
            |r| r.get(0),
        )?;
        if exists {
            conn.execute(
                "UPDATE lab_daily_notes
                 SET date = ?1, content = ?2, mentions_json = ?3, research_line = ?4,
                     mood_tag = ?5, updated_at = ?6
                 WHERE id = ?7",
                params![
                    date,
                    content,
                    mentions_json,
                    research_line,
                    mood_tag,
                    now,
                    existing_id
                ],
            )?;
            return lab_daily_note_get_by_id(conn, existing_id);
        }
    }

    let id = target_id.unwrap_or_else(|| Uuid::new_v4().to_string());
    conn.execute(
        "INSERT INTO lab_daily_notes (
            id, date, content, mentions_json, research_line, mood_tag, created_at, updated_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7)",
        params![id, date, content, mentions_json, research_line, mood_tag, now],
    )?;

    lab_daily_note_get_by_id(conn, &id)
}

pub fn lab_daily_note_delete_inner(conn: &Connection, id: &str) -> Result<()> {
    conn.execute("DELETE FROM lab_daily_notes WHERE id = ?1", params![id])?;
    Ok(())
}

#[tauri::command]
pub fn lab_sop_list(
    state: State<'_, AppState>,
    category: Option<String>,
    search: Option<String>,
) -> Result<Vec<LabSop>, String> {
    let conn = state.lock_db().map_err(|e| e.to_string())?;
    lab_sop_list_inner(&conn, category.as_deref(), search.as_deref()).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn lab_sop_upsert(
    state: State<'_, AppState>,
    payload: LabSopInput,
) -> Result<LabSop, String> {
    let conn = state.lock_db().map_err(|e| e.to_string())?;
    lab_sop_upsert_inner(&conn, payload).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn lab_sop_delete(state: State<'_, AppState>, id: String) -> Result<(), String> {
    let conn = state.lock_db().map_err(|e| e.to_string())?;
    lab_sop_delete_inner(&conn, &id).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn lab_sop_sync_builtin(state: State<'_, AppState>) -> Result<LabSopSeedReport, String> {
    let conn = state.lock_db().map_err(|e| e.to_string())?;
    lab_sop_sync_builtin_inner(&conn).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn lab_sop_import_markdown(
    state: State<'_, AppState>,
    file_paths: Vec<String>,
    default_category: Option<String>,
) -> Result<Vec<LabSop>, String> {
    let conn = state.lock_db().map_err(|e| e.to_string())?;
    lab_sop_import_markdown_inner(&conn, file_paths, default_category.as_deref())
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn lab_log_list(
    state: State<'_, AppState>,
    sop_id: Option<String>,
    status: Option<String>,
    date: Option<String>,
) -> Result<Vec<LabLog>, String> {
    let conn = state.lock_db().map_err(|e| e.to_string())?;
    lab_log_list_filtered_inner(&conn, sop_id.as_deref(), status.as_deref(), date.as_deref())
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn lab_log_upsert(
    state: State<'_, AppState>,
    payload: LabLogInput,
) -> Result<LabLog, String> {
    let conn = state.lock_db().map_err(|e| e.to_string())?;
    lab_log_upsert_inner(&conn, payload).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn lab_log_delete(state: State<'_, AppState>, id: String) -> Result<(), String> {
    let conn = state.lock_db().map_err(|e| e.to_string())?;
    lab_log_delete_inner(&conn, &id).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn lab_daily_note_list(
    state: State<'_, AppState>,
    date: Option<String>,
    limit: Option<u32>,
) -> Result<Vec<LabDailyNote>, String> {
    let conn = state.lock_db().map_err(|e| e.to_string())?;
    lab_daily_note_list_inner(&conn, date.as_deref(), limit).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn lab_daily_note_upsert(
    state: State<'_, AppState>,
    payload: LabDailyNoteInput,
) -> Result<LabDailyNote, String> {
    let conn = state.lock_db().map_err(|e| e.to_string())?;
    lab_daily_note_upsert_inner(&conn, payload).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn lab_daily_note_delete(state: State<'_, AppState>, id: String) -> Result<(), String> {
    let conn = state.lock_db().map_err(|e| e.to_string())?;
    lab_daily_note_delete_inner(&conn, &id).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_lab_daily_note_crud_and_date_filter() {
        let conn = Connection::open_in_memory().unwrap();
        db::init_db(&conn).unwrap();

        let log_today = lab_log_upsert_inner(
            &conn,
            LabLogInput {
                title: "Protein Quantification".into(),
                date: "2026-11-28".into(),
                status: Some("running".into()),
                ..Default::default()
            },
        )
        .unwrap();
        let _log_other = lab_log_upsert_inner(
            &conn,
            LabLogInput {
                title: "qPCR Assay".into(),
                date: "2026-11-27".into(),
                status: Some("completed".into()),
                ..Default::default()
            },
        )
        .unwrap();

        let only_today = lab_log_list_filtered_inner(&conn, None, None, Some("2026-11-28")).unwrap();
        assert_eq!(only_today.len(), 1);
        assert_eq!(only_today[0].id, log_today.id);

        let created = lab_daily_note_upsert_inner(
            &conn,
            LabDailyNoteInput {
                id: None,
                date: "2026-11-28".into(),
                content: "Finished @《Protein Quantification》 standard curve R2=0.998".into(),
                mentions: Some(vec![LabMentionRef {
                    kind: "log".into(),
                    id: log_today.id.clone(),
                    title: log_today.title.clone(),
                }]),
                research_line: Some("Proteomics".into()),
                mood_tag: Some("正常推进".into()),
            },
        )
        .unwrap();
        assert_eq!(created.mentions.len(), 1);
        assert_eq!(created.mentions[0].id, log_today.id);

        let updated = lab_daily_note_upsert_inner(
            &conn,
            LabDailyNoteInput {
                id: Some(created.id.clone()),
                date: "2026-11-28".into(),
                content: "Updated note".into(),
                mentions: Some(created.mentions.clone()),
                research_line: Some("Proteomics".into()),
                mood_tag: Some("发现现象".into()),
            },
        )
        .unwrap();
        assert_eq!(updated.id, created.id);
        assert_eq!(updated.content, "Updated note");
        assert_eq!(updated.mood_tag, "发现现象");

        let list_today = lab_daily_note_list_inner(&conn, Some("2026-11-28"), None).unwrap();
        assert_eq!(list_today.len(), 1);
        let list_other = lab_daily_note_list_inner(&conn, Some("2026-11-27"), None).unwrap();
        assert!(list_other.is_empty());

        lab_daily_note_delete_inner(&conn, &created.id).unwrap();
        assert!(lab_daily_note_list_inner(&conn, None, None).unwrap().is_empty());
    }
}
