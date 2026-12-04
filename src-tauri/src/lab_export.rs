use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::{self, File};
use std::io::Write;
use std::path::{Component, Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use anyhow::{anyhow, Context, Result};
use chrono::Local;
use reqwest::Url;
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, State};
use tauri_plugin_shell::ShellExt;
use tokio::process::Command;
use uuid::Uuid;
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipWriter};

use crate::core_commands::lab::{
    lab_daily_note_list_filtered_inner, lab_log_list_range_inner, lab_sop_list_inner,
};
use crate::core_models::{LabDailyNote, LabDailyNoteFilter, LabLog, LabSop};
use crate::lab_media;
use crate::state::AppState;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x08000000;

const PDF_RENDER_TIMEOUT_SECS: u64 = 35;
const MIN_VALID_PDF_BYTES: u64 = 500;
const UNASSIGNED_TOKEN: &str = "__unassigned__";
const ALLOWED_LAB_OPEN_EXTENSIONS: &[&str] = &[
    "zip", "pdf", "json", "md", "html", "png", "jpg", "jpeg", "webp", "gif",
];

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LabExportFilters {
    #[serde(default)]
    pub date_from: Option<String>,
    #[serde(default)]
    pub date_to: Option<String>,
    #[serde(default)]
    pub research_line: Option<String>,
    #[serde(default = "default_true")]
    pub include_notes: bool,
    #[serde(default = "default_true")]
    pub include_logs: bool,
    #[serde(default)]
    pub include_sops: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LabExportSummary {
    pub notes_count: usize,
    pub images_count: usize,
    pub logs_count: usize,
    pub sops_count: usize,
    pub date_min: Option<String>,
    pub date_max: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LabExportPayload {
    pub output_path: String,
    pub format: String, // "markdown_zip" | "pdf" | "json"
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub locale: Option<String>,
    #[serde(default)]
    pub date_from: Option<String>,
    #[serde(default)]
    pub date_to: Option<String>,
    #[serde(default)]
    pub research_line: Option<String>,
    #[serde(default = "default_true")]
    pub include_notes: bool,
    #[serde(default = "default_true")]
    pub include_logs: bool,
    #[serde(default)]
    pub include_sops: bool,
    #[serde(default)]
    pub embed_images: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LabExportPreviewInput {
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub locale: Option<String>,
    #[serde(default)]
    pub date_from: Option<String>,
    #[serde(default)]
    pub date_to: Option<String>,
    #[serde(default)]
    pub research_line: Option<String>,
    #[serde(default = "default_true")]
    pub include_notes: bool,
    #[serde(default = "default_true")]
    pub include_logs: bool,
    #[serde(default)]
    pub include_sops: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LabExportResult {
    pub ok: bool,
    pub format: String,
    pub output_path: String,
    pub notes_count: usize,
    pub images_count: usize,
    pub logs_count: usize,
    pub sops_count: usize,
    pub file_size_bytes: u64,
    pub engine: String,
    pub fallback_recommended: bool,
    pub message: String,
}

struct LabExportDataset {
    notes: Vec<LabDailyNote>,
    logs: Vec<LabLog>,
    sops: Vec<LabSop>,
    all_sops_by_id: HashMap<String, LabSop>,
    summary: LabExportSummary,
}

fn collect_lab_export_dataset(
    conn: &Connection,
    filters: &LabExportFilters,
) -> Result<LabExportDataset> {
    let mut notes = if filters.include_notes {
        lab_daily_note_list_filtered_inner(
            conn,
            &LabDailyNoteFilter {
                date_from: filters.date_from.clone(),
                date_to: filters.date_to.clone(),
                research_line: filters.research_line.clone(),
                ..Default::default()
            },
            false,
        )?
    } else {
        Vec::new()
    };
    // Chronological ascending order for notebook readability
    notes.sort_by(|a, b| a.date.cmp(&b.date).then_with(|| a.created_at.cmp(&b.created_at)));

    let mut logs = if filters.include_logs {
        lab_log_list_range_inner(
            conn,
            filters.date_from.as_deref(),
            filters.date_to.as_deref(),
            filters.research_line.as_deref(),
        )?
    } else {
        Vec::new()
    };
    logs.sort_by(|a, b| a.date.cmp(&b.date).then_with(|| a.created_at.cmp(&b.created_at)));

    let all_sops = lab_sop_list_inner(conn, None, None)?;
    let mut all_sops_by_id = HashMap::with_capacity(all_sops.len());
    for sop in &all_sops {
        all_sops_by_id.insert(sop.id.clone(), sop.clone());
    }
    let sops = if filters.include_sops { all_sops } else { Vec::new() };

    let images_count: usize = notes.iter().map(|n| n.images.len()).sum();
    let mut date_min: Option<String> = None;
    let mut date_max: Option<String> = None;
    for dt in notes
        .iter()
        .map(|n| n.date.as_str())
        .chain(logs.iter().map(|l| l.date.as_str()))
    {
        let trimmed = dt.trim();
        if trimmed.is_empty() {
            continue;
        }
        if date_min.as_deref().map_or(true, |cur| trimmed < cur) {
            date_min = Some(trimmed.to_string());
        }
        if date_max.as_deref().map_or(true, |cur| trimmed > cur) {
            date_max = Some(trimmed.to_string());
        }
    }

    let summary = LabExportSummary {
        notes_count: notes.len(),
        images_count,
        logs_count: logs.len(),
        sops_count: sops.len(),
        date_min,
        date_max,
    };

    Ok(LabExportDataset {
        notes,
        logs,
        sops,
        all_sops_by_id,
        summary,
    })
}

pub fn lab_export_summary_inner(
    conn: &Connection,
    filters: &LabExportFilters,
) -> Result<LabExportSummary> {
    let ds = collect_lab_export_dataset(conn, filters)?;
    Ok(ds.summary)
}

// ============================================================
// Localization & Formatting Utilities
// ============================================================

fn is_english_locale(locale: Option<&str>) -> bool {
    locale
        .map(|l| l.trim().to_ascii_lowercase().starts_with("en"))
        .unwrap_or(false)
}

fn localize_mood(tag: &str, is_en: bool) -> String {
    let trimmed = tag.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    if is_en {
        match trimmed {
            "正常推进" => "On Track".to_string(),
            "发现现象" => "Observation".to_string(),
            "遇到异常" => "Issue".to_string(),
            "待复核" => "Needs Review".to_string(),
            "日报小结" => "Daily Summary".to_string(),
            other => other.to_string(),
        }
    } else {
        match trimmed.to_ascii_lowercase().as_str() {
            "on track" => "正常推进".to_string(),
            "observation" => "发现现象".to_string(),
            "issue" => "遇到异常".to_string(),
            "needs review" => "待复核".to_string(),
            "daily summary" => "日报小结".to_string(),
            _ => trimmed.to_string(),
        }
    }
}

fn localize_log_status(status: &str, is_en: bool) -> (&'static str, &'static str) {
    match status.trim().to_ascii_lowercase().as_str() {
        "planned" => (if is_en { "Planned" } else { "计划中" }, "st-planned"),
        "completed" => (if is_en { "Completed" } else { "已完成" }, "st-completed"),
        "failed" => (if is_en { "Issue / Failed" } else { "异常" }, "st-failed"),
        "archived" => (if is_en { "Archived" } else { "已归档" }, "st-archived"),
        _ => (if is_en { "In Progress" } else { "进行中" }, "st-running"),
    }
}

fn format_time_hm(iso: &str) -> String {
    let trimmed = iso.trim();
    if trimmed.chars().count() >= 16 {
        if let Some((_, after_t)) = trimmed.split_once('T') {
            let hm: String = after_t.chars().take(5).collect();
            if hm.chars().count() == 5 {
                return hm;
            }
        }
        return trimmed.chars().skip(11).take(5).collect();
    }
    String::new()
}

fn describe_scope_date(date_from: Option<&str>, date_to: Option<&str>, is_en: bool) -> String {
    let f = date_from.map(str::trim).unwrap_or("");
    let t = date_to.map(str::trim).unwrap_or("");
    match (f.is_empty(), t.is_empty()) {
        (true, true) => {
            if is_en {
                "All Dates".to_string()
            } else {
                "全部时间".to_string()
            }
        }
        (false, false) => format!("{f} ~ {t}"),
        (false, true) => format!("≥ {f}"),
        (true, false) => format!("≤ {t}"),
    }
}

fn describe_research_line(rl: Option<&str>, is_en: bool) -> String {
    match rl.map(str::trim).filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("all")) {
        None => {
            if is_en {
                "All Research Lines".to_string()
            } else {
                "全部研究线".to_string()
            }
        }
        Some(v) if v == UNASSIGNED_TOKEN => {
            if is_en {
                "Unassigned".to_string()
            } else {
                "未归类".to_string()
            }
        }
        Some(v) => v.to_string(),
    }
}

fn sanitize_slug(raw: &str, fallback: &str) -> String {
    let mut out = String::new();
    let mut last_dash = false;
    for ch in raw.trim().chars() {
        if ch.is_alphanumeric() || ('\u{4e00}'..='\u{9fff}').contains(&ch) {
            out.push(ch);
            last_dash = false;
        } else if !last_dash && !out.is_empty() {
            out.push('-');
            last_dash = true;
        }
        if out.chars().count() >= 48 {
            break;
        }
    }
    let trimmed = out.trim_matches('-').to_string();
    if trimmed.is_empty() {
        fallback.to_string()
    } else {
        trimmed
    }
}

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

fn validate_export_output_path(raw: &str, expected_ext: &str) -> Result<PathBuf> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(anyhow!("导出路径不能为空"));
    }
    let path = Path::new(trimmed);
    if path.components().any(|c| matches!(c, Component::ParentDir)) {
        return Err(anyhow!("导出路径不允许包含路径穿越（'..'）"));
    }
    let ext_ok = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.eq_ignore_ascii_case(expected_ext))
        .unwrap_or(false);
    if !ext_ok {
        return Err(anyhow!("导出文件路径必须以 .{expected_ext} 结尾"));
    }
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent).with_context(|| {
                format!("创建导出目录失败: {}", parent.display())
            })?;
        }
    }
    Ok(normalize_cli_path(path))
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

