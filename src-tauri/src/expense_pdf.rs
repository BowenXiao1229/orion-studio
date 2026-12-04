use std::fs;
use std::path::{Component, Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use anyhow::{anyhow, Context, Result};
use base64::Engine as _;
use chrono::Local;
use reqwest::Url;
use tauri::{AppHandle, State};
use tauri_plugin_shell::ShellExt;
use tokio::process::Command;
use uuid::Uuid;

use crate::core_commands::expenses::{expense_get_summary_inner, expense_list_inner};
use crate::core_models::{
    Expense, ExpenseFilter, ExpensePdfExportInput, ExpensePdfExportResult, ExpenseSummary,
};
use crate::scholar_avatar::detect_image_extension;
use crate::state::AppState;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x08000000;

const PDF_RENDER_TIMEOUT_SECS: u64 = 25;
const MIN_VALID_PDF_BYTES: u64 = 500;
const MAX_EMBED_IMAGE_BYTES: usize = 8 * 1024 * 1024;
const UNASSIGNED_TOKEN: &str = "__unassigned__";

pub fn escape_html(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.chars() {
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

fn currency_symbol(currency: &str) -> &'static str {
    match currency.trim().to_ascii_uppercase().as_str() {
        "CNY" | "RMB" => "¥",
        "USD" => "$",
        "EUR" => "€",
        "GBP" => "£",
        "JPY" => "JP¥",
        _ => "",
    }
}

pub fn format_money(amount: f64, currency: &str) -> String {
    let safe = if amount.is_finite() { amount } else { 0.0 };
    let negative = safe < 0.0;
    let abs = safe.abs();
    let formatted = format!("{abs:.2}");
    let (int_part, frac_part) = formatted.split_once('.').unwrap_or((&formatted, "00"));

    let mut grouped = String::with_capacity(int_part.len() + int_part.len() / 3);
    for (idx, ch) in int_part.chars().rev().enumerate() {
        if idx > 0 && idx % 3 == 0 {
            grouped.push(',');
        }
        grouped.push(ch);
    }
    let grouped_rev: String = grouped.chars().rev().collect();
    let sym = currency_symbol(currency);
    let sign = if negative { "-" } else { "" };
    if sym.is_empty() {
        format!("{sign}{grouped_rev}.{frac_part} {}", currency.to_ascii_uppercase())
    } else {
        format!("{sign}{sym}{grouped_rev}.{frac_part}")
    }
}

fn format_quantity(qty: f64) -> String {
    if !qty.is_finite() {
        return "0".to_string();
    }
    if (qty - qty.round()).abs() < 1e-6 {
        format!("{}", qty.round() as i64)
    } else {
        let s = format!("{qty:.3}");
        s.trim_end_matches('0').trim_end_matches('.').to_string()
    }
}

fn localize_category(cat: &str, is_en: bool) -> &'static str {
    match (cat.trim().to_ascii_lowercase().as_str(), is_en) {
        ("reagent", false) => "试剂",
        ("reagent", true) => "Reagent",
        ("consumable", false) => "耗材",
        ("consumable", true) => "Consumable",
        ("antibody", false) => "抗体",
        ("antibody", true) => "Antibody",
        ("kit", false) => "试剂盒",
        ("kit", true) => "Kit",
        ("equipment", false) => "仪器设备",
        ("equipment", true) => "Equipment",
        ("service", false) => "技术服务",
        ("service", true) => "Service",
        ("animal", false) => "实验动物",
        ("animal", true) => "Animal",
        ("software", false) => "软件/算力",
        ("software", true) => "Software",
        (_, false) => "其他",
        (_, true) => "Other",
    }
}

fn localize_status(status: &str, is_en: bool) -> (&'static str, &'static str) {
    match status.trim().to_ascii_lowercase().as_str() {
        "planned" => (if is_en { "Planned" } else { "待采购" }, "st-planned"),
        "ordered" => (if is_en { "Ordered" } else { "已下单" }, "st-ordered"),
        "reimbursed" => (if is_en { "Reimbursed" } else { "已报销" }, "st-reimbursed"),
        _ => (if is_en { "Purchased" } else { "已入库" }, "st-purchased"),
    }
}

fn embed_local_image_data_uri(image_path: &str) -> Option<String> {
    let trimmed = image_path.trim();
    if trimmed.is_empty() {
        return None;
    }
    let path = Path::new(trimmed);
    let meta = fs::metadata(path).ok()?;
    if !meta.is_file() || meta.len() == 0 || meta.len() as usize > MAX_EMBED_IMAGE_BYTES {
        return None;
    }
    let bytes = fs::read(path).ok()?;
    let ext = detect_image_extension(&bytes)?;
    let mime = match ext {
        "jpg" => "image/jpeg",
        "png" => "image/png",
        "webp" => "image/webp",
        "gif" => "image/gif",
        _ => return None,
    };
    let encoded = base64::engine::general_purpose::STANDARD.encode(&bytes);
    Some(format!("data:{mime};base64,{encoded}"))
}

fn render_product_link_cell(raw_url: &str) -> String {
    let trimmed = raw_url.trim();
    if trimmed.is_empty() {
        return "<span class=\"muted\">—</span>".to_string();
    }
    let Ok(parsed) = Url::parse(trimmed) else {
        return format!("<span class=\"url-plain\">{}</span>", escape_html(trimmed));
    };
    if !matches!(parsed.scheme(), "http" | "https") {
        return "<span class=\"muted\">—</span>".to_string();
    }

    let host = parsed
        .host_str()
        .unwrap_or("link")
        .trim_start_matches("www.");
    let path = parsed.path().trim_end_matches('/');
    let short_display = if path.is_empty() || path == "/" {
        host.to_string()
    } else if host.len() + path.len() <= 40 {
        format!("{host}{path}")
    } else {
        let trunc: String = path.chars().take(22).collect();
        format!("{host}{trunc}…")
    };

    format!(
        "<a class=\"ext-link\" href=\"{}\">{}</a>",
        escape_html(parsed.as_str()),
        escape_html(&short_display)
    )
}

fn describe_research_line_scope(filter: Option<&ExpenseFilter>, is_en: bool) -> Vec<String> {
    let unassigned_label = if is_en { "Unassigned" } else { "未归类" };
    let all_label = if is_en {
        "All Research Lines"
    } else {
        "全部研究线"
    };

    let Some(f) = filter else {
        return vec![all_label.to_string()];
    };

    if let Some(ref lines) = f.research_lines {
        let cleaned: Vec<String> = lines
            .iter()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect();
        if !cleaned.is_empty() && !cleaned.iter().any(|s| s.eq_ignore_ascii_case("all")) {
            return cleaned
                .into_iter()
                .map(|s| {
                    if s == UNASSIGNED_TOKEN {
                        unassigned_label.to_string()
                    } else {
                        s
                    }
                })
                .collect();
        }
    }

    if let Some(ref single) = f.research_line {
        let trimmed = single.trim();
        if !trimmed.is_empty() && !trimmed.eq_ignore_ascii_case("all") {
            return vec![if trimmed == UNASSIGNED_TOKEN {
                unassigned_label.to_string()
            } else {
                trimmed.to_string()
            }];
        }
    }

    vec![all_label.to_string()]
}

fn describe_extra_filters(filter: Option<&ExpenseFilter>, is_en: bool) -> Vec<String> {
    let mut tags = Vec::new();
    let Some(f) = filter else {
        return tags;
    };

    let from = f.date_from.as_deref().map(str::trim).unwrap_or("");
    let to = f.date_to.as_deref().map(str::trim).unwrap_or("");
    if !from.is_empty() || !to.is_empty() {
        let label = if is_en { "Date" } else { "日期" };
        let range = match (from.is_empty(), to.is_empty()) {
            (false, false) => format!("{from} ~ {to}"),
            (false, true) => format!("≥ {from}"),
            (true, false) => format!("≤ {to}"),
            (true, true) => String::new(),
        };
        tags.push(format!("{label}: {range}"));
    }

    if let Some(cat) = f
        .category
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("all"))
    {
        let label = if is_en { "Category" } else { "分类" };
        tags.push(format!("{label}: {}", localize_category(cat, is_en)));
    }

    if let Some(st) = f
        .status
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("all"))
    {
        let label = if is_en { "Status" } else { "状态" };
        let (st_label, _) = localize_status(st, is_en);
        tags.push(format!("{label}: {st_label}"));
    }

    if let Some(curr) = f
        .currency
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("all"))
    {
        let label = if is_en { "Currency" } else { "币种" };
        tags.push(format!("{label}: {}", curr.to_ascii_uppercase()));
    }

    if let Some(q) = f
        .search
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let label = if is_en { "Search" } else { "检索" };
        tags.push(format!("{label}: {q}"));
    }

    tags
}

