use std::collections::BTreeMap;
use std::fs;
use std::path::Path;

use anyhow::{anyhow, Result};
use chrono::Utc;
use rusqlite::{params, Connection, OptionalExtension, Row};
use tauri::State;
use uuid::Uuid;

use crate::core_models::{
    Expense, ExpenseCategoryBreakdown, ExpenseCurrencyTotal, ExpenseFilter, ExpenseInput,
    ExpenseLineBreakdown, ExpenseMonthBreakdown, ExpenseStatusBreakdown, ExpenseSummary,
};
use crate::db;
use crate::expense_media;
use crate::state::AppState;

const UNASSIGNED_RESEARCH_LINE_TOKEN: &str = "__unassigned__";

pub fn normalize_category(raw: Option<&str>) -> &'static str {
    match raw
        .map(str::trim)
        .unwrap_or("")
        .to_ascii_lowercase()
        .as_str()
    {
        "reagent" => "reagent",
        "consumable" => "consumable",
        "antibody" => "antibody",
        "kit" => "kit",
        "equipment" => "equipment",
        "service" => "service",
        "animal" => "animal",
        "software" => "software",
        "other" => "other",
        _ => "reagent",
    }
}

pub fn normalize_currency(raw: Option<&str>) -> &'static str {
    match raw
        .map(str::trim)
        .unwrap_or("")
        .to_ascii_uppercase()
        .as_str()
    {
        "CNY" | "RMB" | "¥" | "￥" => "CNY",
        "USD" | "$" | "US$" => "USD",
        "EUR" | "€" => "EUR",
        "GBP" | "£" => "GBP",
        "JPY" => "JPY",
        _ => "CNY",
    }
}

pub fn normalize_status(raw: Option<&str>) -> &'static str {
    match raw
        .map(str::trim)
        .unwrap_or("")
        .to_ascii_lowercase()
        .as_str()
    {
        "planned" => "planned",
        "ordered" => "ordered",
        "purchased" => "purchased",
        "reimbursed" => "reimbursed",
        _ => "purchased",
    }
}

fn normalize_purchase_date(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        Utc::now().format("%Y-%m-%d").to_string()
    } else {
        trimmed.to_string()
    }
}

fn clean_str(raw: Option<String>) -> String {
    raw.map(|s| s.trim().to_string()).unwrap_or_default()
}

