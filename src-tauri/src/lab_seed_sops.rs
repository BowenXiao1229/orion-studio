use std::collections::HashSet;

use anyhow::{Context, Result};
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};

use crate::core_models::{LabSopInput, LabSopStep};
use crate::db;

/// Embedded built-in SOP library shipped inside the binary & GitHub repo.
/// Never depends on any external local directory path.
const BUILTIN_SOPS_JSON: &str = include_str!("../data/builtin_sops.json");

/// `app_settings` key recording that the v1.1 curated SOP library has been
/// seeded at least once (so subsequent startups respect intentional user deletions).
pub const SEED_MARKER_KEY: &str = "lab_builtin_sops_seeded_v1_1";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BuiltinSopSeed {
    pub id: String,
    pub category: String,
    pub group_name: String,
    pub title: String,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub version: String,
    #[serde(default)]
    pub summary: String,
    #[serde(default)]
    pub objective: String,
    #[serde(default)]
    pub principle: String,
    #[serde(default)]
    pub sample_types: String,
    #[serde(default)]
    pub reagents_or_env: String,
    #[serde(default)]
    pub steps: Vec<LabSopStep>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LabSopSeedReport {
    pub inserted: usize,
    pub skipped: usize,
    pub total: usize,
    pub inserted_titles: Vec<String>,
}

/// Parses and returns all built-in SOP templates bundled in `data/builtin_sops.json`.
pub fn load_builtin_sops() -> Result<Vec<BuiltinSopSeed>> {
    let items: Vec<BuiltinSopSeed> =
        serde_json::from_str(BUILTIN_SOPS_JSON).context("Failed to parse embedded builtin_sops.json")?;
    Ok(items)
}

fn normalize_title(s: &str) -> String {
    s.trim().to_lowercase()
}

/// Idempotently inserts any missing built-in SOP templates into `lab_sops`.
///
/// Deduplication checks BOTH deterministic `id` and case-insensitive trimmed `title`,
/// and NEVER overwrites existing (potentially user-edited) SOP records.
pub fn import_missing_builtin_sops(conn: &Connection) -> Result<LabSopSeedReport> {
    let now = db::now_iso();
    import_missing_builtin_sops_with_timestamp(conn, &now, true)
}

fn import_missing_builtin_sops_with_timestamp(
    conn: &Connection,
    timestamp: &str,
    clear_tombstones: bool,
) -> Result<LabSopSeedReport> {
    let templates = load_builtin_sops()?;
    let total = templates.len();

    let mut existing_ids: HashSet<String> = HashSet::new();
    let mut existing_titles: HashSet<String> = HashSet::new();
    {
        let mut stmt = conn.prepare("SELECT id, title FROM lab_sops")?;
        let rows = stmt.query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?;
        for r in rows {
            let (id, title) = r?;
            existing_ids.insert(id);
            existing_titles.insert(normalize_title(&title));
        }
    }

    let mut insert_stmt = conn.prepare(
        "INSERT INTO lab_sops (
            id, category, group_name, title, tags_json, summary, objective,
            principle, sample_types, reagents_or_env, steps_json, version, created_at, updated_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?13)",
    )?;

    let mut inserted = 0usize;
    let mut skipped = 0usize;
    let mut inserted_titles = Vec::new();

    for sop in templates {
        let norm_title = normalize_title(&sop.title);
        if existing_ids.contains(&sop.id) || existing_titles.contains(&norm_title) {
            skipped += 1;
            continue;
        }

        let category = if sop.category.trim() == "dry" {
            "dry"
        } else {
            "wet"
        };
        let version = if sop.version.trim().is_empty() {
            "v1.1"
        } else {
            sop.version.trim()
        };
        let tags_json = serde_json::to_string(&sop.tags)?;
        let steps_json = serde_json::to_string(&sop.steps)?;

        insert_stmt.execute(params![
            sop.id,
            category,
            sop.group_name.trim(),
            sop.title.trim(),
            tags_json,
            sop.summary,
            sop.objective,
            sop.principle,
            sop.sample_types,
            sop.reagents_or_env,
            steps_json,
            version,
            timestamp,
        ])?;

        if clear_tombstones {
            db::clear_sync_tombstone(conn, "lab_sops", &sop.id);
        }

        existing_ids.insert(sop.id);
        existing_titles.insert(norm_title);
        inserted_titles.push(sop.title);
        inserted += 1;
    }

    Ok(LabSopSeedReport {
        inserted,
        skipped,
        total,
        inserted_titles,
    })
}

