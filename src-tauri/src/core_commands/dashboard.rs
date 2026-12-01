use std::collections::BTreeMap;

use anyhow::Result;
use chrono::{Duration, Utc};
use rusqlite::{params, Connection};
use tauri::State;

use crate::core_commands::{lab, scholars, timeline};
use crate::core_models::{DashboardOverview, ResearchLineStat, ScholarPaperFilter};
use crate::state::AppState;

pub fn dashboard_get_overview_inner(conn: &Connection) -> Result<DashboardOverview> {
    let scholar_count: i64 =
        conn.query_row("SELECT COUNT(*) FROM scholars WHERE active = 1", [], |r| {
            r.get(0)
        })?;
    let unread_paper_count: i64 = conn.query_row(
        "SELECT COUNT(*) FROM scholar_papers WHERE is_read = 0",
        [],
        |r| r.get(0),
    )?;
    let idea_inbox_count: i64 = conn.query_row(
        "SELECT COUNT(*) FROM ideas WHERE status = 'inbox'",
        [],
        |r| r.get(0),
    )?;
    let idea_total_count: i64 = conn.query_row(
        "SELECT COUNT(*) FROM ideas WHERE status != 'discarded'",
        [],
        |r| r.get(0),
    )?;
    let active_sop_count: i64 =
        conn.query_row("SELECT COUNT(*) FROM lab_sops", [], |r| r.get(0))?;
    let zotero_pending_writes_count: i64 = conn.query_row(
        "SELECT COUNT(*) FROM zotero_pending_writes WHERE status = 'pending'",
        [],
        |r| r.get(0),
    )?;

    let today = Utc::now().date_naive();
    let today_str = today.format("%Y-%m-%d").to_string();
    let end_30d_str = (today + Duration::days(30)).format("%Y-%m-%d").to_string();

    let upcoming_deadlines = {
        let mut stmt = conn.prepare(
            "SELECT id, event_type, title, subtitle, target_date, end_date, research_line,
                    venue, tier_tags_json, acceptance_rate, starred, status, progress,
                    notes, linked_idea_id, linked_lab_id, created_at, updated_at
             FROM timeline_events
             WHERE status NOT IN ('completed', 'accepted', 'missed')
               AND target_date >= ?1
               AND target_date <= ?2
             ORDER BY target_date ASC, starred DESC
             LIMIT 8",
        )?;
        let rows = stmt.query_map(params![today_str, end_30d_str], timeline::map_timeline_row)?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        out
    };

    let recent_papers = scholars::scholar_list_papers_inner(
        conn,
        Some(ScholarPaperFilter {
            limit: Some(8),
            ..Default::default()
        }),
    )?;

    let mut recent_logs = lab::lab_log_list_inner(conn, None, None)?;
    recent_logs.truncate(6);

    // Aggregate per-research-line counts across ideas, timeline_events, lab_logs, lab_daily_notes, and expenses
    let mut line_map: BTreeMap<String, (i64, i64, i64, i64, f64)> = BTreeMap::new();

    {
        let mut stmt = conn.prepare(
            "SELECT TRIM(research_line), COUNT(*) FROM ideas
             WHERE status != 'discarded' AND TRIM(research_line) != ''
             GROUP BY TRIM(research_line)",
        )?;
        let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))?;
        for item in rows {
            let (name, cnt) = item?;
            line_map.entry(name).or_insert((0, 0, 0, 0, 0.0)).0 += cnt;
        }
    }
    {
        let mut stmt = conn.prepare(
            "SELECT TRIM(research_line), COUNT(*) FROM timeline_events
             WHERE TRIM(research_line) != ''
             GROUP BY TRIM(research_line)",
        )?;
        let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))?;
        for item in rows {
            let (name, cnt) = item?;
            line_map.entry(name).or_insert((0, 0, 0, 0, 0.0)).1 += cnt;
        }
    }
    {
        let mut stmt = conn.prepare(
            "SELECT TRIM(research_line), COUNT(*) FROM lab_logs
             WHERE TRIM(research_line) != ''
             GROUP BY TRIM(research_line)",
        )?;
        let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))?;
        for item in rows {
            let (name, cnt) = item?;
            line_map.entry(name).or_insert((0, 0, 0, 0, 0.0)).2 += cnt;
        }
    }
    {
        let mut stmt = conn.prepare(
            "SELECT TRIM(research_line), COUNT(*) FROM lab_daily_notes
             WHERE TRIM(research_line) != ''
             GROUP BY TRIM(research_line)",
        )?;
        let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))?;
        for item in rows {
            let (name, cnt) = item?;
            line_map.entry(name).or_insert((0, 0, 0, 0, 0.0)).2 += cnt;
        }
    }
    {
        let mut stmt = conn.prepare(
            "SELECT TRIM(research_line), COUNT(*), COALESCE(SUM(total_amount), 0.0)
             FROM expenses
             WHERE TRIM(research_line) != ''
             GROUP BY TRIM(research_line)",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, i64>(1)?,
                r.get::<_, f64>(2)?,
            ))
        })?;
        for item in rows {
            let (name, cnt, total) = item?;
            let entry = line_map.entry(name).or_insert((0, 0, 0, 0, 0.0));
            entry.3 += cnt;
            if total.is_finite() {
                entry.4 += total;
            }
        }
    }

    let mut research_line_stats: Vec<ResearchLineStat> = line_map
        .into_iter()
        .map(|(name, (ideas, events, logs, expenses, expense_total))| ResearchLineStat {
            name,
            ideas,
            events,
            logs,
            expenses,
            expense_total: (expense_total * 100.0).round() / 100.0,
        })
        .collect();
    research_line_stats.sort_by(|a, b| {
        let total_b = b.ideas + b.events + b.logs + b.expenses;
        let total_a = a.ideas + a.events + a.logs + a.expenses;
        total_b.cmp(&total_a).then_with(|| a.name.cmp(&b.name))
    });

    Ok(DashboardOverview {
        scholar_count,
        unread_paper_count,
        idea_inbox_count,
        idea_total_count,
        upcoming_deadlines,
        recent_papers,
        recent_logs,
        active_sop_count,
        zotero_pending_writes_count,
        research_line_stats,
    })
}

#[tauri::command]
pub fn dashboard_get_overview(state: State<'_, AppState>) -> Result<DashboardOverview, String> {
    let conn = state.lock_db().map_err(|e| e.to_string())?;
    dashboard_get_overview_inner(&conn).map_err(|e| e.to_string())
}