// ============================================================
// Markdown Builders (for ZIP export)
// ============================================================

fn build_sop_markdown(sop: &LabSop, is_en: bool) -> String {
    let mut lines: Vec<String> = Vec::new();
    lines.push(format!("# {}", sop.title));
    lines.push(String::new());
    if is_en {
        lines.push(format!(
            "- **Category**: {} / {}",
            if sop.category == "dry" { "Dry Lab" } else { "Wet Lab" },
            sop.group_name
        ));
        lines.push(format!(
            "- **Version**: {} · **Updated**: {}",
            sop.version,
            sop.updated_at.chars().take(10).collect::<String>()
        ));
        if !sop.tags.is_empty() {
            lines.push(format!("- **Tags**: {}", sop.tags.join(", ")));
        }
        lines.push(String::new());
        lines.push("## Summary".into());
        lines.push(if sop.summary.trim().is_empty() { "(None)".into() } else { sop.summary.clone() });
        lines.push(String::new());
        lines.push("## Objective".into());
        lines.push(if sop.objective.trim().is_empty() { "(None)".into() } else { sop.objective.clone() });
        lines.push(String::new());
        lines.push("## Principle".into());
        lines.push(if sop.principle.trim().is_empty() { "(None)".into() } else { sop.principle.clone() });
        lines.push(String::new());
        lines.push(if sop.category == "dry" {
            "## Applicable Data Types".into()
        } else {
            "## Applicable Sample Types".into()
        });
        lines.push(if sop.sample_types.trim().is_empty() { "(None)".into() } else { sop.sample_types.clone() });
        lines.push(String::new());
        lines.push(if sop.category == "dry" {
            "## Compute Environment & Dependencies".into()
        } else {
            "## Reagents & Consumables".into()
        });
        lines.push(if sop.reagents_or_env.trim().is_empty() { "(None)".into() } else { sop.reagents_or_env.clone() });
        lines.push(String::new());
        lines.push("## Standard Procedure".into());
        lines.push(String::new());
        for s in &sop.steps {
            lines.push(format!("### Step {} · {}", s.step, s.title));
            if !s.purpose.trim().is_empty() {
                lines.push(format!("- **Purpose**: {}", s.purpose.trim()));
            }
            if !s.operation.trim().is_empty() {
                lines.push(format!("- **Operation**: {}", s.operation.trim()));
            }
            if !s.params.trim().is_empty() {
                lines.push(format!("- **Parameters**: {}", s.params.trim()));
            }
            if !s.notes.trim().is_empty() {
                lines.push(format!("- **Notes**: {}", s.notes.trim()));
            }
            lines.push(String::new());
        }
    } else {
        lines.push(format!(
            "- **分类**：{} / {}",
            if sop.category == "dry" { "干实验 Dry Lab" } else { "湿实验 Wet Lab" },
            sop.group_name
        ));
        lines.push(format!(
            "- **版本**：{} · **更新时间**：{}",
            sop.version,
            sop.updated_at.chars().take(10).collect::<String>()
        ));
        if !sop.tags.is_empty() {
            lines.push(format!("- **标签**：{}", sop.tags.join("、")));
        }
        lines.push(String::new());
        lines.push("## 实验简介".into());
        lines.push(if sop.summary.trim().is_empty() { "（无）".into() } else { sop.summary.clone() });
        lines.push(String::new());
        lines.push("## 实验目的".into());
        lines.push(if sop.objective.trim().is_empty() { "（无）".into() } else { sop.objective.clone() });
        lines.push(String::new());
        lines.push("## 实验原理".into());
        lines.push(if sop.principle.trim().is_empty() { "（无）".into() } else { sop.principle.clone() });
        lines.push(String::new());
        lines.push(if sop.category == "dry" {
            "## 适用数据类型".into()
        } else {
            "## 适用样本类型".into()
        });
        lines.push(if sop.sample_types.trim().is_empty() { "（无）".into() } else { sop.sample_types.clone() });
        lines.push(String::new());
        lines.push(if sop.category == "dry" {
            "## 计算环境与依赖".into()
        } else {
            "## 试剂、耗材与设备".into()
        });
        lines.push(if sop.reagents_or_env.trim().is_empty() { "（无）".into() } else { sop.reagents_or_env.clone() });
        lines.push(String::new());
        lines.push("## 标准实验流程".into());
        lines.push(String::new());
        for s in &sop.steps {
            lines.push(format!("### Step {} · {}", s.step, s.title));
            if !s.purpose.trim().is_empty() {
                lines.push(format!("- **目的**：{}", s.purpose.trim()));
            }
            if !s.operation.trim().is_empty() {
                lines.push(format!("- **操作**：{}", s.operation.trim()));
            }
            if !s.params.trim().is_empty() {
                lines.push(format!("- **参数**：{}", s.params.trim()));
            }
            if !s.notes.trim().is_empty() {
                lines.push(format!("- **注意事项**：{}", s.notes.trim()));
            }
            lines.push(String::new());
        }
    }
    lines.join("\n")
}

struct BundledImageEntry {
    zip_filename: String,
    disk_path: PathBuf,
}