/// Runs once per database (for both fresh v1.1 installs and v1.0 → v1.1 upgrades).
///
/// Tracks completion in `app_settings[lab_builtin_sops_seeded_v1_1]` so:
/// 1. Existing v1.0 users immediately gain all new curated SOPs without losing or overwriting edits.
/// 2. Fresh v1.1 installs receive the full curated library.
/// 3. If a user later deletes a built-in SOP, it will not silently resurrect on restart
///    (and can be manually re-imported anytime via `lab_sop_sync_builtin`).
/// 4. Uses `db::FACTORY_SEED_TIMESTAMP` for initial factory seeding so a freshly installed device
///    never overwrites edits or resurrects deleted built-in SOPs during cross-device Smart Merge.
pub fn seed_builtin_lab_sops_once(conn: &Connection) -> Result<LabSopSeedReport> {
    let already_seeded = db::get_setting(conn, SEED_MARKER_KEY)?
        .map(|v| v.trim().eq_ignore_ascii_case("true") || v.trim() == "1")
        .unwrap_or(false);

    if already_seeded {
        let total = load_builtin_sops()?.len();
        return Ok(LabSopSeedReport {
            inserted: 0,
            skipped: total,
            total,
            inserted_titles: Vec::new(),
        });
    }

    let report =
        import_missing_builtin_sops_with_timestamp(conn, db::FACTORY_SEED_TIMESTAMP, false)?;
    conn.execute(
        "INSERT INTO app_settings (key, value, updated_at)
         VALUES (?1, 'true', ?2)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
        params![SEED_MARKER_KEY, db::FACTORY_SEED_TIMESTAMP],
    )?;
    Ok(report)
}

/// Strips inline HTML tags (`<font ...>`, `<span>`, `<sub>`, etc.) and Obsidian highlight syntax.
fn clean_markdown_inline(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut in_tag = false;
    for ch in input.chars() {
        match ch {
            '<' => in_tag = true,
            '>' if in_tag => in_tag = false,
            _ if !in_tag => out.push(ch),
            _ => {}
        }
    }
    let cleaned = out
        .replace('\u{feff}', "")
        .replace("==", "")
        .replace("~~", "");
    cleaned.trim().to_string()
}

/// Removes Obsidian local image embeds (`![[...]]`) and Markdown image syntax (`![...](...)`).
fn strip_image_embeds(line: &str) -> String {
    let mut s = line.to_string();
    while let Some(start) = s.find("![[") {
        if let Some(end_rel) = s[start + 3..].find("]]") {
            let end = start + 3 + end_rel + 2;
            s.replace_range(start..end, "");
        } else {
            break;
        }
    }
    while let Some(start) = s.find("![") {
        if let Some(mid_rel) = s[start + 2..].find("](") {
            let mid = start + 2 + mid_rel;
            if let Some(end_rel) = s[mid + 2..].find(')') {
                let end = mid + 2 + end_rel + 1;
                s.replace_range(start..end, "");
                continue;
            }
        }
        break;
    }
    s
}