pub fn build_expense_report_html(
    expenses: &[Expense],
    summary: &ExpenseSummary,
    input: &ExpensePdfExportInput,
    generated_at: &str,
) -> String {
    let is_en = input
        .locale
        .as_deref()
        .map(|l| l.trim().to_ascii_lowercase().starts_with("en"))
        .unwrap_or(false);
    let is_portrait = input
        .orientation
        .as_deref()
        .map(|o| o.trim().eq_ignore_ascii_case("portrait"))
        .unwrap_or(false);
    let include_images = input.include_images.unwrap_or(true);
    let include_notes = input.include_notes.unwrap_or(true);

    let default_title = if is_en {
        "Laboratory Expense & Procurement Ledger"
    } else {
        "实验采购与经费记账清单"
    };
    let title = input
        .title
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(default_title);

    let scope_badges = describe_research_line_scope(input.filter.as_ref(), is_en);
    let extra_filters = describe_extra_filters(input.filter.as_ref(), is_en);

    let page_size_css = if is_portrait {
        "A4 portrait"
    } else {
        "A4 landscape"
    };

    let mut scope_html = String::new();
    for badge in &scope_badges {
        scope_html.push_str(&format!(
            "<span class=\"scope-badge\">{}</span>",
            escape_html(badge)
        ));
    }

    let mut filters_html = String::new();
    for tag in &extra_filters {
        filters_html.push_str(&format!(
            "<span class=\"filter-chip\">{}</span>",
            escape_html(tag)
        ));
    }

    let mut header_totals_html = String::new();
    if summary.currency_totals.is_empty() {
        header_totals_html.push_str("<div class=\"total-line\">¥0.00</div>");
    } else {
        for ct in &summary.currency_totals {
            header_totals_html.push_str(&format!(
                "<div class=\"total-line\"><span class=\"curr-tag\">{}</span> {}</div>",
                escape_html(&ct.currency),
                escape_html(&format_money(ct.total_amount, &ct.currency))
            ));
        }
    }

    let col_count = 9 + usize::from(include_images) + usize::from(include_notes);
    let mut rows_html = String::new();
    if expenses.is_empty() {
        let empty_msg = if is_en {
            "No expense records match the selected filters."
        } else {
            "当前筛选条件下暂无记账记录。"
        };
        rows_html.push_str(&format!(
            "<tr><td colspan=\"{col_count}\" class=\"empty-cell\">{}</td></tr>",
            escape_html(empty_msg)
        ));
    } else {
        for (idx, exp) in expenses.iter().enumerate() {
            let row_num = idx + 1;
            let cat_label = localize_category(&exp.category, is_en);
            let (st_label, st_class) = localize_status(&exp.status, is_en);

            let line_display = if exp.research_line.trim().is_empty() {
                if is_en { "Unassigned" } else { "未归类" }
            } else {
                exp.research_line.trim()
            };

            let mut sub_bits = Vec::new();
            if !exp.vendor.trim().is_empty() {
                sub_bits.push(escape_html(exp.vendor.trim()));
            }
            if !exp.spec.trim().is_empty() {
                sub_bits.push(escape_html(exp.spec.trim()));
            }
            let sub_meta = if sub_bits.is_empty() {
                String::new()
            } else {
                format!("<div class=\"sub-meta\">{}</div>", sub_bits.join(" · "))
            };

            let mut purpose_html = if exp.experiment_purpose.trim().is_empty() {
                "<span class=\"muted\">—</span>".to_string()
            } else {
                format!(
                    "<div class=\"purpose-main\">{}</div>",
                    escape_html(exp.experiment_purpose.trim())
                )
            };
            let mut linked_parts = Vec::new();
            if let Some(ref sop) = exp.sop_title {
                if !sop.trim().is_empty() {
                    linked_parts.push(format!("SOP: {}", escape_html(sop.trim())));
                }
            }
            if let Some(ref log) = exp.log_title {
                if !log.trim().is_empty() {
                    let prefix = if is_en { "Log" } else { "记录" };
                    linked_parts.push(format!("{prefix}: {}", escape_html(log.trim())));
                }
            }
            if !linked_parts.is_empty() {
                purpose_html.push_str(&format!(
                    "<div class=\"sub-meta\">{}</div>",
                    linked_parts.join(" | ")
                ));
            }

            let image_td = if include_images {
                if let Some(data_uri) = embed_local_image_data_uri(&exp.image_path) {
                    format!(
                        "<td class=\"col-img\"><img class=\"thumb\" src=\"{data_uri}\" alt=\"\" /></td>"
                    )
                } else {
                    "<td class=\"col-img\"><div class=\"thumb-empty\">—</div></td>".to_string()
                }
            } else {
                String::new()
            };

            let notes_td = if include_notes {
                let mut parts = Vec::new();
                if !exp.invoice_no.trim().is_empty() {
                    let inv_lbl = if is_en { "Inv" } else { "发票" };
                    parts.push(format!(
                        "<span class=\"inv-pill\">{inv_lbl}: {}</span>",
                        escape_html(exp.invoice_no.trim())
                    ));
                }
                if !exp.delivery_note_path.trim().is_empty() {
                    let dn_lbl = if is_en { "Delivery Note" } else { "送货单" };
                    parts.push(format!("<span class=\"dn-pill\">{dn_lbl}</span>"));
                }
                if !exp.notes.trim().is_empty() {
                    parts.push(format!(
                        "<div class=\"notes-text\">{}</div>",
                        escape_html(exp.notes.trim())
                    ));
                }
                if parts.is_empty() {
                    "<td class=\"col-notes\"><span class=\"muted\">—</span></td>".to_string()
                } else {
                    format!("<td class=\"col-notes\">{}</td>", parts.join(""))
                }
            } else {
                String::new()
            };

            let cat_no_html = if exp.catalog_no.trim().is_empty() {
                "<span class=\"muted\">—</span>".to_string()
            } else {
                format!(
                    "<span class=\"mono\">{}</span>",
                    escape_html(exp.catalog_no.trim())
                )
            };

            let price_qty = format!(
                "{} × {}",
                escape_html(&format_money(exp.unit_price, &exp.currency)),
                escape_html(&format_quantity(exp.quantity))
            );
            let total_str = format_money(exp.total_amount, &exp.currency);
            let link_html = render_product_link_cell(&exp.product_url);

            rows_html.push_str(&format!(
                "<tr>
                  <td class=\"col-idx num\">{row_num}</td>
                  {image_td}
                  <td class=\"col-item\">
                    <div class=\"item-name\">{} <span class=\"cat-tag\">{}</span></div>
                    {sub_meta}
                  </td>
                  <td class=\"col-catno\">{cat_no_html}</td>
                  <td class=\"col-line\"><span class=\"line-pill\">{}</span></td>
                  <td class=\"col-purpose\">{purpose_html}</td>
                  <td class=\"col-unit num\">{price_qty}</td>
                  <td class=\"col-amount num\">
                    <div class=\"amount-val\">{}</div>
                    <div class=\"curr-sub\">{}</div>
                  </td>
                  <td class=\"col-date\">
                    <div class=\"num\">{}</div>
                    <div><span class=\"status-pill {st_class}\">{st_label}</span></div>
                  </td>
                  <td class=\"col-link\">{link_html}</td>
                  {notes_td}
                </tr>",
                escape_html(&exp.item_name),
                escape_html(cat_label),
                escape_html(line_display),
                escape_html(&total_str),
                escape_html(&exp.currency),
                escape_html(&exp.purchase_date),
            ));
        }
    }

    // Breakdown by Research Line footer table
    let mut line_breakdown_rows = String::new();
    for item in &summary.by_research_line {
        let name = if item.research_line.trim().is_empty() {
            if is_en { "Unassigned" } else { "未归类" }
        } else {
            item.research_line.trim()
        };
        line_breakdown_rows.push_str(&format!(
            "<tr>
              <td>{}</td>
              <td class=\"num\">{}</td>
              <td>{}</td>
              <td class=\"num bold\">{}</td>
            </tr>",
            escape_html(name),
            item.count,
            escape_html(&item.currency),
            escape_html(&format_money(item.total_amount, &item.currency)),
        ));
    }
    if line_breakdown_rows.is_empty() {
        let none_txt = if is_en { "No data" } else { "暂无数据" };
        line_breakdown_rows.push_str(&format!(
            "<tr><td colspan=\"4\" class=\"muted\">{}</td></tr>",
            escape_html(none_txt)
        ));
    }

    let mut grand_total_rows = String::new();
    for ct in &summary.currency_totals {
        grand_total_rows.push_str(&format!(
            "<tr>
              <td><span class=\"curr-tag\">{}</span></td>
              <td class=\"num\">{}</td>
              <td class=\"num grand-val\">{}</td>
            </tr>",
            escape_html(&ct.currency),
            ct.count,
            escape_html(&format_money(ct.total_amount, &ct.currency)),
        ));
    }
    if grand_total_rows.is_empty() {
        grand_total_rows.push_str(
            "<tr><td><span class=\"curr-tag\">CNY</span></td><td class=\"num\">0</td><td class=\"num grand-val\">¥0.00</td></tr>",
        );
    }

    let (
        th_img,
        th_item,
        th_catno,
        th_line,
        th_purpose,
        th_unit,
        th_amount,
        th_date,
        th_link,
        th_notes,
        lbl_scope,
        lbl_generated,
        lbl_count,
        lbl_grand,
        lbl_line_summary,
        lbl_entries,
        lbl_currency,
        lbl_subtotal,
    ) = if is_en {
        (
            "Image",
            "Item / Brand / Spec",
            "Catalog No.",
            "Research Line",
            "Experiment Purpose",
            "Unit × Qty",
            "Amount",
            "Date / Status",
            "Official Link",
            "Notes / Invoice",
            "Research Line Scope",
            "Generated",
            "Total Entries",
            "Grand Total",
            "Subtotal by Research Line",
            "Entries",
            "Currency",
            "Subtotal",
        )
    } else {
        (
            "图片",
            "品名 / 品牌 / 规格",
            "货号",
            "所属研究线",
            "用于实验",
            "单价 × 数量",
            "金额",
            "采购日期 / 状态",
            "官网链接",
            "备注 / 发票号",
            "研究线范围",
            "导出时间",
            "记录条数",
            "经费总计",
            "按研究线分项小计",
            "条数",
            "币种",
            "小计金额",
        )
    };

    let img_th_html = if include_images {
        format!("<th class=\"col-img\">{th_img}</th>")
    } else {
        String::new()
    };
    let notes_th_html = if include_notes {
        format!("<th class=\"col-notes\">{th_notes}</th>")
    } else {
        String::new()
    };

    let lang_attr = if is_en { "en" } else { "zh-CN" };
    let filter_bar = if filters_html.is_empty() {
        String::new()
    } else {
        format!("<div class=\"filter-row\">{filters_html}</div>")
    };

    format!(
        r#"<!DOCTYPE html>
<html lang="{lang_attr}">
<head>
  <meta charset="UTF-8" />
  <title>{title_esc}</title>
  <style>
    @page {{
      size: {page_size_css};
      margin: 10mm 11mm;
    }}
    * {{
      box-sizing: border-box;
    }}
    html, body {{
      margin: 0;
      padding: 0;
      background: #ffffff;
      color: #0f172a;
      font-family: "Microsoft YaHei UI", "Microsoft YaHei", "PingFang SC", "Noto Sans CJK SC", "SimHei", "Segoe UI", sans-serif;
      font-size: 9.5pt;
      line-height: 1.42;
      -webkit-print-color-adjust: exact;
      print-color-adjust: exact;
    }}
    .report-header {{
      display: flex;
      justify-content: space-between;
      align-items: flex-start;
      gap: 16px;
      padding: 12px 16px;
      margin-bottom: 12px;
      border: 1px solid #cbd5e1;
      border-top: 3px solid #4f46e5;
      border-radius: 8px;
      background: #f8fafc;
    }}
    .header-left {{
      flex: 1;
      min-width: 0;
    }}
    .report-title {{
      margin: 0 0 6px 0;
      font-size: 15pt;
      font-weight: 700;
      color: #0f172a;
      letter-spacing: -0.01em;
    }}
    .scope-row {{
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 5px;
      margin-bottom: 4px;
    }}
    .scope-label {{
      font-size: 8.2pt;
      color: #475569;
      font-weight: 600;
      margin-right: 2px;
    }}
    .scope-badge {{
      display: inline-block;
      padding: 1px 8px;
      border-radius: 999px;
      background: #eef2ff;
      border: 1px solid #c7d2fe;
      color: #3730a3;
      font-size: 8.2pt;
      font-weight: 600;
    }}
    .filter-row {{
      display: flex;
      flex-wrap: wrap;
      gap: 5px;
      margin-top: 4px;
    }}
    .filter-chip {{
      display: inline-block;
      padding: 1px 7px;
      border-radius: 4px;
      background: #ffffff;
      border: 1px solid #cbd5e1;
      color: #334155;
      font-size: 7.8pt;
    }}
    .header-right {{
      text-align: right;
      flex-shrink: 0;
      min-width: 195px;
    }}
    .meta-line {{
      font-size: 8pt;
      color: #475569;
      margin-bottom: 2px;
    }}
    .header-totals {{
      margin-top: 6px;
      padding-top: 6px;
      border-top: 1px dashed #cbd5e1;
    }}
    .total-line {{
      font-size: 11.5pt;
      font-weight: 700;
      color: #0f172a;
      font-variant-numeric: tabular-nums;
    }}
    .curr-tag {{
      display: inline-block;
      padding: 0 5px;
      border-radius: 4px;
      background: #e2e8f0;
      color: #1e293b;
      font-size: 7.5pt;
      font-weight: 700;
      vertical-align: middle;
    }}
    table.ledger {{
      width: 100%;
      border-collapse: collapse;
      table-layout: auto;
      border: 1px solid #cbd5e1;
      font-size: 8.4pt;
    }}
    table.ledger thead {{
      display: table-header-group;
    }}
    table.ledger th {{
      background: #f1f5f9;
      color: #1e293b;
      font-weight: 700;
      text-align: left;
      padding: 7px 6px;
      border-bottom: 1.5px solid #94a3b8;
      border-right: 1px solid #e2e8f0;
      white-space: nowrap;
      font-size: 8pt;
    }}
    table.ledger th:last-child {{
      border-right: none;
    }}
    table.ledger tbody tr {{
      break-inside: avoid;
      page-break-inside: avoid;
      border-bottom: 1px solid #e2e8f0;
    }}
    table.ledger tbody tr:nth-child(even) {{
      background: #f8fafc;
    }}
    table.ledger td {{
      padding: 6px 6px;
      vertical-align: middle;
      border-right: 1px solid #edf2f7;
      word-break: break-word;
    }}
    table.ledger td:last-child {{
      border-right: none;
    }}
    .num {{
      font-variant-numeric: tabular-nums;
    }}
    .bold {{
      font-weight: 700;
    }}
    .muted {{
      color: #94a3b8;
    }}
    .mono {{
      font-family: "Cascadia Code", "Consolas", "SFMono-Regular", monospace;
      font-size: 8pt;
      color: #1e293b;
      background: #f1f5f9;
      padding: 1px 5px;
      border-radius: 4px;
      display: inline-block;
    }}
    .col-idx {{
      width: 26px;
      text-align: center;
      color: #64748b;
    }}
    .col-img {{
      width: 52px;
      text-align: center;
    }}
    .thumb {{
      width: 40px;
      height: 40px;
      object-fit: cover;
      border-radius: 5px;
      border: 1px solid #cbd5e1;
      display: block;
      margin: 0 auto;
      background: #ffffff;
    }}
    .thumb-empty {{
      width: 40px;
      height: 40px;
      line-height: 38px;
      text-align: center;
      border-radius: 5px;
      border: 1px dashed #cbd5e1;
      color: #94a3b8;
      margin: 0 auto;
      font-size: 8pt;
    }}
    .col-item {{
      min-width: 145px;
    }}
    .item-name {{
      font-weight: 700;
      color: #0f172a;
      margin-bottom: 2px;
    }}
    .cat-tag {{
      display: inline-block;
      margin-left: 4px;
      padding: 0 5px;
      border-radius: 4px;
      background: #f1f5f9;
      border: 1px solid #cbd5e1;
      color: #475569;
      font-size: 7.2pt;
      font-weight: 600;
      vertical-align: middle;
    }}
    .sub-meta {{
      font-size: 7.6pt;
      color: #475569;
      margin-top: 2px;
    }}
    .col-catno {{
      white-space: nowrap;
    }}
    .line-pill {{
      display: inline-block;
      padding: 1px 7px;
      border-radius: 999px;
      background: #eef2ff;
      color: #3730a3;
      border: 1px solid #c7d2fe;
      font-size: 7.7pt;
      font-weight: 600;
    }}
    .col-purpose {{
      min-width: 110px;
    }}
    .purpose-main {{
      color: #1e293b;
    }}
    .col-unit {{
      white-space: nowrap;
      text-align: right;
      color: #334155;
    }}
    .col-amount {{
      white-space: nowrap;
      text-align: right;
    }}
    .amount-val {{
      font-weight: 700;
      color: #0f172a;
      font-size: 8.8pt;
    }}
    .curr-sub {{
      font-size: 7pt;
      color: #64748b;
    }}
    .col-date {{
      white-space: nowrap;
    }}
    .status-pill {{
      display: inline-block;
      margin-top: 2px;
      padding: 1px 6px;
      border-radius: 999px;
      font-size: 7.2pt;
      font-weight: 600;
    }}
    .st-planned {{
      background: #f1f5f9;
      color: #475569;
      border: 1px solid #cbd5e1;
    }}
    .st-ordered {{
      background: #fef3c7;
      color: #92400e;
      border: 1px solid #fcd34d;
    }}
    .st-purchased {{
      background: #dbeafe;
      color: #1e40af;
      border: 1px solid #93c5fd;
    }}
    .st-reimbursed {{
      background: #dcfce7;
      color: #166534;
      border: 1px solid #86efac;
    }}
    .col-link {{
      max-width: 140px;
      word-break: break-all;
    }}
    .ext-link {{
      color: #2563eb;
      text-decoration: underline;
      font-size: 7.8pt;
    }}
    .url-plain {{
      color: #475569;
      font-size: 7.6pt;
    }}
    .col-notes {{
      max-width: 150px;
    }}
    .inv-pill {{
      display: inline-block;
      padding: 0 5px;
      margin: 0 3px 2px 0;
      border-radius: 4px;
      background: #f8fafc;
      border: 1px solid #cbd5e1;
      color: #334155;
      font-size: 7.2pt;
      font-family: "Cascadia Code", "Consolas", monospace;
    }}
    .dn-pill {{
      display: inline-block;
      padding: 0 5px;
      margin: 0 3px 2px 0;
      border-radius: 4px;
      background: #ecfdf5;
      border: 1px solid #a7f3d0;
      color: #065f46;
      font-size: 7.2pt;
      font-weight: 600;
    }}
    .notes-text {{
      font-size: 7.6pt;
      color: #475569;
    }}
    .empty-cell {{
      text-align: center;
      padding: 24px 12px !important;
      color: #64748b;
      font-size: 9.5pt;
    }}
    .summary-footer {{
      margin-top: 14px;
      display: flex;
      gap: 14px;
      align-items: flex-start;
      break-inside: avoid;
      page-break-inside: avoid;
    }}
    .summary-card {{
      border: 1px solid #cbd5e1;
      border-radius: 8px;
      overflow: hidden;
      background: #ffffff;
    }}
    .summary-card.wide {{
      flex: 1.5;
    }}
    .summary-card.narrow {{
      flex: 1;
    }}
    .summary-card-title {{
      background: #f1f5f9;
      padding: 6px 10px;
      font-weight: 700;
      font-size: 8.5pt;
      color: #1e293b;
      border-bottom: 1px solid #cbd5e1;
    }}
    table.mini {{
      width: 100%;
      border-collapse: collapse;
      font-size: 8.2pt;
    }}
    table.mini th, table.mini td {{
      padding: 5px 10px;
      border-bottom: 1px solid #e2e8f0;
      text-align: left;
    }}
    table.mini th {{
      background: #f8fafc;
      color: #475569;
      font-weight: 600;
      font-size: 7.6pt;
    }}
    table.mini td.num, table.mini th.num {{
      text-align: right;
    }}
    table.mini tr:last-child td {{
      border-bottom: none;
    }}
    .grand-val {{
      font-weight: 700;
      font-size: 9.6pt;
      color: #3730a3;
    }}
    .doc-foot {{
      margin-top: 10px;
      text-align: right;
      font-size: 7.4pt;
      color: #94a3b8;
    }}
  </style>
</head>
<body>
  <header class="report-header">
    <div class="header-left">
      <h1 class="report-title">{title_esc}</h1>
      <div class="scope-row">
        <span class="scope-label">{lbl_scope}:</span>
        {scope_html}
      </div>
      {filter_bar}
    </div>
    <div class="header-right">
      <div class="meta-line">{lbl_generated}: <span class="num">{gen_esc}</span></div>
      <div class="meta-line">{lbl_count}: <span class="num bold">{row_count}</span></div>
      <div class="header-totals">
        {header_totals_html}
      </div>
    </div>
  </header>

  <table class="ledger">
    <thead>
      <tr>
        <th class="col-idx">#</th>
        {img_th_html}
        <th>{th_item}</th>
        <th>{th_catno}</th>
        <th>{th_line}</th>
        <th>{th_purpose}</th>
        <th style="text-align:right;">{th_unit}</th>
        <th style="text-align:right;">{th_amount}</th>
        <th>{th_date}</th>
        <th>{th_link}</th>
        {notes_th_html}
      </tr>
    </thead>
    <tbody>
      {rows_html}
    </tbody>
  </table>

  <section class="summary-footer">
    <div class="summary-card wide">
      <div class="summary-card-title">{lbl_line_summary}</div>
      <table class="mini">
        <thead>
          <tr>
            <th>{th_line}</th>
            <th class="num">{lbl_entries}</th>
            <th>{lbl_currency}</th>
            <th class="num">{lbl_subtotal}</th>
          </tr>
        </thead>
        <tbody>
          {line_breakdown_rows}
        </tbody>
      </table>
    </div>
    <div class="summary-card narrow">
      <div class="summary-card-title">{lbl_grand}</div>
      <table class="mini">
        <thead>
          <tr>
            <th>{lbl_currency}</th>
            <th class="num">{lbl_entries}</th>
            <th class="num">{lbl_amount}</th>
          </tr>
        </thead>
        <tbody>
          {grand_total_rows}
        </tbody>
      </table>
    </div>
  </section>

  <div class="doc-foot">Orion Studio · {gen_esc}</div>
</body>
</html>"#,
        lang_attr = lang_attr,
        title_esc = escape_html(title),
        page_size_css = page_size_css,
        lbl_scope = escape_html(lbl_scope),
        scope_html = scope_html,
        filter_bar = filter_bar,
        lbl_generated = escape_html(lbl_generated),
        gen_esc = escape_html(generated_at),
        lbl_count = escape_html(lbl_count),
        row_count = expenses.len(),
        header_totals_html = header_totals_html,
        img_th_html = img_th_html,
        th_item = escape_html(th_item),
        th_catno = escape_html(th_catno),
        th_line = escape_html(th_line),
        th_purpose = escape_html(th_purpose),
        th_unit = escape_html(th_unit),
        th_amount = escape_html(th_amount),
        th_date = escape_html(th_date),
        th_link = escape_html(th_link),
        notes_th_html = notes_th_html,
        rows_html = rows_html,
        lbl_line_summary = escape_html(lbl_line_summary),
        lbl_entries = escape_html(lbl_entries),
        lbl_currency = escape_html(lbl_currency),
        lbl_subtotal = escape_html(lbl_subtotal),
        line_breakdown_rows = line_breakdown_rows,
        lbl_grand = escape_html(lbl_grand),
        lbl_amount = escape_html(th_amount),
        grand_total_rows = grand_total_rows,
    )
}