fn export_markdown_zip_inner(
    ds: &LabExportDataset,
    db_path: &Path,
    payload: &LabExportPayload,
    generated_at: &str,
) -> Result<LabExportResult> {
    let dest_path = validate_export_output_path(&payload.output_path, "zip")?;
    let is_en = is_english_locale(payload.locale.as_deref());
    let title = payload
        .title
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(if is_en {
            "Orion Studio Laboratory Records Archive"
        } else {
            "Orion Studio 实验中心完整记录归档"
        });

    // Map each distinct image path to a unique filename inside `images/`
    let mut path_to_zip_name: HashMap<String, String> = HashMap::new();
    let mut used_image_names: HashSet<String> = HashSet::new();
    let mut bundled_images: Vec<BundledImageEntry> = Vec::new();

    for note in &ds.notes {
        for img in &note.images {
            let trimmed = img.path.trim();
            if trimmed.is_empty() || path_to_zip_name.contains_key(trimmed) {
                continue;
            }
            let disk_path = lab_media::resolve_lab_image_path(db_path, trimmed);
            if !disk_path.is_file() {
                continue;
            }
            let base_name = disk_path
                .file_name()
                .and_then(|n| n.to_str())
                .map(String::from)
                .unwrap_or_else(|| format!("img_{}.png", bundled_images.len() + 1));
            let mut candidate = base_name.clone();
            let mut suffix = 2usize;
            while !used_image_names.insert(candidate.to_ascii_lowercase()) {
                let stem = Path::new(&base_name)
                    .file_stem()
                    .and_then(|s| s.to_str())
                    .unwrap_or("img");
                let ext = Path::new(&base_name)
                    .extension()
                    .and_then(|s| s.to_str())
                    .unwrap_or("png");
                candidate = format!("{stem}_{suffix}.{ext}");
                suffix += 1;
            }
            path_to_zip_name.insert(trimmed.to_string(), candidate.clone());
            bundled_images.push(BundledImageEntry {
                zip_filename: candidate,
                disk_path,
            });
        }
    }

    // 1. Build daily_notes.md grouped chronologically by date
    let mut notes_by_date: BTreeMap<String, Vec<&LabDailyNote>> = BTreeMap::new();
    for note in &ds.notes {
        notes_by_date.entry(note.date.clone()).or_default().push(note);
    }

    let mut daily_notes_md = String::new();
    daily_notes_md.push_str(&format!(
        "# {}\n\n",
        if is_en { "Lab Daily Quick Notes" } else { "实验随手记" }
    ));
    if notes_by_date.is_empty() {
        daily_notes_md.push_str(if is_en {
            "_No quick notes in the selected scope._\n"
        } else {
            "_当前导出范围内暂无随手记。_\n"
        });
    } else {
        for (date, items) in &notes_by_date {
            daily_notes_md.push_str(&format!("## {date}\n\n"));
            for note in items {
                let hm = format_time_hm(&note.created_at);
                let mut meta_parts: Vec<String> = Vec::new();
                if !hm.is_empty() {
                    meta_parts.push(format!("`{hm}`"));
                }
                if !note.mood_tag.trim().is_empty() {
                    meta_parts.push(format!("**{}**", localize_mood(&note.mood_tag, is_en)));
                }
                if !note.research_line.trim().is_empty() {
                    meta_parts.push(format!("[{}]", note.research_line.trim()));
                }
                let heading = if meta_parts.is_empty() {
                    format!("### {}", if is_en { "Note" } else { "随手记" })
                } else {
                    format!("### {}", meta_parts.join(" · "))
                };
                daily_notes_md.push_str(&heading);
                daily_notes_md.push_str("\n\n");

                if !note.content.trim().is_empty() {
                    daily_notes_md.push_str(note.content.trim());
                    daily_notes_md.push_str("\n\n");
                }
                if !note.mentions.is_empty() {
                    let refs: Vec<String> = note
                        .mentions
                        .iter()
                        .map(|m| {
                            let prefix = if m.kind == "sop" { "SOP" } else if is_en { "Exp" } else { "实验" };
                            format!("`{prefix}: {}`", m.title)
                        })
                        .collect();
                    daily_notes_md.push_str(&format!(
                        "- **{}**: {}\n\n",
                        if is_en { "Linked" } else { "关联引用" },
                        refs.join(" · ")
                    ));
                }
                if !note.images.is_empty() {
                    for (idx, img) in note.images.iter().enumerate() {
                        let caption = img
                            .caption
                            .as_deref()
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(String::from)
                            .unwrap_or_else(|| {
                                if is_en {
                                    format!("Image {}", idx + 1)
                                } else {
                                    format!("附图 {}", idx + 1)
                                }
                            });
                        if let Some(zip_name) = path_to_zip_name.get(img.path.trim()) {
                            daily_notes_md.push_str(&format!("![{caption}](images/{zip_name})\n\n"));
                        } else {
                            daily_notes_md.push_str(&format!(
                                "> {} `{}`\n\n",
                                if is_en { "Missing local image:" } else { "本地图片缺失：" },
                                img.path
                            ));
                        }
                    }
                }
                daily_notes_md.push_str("---\n\n");
            }
        }
    }

    // 2. Build experiment_logs.md grouped chronologically by date
    let mut logs_by_date: BTreeMap<String, Vec<&LabLog>> = BTreeMap::new();
    for log in &ds.logs {
        logs_by_date.entry(log.date.clone()).or_default().push(log);
    }

    let mut experiment_logs_md = String::new();
    experiment_logs_md.push_str(&format!(
        "# {}\n\n",
        if is_en { "Experiment Execution Logs" } else { "实验执行记录" }
    ));
    if logs_by_date.is_empty() {
        experiment_logs_md.push_str(if is_en {
            "_No experiment logs in the selected scope._\n"
        } else {
            "_当前导出范围内暂无实验执行记录。_\n"
        });
    } else {
        for (date, items) in &logs_by_date {
            experiment_logs_md.push_str(&format!("## {date}\n\n"));
            for log in items {
                let (st_label, _) = localize_log_status(&log.status, is_en);
                experiment_logs_md.push_str(&format!("### {} `{}`\n\n", log.title, st_label));
                if let Some(ref sop_title) = log.sop_title {
                    if !sop_title.trim().is_empty() {
                        experiment_logs_md.push_str(&format!(
                            "- **SOP**: {}\n",
                            sop_title.trim()
                        ));
                    }
                }
                if !log.research_line.trim().is_empty() {
                    experiment_logs_md.push_str(&format!(
                        "- **{}**: {}\n",
                        if is_en { "Research Line" } else { "所属研究线" },
                        log.research_line.trim()
                    ));
                }
                experiment_logs_md.push('\n');

                if !log.step_checks.is_empty() {
                    let sop_opt = log.sop_id.as_deref().and_then(|sid| ds.all_sops_by_id.get(sid));
                    let done = log.step_checks.iter().filter(|s| s.checked).count();
                    experiment_logs_md.push_str(&format!(
                        "#### {} ({}/{})\n\n",
                        if is_en { "Step Checklist" } else { "步骤执行清单" },
                        done,
                        log.step_checks.len()
                    ));
                    for sc in &log.step_checks {
                        let mark = if sc.checked { "x" } else { " " };
                        let step_title = sop_opt
                            .and_then(|s| s.steps.iter().find(|st| st.step == sc.step))
                            .map(|st| st.title.as_str())
                            .unwrap_or("");
                        let mut line = if step_title.is_empty() {
                            format!("- [{mark}] **Step {}**", sc.step)
                        } else {
                            format!("- [{mark}] **Step {} · {}**", sc.step, step_title)
                        };
                        if !sc.actual_params.trim().is_empty() {
                            line.push_str(&format!(
                                " — {}: `{}`",
                                if is_en { "Params" } else { "参数" },
                                sc.actual_params.trim()
                            ));
                        }
                        if !sc.note.trim().is_empty() {
                            line.push_str(&format!(
                                " ({}: {})",
                                if is_en { "Note" } else { "备注" },
                                sc.note.trim()
                            ));
                        }
                        experiment_logs_md.push_str(&line);
                        experiment_logs_md.push('\n');
                    }
                    experiment_logs_md.push('\n');
                }

                if !log.observations.trim().is_empty() {
                    experiment_logs_md.push_str(&format!(
                        "**{}**\n\n{}\n\n",
                        if is_en { "Observations" } else { "现象观察" },
                        log.observations.trim()
                    ));
                }
                if !log.conclusions.trim().is_empty() {
                    experiment_logs_md.push_str(&format!(
                        "**{}**\n\n{}\n\n",
                        if is_en { "Conclusions & Analysis" } else { "结论分析" },
                        log.conclusions.trim()
                    ));
                }
                if !log.next_actions.trim().is_empty() {
                    experiment_logs_md.push_str(&format!(
                        "**{}**\n\n{}\n\n",
                        if is_en { "Next Actions & Reflection" } else { "下一步计划" },
                        log.next_actions.trim()
                    ));
                }
                experiment_logs_md.push_str("---\n\n");
            }
        }
    }

    // 3. Build SOP markdown files with unique slugs
    let mut sop_files: Vec<(String, String, String)> = Vec::new(); // (zip_path, title, content)
    let mut used_sop_slugs: HashSet<String> = HashSet::new();
    for (idx, sop) in ds.sops.iter().enumerate() {
        let base_slug = sanitize_slug(&sop.title, &format!("sop-{}", idx + 1));
        let mut slug = base_slug.clone();
        let mut n = 2usize;
        while !used_sop_slugs.insert(slug.to_ascii_lowercase()) {
            slug = format!("{base_slug}-{n}");
            n += 1;
        }
        let zip_rel = format!("sops/{slug}.md");
        let md = build_sop_markdown(sop, is_en);
        sop_files.push((zip_rel, sop.title.clone(), md));
    }

    // 4. Build README.md index & stats
    let scope_date = describe_scope_date(
        payload.date_from.as_deref(),
        payload.date_to.as_deref(),
        is_en,
    );
    let scope_line = describe_research_line(payload.research_line.as_deref(), is_en);
    let mut readme = String::new();
    readme.push_str(&format!("# {title}\n\n"));
    if is_en {
        readme.push_str(&format!("- **Exported At**: {generated_at}\n"));
        readme.push_str(&format!("- **Date Range**: {scope_date}\n"));
        readme.push_str(&format!("- **Research Line**: {scope_line}\n\n"));
        readme.push_str("## Archive Statistics\n\n");
        readme.push_str("| Category | Count |\n|---|---:|\n");
        readme.push_str(&format!("| Quick Notes | {} |\n", ds.notes.len()));
        readme.push_str(&format!("| Bundled Images | {} |\n", bundled_images.len()));
        readme.push_str(&format!("| Experiment Execution Logs | {} |\n", ds.logs.len()));
        readme.push_str(&format!("| SOP Protocols | {} |\n\n", ds.sops.len()));
        readme.push_str("## Contents\n\n");
        if payload.include_notes {
            readme.push_str("- [daily_notes.md](daily_notes.md) — Chronological quick notes with image embeds\n");
        }
        if payload.include_logs {
            readme.push_str("- [experiment_logs.md](experiment_logs.md) — Experiment execution logs & step checklists\n");
        }
        if !bundled_images.is_empty() {
            readme.push_str(&format!("- `images/` — {} embedded image attachments\n", bundled_images.len()));
        }
        if !sop_files.is_empty() {
            readme.push_str("\n### SOP Protocols (`sops/`)\n\n");
            for (rel, sop_title, _) in &sop_files {
                readme.push_str(&format!("- [{sop_title}]({rel})\n"));
            }
        }
    } else {
        readme.push_str(&format!("- **导出时间**：{generated_at}\n"));
        readme.push_str(&format!("- **日期范围**：{scope_date}\n"));
        readme.push_str(&format!("- **研究线范围**：{scope_line}\n\n"));
        readme.push_str("## 归档统计\n\n");
        readme.push_str("| 类别 | 数量 |\n|---|---:|\n");
        readme.push_str(&format!("| 实验随手记 | {} |\n", ds.notes.len()));
        readme.push_str(&format!("| 随手记附图 | {} |\n", bundled_images.len()));
        readme.push_str(&format!("| 实验执行记录 | {} |\n", ds.logs.len()));
        readme.push_str(&format!("| SOP 标准协议 | {} |\n\n", ds.sops.len()));
        readme.push_str("## 文件目录\n\n");
        if payload.include_notes {
            readme.push_str("- [daily_notes.md](daily_notes.md) — 按日期分组的实验随手记（含图片相对链接）\n");
        }
        if payload.include_logs {
            readme.push_str("- [experiment_logs.md](experiment_logs.md) — 实验执行记录、步骤清单与现象结论\n");
        }
        if !bundled_images.is_empty() {
            readme.push_str(&format!("- `images/` — 共 {} 张原始实验图片附件\n", bundled_images.len()));
        }
        if !sop_files.is_empty() {
            readme.push_str("\n### SOP 知识库 (`sops/`)\n\n");
            for (rel, sop_title, _) in &sop_files {
                readme.push_str(&format!("- [{sop_title}]({rel})\n"));
            }
        }
    }

    // 5. Write ZIP atomically via temp file in same directory
    let temp_zip = dest_path.with_extension(format!("tmp.{}.zip", Uuid::new_v4().simple()));
    let write_res: Result<()> = (|| {
        let file = File::create(&temp_zip)
            .with_context(|| format!("创建临时 ZIP 文件失败: {}", temp_zip.display()))?;
        let mut zip = ZipWriter::new(file);
        let text_opts = SimpleFileOptions::default()
            .compression_method(CompressionMethod::Deflated)
            .unix_permissions(0o644);
        let bin_opts = SimpleFileOptions::default()
            .compression_method(CompressionMethod::Stored)
            .unix_permissions(0o644);

        zip.start_file("README.md", text_opts)?;
        zip.write_all(readme.as_bytes())?;

        if payload.include_notes {
            zip.start_file("daily_notes.md", text_opts)?;
            zip.write_all(daily_notes_md.as_bytes())?;
        }
        if payload.include_logs {
            zip.start_file("experiment_logs.md", text_opts)?;
            zip.write_all(experiment_logs_md.as_bytes())?;
        }
        for (rel, _, md) in &sop_files {
            zip.start_file(rel, text_opts)?;
            zip.write_all(md.as_bytes())?;
        }
        for entry in &bundled_images {
            if let Ok(bytes) = fs::read(&entry.disk_path) {
                zip.start_file(format!("images/{}", entry.zip_filename), bin_opts)?;
                zip.write_all(&bytes)?;
            }
        }

        zip.finish()?;
        Ok(())
    })();

    if let Err(err) = write_res {
        let _ = fs::remove_file(&temp_zip);
        return Err(err);
    }

    move_file_into_place(&temp_zip, &dest_path)?;
    let size = fs::metadata(&dest_path).map(|m| m.len()).unwrap_or(0);

    Ok(LabExportResult {
        ok: true,
        format: "markdown_zip".to_string(),
        output_path: dest_path.to_string_lossy().into_owned(),
        notes_count: ds.notes.len(),
        images_count: bundled_images.len(),
        logs_count: ds.logs.len(),
        sops_count: ds.sops.len(),
        file_size_bytes: size,
        engine: "zip".to_string(),
        fallback_recommended: false,
        message: if is_en {
            format!(
                "Exported {} notes, {} logs, and {} images to ZIP archive.",
                ds.notes.len(),
                ds.logs.len(),
                bundled_images.len()
            )
        } else {
            format!(
                "已导出 {} 条随手记、{} 条实验记录与 {} 张图片至 ZIP 压缩包。",
                ds.notes.len(),
                ds.logs.len(),
                bundled_images.len()
            )
        },
    })
}