fn clean_opt_id(raw: Option<String>) -> Option<String> {
    raw.map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

fn round2(val: f64) -> f64 {
    if !val.is_finite() {
        return 0.0;
    }
    (val * 100.0).round() / 100.0
}

fn sanitize_non_negative(val: Option<f64>, default: f64) -> f64 {
    match val {
        Some(v) if v.is_finite() && v >= 0.0 => v,
        _ => default,
    }
}

fn map_expense_row(row: &Row<'_>) -> rusqlite::Result<Expense> {
    Ok(Expense {
        id: row.get(0)?,
        item_name: row.get(1)?,
        research_line: row.get(2)?,
        category: row.get(3)?,
        vendor: row.get(4)?,
        catalog_no: row.get(5)?,
        spec: row.get(6)?,
        experiment_purpose: row.get(7)?,
        linked_sop_id: row.get(8)?,
        linked_log_id: row.get(9)?,
        sop_title: row.get(10)?,
        log_title: row.get(11)?,
        product_url: row.get(12)?,
        image_path: row.get(13)?,
        image_source_url: row.get(14)?,
        delivery_note_path: row.get(15)?,
        unit_price: row.get(16)?,
        quantity: row.get(17)?,
        total_amount: row.get(18)?,
        currency: row.get(19)?,
        purchase_date: row.get(20)?,
        status: row.get(21)?,
        invoice_no: row.get(22)?,
        notes: row.get(23)?,
        created_at: row.get(24)?,
        updated_at: row.get(25)?,
    })
}

pub fn expense_get_by_id_inner(conn: &Connection, id: &str) -> Result<Expense> {
    conn.query_row(
        "SELECT e.id, e.item_name, e.research_line, e.category, e.vendor, e.catalog_no, e.spec,
                e.experiment_purpose, e.linked_sop_id, e.linked_log_id, s.title, l.title,
                e.product_url, e.image_path, e.image_source_url, e.delivery_note_path,
                e.unit_price, e.quantity, e.total_amount, e.currency, e.purchase_date, e.status,
                e.invoice_no, e.notes, e.created_at, e.updated_at
         FROM expenses e
         LEFT JOIN lab_sops s ON e.linked_sop_id = s.id
         LEFT JOIN lab_logs l ON e.linked_log_id = l.id
         WHERE e.id = ?1",
        params![id],
        map_expense_row,
    )
    .map_err(|e| anyhow!("Expense record not found ({id}): {e}"))
}

fn build_expense_where_clause(filter: Option<&ExpenseFilter>) -> (String, Vec<rusqlite::types::Value>) {
    let mut clauses = String::from(" WHERE 1=1");
    let mut values: Vec<rusqlite::types::Value> = Vec::new();

    let Some(f) = filter else {
        return (clauses, values);
    };

    // Research line filtering: `research_lines` takes precedence over `research_line` when non-empty.
    let multi_lines: Vec<String> = f
        .research_lines
        .as_ref()
        .map(|list| {
            list.iter()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect()
        })
        .unwrap_or_default();

    if !multi_lines.is_empty() {
        let has_all = multi_lines
            .iter()
            .any(|s| s.eq_ignore_ascii_case("all"));
        if !has_all {
            let mut sub_parts: Vec<&str> = Vec::with_capacity(multi_lines.len());
            for line in multi_lines {
                if line == UNASSIGNED_RESEARCH_LINE_TOKEN {
                    sub_parts.push("TRIM(e.research_line) = ''");
                } else {
                    sub_parts.push("TRIM(e.research_line) = TRIM(?)");
                    values.push(rusqlite::types::Value::Text(line));
                }
            }
            if !sub_parts.is_empty() {
                clauses.push_str(" AND (");
                clauses.push_str(&sub_parts.join(" OR "));
                clauses.push(')');
            }
        }
    } else if let Some(single) = f
        .research_line
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("all"))
    {
        if single == UNASSIGNED_RESEARCH_LINE_TOKEN {
            clauses.push_str(" AND TRIM(e.research_line) = ''");
        } else {
            clauses.push_str(" AND TRIM(e.research_line) = TRIM(?)");
            values.push(rusqlite::types::Value::Text(single.to_string()));
        }
    }

    if let Some(cat) = f
        .category
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("all"))
    {
        clauses.push_str(" AND LOWER(e.category) = LOWER(?)");
        values.push(rusqlite::types::Value::Text(cat.to_string()));
    }

    if let Some(st) = f
        .status
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("all"))
    {
        clauses.push_str(" AND LOWER(e.status) = LOWER(?)");
        values.push(rusqlite::types::Value::Text(st.to_string()));
    }

    if let Some(curr) = f
        .currency
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("all"))
    {
        clauses.push_str(" AND UPPER(e.currency) = UPPER(?)");
        values.push(rusqlite::types::Value::Text(curr.to_string()));
    }

    if let Some(from) = f
        .date_from
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        clauses.push_str(" AND e.purchase_date >= ?");
        values.push(rusqlite::types::Value::Text(from.to_string()));
    }

    if let Some(to) = f
        .date_to
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        clauses.push_str(" AND e.purchase_date <= ?");
        values.push(rusqlite::types::Value::Text(to.to_string()));
    }

    if let Some(q) = f
        .search
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let like = format!("%{}%", q.to_lowercase());
        clauses.push_str(
            " AND (
                LOWER(e.item_name) LIKE ?
                OR LOWER(e.vendor) LIKE ?
                OR LOWER(e.catalog_no) LIKE ?
                OR LOWER(e.spec) LIKE ?
                OR LOWER(e.experiment_purpose) LIKE ?
                OR LOWER(e.research_line) LIKE ?
                OR LOWER(e.invoice_no) LIKE ?
                OR LOWER(e.notes) LIKE ?
                OR LOWER(e.product_url) LIKE ?
            )",
        );
        for _ in 0..9 {
            values.push(rusqlite::types::Value::Text(like.clone()));
        }
    }

    (clauses, values)
}

/// Safely removes an orphaned expense media file (product image or delivery note) ONLY if:
/// 1. No expense row still references `image_path` in `image_path` or `delivery_note_path`, AND
/// 2. The file strictly resides inside `media_dir` (`<data_dir>/media/expenses/`).
pub fn cleanup_unreferenced_expense_image(conn: &Connection, media_dir: &Path, image_path: &str) {
    let trimmed = image_path.trim();
    if trimmed.is_empty() {
        return;
    }

    let ref_count: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM expenses WHERE TRIM(image_path) = ?1 OR TRIM(delivery_note_path) = ?1",
            params![trimmed],
            |r| r.get(0),
        )
        .unwrap_or(1);
    if ref_count > 0 {
        return;
    }

    let target = Path::new(trimmed);
    if !target.is_file() || !media_dir.is_dir() {
        return;
    }

    if let (Ok(canon_dir), Ok(canon_target)) = (fs::canonicalize(media_dir), fs::canonicalize(target)) {
        if canon_target.starts_with(&canon_dir) && canon_target != canon_dir {
            let _ = fs::remove_file(&canon_target);
        }
    }
}