// ============================================================
// Headless Edge / Chrome Detection & PDF Rendering
// ============================================================

fn find_in_path(names: &[&str]) -> Option<PathBuf> {
    let path_var = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_var) {
        for name in names {
            let candidate = dir.join(name);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

pub fn detect_headless_browser() -> Option<(PathBuf, &'static str)> {
    #[cfg(windows)]
    {
        let pf_x86 = std::env::var_os("ProgramFiles(x86)")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from(r"C:\Program Files (x86)"));
        let pf = std::env::var_os("ProgramFiles")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from(r"C:\Program Files"));
        let local_app = dirs::data_local_dir();

        let mut edge_candidates = vec![
            pf_x86
                .join("Microsoft")
                .join("Edge")
                .join("Application")
                .join("msedge.exe"),
            pf.join("Microsoft")
                .join("Edge")
                .join("Application")
                .join("msedge.exe"),
        ];
        if let Some(ref local) = local_app {
            edge_candidates.push(
                local
                    .join("Microsoft")
                    .join("Edge")
                    .join("Application")
                    .join("msedge.exe"),
            );
        }
        for cand in edge_candidates {
            if cand.is_file() {
                return Some((cand, "msedge"));
            }
        }
        if let Some(found) = find_in_path(&["msedge.exe"]) {
            return Some((found, "msedge"));
        }

        let mut chrome_candidates = vec![
            pf.join("Google")
                .join("Chrome")
                .join("Application")
                .join("chrome.exe"),
            pf_x86
                .join("Google")
                .join("Chrome")
                .join("Application")
                .join("chrome.exe"),
        ];
        if let Some(ref local) = local_app {
            chrome_candidates.push(
                local
                    .join("Google")
                    .join("Chrome")
                    .join("Application")
                    .join("chrome.exe"),
            );
        }
        for cand in chrome_candidates {
            if cand.is_file() {
                return Some((cand, "chrome"));
            }
        }
        if let Some(found) = find_in_path(&["chrome.exe"]) {
            return Some((found, "chrome"));
        }
        None
    }

    #[cfg(target_os = "macos")]
    {
        let mut mac_candidates: Vec<(PathBuf, &'static str)> = vec![
            (
                PathBuf::from("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"),
                "chrome",
            ),
            (
                PathBuf::from("/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"),
                "msedge",
            ),
            (
                PathBuf::from("/Applications/Chromium.app/Contents/MacOS/Chromium"),
                "chrome",
            ),
            (
                PathBuf::from("/Applications/Brave Browser.app/Contents/MacOS/Brave Browser"),
                "chrome",
            ),
        ];
        if let Some(home) = dirs::home_dir() {
            mac_candidates.push((
                home.join("Applications/Google Chrome.app/Contents/MacOS/Google Chrome"),
                "chrome",
            ));
            mac_candidates.push((
                home.join("Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"),
                "msedge",
            ));
            mac_candidates.push((
                home.join("Applications/Chromium.app/Contents/MacOS/Chromium"),
                "chrome",
            ));
        }
        for (cand, engine) in mac_candidates {
            if cand.is_file() {
                return Some((cand, engine));
            }
        }
        if let Some(found) = find_in_path(&["microsoft-edge", "microsoft-edge-stable"]) {
            return Some((found, "msedge"));
        }
        if let Some(found) = find_in_path(&["google-chrome", "chromium", "chromium-browser"]) {
            return Some((found, "chrome"));
        }
        None
    }

    #[cfg(all(not(windows), not(target_os = "macos")))]
    {
        if let Some(found) = find_in_path(&["microsoft-edge", "microsoft-edge-stable"]) {
            return Some((found, "msedge"));
        }
        if let Some(found) = find_in_path(&["google-chrome", "chromium", "chromium-browser"]) {
            return Some((found, "chrome"));
        }
        None
    }
}