/// Parses a local Markdown SOP file (either Orion Studio exported Markdown or
/// free-form Obsidian/lab-note Markdown) into a structured `LabSopInput`.
pub fn parse_markdown_to_sop_input(
    filename_stem: &str,
    markdown: &str,
    default_category: Option<&str>,
) -> LabSopInput {
    let normalized = markdown.replace("\r\n", "\n").replace('\u{feff}', "");
    let lines: Vec<&str> = normalized.lines().collect();

    let mut idx = 0usize;
    let mut tags: Vec<String> = Vec::new();
    let mut category = default_category
        .filter(|c| *c == "dry" || *c == "wet")
        .unwrap_or("wet")
        .to_string();
    let mut group_name = String::new();
    let mut version = String::from("v1.0");
    let mut title = filename_stem.trim().to_string();

    // 1. Optional YAML frontmatter
    if lines.first().map(|l| l.trim()) == Some("---") {
        idx = 1;
        let mut in_tags_list = false;
        while idx < lines.len() {
            let trimmed = lines[idx].trim();
            idx += 1;
            if trimmed == "---" {
                break;
            }
            if trimmed.starts_with("tags:") || trimmed.starts_with("标签:") {
                in_tags_list = true;
                let rest = trimmed.split_once(':').map(|(_, r)| r.trim()).unwrap_or("");
                if !rest.is_empty() {
                    for t in rest.trim_matches(['[', ']']).split([',', '，']) {
                        let clean = t.trim().trim_matches(['"', '\'']);
                        if !clean.is_empty() && !tags.iter().any(|x| x == clean) {
                            tags.push(clean.to_string());
                        }
                    }
                    in_tags_list = false;
                }
            } else if in_tags_list && trimmed.starts_with('-') {
                let t = trimmed.trim_start_matches('-').trim().trim_matches(['"', '\'']);
                if !t.is_empty() && !tags.iter().any(|x| x == t) {
                    tags.push(t.to_string());
                }
            } else {
                in_tags_list = false;
            }
        }
    }

    let mut summary_lines: Vec<String> = Vec::new();
    let mut objective_lines: Vec<String> = Vec::new();
    let mut principle_lines: Vec<String> = Vec::new();
    let mut sample_lines: Vec<String> = Vec::new();
    let mut reagent_lines: Vec<String> = Vec::new();
    let mut steps: Vec<LabSopStep> = Vec::new();

    #[derive(PartialEq)]
    enum Section {
        Header,
        Summary,
        Objective,
        Principle,
        Samples,
        Reagents,
        Steps,
        GenericStep,
    }

    let mut section = Section::Header;
    let mut current_step: Option<LabSopStep> = None;

    let flush_step = |cur: &mut Option<LabSopStep>, out: &mut Vec<LabSopStep>| {
        if let Some(mut s) = cur.take() {
            s.operation = s.operation.trim().to_string();
            s.notes = s.notes.trim().to_string();
            s.purpose = s.purpose.trim().to_string();
            s.params = s.params.trim().to_string();
            if !s.title.trim().is_empty() || !s.operation.is_empty() || !s.notes.is_empty() {
                s.step = (out.len() as i64) + 1;
                out.push(s);
            }
        }
    };

    for raw_line in &lines[idx..] {
        let stripped_img = strip_image_embeds(raw_line);
        let trimmed = stripped_img.trim();
        if trimmed.is_empty() || trimmed == "---" {
            continue;
        }

        // H1 title
        if let Some(rest) = trimmed.strip_prefix("# ") {
            let clean_h1 = clean_markdown_inline(rest);
            if !clean_h1.is_empty() {
                title = clean_h1;
            }
            continue;
        }

        // Orion Studio metadata bullets right below H1
        if section == Section::Header && trimmed.starts_with("- **") {
            let clean = clean_markdown_inline(trimmed.trim_start_matches('-'));
            if let Some(val) = clean.strip_prefix("**分类**：").or_else(|| clean.strip_prefix("**分类**:")) {
                if val.contains("干实验") || val.to_lowercase().contains("dry") {
                    category = "dry".to_string();
                } else {
                    category = "wet".to_string();
                }
                if let Some((_, g)) = val.split_once('/') {
                    group_name = g.trim().to_string();
                }
                continue;
            }
            if let Some(val) = clean.strip_prefix("**版本**：").or_else(|| clean.strip_prefix("**版本**:")) {
                let v = val.split('·').next().unwrap_or(val).trim();
                if !v.is_empty() {
                    version = v.to_string();
                }
                continue;
            }
            if let Some(val) = clean.strip_prefix("**标签**：").or_else(|| clean.strip_prefix("**标签**:")) {
                for t in val.split([',', '，']) {
                    let clean_t = t.trim();
                    if !clean_t.is_empty() && !tags.iter().any(|x| x == clean_t) {
                        tags.push(clean_t.to_string());
                    }
                }
                continue;
            }
        }

        // H2 section headers
        if let Some(rest) = trimmed.strip_prefix("## ") {
            flush_step(&mut current_step, &mut steps);
            let h2 = clean_markdown_inline(rest);
            let h2_lower = h2.to_lowercase();
            if h2.contains("实验简介") || h2.contains("简介") || h2_lower == "summary" {
                section = Section::Summary;
            } else if h2.contains("实验目的") || h2_lower == "objective" {
                section = Section::Objective;
            } else if h2.contains("实验原理") || h2_lower == "principle" {
                section = Section::Principle;
            } else if h2.contains("适用样本") || h2.contains("适用数据") || h2.contains("样品准备") {
                section = Section::Samples;
            } else if h2.contains("试剂") || h2.contains("耗材") || h2.contains("工作液") || h2.contains("计算环境") || h2_lower.contains("reagent") {
                section = Section::Reagents;
            } else if h2.contains("标准实验流程") || h2.contains("操作步骤") || h2.contains("提取过程") || h2_lower.contains("procedure") {
                section = Section::Steps;
            } else {
                // Treat any domain-specific H2 (e.g., 配胶 / 上样 / 电泳 / 转膜 / 第一天) as a step card!
                section = Section::GenericStep;
                current_step = Some(LabSopStep {
                    step: (steps.len() as i64) + 1,
                    title: h2,
                    ..Default::default()
                });
            }
            continue;
        }

        // H3 inside Steps -> new structured step
        if let Some(rest) = trimmed.strip_prefix("### ") {
            let h3 = clean_markdown_inline(rest);
            if section == Section::Steps || section == Section::GenericStep || section == Section::Header {
                flush_step(&mut current_step, &mut steps);
                let step_title = if let Some((_, after_dot)) = h3.split_once('·') {
                    after_dot.trim().to_string()
                } else {
                    h3
                };
                current_step = Some(LabSopStep {
                    step: (steps.len() as i64) + 1,
                    title: step_title,
                    ..Default::default()
                });
                section = Section::Steps;
                continue;
            }
        }

        let clean_line = clean_markdown_inline(trimmed);
        if clean_line.is_empty() {
            continue;
        }

        match section {
            Section::Summary => summary_lines.push(clean_line),
            Section::Objective => objective_lines.push(clean_line),
            Section::Principle => principle_lines.push(clean_line),
            Section::Samples => sample_lines.push(clean_line.trim_start_matches('-').trim().to_string()),
            Section::Reagents => reagent_lines.push(clean_line.trim_start_matches('-').trim().to_string()),
            Section::Steps | Section::GenericStep => {
                if let Some(ref mut st) = current_step {
                    let bullet = clean_line.trim_start_matches('-').trim();
                    if let Some(v) = bullet.strip_prefix("**目的**：").or_else(|| bullet.strip_prefix("**目的**:")) {
                        st.purpose = v.trim().to_string();
                    } else if let Some(v) = bullet.strip_prefix("**操作**：").or_else(|| bullet.strip_prefix("**操作**:")) {
                        if !st.operation.is_empty() {
                            st.operation.push('\n');
                        }
                        st.operation.push_str(v.trim());
                    } else if let Some(v) = bullet.strip_prefix("**参数**：").or_else(|| bullet.strip_prefix("**参数**:")) {
                        st.params = v.trim().to_string();
                    } else if let Some(v) = bullet.strip_prefix("**注意事项**：").or_else(|| bullet.strip_prefix("**注意事项**:")) {
                        if !st.notes.is_empty() {
                            st.notes.push('\n');
                        }
                        st.notes.push_str(v.trim());
                    } else if clean_line.starts_with('>') {
                        let note_text = clean_line.trim_start_matches('>').trim();
                        if !note_text.starts_with("[!") && !note_text.is_empty() {
                            if !st.notes.is_empty() {
                                st.notes.push('\n');
                            }
                            st.notes.push_str(note_text);
                        }
                    } else {
                        if !st.operation.is_empty() {
                            st.operation.push('\n');
                        }
                        st.operation.push_str(&clean_line);
                    }
                } else {
                    // Numbered top-level line inside Steps without H3 -> start/append step
                    current_step = Some(LabSopStep {
                        step: (steps.len() as i64) + 1,
                        title: format!("步骤 {}", steps.len() + 1),
                        operation: clean_line,
                        ..Default::default()
                    });
                }
            }
            Section::Header => {
                // Free-form bullet/numbered notes with no H2 headers at all
                if clean_line.starts_with('>') {
                    let note_text = clean_line.trim_start_matches('>').trim();
                    if !note_text.starts_with("[!") && !note_text.is_empty() {
                        summary_lines.push(note_text.to_string());
                    }
                } else {
                    if current_step.is_none() {
                        current_step = Some(LabSopStep {
                            step: 1,
                            title: "标准操作步骤".to_string(),
                            ..Default::default()
                        });
                    }
                    if let Some(ref mut st) = current_step {
                        if !st.operation.is_empty() {
                            st.operation.push('\n');
                        }
                        st.operation.push_str(&clean_line);
                    }
                }
            }
        }
    }

    flush_step(&mut current_step, &mut steps);

    if tags.is_empty() {
        tags.push("本地导入".to_string());
    } else if !tags.iter().any(|t| t == "本地导入") {
        tags.push("本地导入".to_string());
    }

    if group_name.is_empty() {
        group_name = if category == "dry" {
            "生物信息学".to_string()
        } else {
            "导入协议".to_string()
        };
    }

    if summary_lines.is_empty() {
        summary_lines.push(format!("从本地 Markdown 文件（{filename_stem}.md）导入的实验 SOP。"));
    }

    LabSopInput {
        id: None,
        category,
        group_name,
        title: if title.is_empty() {
            "未命名导入 SOP".to_string()
        } else {
            title
        },
        tags: Some(tags),
        summary: Some(summary_lines.join("\n")),
        objective: Some(objective_lines.join("\n")),
        principle: Some(principle_lines.join("\n")),
        sample_types: Some(sample_lines.join("、")),
        reagents_or_env: Some(reagent_lines.join("\n")),
        steps,
        version: Some(version),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_builtin_sops_json_integrity_and_open_source_sanitation() {
        let sops = load_builtin_sops().expect("builtin_sops.json must parse");
        assert_eq!(
            sops.len(),
            12,
            "Expected 12 domain-neutral built-in SOPs (8 wet + 4 dry)"
        );

        let wet = sops.iter().filter(|s| s.category == "wet").count();
        let dry = sops.iter().filter(|s| s.category == "dry").count();
        assert_eq!(wet, 8);
        assert_eq!(dry, 4);

        let mut ids = HashSet::new();
        let mut titles = HashSet::new();
        for sop in &sops {
            assert!(ids.insert(sop.id.clone()), "Duplicate builtin ID: {}", sop.id);
            assert!(
                titles.insert(normalize_title(&sop.title)),
                "Duplicate builtin title: {}",
                sop.title
            );
            assert!(!sop.group_name.trim().is_empty(), "Empty group for {}", sop.id);
            assert!(!sop.steps.is_empty(), "No steps in {}", sop.id);
            assert!(!sop.reagents_or_env.trim().is_empty(), "No reagents/env in {}", sop.id);
        }

        // Generic open-source portability & personal-note sanitation guards
        let forbidden = [
            "C:\\Users\\",
            "D:\\",
            "![[",
            "mubu.com",
            "本课题组",
            "原笔记",
            "待补充",
            "待校准",
            "@gmail.com",
            "@qq.com",
            "@163.com",
        ];
        for needle in forbidden {
            assert!(
                !BUILTIN_SOPS_JSON.contains(needle),
                "Sensitive or non-portable string leaked into builtin_sops.json: {needle}"
            );
        }
    }

    #[test]
    fn test_seed_builtin_idempotency_and_user_edit_preservation() {
        let conn = Connection::open_in_memory().expect("in-memory sqlite");
        db::init_db(&conn).expect("init schema");

        // Clear marker & existing rows to test fresh seeding directly
        conn.execute("DELETE FROM lab_sops", []).unwrap();
        conn.execute("DELETE FROM app_settings WHERE key = ?1", params![SEED_MARKER_KEY])
            .unwrap();

        let first = seed_builtin_lab_sops_once(&conn).expect("first seed");
        assert_eq!(first.inserted, 12);
        assert_eq!(first.skipped, 0);

        // User edits a seeded SOP
        conn.execute(
            "UPDATE lab_sops SET summary = 'USER_CUSTOM_SUMMARY' WHERE id = 'builtin-wet-he-stain'",
            [],
        )
        .unwrap();

        // User deletes one seeded SOP
        conn.execute(
            "DELETE FROM lab_sops WHERE id = 'builtin-wet-pcr-electrophoresis'",
            [],
        )
        .unwrap();

        // Next startup seed_builtin_lab_sops_once MUST NOT resurrect deleted SOP or overwrite edits
        let second = seed_builtin_lab_sops_once(&conn).expect("second seed");
        assert_eq!(second.inserted, 0);

        let summary: String = conn
            .query_row(
                "SELECT summary FROM lab_sops WHERE id = 'builtin-wet-he-stain'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(summary, "USER_CUSTOM_SUMMARY");

        let deleted_exists: bool = conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM lab_sops WHERE id = 'builtin-wet-pcr-electrophoresis')",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert!(!deleted_exists);

        // Manual sync (`import_missing_builtin_sops`) restores ONLY the deleted SOP, keeping edits intact
        let manual = import_missing_builtin_sops(&conn).expect("manual sync");
        assert_eq!(manual.inserted, 1);
        assert_eq!(manual.skipped, 11);

        let summary_after: String = conn
            .query_row(
                "SELECT summary FROM lab_sops WHERE id = 'builtin-wet-he-stain'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(summary_after, "USER_CUSTOM_SUMMARY");
    }

    #[test]
    fn test_parse_markdown_roundtrip_and_obsidian_notes() {
        let orion_md = r#"# 自定义染色 SOP

- **分类**：湿实验 Wet Lab / 组织染色
- **版本**：v2.0 · **更新时间**：2026-11-27
- **标签**：染色, 石蜡切片

## 实验简介
测试简介

## 实验目的
测试目的

## 试剂与耗材
二甲苯
无水乙醇

## 标准实验流程

### Step 1 · 脱蜡
- **目的**：去除石蜡
- **操作**：二甲苯浸泡 3 次
- **参数**：3 × 5 min
- **注意事项**：通风橱操作
"#;
        let parsed = parse_markdown_to_sop_input("custom", orion_md, Some("wet"));
        assert_eq!(parsed.title, "自定义染色 SOP");
        assert_eq!(parsed.category, "wet");
        assert_eq!(parsed.group_name, "组织染色");
        assert_eq!(parsed.version.as_deref(), Some("v2.0"));
        assert_eq!(parsed.steps.len(), 1);
        assert_eq!(parsed.steps[0].title, "脱蜡");
        assert_eq!(parsed.steps[0].params, "3 × 5 min");
        assert_eq!(parsed.steps[0].notes, "通风橱操作");

        let obsidian_md = r##"---
tags:
  - 基础实验
---
## <font color="#31859b">配胶</font>
1. 清洗玻璃板 ![[Attachment/test.jpeg]]
2. ==慢速灌胶==
> [!注意]
> 避免气泡
"##;
        let parsed_obs = parse_markdown_to_sop_input("WB笔记", obsidian_md, Some("wet"));
        assert_eq!(parsed_obs.title, "WB笔记");
        assert_eq!(parsed_obs.steps.len(), 1);
        assert_eq!(parsed_obs.steps[0].title, "配胶");
        assert!(parsed_obs.steps[0].operation.contains("清洗玻璃板"));
        assert!(!parsed_obs.steps[0].operation.contains("Attachment"));
        assert!(parsed_obs.steps[0].notes.contains("避免气泡"));
    }
}