pub fn expense_list_inner(
    conn: &Connection,
    filter: Option<&ExpenseFilter>,
) -> Result<Vec<Expense>> {
    let (where_sql, values) = build_expense_where_clause(filter);
    let sql = format!(
        "SELECT e.id, e.item_name, e.research_line, e.category, e.vendor, e.catalog_no, e.spec,
                e.experiment_purpose, e.linked_sop_id, e.linked_log_id, s.title, l.title,
                e.product_url, e.image_path, e.image_source_url, e.delivery_note_path,
                e.unit_price, e.quantity, e.total_amount, e.currency, e.purchase_date, e.status,
                e.invoice_no, e.notes, e.created_at, e.updated_at
         FROM expenses e
         LEFT JOIN lab_sops s ON e.linked_sop_id = s.id
         LEFT JOIN lab_logs l ON e.linked_log_id = l.id
         {where_sql}
         ORDER BY e.purchase_date DESC, e.created_at DESC"
    );

    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map(rusqlite::params_from_iter(values), map_expense_row)?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row?);
    }
    Ok(out)
}

pub fn expense_upsert_inner(
    conn: &Connection,
    payload: ExpenseInput,
    media_dir: Option<&Path>,
) -> Result<Expense> {
    let item_name = payload.item_name.trim().to_string();
    if item_name.is_empty() {
        return Err(anyhow!("Expense item name cannot be empty"));
    }

    let now = db::now_iso();
    let research_line = clean_str(payload.research_line);
    let category = normalize_category(payload.category.as_deref());
    let vendor = clean_str(payload.vendor);
    let catalog_no = clean_str(payload.catalog_no);
    let spec = clean_str(payload.spec);
    let experiment_purpose = clean_str(payload.experiment_purpose);
    let linked_sop_id = clean_opt_id(payload.linked_sop_id);
    let linked_log_id = clean_opt_id(payload.linked_log_id);
    let product_url = clean_str(payload.product_url);
    let image_path = clean_str(payload.image_path);
    let image_source_url = clean_str(payload.image_source_url);
    let delivery_note_input = payload.delivery_note_path.map(|s| s.trim().to_string());

    let unit_price = sanitize_non_negative(payload.unit_price, 0.0);
    let quantity = sanitize_non_negative(payload.quantity, 1.0);
    let total_amount = match payload.total_amount {
        Some(v) if v.is_finite() && v >= 0.0 => round2(v),
        _ => round2(unit_price * quantity),
    };

    let currency = normalize_currency(payload.currency.as_deref());
    let purchase_date = normalize_purchase_date(&payload.purchase_date);
    let status = normalize_status(payload.status.as_deref());
    let invoice_no = clean_str(payload.invoice_no);
    let notes = clean_str(payload.notes);

    let target_id = clean_opt_id(payload.id);

    if let Some(ref existing_id) = target_id {
        let old_media: Option<(String, String)> = conn
            .query_row(
                "SELECT image_path, delivery_note_path FROM expenses WHERE id = ?1",
                params![existing_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;

        if let Some((prev_image_path, prev_delivery_note_path)) = old_media {
            let final_delivery_note_path = delivery_note_input
                .clone()
                .unwrap_or_else(|| prev_delivery_note_path.clone());

            conn.execute(
                "UPDATE expenses
                 SET item_name = ?1,
                     research_line = ?2,
                     category = ?3,
                     vendor = ?4,
                     catalog_no = ?5,
                     spec = ?6,
                     experiment_purpose = ?7,
                     linked_sop_id = ?8,
                     linked_log_id = ?9,
                     product_url = ?10,
                     image_path = ?11,
                     image_source_url = ?12,
                     delivery_note_path = ?13,
                     unit_price = ?14,
                     quantity = ?15,
                     total_amount = ?16,
                     currency = ?17,
                     purchase_date = ?18,
                     status = ?19,
                     invoice_no = ?20,
                     notes = ?21,
                     updated_at = ?22
                 WHERE id = ?23",
                params![
                    item_name,
                    research_line,
                    category,
                    vendor,
                    catalog_no,
                    spec,
                    experiment_purpose,
                    linked_sop_id,
                    linked_log_id,
                    product_url,
                    image_path,
                    image_source_url,
                    final_delivery_note_path,
                    unit_price,
                    quantity,
                    total_amount,
                    currency,
                    purchase_date,
                    status,
                    invoice_no,
                    notes,
                    now,
                    existing_id,
                ],
            )?;

            if let Some(dir) = media_dir {
                if !prev_image_path.trim().is_empty() && prev_image_path.trim() != image_path {
                    cleanup_unreferenced_expense_image(conn, dir, &prev_image_path);
                }
                if !prev_delivery_note_path.trim().is_empty()
                    && prev_delivery_note_path.trim() != final_delivery_note_path
                {
                    cleanup_unreferenced_expense_image(conn, dir, &prev_delivery_note_path);
                }
            }

            return expense_get_by_id_inner(conn, existing_id);
        }
    }

    let id = target_id.unwrap_or_else(|| Uuid::new_v4().to_string());
    let delivery_note_path = delivery_note_input.unwrap_or_default();
    conn.execute(
        "INSERT INTO expenses (
            id, item_name, research_line, category, vendor, catalog_no, spec,
            experiment_purpose, linked_sop_id, linked_log_id, product_url,
            image_path, image_source_url, delivery_note_path, unit_price, quantity, total_amount,
            currency, purchase_date, status, invoice_no, notes, created_at, updated_at
         ) VALUES (
            ?1, ?2, ?3, ?4, ?5, ?6, ?7,
            ?8, ?9, ?10, ?11,
            ?12, ?13, ?14, ?15, ?16, ?17,
            ?18, ?19, ?20, ?21, ?22, ?23, ?23
         )",
        params![
            id,
            item_name,
            research_line,
            category,
            vendor,
            catalog_no,
            spec,
            experiment_purpose,
            linked_sop_id,
            linked_log_id,
            product_url,
            image_path,
            image_source_url,
            delivery_note_path,
            unit_price,
            quantity,
            total_amount,
            currency,
            purchase_date,
            status,
            invoice_no,
            notes,
            now,
        ],
    )?;

    expense_get_by_id_inner(conn, &id)
}

pub fn expense_update_image_inner(
    conn: &Connection,
    id: &str,
    image_path: &str,
    image_source_url: &str,
    media_dir: Option<&Path>,
) -> Result<bool> {
    let trimmed_id = id.trim();
    if trimmed_id.is_empty() {
        return Ok(false);
    }

    let prev_image: Option<String> = conn
        .query_row(
            "SELECT image_path FROM expenses WHERE id = ?1",
            params![trimmed_id],
            |r| r.get(0),
        )
        .optional()?;

    let Some(old_path) = prev_image else {
        return Ok(false);
    };

    let new_path = image_path.trim();
    let new_source = image_source_url.trim();
    let now = db::now_iso();

    conn.execute(
        "UPDATE expenses
         SET image_path = ?1, image_source_url = ?2, updated_at = ?3
         WHERE id = ?4",
        params![new_path, new_source, now, trimmed_id],
    )?;

    if let Some(dir) = media_dir {
        if !old_path.trim().is_empty() && old_path.trim() != new_path {
            cleanup_unreferenced_expense_image(conn, dir, &old_path);
        }
    }

    Ok(true)
}

pub fn expense_update_delivery_note_inner(
    conn: &Connection,
    id: &str,
    delivery_note_path: &str,
    media_dir: Option<&Path>,
) -> Result<bool> {
    let trimmed_id = id.trim();
    if trimmed_id.is_empty() {
        return Ok(false);
    }

    let prev_path: Option<String> = conn
        .query_row(
            "SELECT delivery_note_path FROM expenses WHERE id = ?1",
            params![trimmed_id],
            |r| r.get(0),
        )
        .optional()?;

    let Some(old_path) = prev_path else {
        return Ok(false);
    };

    let new_path = delivery_note_path.trim();
    let now = db::now_iso();

    conn.execute(
        "UPDATE expenses
         SET delivery_note_path = ?1, updated_at = ?2
         WHERE id = ?3",
        params![new_path, now, trimmed_id],
    )?;

    if let Some(dir) = media_dir {
        if !old_path.trim().is_empty() && old_path.trim() != new_path {
            cleanup_unreferenced_expense_image(conn, dir, &old_path);
        }
    }

    Ok(true)
}

pub fn expense_delete_inner(conn: &Connection, id: &str, media_dir: Option<&Path>) -> Result<()> {
    let old_media: Option<(String, String)> = conn
        .query_row(
            "SELECT image_path, delivery_note_path FROM expenses WHERE id = ?1",
            params![id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;

    let deleted = conn.execute("DELETE FROM expenses WHERE id = ?1", params![id])?;
    if deleted > 0 {
        db::record_sync_tombstone(conn, "expenses", id);
    }

    if let (Some((prev_image, prev_delivery_note)), Some(dir)) = (old_media, media_dir) {
        if !prev_image.trim().is_empty() {
            cleanup_unreferenced_expense_image(conn, dir, &prev_image);
        }
        if !prev_delivery_note.trim().is_empty() && prev_delivery_note.trim() != prev_image.trim() {
            cleanup_unreferenced_expense_image(conn, dir, &prev_delivery_note);
        }
    }

    Ok(())
}

pub fn expense_get_summary_inner(
    conn: &Connection,
    filter: Option<&ExpenseFilter>,
) -> Result<ExpenseSummary> {
    let (where_sql, values) = build_expense_where_clause(filter);
    let sql = format!(
        "SELECT TRIM(e.research_line), e.category, e.status, UPPER(e.currency),
                substr(e.purchase_date, 1, 7), e.total_amount
         FROM expenses e
         {where_sql}"
    );

    let mut total_count: i64 = 0;
    let mut currency_map: BTreeMap<String, (f64, i64)> = BTreeMap::new();
    let mut line_map: BTreeMap<(String, String), (f64, i64)> = BTreeMap::new();
    let mut category_map: BTreeMap<(String, String), (f64, i64)> = BTreeMap::new();
    let mut status_map: BTreeMap<(String, String), (f64, i64)> = BTreeMap::new();
    let mut month_map: BTreeMap<(String, String), (f64, i64)> = BTreeMap::new();

    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map(rusqlite::params_from_iter(values), |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, String>(2)?,
            row.get::<_, String>(3)?,
            row.get::<_, String>(4)?,
            row.get::<_, f64>(5)?,
        ))
    })?;

    for item in rows {
        let (research_line, category, status, currency, month, amount) = item?;
        let amt = if amount.is_finite() { amount } else { 0.0 };
        total_count += 1;

        let c_entry = currency_map.entry(currency.clone()).or_insert((0.0, 0));
        c_entry.0 += amt;
        c_entry.1 += 1;

        let l_entry = line_map
            .entry((research_line, currency.clone()))
            .or_insert((0.0, 0));
        l_entry.0 += amt;
        l_entry.1 += 1;

        let cat_entry = category_map
            .entry((category, currency.clone()))
            .or_insert((0.0, 0));
        cat_entry.0 += amt;
        cat_entry.1 += 1;

        let st_entry = status_map
            .entry((status, currency.clone()))
            .or_insert((0.0, 0));
        st_entry.0 += amt;
        st_entry.1 += 1;

        let m_entry = month_map.entry((month, currency)).or_insert((0.0, 0));
        m_entry.0 += amt;
        m_entry.1 += 1;
    }

    let mut currency_totals: Vec<ExpenseCurrencyTotal> = currency_map
        .into_iter()
        .map(|(currency, (sum, count))| ExpenseCurrencyTotal {
            currency,
            total_amount: round2(sum),
            count,
        })
        .collect();
    currency_totals.sort_by(|a, b| {
        b.total_amount
            .total_cmp(&a.total_amount)
            .then_with(|| a.currency.cmp(&b.currency))
    });

    let mut by_research_line: Vec<ExpenseLineBreakdown> = line_map
        .into_iter()
        .map(|((research_line, currency), (sum, count))| ExpenseLineBreakdown {
            research_line,
            currency,
            total_amount: round2(sum),
            count,
        })
        .collect();
    by_research_line.sort_by(|a, b| {
        b.total_amount
            .total_cmp(&a.total_amount)
            .then_with(|| a.research_line.cmp(&b.research_line))
            .then_with(|| a.currency.cmp(&b.currency))
    });

    let mut by_category: Vec<ExpenseCategoryBreakdown> = category_map
        .into_iter()
        .map(|((category, currency), (sum, count))| ExpenseCategoryBreakdown {
            category,
            currency,
            total_amount: round2(sum),
            count,
        })
        .collect();
    by_category.sort_by(|a, b| {
        b.total_amount
            .total_cmp(&a.total_amount)
            .then_with(|| a.category.cmp(&b.category))
            .then_with(|| a.currency.cmp(&b.currency))
    });

    let mut by_status: Vec<ExpenseStatusBreakdown> = status_map
        .into_iter()
        .map(|((status, currency), (sum, count))| ExpenseStatusBreakdown {
            status,
            currency,
            total_amount: round2(sum),
            count,
        })
        .collect();
    by_status.sort_by(|a, b| {
        b.total_amount
            .total_cmp(&a.total_amount)
            .then_with(|| a.status.cmp(&b.status))
            .then_with(|| a.currency.cmp(&b.currency))
    });

    let by_month: Vec<ExpenseMonthBreakdown> = month_map
        .into_iter()
        .map(|((month, currency), (sum, count))| ExpenseMonthBreakdown {
            month,
            currency,
            total_amount: round2(sum),
            count,
        })
        .collect();

    Ok(ExpenseSummary {
        total_count,
        currency_totals,
        by_research_line,
        by_category,
        by_status,
        by_month,
    })
}