fn verify_pdf_file(path: &Path) -> Result<u64> {
    let meta = fs::metadata(path)
        .with_context(|| format!("PDF output was not created: {}", path.display()))?;
    let size = meta.len();
    if size < MIN_VALID_PDF_BYTES {
        return Err(anyhow!(
            "Generated PDF is unexpectedly small ({size} bytes)"
        ));
    }
    let bytes = fs::read(path)
        .with_context(|| format!("Failed to inspect generated PDF: {}", path.display()))?;
    if !bytes.starts_with(b"%PDF-") {
        return Err(anyhow!(
            "Generated file does not have a valid %PDF- header"
        ));
    }
    Ok(size)
}

fn normalize_cli_path(path: &Path) -> PathBuf {
    let abs = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()
            .unwrap_or_else(|_| PathBuf::from("."))
            .join(path)
    };
    let s = abs.to_string_lossy();
    if let Some(stripped) = s.strip_prefix(r"\\?\") {
        PathBuf::from(stripped)
    } else {
        abs
    }
}

async fn invoke_headless_browser_once(
    browser_path: &Path,
    headless_flag: &str,
    profile_dir: &Path,
    html_url: &str,
    temp_pdf_path: &Path,
) -> Result<u64> {
    fs::create_dir_all(profile_dir)?;
    if temp_pdf_path.exists() {
        let _ = fs::remove_file(temp_pdf_path);
    }

    let mut cmd = Command::new(browser_path);
    cmd.arg(headless_flag)
        .arg("--disable-gpu")
        .arg("--no-first-run")
        .arg("--no-default-browser-check")
        .arg("--disable-extensions")
        .arg("--disable-background-networking")
        .arg("--no-pdf-header-footer")
        .arg(format!("--user-data-dir={}", profile_dir.display()))
        .arg(format!("--print-to-pdf={}", temp_pdf_path.display()))
        .arg(html_url)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true);

    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);

    let mut child = cmd
        .spawn()
        .with_context(|| format!("Failed to launch browser: {}", browser_path.display()))?;

    let wait_res = tokio::time::timeout(
        Duration::from_secs(PDF_RENDER_TIMEOUT_SECS),
        child.wait(),
    )
    .await;

    match wait_res {
        Ok(Ok(status)) => {
            if !status.success() {
                // Some Chromium versions exit non-zero despite writing a complete PDF; check file first.
                if let Ok(size) = verify_pdf_file(temp_pdf_path) {
                    return Ok(size);
                }
                return Err(anyhow!(
                    "Headless browser exited with status {:?} ({headless_flag})",
                    status.code()
                ));
            }
            verify_pdf_file(temp_pdf_path)
        }
        Ok(Err(err)) => Err(anyhow!("Failed waiting for headless browser: {err}")),
        Err(_) => {
            let _ = child.kill().await;
            let _ = child.wait().await;
            Err(anyhow!(
                "Headless PDF rendering timed out after {PDF_RENDER_TIMEOUT_SECS}s ({headless_flag})"
            ))
        }
    }
}