// ============================================================
// JSON Archive Builder
// ============================================================

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct JsonEmbeddedImage {
    id: String,
    filename: String,
    caption: Option<String>,
    created_at: String,
    data_uri: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct JsonExportNote {
    #[serde(flatten)]
    note: LabDailyNote,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    embedded_images: Vec<JsonEmbeddedImage>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct JsonExportEnvelope<'a> {
    schema_version: &'static str,
    app: &'static str,
    title: &'a str,
    exported_at: &'a str,
    date_from: Option<&'a str>,
    date_to: Option<&'a str>,
    research_line: Option<&'a str>,
    embed_images: bool,
    summary: &'a LabExportSummary,
    daily_notes: Vec<JsonExportNote>,
    experiment_logs: &'a [LabLog],
    sops: &'a [LabSop],
}

fn export_json_inner(
    ds: &LabExportDataset,
    db_path: &Path,
    payload: &LabExportPayload,
    generated_at: &str,
) -> Result<LabExportResult> {
    let dest_path = validate_export_output_path(&payload.output_path, "json")?;
    let is_en = is_english_locale(payload.locale.as_deref());
    let title = payload
        .title
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(if is_en {
            "Orion Studio Lab Records JSON Backup"
        } else {
            "Orion Studio 实验中心 JSON 完整备份"
        });

    let mut embedded_count = 0usize;
    let mut daily_notes_out = Vec::with_capacity(ds.notes.len());
    for note in &ds.notes {
        let mut embedded_images = Vec::new();
        if payload.embed_images {
            for img in &note.images {
                let filename = Path::new(img.path.trim())
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or("image.png")
                    .to_string();
                let data_uri = lab_media::embed_lab_image_as_data_uri(db_path, &img.path)
                    .map(|(uri, _)| {
                        embedded_count += 1;
                        uri
                    });
                embedded_images.push(JsonEmbeddedImage {
                    id: img.id.clone(),
                    filename,
                    caption: img.caption.clone(),
                    created_at: img.created_at.clone(),
                    data_uri,
                });
            }
        }
        daily_notes_out.push(JsonExportNote {
            note: note.clone(),
            embedded_images,
        });
    }

    let envelope = JsonExportEnvelope {
        schema_version: "1.6.0",
        app: "Orion Studio",
        title,
        exported_at: generated_at,
        date_from: payload.date_from.as_deref(),
        date_to: payload.date_to.as_deref(),
        research_line: payload.research_line.as_deref(),
        embed_images: payload.embed_images,
        summary: &ds.summary,
        daily_notes: daily_notes_out,
        experiment_logs: &ds.logs,
        sops: &ds.sops,
    };

    let json_bytes = serde_json::to_vec_pretty(&envelope)
        .context("序列化实验记录 JSON 备份失败")?;
    let temp_json = dest_path.with_extension(format!("tmp.{}.json", Uuid::new_v4().simple()));
    fs::write(&temp_json, &json_bytes)
        .with_context(|| format!("写入临时 JSON 备份失败: {}", temp_json.display()))?;
    move_file_into_place(&temp_json, &dest_path)?;

    let images_reported = if payload.embed_images {
        embedded_count
    } else {
        ds.summary.images_count
    };

    Ok(LabExportResult {
        ok: true,
        format: "json".to_string(),
        output_path: dest_path.to_string_lossy().into_owned(),
        notes_count: ds.notes.len(),
        images_count: images_reported,
        logs_count: ds.logs.len(),
        sops_count: ds.sops.len(),
        file_size_bytes: json_bytes.len() as u64,
        engine: "json".to_string(),
        fallback_recommended: false,
        message: if is_en {
            format!(
                "Exported {} notes, {} logs, and {} SOPs to JSON backup.",
                ds.notes.len(),
                ds.logs.len(),
                ds.sops.len()
            )
        } else {
            format!(
                "已导出 {} 条随手记、{} 条实验记录与 {} 份 SOP 至 JSON 备份。",
                ds.notes.len(),
                ds.logs.len(),
                ds.sops.len()
            )
        },
    })
}

// ============================================================
// Publication-Grade HTML & Cross-Platform Headless PDF Renderer
// ============================================================

fn render_note_content_html(content: &str) -> String {
    // Highlight `@《...》` inline mentions cleanly while strictly HTML-escaping all text.
    let mut out = String::with_capacity(content.len() + 32);
    let mut rest = content;
    while let Some(start) = rest.find("@《") {
        out.push_str(&escape_html(&rest[..start]));
        let after_open = &rest[start + "@《".len()..];
        if let Some(end) = after_open.find('》') {
            let mention = &after_open[..end];
            out.push_str("<span class=\"mention-chip\">@");
            out.push_str(&escape_html(mention));
            out.push_str("</span>");
            rest = &after_open[end + '》'.len_utf8()..];
        } else {
            out.push_str(&escape_html("@《"));
            rest = after_open;
        }
    }
    out.push_str(&escape_html(rest));
    out
}

pub fn build_lab_report_html(
    notes: &[LabDailyNote],
    logs: &[LabLog],
    sops: &[LabSop],
    all_sops_by_id: &HashMap<String, LabSop>,
    db_path: &Path,
    title: Option<&str>,
    locale: Option<&str>,
    date_from: Option<&str>,
    date_to: Option<&str>,
    research_line: Option<&str>,
    generated_at: &str,
) -> (String, usize) {
    let is_en = is_english_locale(locale);
    let resolved_title = title
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(if is_en {
            "Laboratory Notebook & Experiment Report"
        } else {
            "Orion Studio 实验中心综合记录报告"
        });

    let scope_date = describe_scope_date(date_from, date_to, is_en);
    let scope_line = describe_research_line(research_line, is_en);

    // Group notes and logs together chronologically by date
    let mut all_dates: BTreeMap<String, (Vec<&LabDailyNote>, Vec<&LabLog>)> = BTreeMap::new();
    for n in notes {
        all_dates.entry(n.date.clone()).or_default().0.push(n);
    }
    for l in logs {
        all_dates.entry(l.date.clone()).or_default().1.push(l);
    }

    let mut embedded_images_total = 0usize;
    let mut timeline_html = String::new();

    if all_dates.is_empty() && sops.is_empty() {
        let empty = if is_en {
            "No laboratory records match the selected export scope."
        } else {
            "当前筛选范围内暂无可导出的实验记录。"
        };
        timeline_html.push_str(&format!("<div class=\"empty-box\">{}</div>", escape_html(empty)));
    } else {
        for (date, (day_notes, day_logs)) in &all_dates {
            let day_meta = if is_en {
                format!("{} notes · {} experiments", day_notes.len(), day_logs.len())
            } else {
                format!("{} 条随手记 · {} 项实验", day_notes.len(), day_logs.len())
            };
            timeline_html.push_str(&format!(
                "<section class=\"day-group\"><div class=\"day-header\"><span class=\"day-date\">{}</span><span class=\"day-meta\">{}</span></div>",
                escape_html(date),
                escape_html(&day_meta)
            ));

            if !day_notes.is_empty() {
                timeline_html.push_str(&format!(
                    "<div class=\"sub-heading\">{}</div>",
                    if is_en { "Quick Notes" } else { "随手记" }
                ));
                for note in day_notes {
                    let hm = format_time_hm(&note.created_at);
                    let mut badges = String::new();
                    if !hm.is_empty() {
                        badges.push_str(&format!("<span class=\"time-badge\">{}</span>", escape_html(&hm)));
                    }
                    if !note.mood_tag.trim().is_empty() {
                        badges.push_str(&format!(
                            "<span class=\"mood-pill\">{}</span>",
                            escape_html(&localize_mood(&note.mood_tag, is_en))
                        ));
                    }
                    if !note.research_line.trim().is_empty() {
                        badges.push_str(&format!(
                            "<span class=\"line-pill\">{}</span>",
                            escape_html(note.research_line.trim())
                        ));
                    }

                    let body_html = if note.content.trim().is_empty() {
                        String::new()
                    } else {
                        format!(
                            "<div class=\"note-body\">{}</div>",
                            render_note_content_html(note.content.trim())
                        )
                    };

                    let mut gallery_html = String::new();
                    if !note.images.is_empty() {
                        gallery_html.push_str("<div class=\"img-grid\">");
                        for (idx, img) in note.images.iter().enumerate() {
                            let caption = img
                                .caption
                                .as_deref()
                                .map(str::trim)
                                .filter(|s| !s.is_empty())
                                .map(String::from)
                                .unwrap_or_else(|| {
                                    if is_en {
                                        format!("Figure {}", idx + 1)
                                    } else {
                                        format!("附图 {}", idx + 1)
                                    }
                                });
                            if let Some((data_uri, _)) =
                                lab_media::embed_lab_image_as_data_uri(db_path, &img.path)
                            {
                                embedded_images_total += 1;
                                gallery_html.push_str(&format!(
                                    "<figure class=\"img-card\"><img src=\"{data_uri}\" alt=\"{}\" /><figcaption>{}</figcaption></figure>",
                                    escape_html(&caption),
                                    escape_html(&caption)
                                ));
                            } else {
                                gallery_html.push_str(&format!(
                                    "<figure class=\"img-card img-missing\"><div class=\"missing-label\">{}</div><figcaption>{}</figcaption></figure>",
                                    if is_en { "Image file unavailable" } else { "图片文件不可用" },
                                    escape_html(&caption)
                                ));
                            }
                        }
                        gallery_html.push_str("</div>");
                    }

                    timeline_html.push_str(&format!(
                        "<article class=\"note-card\"><div class=\"card-meta\">{badges}</div>{body_html}{gallery_html}</article>"
                    ));
                }
            }

            if !day_logs.is_empty() {
                timeline_html.push_str(&format!(
                    "<div class=\"sub-heading\">{}</div>",
                    if is_en { "Experiment Execution Logs" } else { "实验执行记录" }
                ));
                for log in day_logs {
                    let (st_label, st_cls) = localize_log_status(&log.status, is_en);
                    let done = log.step_checks.iter().filter(|s| s.checked).count();
                    let total = log.step_checks.len();

                    let mut meta_bits = Vec::new();
                    if let Some(ref sop_title) = log.sop_title {
                        if !sop_title.trim().is_empty() {
                            meta_bits.push(format!("SOP: {}", escape_html(sop_title.trim())));
                        }
                    }
                    if !log.research_line.trim().is_empty() {
                        meta_bits.push(escape_html(log.research_line.trim()));
                    }
                    if total > 0 {
                        meta_bits.push(if is_en {
                            format!("Steps {done}/{total}")
                        } else {
                            format!("步骤 {done}/{total}")
                        });
                    }
                    let meta_line = if meta_bits.is_empty() {
                        String::new()
                    } else {
                        format!("<div class=\"log-sub\">{}</div>", meta_bits.join(" · "))
                    };

                    let mut steps_html = String::new();
                    if !log.step_checks.is_empty() {
                        let sop_opt = log
                            .sop_id
                            .as_deref()
                            .and_then(|sid| all_sops_by_id.get(sid));
                        steps_html.push_str("<table class=\"step-table\"><thead><tr>");
                        steps_html.push_str(&format!(
                            "<th style=\"width:28px;\">✓</th><th style=\"width:52px;\">{}</th><th>{}</th><th>{}</th><th>{}</th>",
                            if is_en { "Step" } else { "步骤" },
                            if is_en { "Title" } else { "名称" },
                            if is_en { "Actual Params" } else { "实际参数" },
                            if is_en { "Notes" } else { "偏差备注" }
                        ));
                        steps_html.push_str("</tr></thead><tbody>");
                        for sc in &log.step_checks {
                            let step_title = sop_opt
                                .and_then(|s| s.steps.iter().find(|st| st.step == sc.step))
                                .map(|st| st.title.as_str())
                                .unwrap_or("—");
                            steps_html.push_str(&format!(
                                "<tr><td class=\"center\">{}</td><td class=\"mono\">#{}</td><td>{}</td><td>{}</td><td>{}</td></tr>",
                                if sc.checked { "☑" } else { "☐" },
                                sc.step,
                                escape_html(step_title),
                                if sc.actual_params.trim().is_empty() {
                                    "<span class=\"muted\">—</span>".to_string()
                                } else {
                                    escape_html(sc.actual_params.trim())
                                },
                                if sc.note.trim().is_empty() {
                                    "<span class=\"muted\">—</span>".to_string()
                                } else {
                                    escape_html(sc.note.trim())
                                }
                            ));
                        }
                        steps_html.push_str("</tbody></table>");
                    }

                    let mut fields_html = String::new();
                    if !log.observations.trim().is_empty()
                        || !log.conclusions.trim().is_empty()
                        || !log.next_actions.trim().is_empty()
                    {
                        fields_html.push_str("<div class=\"log-grid\">");
                        if !log.observations.trim().is_empty() {
                            fields_html.push_str(&format!(
                                "<div class=\"log-box\"><div class=\"log-box-title\">{}</div><div class=\"log-box-text\">{}</div></div>",
                                if is_en { "Observations" } else { "现象观察" },
                                escape_html(log.observations.trim())
                            ));
                        }
                        if !log.conclusions.trim().is_empty() {
                            fields_html.push_str(&format!(
                                "<div class=\"log-box\"><div class=\"log-box-title\">{}</div><div class=\"log-box-text\">{}</div></div>",
                                if is_en { "Conclusions" } else { "结论分析" },
                                escape_html(log.conclusions.trim())
                            ));
                        }
                        if !log.next_actions.trim().is_empty() {
                            fields_html.push_str(&format!(
                                "<div class=\"log-box\"><div class=\"log-box-title\">{}</div><div class=\"log-box-text\">{}</div></div>",
                                if is_en { "Next Actions" } else { "下一步计划" },
                                escape_html(log.next_actions.trim())
                            ));
                        }
                        fields_html.push_str("</div>");
                    }

                    timeline_html.push_str(&format!(
                        "<article class=\"log-card\"><div class=\"log-head\"><span class=\"status-pill {st_cls}\">{}</span><h4 class=\"log-title\">{}</h4></div>{meta_line}{steps_html}{fields_html}</article>",
                        escape_html(st_label),
                        escape_html(&log.title)
                    ));
                }
            }

            timeline_html.push_str("</section>");
        }
    }

    // Optional SOP Appendix
    let mut sops_html = String::new();
    if !sops.is_empty() {
        sops_html.push_str(&format!(
            "<section class=\"sop-appendix\"><h2 class=\"appendix-title\">{} ({})</h2>",
            if is_en { "Appendix · SOP Protocols" } else { "附录 · SOP 标准协议库" },
            sops.len()
        ));
        for sop in sops {
            let cat_lbl = if sop.category == "dry" {
                if is_en { "Dry Lab" } else { "干实验" }
            } else if is_en {
                "Wet Lab"
            } else {
                "湿实验"
            };
            let mut steps_list = String::new();
            for st in &sop.steps {
                steps_list.push_str(&format!(
                    "<li><strong>Step {} · {}</strong>",
                    st.step,
                    escape_html(&st.title)
                ));
                if !st.operation.trim().is_empty() {
                    steps_list.push_str(&format!("<div class=\"sop-op\">{}</div>", escape_html(st.operation.trim())));
                }
                if !st.params.trim().is_empty() || !st.notes.trim().is_empty() {
                    let mut p = Vec::new();
                    if !st.params.trim().is_empty() {
                        p.push(format!(
                            "{}: {}",
                            if is_en { "Params" } else { "参数" },
                            escape_html(st.params.trim())
                        ));
                    }
                    if !st.notes.trim().is_empty() {
                        p.push(format!(
                            "{}: {}",
                            if is_en { "Notes" } else { "注意" },
                            escape_html(st.notes.trim())
                        ));
                    }
                    steps_list.push_str(&format!("<div class=\"sop-meta\">{}</div>", p.join(" · ")));
                }
                steps_list.push_str("</li>");
            }
            sops_html.push_str(&format!(
                "<article class=\"sop-card\"><div class=\"sop-head\"><span class=\"line-pill\">{cat_lbl}</span><h4>{}</h4><span class=\"mono\">{}</span></div>{}<ol class=\"sop-steps\">{steps_list}</ol></article>",
                escape_html(&sop.title),
                escape_html(&sop.version),
                if sop.summary.trim().is_empty() {
                    String::new()
                } else {
                    format!("<p class=\"sop-summary\">{}</p>", escape_html(sop.summary.trim()))
                }
            ));
        }
        sops_html.push_str("</section>");
    }

    let lang_attr = if is_en { "en" } else { "zh-CN" };
    let (lbl_date, lbl_line, lbl_gen, k_notes, k_imgs, k_logs, k_sops) = if is_en {
        ("Date Scope", "Research Line", "Generated", "Quick Notes", "Images", "Exp Logs", "SOPs")
    } else {
        ("日期范围", "研究线", "导出时间", "随手记", "实验图片", "实验记录", "SOP 协议")
    };

    let html = format!(
        r#"<!DOCTYPE html>
<html lang="{lang_attr}">
<head>
  <meta charset="UTF-8" />
  <title>{title_esc}</title>
  <style>
    @page {{
      size: A4 portrait;
      margin: 12mm 13mm;
    }}
    * {{ box-sizing: border-box; }}
    html, body {{
      margin: 0;
      padding: 0;
      background: #ffffff;
      color: #0f172a;
      font-family: "PingFang SC", "Microsoft YaHei UI", "Microsoft YaHei", "Noto Sans CJK SC", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      font-size: 9.5pt;
      line-height: 1.5;
      -webkit-print-color-adjust: exact;
      print-color-adjust: exact;
    }}
    .report-header {{
      border: 1px solid #cbd5e1;
      border-top: 3.5px solid #2563eb;
      border-radius: 10px;
      background: #f8fafc;
      padding: 14px 18px;
      margin-bottom: 16px;
    }}
    .report-title {{
      margin: 0 0 8px 0;
      font-size: 16pt;
      font-weight: 700;
      color: #0f172a;
      letter-spacing: -0.01em;
    }}
    .header-meta {{
      display: flex;
      flex-wrap: wrap;
      gap: 10px 18px;
      font-size: 8.5pt;
      color: #475569;
      margin-bottom: 10px;
    }}
    .kpi-strip {{
      display: flex;
      gap: 10px;
      border-top: 1px dashed #cbd5e1;
      padding-top: 10px;
    }}
    .kpi {{
      flex: 1;
      background: #ffffff;
      border: 1px solid #e2e8f0;
      border-radius: 8px;
      padding: 6px 10px;
    }}
    .kpi-val {{
      font-size: 13pt;
      font-weight: 700;
      color: #1e293b;
      font-variant-numeric: tabular-nums;
    }}
    .kpi-lbl {{
      font-size: 7.5pt;
      color: #64748b;
    }}
    .day-group {{
      margin-bottom: 16px;
    }}
    .day-header {{
      display: flex;
      justify-content: space-between;
      align-items: baseline;
      border-bottom: 1.5px solid #1e293b;
      padding-bottom: 4px;
      margin-bottom: 10px;
      break-after: avoid;
      page-break-after: avoid;
    }}
    .day-date {{
      font-size: 12pt;
      font-weight: 700;
      font-family: "SFMono-Regular", "Cascadia Code", "Consolas", monospace;
      color: #0f172a;
    }}
    .day-meta {{
      font-size: 8pt;
      color: #64748b;
    }}
    .sub-heading {{
      font-size: 8.5pt;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      color: #475569;
      margin: 8px 0 6px 0;
      break-after: avoid;
      page-break-after: avoid;
    }}
    .note-card, .log-card, .sop-card {{
      border: 1px solid #cbd5e1;
      border-radius: 8px;
      padding: 10px 12px;
      margin-bottom: 10px;
      background: #ffffff;
      break-inside: avoid;
      page-break-inside: avoid;
    }}
    .card-meta {{
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 6px;
      margin-bottom: 6px;
    }}
    .time-badge {{
      font-family: "SFMono-Regular", "Cascadia Code", "Consolas", monospace;
      font-size: 8pt;
      color: #64748b;
    }}
    .mood-pill {{
      display: inline-block;
      padding: 1px 7px;
      border-radius: 999px;
      background: #eff6ff;
      border: 1px solid #bfdbfe;
      color: #1d4ed8;
      font-size: 7.6pt;
      font-weight: 600;
    }}
    .line-pill {{
      display: inline-block;
      padding: 1px 7px;
      border-radius: 999px;
      background: #f1f5f9;
      border: 1px solid #cbd5e1;
      color: #334155;
      font-size: 7.6pt;
      font-weight: 600;
    }}
    .mention-chip {{
      display: inline-block;
      padding: 0 5px;
      border-radius: 4px;
      background: #eef2ff;
      color: #3730a3;
      font-weight: 600;
      font-size: 8.6pt;
    }}
    .note-body {{
      white-space: pre-wrap;
      word-break: break-word;
      color: #1e293b;
      font-size: 9.2pt;
    }}
    .img-grid {{
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 8px;
      margin-top: 8px;
    }}
    .img-card {{
      margin: 0;
      border: 1px solid #e2e8f0;
      border-radius: 6px;
      overflow: hidden;
      background: #f8fafc;
      break-inside: avoid;
      page-break-inside: avoid;
    }}
    .img-card img {{
      display: block;
      width: 100%;
      max-height: 220px;
      object-fit: contain;
      background: #ffffff;
    }}
    .img-card figcaption {{
      padding: 4px 8px;
      font-size: 7.6pt;
      color: #475569;
      border-top: 1px solid #e2e8f0;
    }}
    .img-missing .missing-label {{
      padding: 20px 8px;
      text-align: center;
      color: #94a3b8;
      font-size: 8pt;
    }}
    .log-head {{
      display: flex;
      align-items: center;
      gap: 8px;
      margin-bottom: 4px;
    }}
    .log-title {{
      margin: 0;
      font-size: 10.5pt;
      font-weight: 700;
      color: #0f172a;
    }}
    .log-sub {{
      font-size: 8pt;
      color: #64748b;
      margin-bottom: 8px;
    }}
    .status-pill {{
      display: inline-block;
      padding: 1px 7px;
      border-radius: 999px;
      font-size: 7.4pt;
      font-weight: 700;
    }}
    .st-planned {{ background: #f1f5f9; color: #475569; border: 1px solid #cbd5e1; }}
    .st-running {{ background: #dbeafe; color: #1d4ed8; border: 1px solid #93c5fd; }}
    .st-completed {{ background: #dcfce7; color: #166534; border: 1px solid #86efac; }}
    .st-failed {{ background: #fee2e2; color: #b91c1c; border: 1px solid #fca5a5; }}
    .st-archived {{ background: #f1f5f9; color: #64748b; border: 1px solid #cbd5e1; }}
    .step-table {{
      width: 100%;
      border-collapse: collapse;
      font-size: 8pt;
      margin: 6px 0 8px 0;
      border: 1px solid #e2e8f0;
    }}
    .step-table th {{
      background: #f1f5f9;
      color: #334155;
      text-align: left;
      padding: 4px 6px;
      border-bottom: 1px solid #cbd5e1;
      font-size: 7.5pt;
    }}
    .step-table td {{
      padding: 4px 6px;
      border-bottom: 1px solid #f1f5f9;
      vertical-align: top;
    }}
    .center {{ text-align: center; }}
    .mono {{
      font-family: "SFMono-Regular", "Cascadia Code", "Consolas", monospace;
      font-size: 7.8pt;
    }}
    .muted {{ color: #94a3b8; }}
    .log-grid {{
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(160px, 1fr));
      gap: 8px;
      margin-top: 6px;
    }}
    .log-box {{
      background: #f8fafc;
      border: 1px solid #e2e8f0;
      border-radius: 6px;
      padding: 6px 8px;
    }}
    .log-box-title {{
      font-size: 7.5pt;
      font-weight: 700;
      color: #475569;
      margin-bottom: 3px;
    }}
    .log-box-text {{
      font-size: 8.3pt;
      color: #1e293b;
      white-space: pre-wrap;
      word-break: break-word;
    }}
    .sop-appendix {{
      page-break-before: always;
      break-before: page;
    }}
    .appendix-title {{
      font-size: 13pt;
      font-weight: 700;
      border-bottom: 1.5px solid #1e293b;
      padding-bottom: 4px;
      margin: 0 0 12px 0;
    }}
    .sop-head {{
      display: flex;
      align-items: center;
      gap: 8px;
      margin-bottom: 6px;
    }}
    .sop-head h4 {{
      margin: 0;
      font-size: 10pt;
      flex: 1;
    }}
    .sop-summary {{
      font-size: 8.4pt;
      color: #475569;
      margin: 0 0 8px 0;
      white-space: pre-wrap;
    }}
    .sop-steps {{
      margin: 0;
      padding-left: 18px;
      font-size: 8.2pt;
    }}
    .sop-steps li {{
      margin-bottom: 5px;
    }}
    .sop-op {{
      color: #334155;
      white-space: pre-wrap;
      margin-top: 2px;
    }}
    .sop-meta {{
      color: #64748b;
      font-size: 7.6pt;
      margin-top: 2px;
    }}
    .empty-box {{
      border: 1px dashed #cbd5e1;
      border-radius: 8px;
      padding: 28px;
      text-align: center;
      color: #64748b;
    }}
    .doc-foot {{
      margin-top: 14px;
      text-align: right;
      font-size: 7.5pt;
      color: #94a3b8;
    }}
  </style>
</head>
<body>
  <header class="report-header">
    <h1 class="report-title">{title_esc}</h1>
    <div class="header-meta">
      <span><strong>{lbl_date}:</strong> {scope_date_esc}</span>
      <span><strong>{lbl_line}:</strong> {scope_line_esc}</span>
      <span><strong>{lbl_gen}:</strong> {gen_esc}</span>
    </div>
    <div class="kpi-strip">
      <div class="kpi"><div class="kpi-val">{notes_len}</div><div class="kpi-lbl">{k_notes}</div></div>
      <div class="kpi"><div class="kpi-val">{embedded_images_total}</div><div class="kpi-lbl">{k_imgs}</div></div>
      <div class="kpi"><div class="kpi-val">{logs_len}</div><div class="kpi-lbl">{k_logs}</div></div>
      <div class="kpi"><div class="kpi-val">{sops_len}</div><div class="kpi-lbl">{k_sops}</div></div>
    </div>
  </header>

  {timeline_html}
  {sops_html}

  <div class="doc-foot">Orion Studio · {gen_esc}</div>
</body>
</html>"#,
        lang_attr = lang_attr,
        title_esc = escape_html(resolved_title),
        lbl_date = escape_html(lbl_date),
        scope_date_esc = escape_html(&scope_date),
        lbl_line = escape_html(lbl_line),
        scope_line_esc = escape_html(&scope_line),
        lbl_gen = escape_html(lbl_gen),
        gen_esc = escape_html(generated_at),
        notes_len = notes.len(),
        k_notes = escape_html(k_notes),
        embedded_images_total = embedded_images_total,
        k_imgs = escape_html(k_imgs),
        logs_len = logs.len(),
        k_logs = escape_html(k_logs),
        sops_len = sops.len(),
        k_sops = escape_html(k_sops),
        timeline_html = timeline_html,
        sops_html = sops_html,
    );

    (html, embedded_images_total)
}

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

/// Detects headless Edge/Chrome across Windows, macOS (`/Applications/*.app`), and Linux.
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
            pf_x86.join("Microsoft").join("Edge").join("Application").join("msedge.exe"),
            pf.join("Microsoft").join("Edge").join("Application").join("msedge.exe"),
        ];
        if let Some(ref local) = local_app {
            edge_candidates.push(local.join("Microsoft").join("Edge").join("Application").join("msedge.exe"));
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
            pf.join("Google").join("Chrome").join("Application").join("chrome.exe"),
            pf_x86.join("Google").join("Chrome").join("Application").join("chrome.exe"),
        ];
        if let Some(ref local) = local_app {
            chrome_candidates.push(local.join("Google").join("Chrome").join("Application").join("chrome.exe"));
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
            let user_apps = home.join("Applications");
            mac_candidates.push((
                user_apps.join("Google Chrome.app/Contents/MacOS/Google Chrome"),
                "chrome",
            ));
            mac_candidates.push((
                user_apps.join("Microsoft Edge.app/Contents/MacOS/Microsoft Edge"),
                "msedge",
            ));
            mac_candidates.push((
                user_apps.join("Chromium.app/Contents/MacOS/Chromium"),
                "chrome",
            ));
        }
        for (cand, engine) in mac_candidates {
            if cand.is_file() {
                return Some((cand, engine));
            }
        }
        if let Some(found) = find_in_path(&["google-chrome", "chromium"]) {
            return Some((found, "chrome"));
        }
        if let Some(found) = find_in_path(&["microsoft-edge"]) {
            return Some((found, "msedge"));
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
        .with_context(|| format!("PDF 输出文件未生成: {}", path.display()))?;
    let size = meta.len();
    if size < MIN_VALID_PDF_BYTES {
        return Err(anyhow!("生成的 PDF 文件异常偏小（{size} 字节）"));
    }
    let bytes = fs::read(path)
        .with_context(|| format!("无法校验生成的 PDF 文件: {}", path.display()))?;
    if !bytes.starts_with(b"%PDF-") {
        return Err(anyhow!("生成的文件缺少有效的 %PDF- 文件头"));
    }
    Ok(size)
}

fn move_file_into_place(temp_src: &Path, dest: &Path) -> Result<()> {
    if let Some(parent) = dest.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)
                .with_context(|| format!("创建输出目录失败: {}", parent.display()))?;
        }
    }
    if fs::rename(temp_src, dest).is_ok() {
        return Ok(());
    }
    fs::copy(temp_src, dest)
        .with_context(|| format!("写入导出文件失败: {}", dest.display()))?;
    let _ = fs::remove_file(temp_src);
    Ok(())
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
        .with_context(|| format!("无法启动无头浏览器: {}", browser_path.display()))?;

    let wait_res = tokio::time::timeout(
        Duration::from_secs(PDF_RENDER_TIMEOUT_SECS),
        child.wait(),
    )
    .await;

    match wait_res {
        Ok(Ok(status)) => {
            if !status.success() {
                if let Ok(size) = verify_pdf_file(temp_pdf_path) {
                    return Ok(size);
                }
                return Err(anyhow!(
                    "无头浏览器渲染退出码异常 {:?} ({headless_flag})",
                    status.code()
                ));
            }
            verify_pdf_file(temp_pdf_path)
        }
        Ok(Err(err)) => Err(anyhow!("等待无头浏览器完成失败: {err}")),
        Err(_) => {
            let _ = child.kill().await;
            let _ = child.wait().await;
            Err(anyhow!(
                "无头 PDF 渲染超时（>{PDF_RENDER_TIMEOUT_SECS}s, {headless_flag}）"
            ))
        }
    }
}

async fn render_html_to_pdf(
    html: &str,
    output_path: &Path,
    cache_dir: &Path,
) -> Result<(u64, String)> {
    let Some((browser_path, engine)) = detect_headless_browser() else {
        return Err(anyhow!(
            "未检测到兼容的无头浏览器（Google Chrome / Microsoft Edge）"
        ));
    };

    let clean_output = normalize_cli_path(output_path);
    let work_dir = cache_dir.join("pdf_exports");
    fs::create_dir_all(&work_dir)
        .with_context(|| format!("创建 PDF 渲染缓存目录失败: {}", work_dir.display()))?;

    let run_id = Uuid::new_v4().simple().to_string();
    let html_path = normalize_cli_path(&work_dir.join(format!("lab_report_{run_id}.html")));
    let temp_pdf_primary = normalize_cli_path(&work_dir.join(format!("lab_out_{run_id}.pdf")));
    let temp_pdf_retry = normalize_cli_path(&work_dir.join(format!("lab_out_{run_id}_retry.pdf")));
    let profile_primary = normalize_cli_path(&work_dir.join(format!("lab_profile_{run_id}")));
    let profile_retry = normalize_cli_path(&work_dir.join(format!("lab_profile_{run_id}_retry")));

    fs::write(&html_path, html.as_bytes())
        .with_context(|| format!("写入临时 HTML 报告失败: {}", html_path.display()))?;

    let html_url = Url::from_file_path(&html_path)
        .map_err(|_| anyhow!("临时 HTML 路径无法转为 file:// URL"))?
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
        Ok(size) => move_file_into_place(&temp_pdf_primary, &clean_output)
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
                Ok(size) => move_file_into_place(&temp_pdf_retry, &clean_output)
                    .map(|()| (size, engine.to_string())),
                Err(second_err) => Err(anyhow!(
                    "PDF 渲染失败 ({engine}): primary={first_err}; fallback={second_err}"
                )),
            }
        }
    };

    let _ = fs::remove_file(&html_path);
    let _ = fs::remove_file(&temp_pdf_primary);
    let _ = fs::remove_file(&temp_pdf_retry);
    let _ = fs::remove_dir_all(&profile_primary);
    let _ = fs::remove_dir_all(&profile_retry);

    final_res
}

async fn export_pdf_inner(
    ds: &LabExportDataset,
    db_path: &Path,
    cache_dir: &Path,
    payload: &LabExportPayload,
    generated_at: &str,
) -> LabExportResult {
    let is_en = is_english_locale(payload.locale.as_deref());
    let dest_path = match validate_export_output_path(&payload.output_path, "pdf") {
        Ok(p) => p,
        Err(err) => {
            return LabExportResult {
                ok: false,
                format: "pdf".to_string(),
                output_path: payload.output_path.clone(),
                notes_count: ds.notes.len(),
                images_count: ds.summary.images_count,
                logs_count: ds.logs.len(),
                sops_count: ds.sops.len(),
                file_size_bytes: 0,
                engine: String::new(),
                fallback_recommended: true,
                message: err.to_string(),
            };
        }
    };

    let (html, embedded_imgs) = build_lab_report_html(
        &ds.notes,
        &ds.logs,
        &ds.sops,
        &ds.all_sops_by_id,
        db_path,
        payload.title.as_deref(),
        payload.locale.as_deref(),
        payload.date_from.as_deref(),
        payload.date_to.as_deref(),
        payload.research_line.as_deref(),
        generated_at,
    );

    match render_html_to_pdf(&html, &dest_path, cache_dir).await {
        Ok((size, engine)) => LabExportResult {
            ok: true,
            format: "pdf".to_string(),
            output_path: dest_path.to_string_lossy().into_owned(),
            notes_count: ds.notes.len(),
            images_count: embedded_imgs,
            logs_count: ds.logs.len(),
            sops_count: ds.sops.len(),
            file_size_bytes: size,
            engine,
            fallback_recommended: false,
            message: if is_en {
                format!(
                    "Exported {} notes, {} logs, and {} images to PDF.",
                    ds.notes.len(),
                    ds.logs.len(),
                    embedded_imgs
                )
            } else {
                format!(
                    "已导出 {} 条随手记、{} 条实验记录与 {} 张图片至 PDF 报告。",
                    ds.notes.len(),
                    ds.logs.len(),
                    embedded_imgs
                )
            },
        },
        Err(err) => LabExportResult {
            ok: false,
            format: "pdf".to_string(),
            output_path: dest_path.to_string_lossy().into_owned(),
            notes_count: ds.notes.len(),
            images_count: embedded_imgs,
            logs_count: ds.logs.len(),
            sops_count: ds.sops.len(),
            file_size_bytes: 0,
            engine: String::new(),
            fallback_recommended: true,
            message: if is_en {
                format!("{err}. You can use the built-in Print / Save as PDF fallback.")
            } else {
                format!("{err}。可使用内置「打印预览 / 另存为 PDF」备选方案。")
            },
        },
    }
}

// ============================================================
// Safe Local Open / Reveal Path Helper
// ============================================================

fn validate_lab_open_path(raw_path: &str, reveal_in_folder: bool) -> Result<PathBuf> {
    let trimmed = raw_path.trim();
    if trimmed.is_empty() {
        return Err(anyhow!("目标路径不能为空"));
    }
    let path = Path::new(trimmed);
    if path.components().any(|c| matches!(c, Component::ParentDir)) {
        return Err(anyhow!("不允许包含路径穿越（'..'）"));
    }
    if !path.exists() {
        return Err(anyhow!("目标文件不存在: {trimmed}"));
    }
    if !reveal_in_folder && path.is_file() {
        let ext = path
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.to_ascii_lowercase())
            .unwrap_or_default();
        if !ALLOWED_LAB_OPEN_EXTENSIONS.contains(&ext.as_str()) {
            return Err(anyhow!("不支持直接打开 .{ext} 类型文件"));
        }
    }
    Ok(normalize_cli_path(path))
}

// ============================================================
// Tauri Commands
// ============================================================

#[tauri::command]
pub fn lab_export_summary(
    state: State<'_, AppState>,
    filters: Option<LabExportFilters>,
) -> Result<LabExportSummary, String> {
    let conn = state.lock_db().map_err(|e| e.to_string())?;
    let f = filters.unwrap_or(LabExportFilters {
        include_notes: true,
        include_logs: true,
        include_sops: false,
        ..Default::default()
    });
    lab_export_summary_inner(&conn, &f).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn lab_export_all_records(
    state: State<'_, AppState>,
    payload: LabExportPayload,
) -> Result<LabExportResult, String> {
    Box::pin(async move {
        let filters = LabExportFilters {
            date_from: payload.date_from.clone(),
            date_to: payload.date_to.clone(),
            research_line: payload.research_line.clone(),
            include_notes: payload.include_notes,
            include_logs: payload.include_logs,
            include_sops: payload.include_sops,
        };

        let (ds, db_path, cache_dir) = {
            let conn = state.lock_db().map_err(|e| e.to_string())?;
            let ds = collect_lab_export_dataset(&conn, &filters).map_err(|e| e.to_string())?;
            (ds, state.db_path.clone(), state.cache_dir.clone())
        };

        let generated_at = Local::now().format("%Y-%m-%d %H:%M").to_string();
        match payload.format.trim().to_ascii_lowercase().as_str() {
            "markdown_zip" | "zip" => {
                export_markdown_zip_inner(&ds, &db_path, &payload, &generated_at)
                    .map_err(|e| e.to_string())
            }
            "json" => export_json_inner(&ds, &db_path, &payload, &generated_at)
                .map_err(|e| e.to_string()),
            "pdf" => Ok(export_pdf_inner(&ds, &db_path, &cache_dir, &payload, &generated_at).await),
            other => Err(format!(
                "不支持的导出格式 '{other}'（支持 markdown_zip / pdf / json）"
            )),
        }
    })
    .await
}

#[tauri::command]
pub fn lab_export_preview_html(
    state: State<'_, AppState>,
    payload: LabExportPreviewInput,
) -> Result<String, String> {
    let filters = LabExportFilters {
        date_from: payload.date_from.clone(),
        date_to: payload.date_to.clone(),
        research_line: payload.research_line.clone(),
        include_notes: payload.include_notes,
        include_logs: payload.include_logs,
        include_sops: payload.include_sops,
    };
    let conn = state.lock_db().map_err(|e| e.to_string())?;
    let ds = collect_lab_export_dataset(&conn, &filters).map_err(|e| e.to_string())?;
    let generated_at = Local::now().format("%Y-%m-%d %H:%M").to_string();
    let (html, _) = build_lab_report_html(
        &ds.notes,
        &ds.logs,
        &ds.sops,
        &ds.all_sops_by_id,
        &state.db_path,
        payload.title.as_deref(),
        payload.locale.as_deref(),
        payload.date_from.as_deref(),
        payload.date_to.as_deref(),
        payload.research_line.as_deref(),
        &generated_at,
    );
    Ok(html)
}

#[tauri::command]
pub fn lab_export_open_path(
    app: AppHandle,
    path: String,
    reveal_in_folder: Option<bool>,
) -> Result<(), String> {
    let reveal = reveal_in_folder.unwrap_or(false);
    let target = validate_lab_open_path(&path, reveal).map_err(|e| e.to_string())?;

    if reveal {
        #[cfg(windows)]
        {
            if target.is_file() {
                std::process::Command::new("explorer.exe")
                    .arg("/select,")
                    .arg(&target)
                    .spawn()
                    .map_err(|e| format!("无法在资源管理器中定位文件: {e}"))?;
                return Ok(());
            }
            std::process::Command::new("explorer.exe")
                .arg(&target)
                .spawn()
                .map_err(|e| format!("无法打开文件夹: {e}"))?;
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
        .map_err(|e| format!("无法打开文件: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Read;
    use zip::ZipArchive;

    use crate::core_commands::lab::{
        lab_daily_note_upsert_with_media_inner, lab_log_upsert_inner, lab_sop_upsert_inner,
    };
    use crate::core_models::{
        LabDailyNoteUpsertPayload, LabLogInput, LabLogStepCheck, LabMentionRef, LabSopInput,
        LabSopStep,
    };
    use crate::db;

    fn sample_png() -> Vec<u8> {
        let mut bytes = vec![0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A];
        bytes.resize(160, 0x55);
        bytes
    }

    #[test]
    fn test_lab_export_summary_zip_json_and_html_report() {
        let root = std::env::temp_dir().join(format!(
            "orion_lab_export_test_{}",
            Uuid::new_v4().simple()
        ));
        let db_path = root.join("orion.db");
        let media_dir = lab_media::resolve_lab_notes_media_dir(&db_path);
        fs::create_dir_all(&media_dir).unwrap();

        let conn = Connection::open_in_memory().unwrap();
        db::init_db(&conn).unwrap();

        let sop = lab_sop_upsert_inner(
            &conn,
            LabSopInput {
                category: "wet".into(),
                group_name: "Protein".into(),
                title: "Western Blot Test <SOP>".into(),
                steps: vec![LabSopStep {
                    step: 1,
                    title: "SDS-PAGE".into(),
                    operation: "Run gel at 120V".into(),
                    params: "120V, 60min".into(),
                    ..Default::default()
                }],
                ..Default::default()
            },
        )
        .unwrap();

        let log = lab_log_upsert_inner(
            &conn,
            LabLogInput {
                sop_id: Some(sop.id.clone()),
                title: "Batch #1 WB".into(),
                date: "2026-12-01".into(),
                research_line: Some("Proteomics".into()),
                status: Some("completed".into()),
                step_checks: Some(vec![LabLogStepCheck {
                    step: 1,
                    checked: true,
                    actual_params: "120V, 55min".into(),
                    note: "Clean ladder".into(),
                }]),
                observations: Some("Strong target band at 55kDa".into()),
                conclusions: Some("Antibody dilution optimal".into()),
                next_actions: Some("Repeat n=3".into()),
                ..Default::default()
            },
        )
        .unwrap();

        let img = lab_media::save_lab_image_bytes(
            &media_dir,
            &sample_png(),
            Some("WB band <55kDa>".into()),
        )
        .unwrap();

        let _note = lab_daily_note_upsert_with_media_inner(
            &conn,
            LabDailyNoteUpsertPayload {
                date: "2026-12-01".into(),
                content: "Finished @《Batch #1 WB》 imaging <script>alert(1)</script>".into(),
                mentions: Some(vec![LabMentionRef {
                    kind: "log".into(),
                    id: log.id.clone(),
                    title: log.title.clone(),
                }]),
                images: Some(vec![img.clone()]),
                research_line: Some("Proteomics".into()),
                mood_tag: Some("发现现象".into()),
                ..Default::default()
            },
            Some(&media_dir),
        )
        .unwrap();

        let filters = LabExportFilters {
            date_from: Some("2026-12-01".into()),
            date_to: Some("2026-12-02".into()),
            research_line: Some("Proteomics".into()),
            include_notes: true,
            include_logs: true,
            include_sops: true,
        };
        let ds = collect_lab_export_dataset(&conn, &filters).unwrap();
        assert_eq!(ds.summary.notes_count, 1);
        assert_eq!(ds.summary.images_count, 1);
        assert_eq!(ds.summary.logs_count, 1);
        assert!(ds.summary.sops_count >= 1);
        assert_eq!(ds.summary.date_min.as_deref(), Some("2026-12-01"));

        // 1. Markdown ZIP export
        let zip_path = root.join("export.zip");
        let zip_payload = LabExportPayload {
            output_path: zip_path.to_string_lossy().into_owned(),
            format: "markdown_zip".into(),
            title: Some("Lab Archive".into()),
            locale: Some("zh-CN".into()),
            date_from: filters.date_from.clone(),
            date_to: filters.date_to.clone(),
            research_line: filters.research_line.clone(),
            include_notes: true,
            include_logs: true,
            include_sops: true,
            embed_images: false,
        };
        let zip_res = export_markdown_zip_inner(&ds, &db_path, &zip_payload, "2026-12-03 16:00").unwrap();
        assert!(zip_res.ok);
        assert_eq!(zip_res.images_count, 1);
        assert!(zip_path.is_file());

        let mut archive = ZipArchive::new(File::open(&zip_path).unwrap()).unwrap();
        let names: Vec<String> = (0..archive.len())
            .map(|i| archive.by_index(i).unwrap().name().to_string())
            .collect();
        assert!(names.contains(&"README.md".to_string()));
        assert!(names.contains(&"daily_notes.md".to_string()));
        assert!(names.contains(&"experiment_logs.md".to_string()));
        assert!(names.iter().any(|n| n.starts_with("sops/") && n.ends_with(".md")));
        let bundled_img_name = names
            .iter()
            .find(|n| n.starts_with("images/") && n.ends_with(".png"))
            .expect("bundled PNG inside images/")
            .clone();

        let mut daily_md = String::new();
        archive
            .by_name("daily_notes.md")
            .unwrap()
            .read_to_string(&mut daily_md)
            .unwrap();
        assert!(daily_md.contains(&bundled_img_name));

        // 2. JSON export with embedded images
        let json_path = root.join("backup.json");
        let json_payload = LabExportPayload {
            output_path: json_path.to_string_lossy().into_owned(),
            format: "json".into(),
            embed_images: true,
            ..zip_payload.clone()
        };
        let json_res = export_json_inner(&ds, &db_path, &json_payload, "2026-12-03 16:00").unwrap();
        assert!(json_res.ok);
        let json_text = fs::read_to_string(&json_path).unwrap();
        assert!(json_text.contains("data:image/png;base64,"));
        assert!(json_text.contains("Batch #1 WB"));

        // 3. HTML report escaping + base64 embedding
        let (html, embedded_cnt) = build_lab_report_html(
            &ds.notes,
            &ds.logs,
            &ds.sops,
            &ds.all_sops_by_id,
            &db_path,
            Some("Report <Test>"),
            Some("zh-CN"),
            filters.date_from.as_deref(),
            filters.date_to.as_deref(),
            filters.research_line.as_deref(),
            "2026-12-03 16:00",
        );
        assert_eq!(embedded_cnt, 1);
        assert!(html.contains("data:image/png;base64,"));
        assert!(html.contains("Report &lt;Test&gt;"));
        assert!(!html.contains("<script>alert(1)</script>"));
        assert!(html.contains("<span class=\"mention-chip\">@Batch #1 WB</span>"));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn test_format_time_hm_malformed_utf8_safe() {
        assert_eq!(format_time_hm("2026-12-04T09:45:12Z"), "09:45");
        assert_eq!(format_time_hm("2026-12-04 09:45:12"), "09:45");
        assert_eq!(format_time_hm("2026-12-04"), "");
        // Malformed 'T' followed by multi-byte UTF-8 characters must never panic
        assert_eq!(format_time_hm("2026-12-04T中文测试时间"), "中文测试时");
        assert_eq!(format_time_hm("2026-12-04T中"), "");
        assert_eq!(format_time_hm("2026-12-04T中文12"), "");
        assert_eq!(format_time_hm("2026-12-04T中1:23:45"), "中1:23");
    }
}