#[tauri::command]
pub fn expense_list(
    state: State<'_, AppState>,
    filter: Option<ExpenseFilter>,
) -> Result<Vec<Expense>, String> {
    let conn = state.lock_db().map_err(|e| e.to_string())?;
    expense_list_inner(&conn, filter.as_ref()).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn expense_upsert(
    state: State<'_, AppState>,
    payload: ExpenseInput,
) -> Result<Expense, String> {
    let media_dir = expense_media::resolve_expense_media_dir(&state.db_path);
    let conn = state.lock_db().map_err(|e| e.to_string())?;
    expense_upsert_inner(&conn, payload, Some(&media_dir)).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn expense_delete(state: State<'_, AppState>, id: String) -> Result<(), String> {
    let media_dir = expense_media::resolve_expense_media_dir(&state.db_path);
    let conn = state.lock_db().map_err(|e| e.to_string())?;
    expense_delete_inner(&conn, &id, Some(&media_dir)).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn expense_get_summary(
    state: State<'_, AppState>,
    filter: Option<ExpenseFilter>,
) -> Result<ExpenseSummary, String> {
    let conn = state.lock_db().map_err(|e| e.to_string())?;
    expense_get_summary_inner(&conn, filter.as_ref()).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core_commands::{dashboard, lab, settings};
    use crate::core_models::{LabLogInput, LabSopInput};

    fn make_temp_media_dir(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "orion_test_expenses_{tag}_{}",
            Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn test_expense_crud_filtering_summary_and_dashboard_stats() {
        let conn = Connection::open_in_memory().unwrap();
        db::init_db(&conn).unwrap();

        let sop = lab::lab_sop_upsert_inner(
            &conn,
            LabSopInput {
                category: "wet".into(),
                group_name: "General".into(),
                title: "Standard Western Blot".into(),
                ..Default::default()
            },
        )
        .unwrap();

        let log = lab::lab_log_upsert_inner(
            &conn,
            LabLogInput {
                sop_id: Some(sop.id.clone()),
                title: "WB Run #101".into(),
                date: "2026-10-15".into(),
                research_line: Some("Line Alpha".into()),
                ..Default::default()
            },
        )
        .unwrap();

        // Empty item_name must be rejected
        assert!(expense_upsert_inner(
            &conn,
            ExpenseInput {
                item_name: "   ".into(),
                purchase_date: "2026-10-15".into(),
                ..Default::default()
            },
            None,
        )
        .is_err());

        // 1. Insert with auto total_amount and SOP/Log links
        let e1 = expense_upsert_inner(
            &conn,
            ExpenseInput {
                item_name: "  Anti-Beta-Actin Antibody  ".into(),
                research_line: Some("Line Alpha".into()),
                category: Some("antibody".into()),
                vendor: Some("Acme Bio".into()),
                catalog_no: Some("AB-1001".into()),
                spec: Some("100 μL".into()),
                experiment_purpose: Some("Loading control".into()),
                linked_sop_id: Some(sop.id.clone()),
                linked_log_id: Some(log.id.clone()),
                product_url: Some("https://example.com/products/AB-1001".into()),
                unit_price: Some(1850.5),
                quantity: Some(2.0),
                total_amount: None, // auto -> 3701.00
                currency: Some("CNY".into()),
                purchase_date: "2026-10-15".into(),
                status: Some("purchased".into()),
                invoice_no: Some("INV-2026-001".into()),
                notes: Some("Stored at -20C".into()),
                ..Default::default()
            },
            None,
        )
        .unwrap();
        assert_eq!(e1.item_name, "Anti-Beta-Actin Antibody");
        assert_eq!(e1.total_amount, 3701.0);
        assert_eq!(e1.sop_title.as_deref(), Some("Standard Western Blot"));
        assert_eq!(e1.log_title.as_deref(), Some("WB Run #101"));

        // 2. Insert USD item in Line Beta with manual total override
        let e2 = expense_upsert_inner(
            &conn,
            ExpenseInput {
                item_name: "RNA Extraction Kit".into(),
                research_line: Some("Line Beta".into()),
                category: Some("kit".into()),
                vendor: Some("Global Reagents".into()),
                catalog_no: Some("GR-5520".into()),
                spec: Some("50 preps".into()),
                experiment_purpose: Some("qPCR sample prep".into()),
                unit_price: Some(240.0),
                quantity: Some(2.0),
                total_amount: Some(450.25), // discounted override
                currency: Some("usd".into()),
                purchase_date: "2026-11-03".into(),
                status: Some("reimbursed".into()),
                ..Default::default()
            },
            None,
        )
        .unwrap();
        assert_eq!(e2.currency, "USD");
        assert_eq!(e2.total_amount, 450.25);

        // 3. Insert unassigned item with empty purchase_date (fallback to today)
        let e3 = expense_upsert_inner(
            &conn,
            ExpenseInput {
                item_name: "Pipette Tips 200uL".into(),
                research_line: None,
                category: Some("consumable".into()),
                vendor: Some("LabWare".into()),
                catalog_no: Some("LW-200".into()),
                unit_price: Some(45.0),
                quantity: Some(10.0),
                currency: Some("CNY".into()),
                purchase_date: "".into(),
                status: Some("ordered".into()),
                notes: Some("Shared bench tips".into()),
                ..Default::default()
            },
            None,
        )
        .unwrap();
        assert_eq!(e3.research_line, "");
        assert_eq!(e3.total_amount, 450.0);
        assert_eq!(e3.purchase_date.len(), 10);

        // Filter: unassigned single
        let unassigned = expense_list_inner(
            &conn,
            Some(&ExpenseFilter {
                research_line: Some("__unassigned__".into()),
                ..Default::default()
            }),
        )
        .unwrap();
        assert_eq!(unassigned.len(), 1);
        assert_eq!(unassigned[0].id, e3.id);

        // Filter: multi research_lines including __unassigned__
        let multi = expense_list_inner(
            &conn,
            Some(&ExpenseFilter {
                research_line: Some("Line Beta".into()), // ignored when research_lines non-empty
                research_lines: Some(vec!["Line Alpha".into(), "__unassigned__".into()]),
                ..Default::default()
            }),
        )
        .unwrap();
        assert_eq!(multi.len(), 2);

        // Filter: date range + status + case-insensitive search across catalog_no/invoice/notes
        let searched = expense_list_inner(
            &conn,
            Some(&ExpenseFilter {
                date_from: Some("2026-10-01".into()),
                date_to: Some("2026-10-31".into()),
                status: Some("purchased".into()),
                search: Some("inv-2026-001".into()),
                ..Default::default()
            }),
        )
        .unwrap();
        assert_eq!(searched.len(), 1);
        assert_eq!(searched[0].id, e1.id);

        // Summary aggregation
        let summary = expense_get_summary_inner(&conn, None).unwrap();
        assert_eq!(summary.total_count, 3);
        assert_eq!(summary.currency_totals.len(), 2);
        let cny = summary
            .currency_totals
            .iter()
            .find(|c| c.currency == "CNY")
            .unwrap();
        assert_eq!(cny.count, 2);
        assert_eq!(cny.total_amount, 4151.0);
        let usd = summary
            .currency_totals
            .iter()
            .find(|c| c.currency == "USD")
            .unwrap();
        assert_eq!(usd.count, 1);
        assert_eq!(usd.total_amount, 450.25);
        assert!(summary
            .by_month
            .iter()
            .any(|m| m.month == "2026-10" && m.currency == "CNY" && m.total_amount == 3701.0));
        assert!(summary
            .by_research_line
            .iter()
            .any(|l| l.research_line == "Line Alpha" && l.total_amount == 3701.0));

        // Dashboard stats include expenses & expense_total
        let overview = dashboard::dashboard_get_overview_inner(&conn).unwrap();
        let alpha_stat = overview
            .research_line_stats
            .iter()
            .find(|s| s.name == "Line Alpha")
            .expect("Line Alpha stat");
        assert_eq!(alpha_stat.expenses, 1);
        assert_eq!(alpha_stat.expense_total, 3701.0);
        let beta_stat = overview
            .research_line_stats
            .iter()
            .find(|s| s.name == "Line Beta")
            .expect("Line Beta stat");
        assert_eq!(beta_stat.expenses, 1);
        assert_eq!(beta_stat.expense_total, 450.25);
        // Unassigned expense must NOT create an empty research line stat
        assert!(overview
            .research_line_stats
            .iter()
            .all(|s| !s.name.trim().is_empty()));

        // Rename research line cascades to expenses
        let rename = settings::topic_rename_references_inner(&conn, "Line Alpha", "Line Gamma").unwrap();
        assert_eq!(rename.expenses_updated, 1);
        let updated_e1 = expense_get_by_id_inner(&conn, &e1.id).unwrap();
        assert_eq!(updated_e1.research_line, "Line Gamma");
    }

    #[test]
    fn test_expense_image_cleanup_safety() {
        let conn = Connection::open_in_memory().unwrap();
        db::init_db(&conn).unwrap();

        let media_dir = make_temp_media_dir("cleanup");
        let outside_dir = make_temp_media_dir("outside");
        let img1 = media_dir.join("exp_one.png");
        let img2 = media_dir.join("exp_two.png");
        let external_file = outside_dir.join("do_not_delete.png");
        fs::write(&img1, b"dummy1").unwrap();
        fs::write(&img2, b"dummy2").unwrap();
        fs::write(&external_file, b"external").unwrap();

        // Two rows share img1 initially
        let row_a = expense_upsert_inner(
            &conn,
            ExpenseInput {
                item_name: "Reagent A".into(),
                image_path: Some(img1.to_string_lossy().into_owned()),
                purchase_date: "2026-11-01".into(),
                ..Default::default()
            },
            Some(&media_dir),
        )
        .unwrap();
        let row_b = expense_upsert_inner(
            &conn,
            ExpenseInput {
                item_name: "Reagent B".into(),
                image_path: Some(img1.to_string_lossy().into_owned()),
                purchase_date: "2026-11-02".into(),
                ..Default::default()
            },
            Some(&media_dir),
        )
        .unwrap();

        // Replacing image on row_a must NOT delete img1 while row_b still references it
        expense_upsert_inner(
            &conn,
            ExpenseInput {
                id: Some(row_a.id.clone()),
                item_name: "Reagent A".into(),
                image_path: Some(img2.to_string_lossy().into_owned()),
                purchase_date: "2026-11-01".into(),
                ..Default::default()
            },
            Some(&media_dir),
        )
        .unwrap();
        assert!(img1.exists(), "shared image must not be deleted");

        // Deleting row_b removes the last reference to img1 -> img1 must be deleted
        expense_delete_inner(&conn, &row_b.id, Some(&media_dir)).unwrap();
        assert!(!img1.exists(), "orphaned image inside media_dir should be cleaned up");
        assert!(img2.exists(), "active image must remain");

        // External file outside media_dir must NEVER be deleted
        let row_ext = expense_upsert_inner(
            &conn,
            ExpenseInput {
                item_name: "External Ref".into(),
                image_path: Some(external_file.to_string_lossy().into_owned()),
                purchase_date: "2026-11-03".into(),
                ..Default::default()
            },
            Some(&media_dir),
        )
        .unwrap();
        expense_delete_inner(&conn, &row_ext.id, Some(&media_dir)).unwrap();
        assert!(external_file.exists(), "files outside media_dir must never be deleted");

        let _ = fs::remove_dir_all(&media_dir);
        let _ = fs::remove_dir_all(&outside_dir);
    }

    #[test]
    fn test_expense_delivery_note_partial_update_and_shared_orphan_cleanup() {
        let conn = Connection::open_in_memory().unwrap();
        db::init_db(&conn).unwrap();

        let media_dir = make_temp_media_dir("delivery_note_cleanup");
        let shared_file = media_dir.join("dn_shared.png");
        let dn_pdf = media_dir.join("dn_slip.pdf");
        let prod_img = media_dir.join("exp_prod.png");
        fs::write(&shared_file, b"shared-bytes").unwrap();
        fs::write(&dn_pdf, b"%PDF-1.4 slip").unwrap();
        fs::write(&prod_img, b"prod-bytes").unwrap();

        // Row A uses shared_file as product image and dn_pdf as delivery note
        let row_a = expense_upsert_inner(
            &conn,
            ExpenseInput {
                item_name: "Reagent Alpha".into(),
                image_path: Some(shared_file.to_string_lossy().into_owned()),
                delivery_note_path: Some(dn_pdf.to_string_lossy().into_owned()),
                purchase_date: "2026-11-10".into(),
                ..Default::default()
            },
            Some(&media_dir),
        )
        .unwrap();
        assert_eq!(row_a.delivery_note_path, dn_pdf.to_string_lossy());

        // Partial update with delivery_note_path: None must preserve existing delivery_note_path
        let updated_a = expense_upsert_inner(
            &conn,
            ExpenseInput {
                id: Some(row_a.id.clone()),
                item_name: "Reagent Alpha".into(),
                image_path: Some(shared_file.to_string_lossy().into_owned()),
                delivery_note_path: None,
                status: Some("reimbursed".into()),
                purchase_date: "2026-11-10".into(),
                ..Default::default()
            },
            Some(&media_dir),
        )
        .unwrap();
        assert_eq!(updated_a.status, "reimbursed");
        assert_eq!(updated_a.delivery_note_path, dn_pdf.to_string_lossy());
        assert!(dn_pdf.exists());

        // Row B references shared_file as its delivery_note_path
        let row_b = expense_upsert_inner(
            &conn,
            ExpenseInput {
                item_name: "Reagent Beta".into(),
                image_path: Some(prod_img.to_string_lossy().into_owned()),
                delivery_note_path: Some(shared_file.to_string_lossy().into_owned()),
                purchase_date: "2026-11-11".into(),
                ..Default::default()
            },
            Some(&media_dir),
        )
        .unwrap();

        // Deleting row_a cleans up dn_pdf (unreferenced), but must keep shared_file (still referenced by row_b.delivery_note_path)
        expense_delete_inner(&conn, &row_a.id, Some(&media_dir)).unwrap();
        assert!(!dn_pdf.exists(), "unreferenced delivery note must be deleted on row delete");
        assert!(
            shared_file.exists(),
            "file still referenced by another row's delivery_note_path must be preserved"
        );

        // Replacing delivery_note_path on row_b via Some("") clears it and removes now-unreferenced shared_file
        let cleared_b = expense_upsert_inner(
            &conn,
            ExpenseInput {
                id: Some(row_b.id.clone()),
                item_name: "Reagent Beta".into(),
                image_path: Some(prod_img.to_string_lossy().into_owned()),
                delivery_note_path: Some(String::new()),
                purchase_date: "2026-11-11".into(),
                ..Default::default()
            },
            Some(&media_dir),
        )
        .unwrap();
        assert_eq!(cleared_b.delivery_note_path, "");
        assert!(
            !shared_file.exists(),
            "shared file should be cleaned up once no image_path or delivery_note_path references it"
        );
        assert!(prod_img.exists());

        // Deleting row_b cleans up prod_img as well
        expense_delete_inner(&conn, &row_b.id, Some(&media_dir)).unwrap();
        assert!(!prod_img.exists());

        let _ = fs::remove_dir_all(&media_dir);
    }
}