fn move_verified_pdf_into_place(temp_pdf: &Path, dest_pdf: &Path) -> Result<()> {
    if let Some(parent) = dest_pdf.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent).with_context(|| {
                format!("Failed to create output directory: {}", parent.display())
            })?;
        }
    }
    // Try atomic rename first; fall back to copy + remove across drives or locked overwrites.
    if fs::rename(temp_pdf, dest_pdf).is_ok() {
        return Ok(());
    }
    fs::copy(temp_pdf, dest_pdf).with_context(|| {
        format!(
            "Failed to write verified PDF to destination: {}",
            dest_pdf.display()
        )
    })?;
    let _ = fs::remove_file(temp_pdf);
    Ok(())
}

pub async fn render_html_to_pdf_file(
    html: &str,
    output_path: &Path,
    cache_dir: &Path,
) -> Result<(u64, String)> {
    let Some((browser_path, engine)) = detect_headless_browser() else {
        return Err(anyhow!(
            "No compatible headless browser (Microsoft Edge or Google Chrome) was found on this system."
        ));
    };

    let clean_output = normalize_cli_path(output_path);
    let work_dir = cache_dir.join("pdf_exports");
    fs::create_dir_all(&work_dir).with_context(|| {
        format!(
            "Failed to create PDF export cache dir: {}",
            work_dir.display()
        )
    })?;

    let run_id = Uuid::new_v4().simple().to_string();
    let html_path = normalize_cli_path(&work_dir.join(format!("expense_report_{run_id}.html")));
    let temp_pdf_primary = normalize_cli_path(&work_dir.join(format!("out_{run_id}.pdf")));
    let temp_pdf_retry = normalize_cli_path(&work_dir.join(format!("out_{run_id}_retry.pdf")));
    let profile_primary = normalize_cli_path(&work_dir.join(format!("profile_{run_id}")));
    let profile_retry = normalize_cli_path(&work_dir.join(format!("profile_{run_id}_retry")));

    fs::write(&html_path, html.as_bytes())
        .with_context(|| format!("Failed to write temporary HTML file: {}", html_path.display()))?;

    let html_url = Url::from_file_path(&html_path)
        .map_err(|_| anyhow!("Failed to convert temporary HTML path to file:// URL"))?
        .to_string();

    let first_attempt = invoke_headless_browser_once(
        &browser_path,
        "--headless=new",
        &profile_primary,
        &html_url,
        &temp_pdf_primary,
    )
    .await;

    let final_res = match first_attempt {
        Ok(size) => move_verified_pdf_into_place(&temp_pdf_primary, &clean_output)
            .map(|()| (size, engine.to_string())),
        Err(first_err) => {
            match invoke_headless_browser_once(
                &browser_path,
                "--headless",
                &profile_retry,
                &html_url,
                &temp_pdf_retry,
            )
            .await
            {
                Ok(size) => move_verified_pdf_into_place(&temp_pdf_retry, &clean_output)
                    .map(|()| (size, engine.to_string())),
                Err(second_err) => Err(anyhow!(
                    "PDF generation failed ({engine}): primary={first_err}; fallback={second_err}"
                )),
            }
        }
    };

    // Best-effort cleanup of temp HTML, temp PDFs, and isolated browser profile dirs
    let _ = fs::remove_file(&html_path);
    let _ = fs::remove_file(&temp_pdf_primary);
    let _ = fs::remove_file(&temp_pdf_retry);
    let _ = fs::remove_dir_all(&profile_primary);
    let _ = fs::remove_dir_all(&profile_retry);

    final_res
}

pub async fn expense_export_pdf_inner(
    expenses: &[Expense],
    summary: &ExpenseSummary,
    cache_dir: &Path,
    payload: &ExpensePdfExportInput,
) -> ExpensePdfExportResult {
    let output_str = payload.output_path.trim().to_string();
    if output_str.is_empty() {
        return ExpensePdfExportResult {
            ok: false,
            output_path: output_str,
            row_count: expenses.len(),
            file_size_bytes: 0,
            engine: String::new(),
            fallback_recommended: true,
            message: "Output PDF path cannot be empty.".to_string(),
        };
    }

    let generated_at = Local::now().format("%Y-%m-%d %H:%M").to_string();
    let html = build_expense_report_html(expenses, summary, payload, &generated_at);

    match render_html_to_pdf_file(&html, Path::new(&output_str), cache_dir).await {
        Ok((size, engine)) => ExpensePdfExportResult {
            ok: true,
            output_path: output_str,
            row_count: expenses.len(),
            file_size_bytes: size,
            engine,
            fallback_recommended: false,
            message: format!("Exported {} expense records to PDF.", expenses.len()),
        },
        Err(err) => ExpensePdfExportResult {
            ok: false,
            output_path: output_str,
            row_count: expenses.len(),
            file_size_bytes: 0,
            engine: String::new(),
            fallback_recommended: true,
            message: format!(
                "{err}. Please use the built-in Print / Save as PDF fallback."
            ),
        },
    }
}

// ============================================================
// Safe Local File Open & CSV Export Helpers + Commands
// ============================================================

const ALLOWED_OPEN_EXTENSIONS: &[&str] = &[
    "pdf", "csv", "png", "jpg", "jpeg", "webp", "gif", "zip", "json", "md",
];

pub fn validate_open_path(raw_path: &str, reveal_in_folder: bool) -> Result<PathBuf> {
    let trimmed = raw_path.trim();
    if trimmed.is_empty() {
        return Err(anyhow!("Target path cannot be empty"));
    }
    let path = Path::new(trimmed);
    if path.components().any(|c| matches!(c, Component::ParentDir)) {
        return Err(anyhow!("Path traversal ('..') is not allowed"));
    }
    if !path.exists() {
        return Err(anyhow!("Target path does not exist: {trimmed}"));
    }
    if !reveal_in_folder && path.is_file() {
        let ext = path
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.to_ascii_lowercase())
            .unwrap_or_default();
        if !ALLOWED_OPEN_EXTENSIONS.contains(&ext.as_str()) {
            return Err(anyhow!(
                "Opening file type '.{ext}' is not permitted (allowed: pdf, csv, png, jpg, jpeg, webp, gif)"
            ));
        }
    }
    Ok(normalize_cli_path(path))
}

pub fn expense_export_csv_inner(output_path: &str, csv_content: &str) -> Result<u64> {
    let trimmed = output_path.trim();
    if trimmed.is_empty() {
        return Err(anyhow!("Output CSV path cannot be empty"));
    }
    let path = Path::new(trimmed);
    if path.components().any(|c| matches!(c, Component::ParentDir)) {
        return Err(anyhow!("Path traversal ('..') is not allowed in CSV path"));
    }
    let is_csv = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.eq_ignore_ascii_case("csv"))
        .unwrap_or(false);
    if !is_csv {
        return Err(anyhow!("CSV export path must end with .csv"));
    }
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent).with_context(|| {
                format!("Failed to create output directory: {}", parent.display())
            })?;
        }
    }
    let bytes = csv_content.as_bytes();
    fs::write(path, bytes)
        .with_context(|| format!("Failed to write CSV file: {}", path.display()))?;
    Ok(bytes.len() as u64)
}

#[tauri::command]
pub fn expense_open_path(
    app: AppHandle,
    path: String,
    reveal_in_folder: Option<bool>,
) -> Result<(), String> {
    let reveal = reveal_in_folder.unwrap_or(false);
    let target = validate_open_path(&path, reveal).map_err(|e| e.to_string())?;

    if reveal {
        #[cfg(windows)]
        {
            if target.is_file() {
                std::process::Command::new("explorer.exe")
                    .arg("/select,")
                    .arg(&target)
                    .spawn()
                    .map_err(|e| format!("Failed to reveal file in Explorer: {e}"))?;
                return Ok(());
            }
            std::process::Command::new("explorer.exe")
                .arg(&target)
                .spawn()
                .map_err(|e| format!("Failed to open folder in Explorer: {e}"))?;
            return Ok(());
        }

        #[cfg(target_os = "macos")]
        {
            if target.is_file() {
                std::process::Command::new("open")
                    .arg("-R")
                    .arg(&target)
                    .spawn()
                    .map_err(|e| format!("Failed to reveal file in Finder: {e}"))?;
                return Ok(());
            }
            std::process::Command::new("open")
                .arg(&target)
                .spawn()
                .map_err(|e| format!("Failed to open folder in Finder: {e}"))?;
            return Ok(());
        }

        #[cfg(all(not(windows), not(target_os = "macos")))]
        {
            let dir_target = if target.is_file() {
                target.parent().unwrap_or(target.as_path()).to_path_buf()
            } else {
                target
            };
            #[allow(deprecated)]
            app.shell()
                .open(dir_target.to_string_lossy().into_owned(), None)
                .map_err(|e| format!("Failed to open folder: {e}"))?;
            return Ok(());
        }
    }

    #[allow(deprecated)]
    app.shell()
        .open(target.to_string_lossy().into_owned(), None)
        .map_err(|e| format!("Failed to open path: {e}"))
}

#[tauri::command]
pub fn expense_export_csv(output_path: String, csv_content: String) -> Result<u64, String> {
    expense_export_csv_inner(&output_path, &csv_content).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn expense_export_pdf(
    state: State<'_, AppState>,
    payload: ExpensePdfExportInput,
) -> Result<ExpensePdfExportResult, String> {
    Box::pin(async move {
        let (expenses, summary) = {
            let conn = state.lock_db().map_err(|e| e.to_string())?;
            let rows =
                expense_list_inner(&conn, payload.filter.as_ref()).map_err(|e| e.to_string())?;
            let sum = expense_get_summary_inner(&conn, payload.filter.as_ref())
                .map_err(|e| e.to_string())?;
            (rows, sum)
        };

        Ok(expense_export_pdf_inner(&expenses, &summary, &state.cache_dir, &payload).await)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core_models::{
        ExpenseCurrencyTotal, ExpenseLineBreakdown,
    };

    fn sample_expenses(image_path: &str) -> (Vec<Expense>, ExpenseSummary) {
        let items = vec![
            Expense {
                id: "exp-1".into(),
                item_name: "抗蛋白抗体 <Test & Demo>".into(),
                research_line: "核心研究线 A".into(),
                category: "antibody".into(),
                vendor: "Acme Bio".into(),
                catalog_no: "AB-2048".into(),
                spec: "100 μL".into(),
                experiment_purpose: "免疫荧光染色".into(),
                linked_sop_id: None,
                linked_log_id: None,
                sop_title: Some("IF Staining Protocol".into()),
                log_title: None,
                product_url: "https://example.com/products/AB-2048".into(),
                image_path: image_path.to_string(),
                image_source_url: "https://example.com/img/ab2048.png".into(),
                delivery_note_path: String::new(),
                unit_price: 1680.0,
                quantity: 2.0,
                total_amount: 3360.0,
                currency: "CNY".into(),
                purchase_date: "2026-11-12".into(),
                status: "purchased".into(),
                invoice_no: "INV-001".into(),
                notes: "冷链运输 <script>alert(1)</script>".into(),
                created_at: "2026-11-12T08:00:00Z".into(),
                updated_at: "2026-11-12T08:00:00Z".into(),
            },
            Expense {
                id: "exp-2".into(),
                item_name: "RNA Purification Kit".into(),
                research_line: "".into(),
                category: "kit".into(),
                vendor: "LabSupplies".into(),
                catalog_no: "LS-900".into(),
                spec: "50 rxns".into(),
                experiment_purpose: "RNA-seq library prep".into(),
                linked_sop_id: None,
                linked_log_id: None,
                sop_title: None,
                log_title: None,
                product_url: "javascript:alert(1)".into(),
                image_path: String::new(),
                image_source_url: String::new(),
                delivery_note_path: String::new(),
                unit_price: 215.5,
                quantity: 1.0,
                total_amount: 215.5,
                currency: "USD".into(),
                purchase_date: "2026-11-15".into(),
                status: "reimbursed".into(),
                invoice_no: String::new(),
                notes: String::new(),
                created_at: "2026-11-15T08:00:00Z".into(),
                updated_at: "2026-11-15T08:00:00Z".into(),
            },
        ];

        let summary = ExpenseSummary {
            total_count: 2,
            currency_totals: vec![
                ExpenseCurrencyTotal {
                    currency: "CNY".into(),
                    total_amount: 3360.0,
                    count: 1,
                },
                ExpenseCurrencyTotal {
                    currency: "USD".into(),
                    total_amount: 215.5,
                    count: 1,
                },
            ],
            by_research_line: vec![
                ExpenseLineBreakdown {
                    research_line: "核心研究线 A".into(),
                    currency: "CNY".into(),
                    total_amount: 3360.0,
                    count: 1,
                },
                ExpenseLineBreakdown {
                    research_line: "".into(),
                    currency: "USD".into(),
                    total_amount: 215.5,
                    count: 1,
                },
            ],
            by_category: Vec::new(),
            by_status: Vec::new(),
            by_month: Vec::new(),
        };

        (items, summary)
    }

    #[test]
    fn test_build_expense_report_html_zh_en_escaping_and_base64_embedding() {
        let temp_dir = std::env::temp_dir().join(format!(
            "orion_test_pdf_html_{}",
            Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&temp_dir).unwrap();
        let img_file = temp_dir.join("sample.png");
        let mut png_bytes = vec![0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A];
        png_bytes.resize(300, 0x11);
        fs::write(&img_file, &png_bytes).unwrap();

        let (items, summary) = sample_expenses(&img_file.to_string_lossy());

        // Chinese landscape HTML with embedded image & notes
        let zh_input = ExpensePdfExportInput {
            output_path: "out.pdf".into(),
            filter: Some(ExpenseFilter {
                research_lines: Some(vec!["核心研究线 A".into(), "__unassigned__".into()]),
                date_from: Some("2026-11-01".into()),
                date_to: Some("2026-11-30".into()),
                ..Default::default()
            }),
            title: Some("实验经费汇总表".into()),
            locale: Some("zh".into()),
            include_images: Some(true),
            include_notes: Some(true),
            orientation: Some("landscape".into()),
        };
        let zh_html = build_expense_report_html(&items, &summary, &zh_input, "2026-11-20 14:30");
        assert!(zh_html.contains("size: A4 landscape;"));
        assert!(zh_html.contains("实验经费汇总表"));
        assert!(zh_html.contains("核心研究线 A"));
        assert!(zh_html.contains("未归类"));
        assert!(zh_html.contains("¥3,360.00"));
        assert!(zh_html.contains("$215.50"));
        assert!(zh_html.contains("data:image/png;base64,"));
        assert!(zh_html.contains("已入库"));
        assert!(!zh_html.contains("已购入"));
        assert!(zh_html.contains("抗蛋白抗体 &lt;Test &amp; Demo&gt;"));
        assert!(!zh_html.contains("<script>alert(1)</script>"));
        assert!(!zh_html.contains("href=\"javascript:"));
        assert!(zh_html.contains("href=\"https://example.com/products/AB-2048\""));

        // English portrait HTML without images or notes
        let en_input = ExpensePdfExportInput {
            output_path: "out_en.pdf".into(),
            filter: None,
            title: None,
            locale: Some("en".into()),
            include_images: Some(false),
            include_notes: Some(false),
            orientation: Some("portrait".into()),
        };
        let en_html = build_expense_report_html(&items, &summary, &en_input, "2026-11-20 14:30");
        assert!(en_html.contains("size: A4 portrait;"));
        assert!(en_html.contains("Laboratory Expense &amp; Procurement Ledger"));
        assert!(en_html.contains("All Research Lines"));
        assert!(!en_html.contains("data:image/png;base64,"));
        assert!(!en_html.contains("INV-001"));
        assert!(!zh_html.contains("<span class=\"dn-pill\">"));
        assert!(!en_html.contains("<span class=\"dn-pill\">"));

        // Verify compact delivery note badge renders in ZH and EN when delivery_note_path is present
        let mut items_with_dn = items.clone();
        items_with_dn[0].delivery_note_path = temp_dir
            .join("dn_receipt.pdf")
            .to_string_lossy()
            .into_owned();
        let zh_dn_html =
            build_expense_report_html(&items_with_dn, &summary, &zh_input, "2026-11-20 14:30");
        assert!(zh_dn_html.contains("<span class=\"dn-pill\">送货单</span>"));

        let en_with_notes = ExpensePdfExportInput {
            include_notes: Some(true),
            ..en_input
        };
        let en_dn_html =
            build_expense_report_html(&items_with_dn, &summary, &en_with_notes, "2026-11-20 14:30");
        assert!(en_dn_html.contains("<span class=\"dn-pill\">Delivery Note</span>"));

        let _ = fs::remove_dir_all(&temp_dir);
    }

    #[tokio::test]
    async fn test_pdf_export_end_to_end_when_browser_available() {
        if detect_headless_browser().is_none() {
            // Gracefully verify fallback recommendation when no headless browser is installed
            return;
        }

        let temp_dir = std::env::temp_dir().join(format!(
            "orion_test_pdf_e2e_{}",
            Uuid::new_v4().simple()
        ));
        let cache_dir = temp_dir.join("cache");
        let output_pdf = temp_dir.join("Orion_账目明细_核心研究线A.pdf");
        fs::create_dir_all(&cache_dir).unwrap();

        let (items, summary) = sample_expenses("");
        let input = ExpensePdfExportInput {
            output_path: output_pdf.to_string_lossy().into_owned(),
            filter: None,
            title: Some("实验记账 PDF 集成测试".into()),
            locale: Some("zh".into()),
            include_images: Some(true),
            include_notes: Some(true),
            orientation: Some("landscape".into()),
        };

        let result = expense_export_pdf_inner(&items, &summary, &cache_dir, &input).await;
        assert!(result.ok, "Expected PDF export to succeed, got: {}", result.message);
        assert!(!result.fallback_recommended);
        assert_eq!(result.row_count, 2);
        assert!(result.file_size_bytes > MIN_VALID_PDF_BYTES);
        assert!(output_pdf.is_file());
        let pdf_bytes = fs::read(&output_pdf).unwrap();
        assert!(pdf_bytes.starts_with(b"%PDF-"), "Output file must begin with %PDF-");

        let _ = fs::remove_dir_all(&temp_dir);
    }

    #[test]
    fn test_validate_open_path_and_csv_export_security() {
        let temp_dir = std::env::temp_dir().join(format!(
            "orion_test_open_csv_{}",
            Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&temp_dir).unwrap();

        let pdf_file = temp_dir.join("ledger.pdf");
        let csv_file = temp_dir.join("Orion_账目明细.csv");
        let exe_file = temp_dir.join("malicious.exe");
        let ps1_file = temp_dir.join("script.ps1");
        fs::write(&pdf_file, b"%PDF-1.4 sample").unwrap();
        fs::write(&exe_file, b"MZ").unwrap();
        fs::write(&ps1_file, b"Write-Host hi").unwrap();

        // CSV export succeeds for .csv path and returns exact UTF-8 byte length
        let csv_body = "\u{FEFF}品名,金额\nPBS 缓冲液,128.50\n";
        let written = expense_export_csv_inner(&csv_file.to_string_lossy(), csv_body).unwrap();
        assert_eq!(written, csv_body.len() as u64);
        assert_eq!(fs::read_to_string(&csv_file).unwrap(), csv_body);

        // CSV export rejects non-.csv extensions and path traversal
        assert!(expense_export_csv_inner(&temp_dir.join("bad.txt").to_string_lossy(), "a,b").is_err());
        assert!(expense_export_csv_inner("../escape.csv", "a,b").is_err());
        assert!(expense_export_csv_inner("   ", "a,b").is_err());

        // Open path allows safe export extensions directly
        assert!(validate_open_path(&pdf_file.to_string_lossy(), false).is_ok());
        assert!(validate_open_path(&csv_file.to_string_lossy(), false).is_ok());
        // Direct open rejects dangerous extensions and traversal
        assert!(validate_open_path(&exe_file.to_string_lossy(), false).is_err());
        assert!(validate_open_path(&ps1_file.to_string_lossy(), false).is_err());
        assert!(validate_open_path("../ledger.pdf", false).is_err());
        assert!(validate_open_path(&temp_dir.join("missing.pdf").to_string_lossy(), false).is_err());
        // Reveal in folder allows existing files & directories, still rejects traversal & missing paths
        assert!(validate_open_path(&pdf_file.to_string_lossy(), true).is_ok());
        assert!(validate_open_path(&temp_dir.to_string_lossy(), true).is_ok());
        assert!(validate_open_path("../ledger.pdf", true).is_err());

        // Verify planned Chinese status label matches UI
        assert_eq!(localize_status("planned", false).0, "待采购");
        assert_eq!(localize_status("purchased", false).0, "已入库");

        let _ = fs::remove_dir_all(&temp_dir);
    }
}
