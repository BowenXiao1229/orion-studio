use std::fs;
use std::path::{Path, PathBuf};

use anyhow::{anyhow, Context, Result};
use serde_json::{json, Map, Value};
use uuid::Uuid;

use crate::omicwork_models::{
    HarnessConfigStatus, HarnessItemStatus, InstallHarnessResult, McpConfigExport,
};

// ============================================================
// Bundled Standalone `/omicwork` Skill & Logo SVG
// ============================================================

pub const OMICWORK_LOGO_SVG: &str = r##"<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128" viewBox="0 0 64 64" fill="none">
  <defs>
    <linearGradient id="ow-cyan-teal" x1="10" y1="14" x2="54" y2="50" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#06B6D4"/>
      <stop offset="100%" stop-color="#10B981"/>
    </linearGradient>
    <linearGradient id="ow-indigo-violet" x1="12" y1="50" x2="52" y2="14" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#6366F1"/>
      <stop offset="100%" stop-color="#8B5CF6"/>
    </linearGradient>
  </defs>
  <path d="M15.5 46.5 C8.5 38 9 23.5 18 15.5 C25 9.2 35.2 8.2 43.2 12.2" stroke="url(#ow-cyan-teal)" stroke-width="4.4" stroke-linecap="round"/>
  <path d="M52.5 26.5 C54.8 35.5 51.4 45.2 44 50.6 C36.2 56.3 25.2 55.8 18.2 49.4" stroke="url(#ow-indigo-violet)" stroke-width="4.4" stroke-linecap="round"/>
  <path d="M21 21.5 C26.5 21.5 28 32 32 32 C36 32 37.5 42.5 43 42.5" stroke="url(#ow-cyan-teal)" stroke-width="3.6" stroke-linecap="round"/>
  <path d="M21 42.5 C26.5 42.5 28 32 32 32 C36 32 37.5 21.5 43 21.5" stroke="url(#ow-indigo-violet)" stroke-width="3.6" stroke-linecap="round"/>
  <path d="M23.5 26.5 H28.5" stroke="#38BDF8" stroke-width="2.4" stroke-linecap="round"/>
  <path d="M23.5 37.5 H28.5" stroke="#818CF8" stroke-width="2.4" stroke-linecap="round"/>
  <path d="M35.5 26.5 H40.5" stroke="#818CF8" stroke-width="2.4" stroke-linecap="round"/>
  <path d="M35.5 37.5 H40.5" stroke="#34D399" stroke-width="2.4" stroke-linecap="round"/>
  <circle cx="16.5" cy="47.5" r="4.8" fill="#6366F1"/>
  <circle cx="16.5" cy="47.5" r="2" fill="#FFFFFF"/>
  <circle cx="48" cy="17.5" r="8.8" fill="#10B981"/>
  <path d="M44.2 17.7 L46.9 20.4 L52.2 15" stroke="#FFFFFF" stroke-width="2.7" stroke-linecap="round" stroke-linejoin="round"/>
</svg>
"##;

pub const OMICWORK_SKILL_MD: &str = r##"---
name: omicwork
description: >-
  Track bioinformatics analysis sessions in Orion Studio OmicWork via MCP
  with zero project pollution and zero file copying. Use when invoking
  /omicwork, confirming high-impact decisions, registering assets,
  publishing milestones, or syncing Orion Studio feedback.
metadata:
  icon: biotech
  logo: logo.svg
---

# OmicWork 协作规范

通过 `orion_omicwork` MCP 工具将分析目标、决策、资产、阶段结论与笔记同步到本机 Orion Studio。

## 核心规则

1. **参数与隔离**：每次调用传入 `conversationId` 与顶层工作区绝对路径 `workspace`（子目录任务额外传 `taskDir`，仅限扫描范围，不拆分项目）；生信文件一律原位路径引用（支持工作区外真实存在的只读绝对路径），不向项目目录写入状态文件、不复制大文件。
2. **高影响决策**：遇路线、阈值或统计口径取舍，先调 `omicwork_propose_decision` 落盘，再用 `ask_question` 每次只问 1 题（推荐项置顶标 `(Recommended)`），收到答复后调 `omicwork_submit_decision` 落盘。
3. **阶段结论**：每完成关键阶段调 `omicwork_publish_milestone` 输出四段式结论（`questionAnswered` 回答的问题 / `decisionsFollowed` 遵循的决策 / `findingsAndEvidence` 发现与证据 / `nextAttention` 下一步关注点），绑定 `dependsOn` 与 `evidences`，禁止倾倒命令日志或堆栈。
4. **同步界面反馈**：收到 `/omicwork`、新回合或修改指令时先调 `omicwork_status` 读取 `pendingFeedback` 与 `staleResultIds`；仅按 DAG 拓扑顺序重做受影响的 `stale` 项（保留其余 `valid` 项不动），完成后刷新对应 `decisionId` / `milestoneId` 或传入 `acknowledgeFeedbackIds`。

## MCP 工具速查

| 工具名 | 关键参数 | 用途 |
| :--- | :--- | :--- |
| `omicwork_status` | `conversationId`, `workspace?`, `taskDir?`, `goalTitle?`, `goalSummary?`, `language?`, `harness?`, `initializeIfMissing?`, `acknowledgeFeedbackIds?` | 初始化/读取会话，获取 `pendingFeedback` 与 `staleResultIds` |
| `omicwork_propose_decision` | `conversationId`, `workspace?`, `taskDir?`, `decisionId?`, `title`, `background`, `options`（2~4 项）, `recommendedOption?`, `recommendationRationale?` | 落盘高影响决策分岔，随后用 `ask_question` 逐题确认 |
| `omicwork_submit_decision` | `conversationId`, `workspace?`, `decisionId`, `selectedOption`, `humanNote?` | 落盘最终决策；选项变更时自动沿 DAG 标脏下游 |
| `omicwork_register_asset` | `conversationId`, `workspace?`, `taskDir?`, `path?`, `category?`, `role?`, `description?`, `dependsOn?`, `assets?` | 原位路径引用登记数据/脚本/图表（支持外部只读绝对路径） |
| `omicwork_publish_milestone` | `conversationId`, `workspace?`, `taskDir?`, `milestoneId?`, `title`, `summary`, `dependsOn?`, `questionAnswered`, `decisionsFollowed?`, `findingsAndEvidence`, `nextAttention`, `evidences?` | 发布或刷新四段式白话结论，恢复 `valid` |
| `omicwork_add_note` | `conversationId`, `workspace?`, `title?`, `content`, `tags?`, `author?` | 记录简明生物学观察、质控风险或待核验假设 |
| `omicwork_list_projects` | `includeSessions?`, `limitPerProject?` | 列出本机已归档的 OmicWork 项目与近期会话 |
"##;

// ============================================================
// Atomic File Write Helper
// ============================================================

fn atomic_write_utf8(target: &Path, content: &str) -> Result<()> {
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent)
            .with_context(|| format!("Failed to create parent directory: {}", parent.display()))?;
    }
    let tmp_name = format!(
        ".{}.{}.tmp",
        target
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("config"),
        Uuid::new_v4().simple()
    );
    let tmp_path = target
        .parent()
        .unwrap_or_else(|| Path::new("."))
        .join(tmp_name);

    fs::write(&tmp_path, content.as_bytes())
        .with_context(|| format!("Failed to write temp file: {}", tmp_path.display()))?;

    if let Err(_) = fs::rename(&tmp_path, target) {
        // Windows rename fails if target already exists; copy then clean up temp
        fs::copy(&tmp_path, target)
            .with_context(|| format!("Failed to replace target file: {}", target.display()))?;
        let _ = fs::remove_file(&tmp_path);
    }
    Ok(())
}

// ============================================================
// `orion-mcp` Binary Discovery
// ============================================================

pub fn resolve_orion_mcp_binary_path() -> String {
    let bin_name = if cfg!(windows) {
        "orion-mcp.exe"
    } else {
        "orion-mcp"
    };

    let mut fallback_sibling: Option<PathBuf> = None;

    if let Ok(exe) = std::env::current_exe() {
        if let Some(exe_dir) = exe.parent() {
            let sibling = exe_dir.join(bin_name);
            if sibling.is_file() {
                return sibling.to_string_lossy().into_owned();
            }
            fallback_sibling = Some(sibling);

            // Dev fallback: check sibling target/release and target/debug directories
            for ancestor in exe_dir.ancestors().take(4) {
                if ancestor.file_name().and_then(|n| n.to_str()) == Some("target") {
                    for profile in ["release", "debug"] {
                        let cand = ancestor.join(profile).join(bin_name);
                        if cand.is_file() {
                            return cand.to_string_lossy().into_owned();
                        }
                    }
                    break;
                }
            }
        }
    }

    if let Ok(cwd) = std::env::current_dir() {
        for rel in [
            format!("src-tauri/target/release/{bin_name}"),
            format!("src-tauri/target/debug/{bin_name}"),
            format!("target/release/{bin_name}"),
            format!("target/debug/{bin_name}"),
        ] {
            let cand = cwd.join(rel);
            if cand.is_file() {
                return cand.to_string_lossy().into_owned();
            }
        }
    }

    fallback_sibling
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_else(|| bin_name.to_string())
}

// ============================================================
// Harness Config Status & Safe Atomic Upsert (JSON + TOML)
// ============================================================

fn toml_quote_string(value: &str) -> String {
    if !value.contains('\'') && !value.contains('\n') && !value.contains('\r') {
        format!("'{value}'")
    } else {
        let escaped = value
            .replace('\\', "\\\\")
            .replace('"', "\\\"")
            .replace('\n', "\\n")
            .replace('\r', "\\r");
        format!("\"{escaped}\"")
    }
}

fn format_codex_toml_block(server_name: &str, transport: &str, stdio_bin: &str, http_url: &str) -> String {
    if transport.eq_ignore_ascii_case("http") {
        format!(
            "[mcp_servers.{server_name}]\nurl = \"{}\"",
            http_url.replace('"', "\\\"")
        )
    } else {
        format!(
            "[mcp_servers.{server_name}]\ncommand = {}\nargs = []",
            toml_quote_string(stdio_bin)
        )
    }
}

fn is_toml_table_header(line: &str) -> Option<String> {
    let trimmed = line.trim();
    if !trimmed.starts_with('[') {
        return None;
    }
    // Strip trailing comment outside quotes
    let mut in_single = false;
    let mut in_double = false;
    let mut escaped = false;
    let mut end_bracket_idx: Option<usize> = None;

    for (idx, ch) in trimmed.char_indices() {
        if escaped {
            escaped = false;
            continue;
        }
        if in_double && ch == '\\' {
            escaped = true;
            continue;
        }
        if ch == '\'' && !in_double {
            in_single = !in_single;
            continue;
        }
        if ch == '"' && !in_single {
            in_double = !in_double;
            continue;
        }
        if !in_single && !in_double {
            if ch == '#' {
                break;
            }
            if ch == ']' {
                end_bracket_idx = Some(idx);
            }
        }
    }

    let end_idx = end_bracket_idx?;
    let header = trimmed[..=end_idx].trim();
    if header.starts_with("[[") && header.ends_with("]]") && header.len() > 4 {
        Some(header[2..header.len() - 2].trim().to_string())
    } else if header.starts_with('[') && header.ends_with(']') && header.len() > 2 {
        Some(header[1..header.len() - 1].trim().to_string())
    } else {
        None
    }
}

fn matches_codex_mcp_server_header(header_inner: &str, server_name: &str) -> bool {
    let clean = header_inner.trim();
    let candidates = [
        format!("mcp_servers.{server_name}"),
        format!("mcp_servers.\"{server_name}\""),
        format!("mcp_servers.'{server_name}'"),
    ];
    for cand in &candidates {
        if clean == cand || clean.starts_with(&format!("{cand}.")) {
            return true;
        }
    }
    false
}

/// Safely upserts `[mcp_servers.<server_name>]` in a Codex `config.toml` file while preserving
/// every other section, key, comment, and formatting verbatim.
pub fn upsert_codex_toml_mcp_server(
    existing: &str,
    server_name: &str,
    new_block: &str,
) -> String {
    let line_ending = if existing.contains("\r\n") { "\r\n" } else { "\n" };
    let normalized = existing.replace("\r\n", "\n");
    let new_lines: Vec<String> = new_block.lines().map(str::to_string).collect();

    let mut out_lines: Vec<String> = Vec::new();
    let mut skipping = false;
    let mut inserted = false;

    for raw_line in normalized.lines() {
        if let Some(header_inner) = is_toml_table_header(raw_line) {
            if matches_codex_mcp_server_header(&header_inner, server_name) {
                if !inserted {
                    out_lines.extend(new_lines.clone());
                    inserted = true;
                }
                skipping = true;
                continue;
            } else {
                if skipping {
                    // Add a clean blank line before the next section if needed
                    if !out_lines.is_empty()
                        && !out_lines.last().map(|l| l.trim().is_empty()).unwrap_or(true)
                    {
                        out_lines.push(String::new());
                    }
                }
                skipping = false;
            }
        }

        if !skipping {
            out_lines.push(raw_line.to_string());
        }
    }

    if !inserted {
        while out_lines
            .last()
            .map(|l| l.trim().is_empty())
            .unwrap_or(false)
        {
            out_lines.pop();
        }
        if !out_lines.is_empty() {
            out_lines.push(String::new());
        }
        out_lines.extend(new_lines);
    }

    let mut result = out_lines.join(line_ending);
    if !result.ends_with(line_ending) {
        result.push_str(line_ending);
    }
    result
}

fn parse_toml_string_rhs(raw_rhs: &str) -> Option<String> {
    let trimmed = raw_rhs.trim();
    if trimmed.starts_with('\'') {
        let rest = &trimmed[1..];
        let end = rest.find('\'')?;
        return Some(rest[..end].to_string());
    }
    if trimmed.starts_with('"') {
        let mut out = String::new();
        let mut escaped = false;
        for ch in trimmed[1..].chars() {
            if escaped {
                match ch {
                    '\\' => out.push('\\'),
                    '"' => out.push('"'),
                    'n' => out.push('\n'),
                    'r' => out.push('\r'),
                    't' => out.push('\t'),
                    other => out.push(other),
                }
                escaped = false;
                continue;
            }
            if ch == '\\' {
                escaped = true;
                continue;
            }
            if ch == '"' {
                return Some(out);
            }
            out.push(ch);
        }
    }
    None
}

fn inspect_codex_toml_server(content: &str, server_name: &str) -> (bool, Option<String>, Option<String>) {
    let mut in_target = false;
    let mut found_section = false;
    let mut command: Option<String> = None;
    let mut url: Option<String> = None;

    for raw_line in content.lines() {
        if let Some(header_inner) = is_toml_table_header(raw_line) {
            let exact = header_inner == format!("mcp_servers.{server_name}")
                || header_inner == format!("mcp_servers.\"{server_name}\"")
                || header_inner == format!("mcp_servers.'{server_name}'");
            in_target = exact;
            if exact {
                found_section = true;
            }
            continue;
        }
        if !in_target {
            continue;
        }
        let trimmed = raw_line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        if let Some((k, v)) = trimmed.split_once('=') {
            let key = k.trim();
            if key == "command" {
                command = parse_toml_string_rhs(v);
            } else if key == "url" {
                url = parse_toml_string_rhs(v);
            }
        }
    }

    if !found_section {
        return (false, None, None);
    }
    if let Some(u) = url {
        (true, Some("http".to_string()), Some(u))
    } else if let Some(cmd) = command {
        (true, Some("stdio".to_string()), Some(cmd))
    } else {
        (true, None, None)
    }
}

fn inspect_json_mcp_server(content: &str, server_name: &str) -> (bool, Option<String>, Option<String>) {
    let Ok(val) = serde_json::from_str::<Value>(content) else {
        return (false, None, None);
    };
    let Some(entry) = val
        .get("mcpServers")
        .and_then(Value::as_object)
        .and_then(|m| m.get(server_name))
        .and_then(Value::as_object)
    else {
        return (false, None, None);
    };

    if let Some(url) = entry
        .get("url")
        .or_else(|| entry.get("serverUrl"))
        .and_then(Value::as_str)
    {
        return (true, Some("http".to_string()), Some(url.to_string()));
    }
    if let Some(cmd) = entry.get("command").and_then(Value::as_str) {
        return (true, Some("stdio".to_string()), Some(cmd.to_string()));
    }
    (true, None, None)
}

fn build_harness_snippets(
    harness: &str,
    stdio_bin: &str,
    http_url: &str,
) -> (String, String) {
    match harness {
        "codex" => (
            format_codex_toml_block("orion_omicwork", "stdio", stdio_bin, http_url),
            format_codex_toml_block("orion_omicwork", "http", stdio_bin, http_url),
        ),
        "claude" => {
            let stdio = serde_json::to_string_pretty(&json!({
                "mcpServers": {
                    "orion_omicwork": {
                        "type": "stdio",
                        "command": stdio_bin,
                        "args": []
                    }
                }
            }))
            .unwrap_or_default();
            let http = serde_json::to_string_pretty(&json!({
                "mcpServers": {
                    "orion_omicwork": {
                        "type": "http",
                        "url": http_url
                    }
                }
            }))
            .unwrap_or_default();
            (stdio, http)
        }
        _ => {
            let stdio = serde_json::to_string_pretty(&json!({
                "mcpServers": {
                    "orion_omicwork": {
                        "command": stdio_bin,
                        "args": []
                    }
                }
            }))
            .unwrap_or_default();
            let http = serde_json::to_string_pretty(&json!({
                "mcpServers": {
                    "orion_omicwork": {
                        "url": http_url
                    }
                }
            }))
            .unwrap_or_default();
            (stdio, http)
        }
    }
}

pub(crate) fn get_harness_config_status_in_home(
    home: &Path,
    stdio_bin: &str,
    http_port: u16,
    http_enabled: bool,
) -> HarnessConfigStatus {
    let http_url = format!("http://127.0.0.1:{http_port}/mcp");
    let stdio_binary_exists = Path::new(stdio_bin).is_file();

    let build_item = |harness: &str,
                      display_name: &str,
                      config_path: PathBuf,
                      skill_path: PathBuf,
                      is_toml: bool|
     -> HarnessItemStatus {
        let config_exists = config_path.is_file();
        let (configured, configured_transport, configured_target) = if config_exists {
            match fs::read_to_string(&config_path) {
                Ok(content) if is_toml => inspect_codex_toml_server(&content, "orion_omicwork"),
                Ok(content) => inspect_json_mcp_server(&content, "orion_omicwork"),
                Err(_) => (false, None, None),
            }
        } else {
            (false, None, None)
        };
        let (stdio_snippet, http_snippet) = build_harness_snippets(harness, stdio_bin, &http_url);
        HarnessItemStatus {
            harness: harness.to_string(),
            display_name: display_name.to_string(),
            config_path: config_path.to_string_lossy().into_owned(),
            config_exists,
            configured,
            configured_transport,
            configured_target,
            skill_path: skill_path.to_string_lossy().into_owned(),
            skill_installed: skill_path.is_file(),
            stdio_snippet,
            http_snippet,
        }
    };

    let agy_migrated_cfg = home
        .join(".gemini")
        .join("config")
        .join("mcp_config.json");
    let agy_legacy_cfg = home
        .join(".gemini")
        .join("antigravity")
        .join("mcp_config.json");
    let agy_skill_path = home
        .join(".gemini")
        .join("config")
        .join("skills")
        .join("omicwork")
        .join("SKILL.md");

    let agy_migrated_exists = agy_migrated_cfg.is_file();
    let agy_legacy_exists = agy_legacy_cfg.is_file();
    let agy_migrated_info = if agy_migrated_exists {
        fs::read_to_string(&agy_migrated_cfg)
            .map(|c| inspect_json_mcp_server(&c, "orion_omicwork"))
            .unwrap_or((false, None, None))
    } else {
        (false, None, None)
    };
    let agy_legacy_info = if agy_legacy_exists {
        fs::read_to_string(&agy_legacy_cfg)
            .map(|c| inspect_json_mcp_server(&c, "orion_omicwork"))
            .unwrap_or((false, None, None))
    } else {
        (false, None, None)
    };

    let (agy_primary_path, agy_configured, agy_transport, agy_target) = if agy_migrated_info.0 {
        (
            agy_migrated_cfg.clone(),
            true,
            agy_migrated_info.1,
            agy_migrated_info.2,
        )
    } else if agy_legacy_info.0 {
        (
            agy_legacy_cfg.clone(),
            true,
            agy_legacy_info.1,
            agy_legacy_info.2,
        )
    } else if agy_migrated_exists || home.join(".gemini").join("config").is_dir() {
        (agy_migrated_cfg.clone(), false, None, None)
    } else {
        (agy_legacy_cfg.clone(), false, None, None)
    };

    let (agy_stdio_snippet, agy_http_snippet) =
        build_harness_snippets("antigravity", stdio_bin, &http_url);
    let antigravity = HarnessItemStatus {
        harness: "antigravity".to_string(),
        display_name: "Antigravity".to_string(),
        config_path: agy_primary_path.to_string_lossy().into_owned(),
        config_exists: agy_migrated_exists || agy_legacy_exists,
        configured: agy_configured,
        configured_transport: agy_transport,
        configured_target: agy_target,
        skill_path: agy_skill_path.to_string_lossy().into_owned(),
        skill_installed: agy_skill_path.is_file(),
        stdio_snippet: agy_stdio_snippet,
        http_snippet: agy_http_snippet,
    };
    let codex = build_item(
        "codex",
        "Codex CLI",
        home.join(".codex").join("config.toml"),
        home.join(".codex")
            .join("skills")
            .join("omicwork")
            .join("SKILL.md"),
        true,
    );
    let claude = build_item(
        "claude",
        "Claude Code",
        home.join(".claude.json"),
        home.join(".claude")
            .join("skills")
            .join("omicwork")
            .join("SKILL.md"),
        false,
    );

    let exports = vec![
        McpConfigExport {
            harness: "antigravity".to_string(),
            transport: "stdio".to_string(),
            config_path: antigravity.config_path.clone(),
            snippet: antigravity.stdio_snippet.clone(),
        },
        McpConfigExport {
            harness: "antigravity".to_string(),
            transport: "http".to_string(),
            config_path: antigravity.config_path.clone(),
            snippet: antigravity.http_snippet.clone(),
        },
        McpConfigExport {
            harness: "codex".to_string(),
            transport: "stdio".to_string(),
            config_path: codex.config_path.clone(),
            snippet: codex.stdio_snippet.clone(),
        },
        McpConfigExport {
            harness: "codex".to_string(),
            transport: "http".to_string(),
            config_path: codex.config_path.clone(),
            snippet: codex.http_snippet.clone(),
        },
        McpConfigExport {
            harness: "claude".to_string(),
            transport: "stdio".to_string(),
            config_path: claude.config_path.clone(),
            snippet: claude.stdio_snippet.clone(),
        },
        McpConfigExport {
            harness: "claude".to_string(),
            transport: "http".to_string(),
            config_path: claude.config_path.clone(),
            snippet: claude.http_snippet.clone(),
        },
    ];

    HarnessConfigStatus {
        stdio_binary_path: stdio_bin.to_string(),
        stdio_binary_exists,
        http_url,
        http_port,
        http_enabled,
        antigravity,
        codex,
        claude,
        exports,
    }
}

pub fn get_harness_config_status(http_port: u16, http_enabled: bool) -> HarnessConfigStatus {
    let stdio_bin = resolve_orion_mcp_binary_path();
    let home = dirs::home_dir().unwrap_or_else(|| PathBuf::from("."));
    get_harness_config_status_in_home(&home, &stdio_bin, http_port, http_enabled)
}

fn upsert_json_mcp_config(
    config_path: &Path,
    server_name: &str,
    server_entry: Value,
) -> Result<()> {
    let mut root: Value = if config_path.is_file() {
        let raw = fs::read_to_string(config_path).with_context(|| {
            format!("Failed to read existing JSON config: {}", config_path.display())
        })?;
        if raw.trim().is_empty() {
            Value::Object(Map::new())
        } else {
            serde_json::from_str(&raw).with_context(|| {
                format!(
                    "Existing config {} is not valid JSON; refusing to overwrite.",
                    config_path.display()
                )
            })?
        }
    } else {
        Value::Object(Map::new())
    };

    let root_obj = root.as_object_mut().ok_or_else(|| {
        anyhow!(
            "Config root in {} must be a JSON object.",
            config_path.display()
        )
    })?;

    if !root_obj.contains_key("mcpServers") || !root_obj["mcpServers"].is_object() {
        root_obj.insert("mcpServers".to_string(), Value::Object(Map::new()));
    }

    root_obj
        .get_mut("mcpServers")
        .and_then(Value::as_object_mut)
        .unwrap()
        .insert(server_name.to_string(), server_entry);

    let serialized = format!("{}\n", serde_json::to_string_pretty(&root)?);
    atomic_write_utf8(config_path, &serialized)?;
    Ok(())
}

pub(crate) fn install_harness_config_in_home(
    home: &Path,
    stdio_bin: &str,
    harness: &str,
    transport: &str,
    http_port: u16,
    install_skill: bool,
) -> Result<InstallHarnessResult> {
    let harness_norm = harness.trim().to_ascii_lowercase();
    let transport_norm = match transport.trim().to_ascii_lowercase().as_str() {
        "http" | "streamable_http" | "streamable-http" => "http",
        "stdio" | "" => "stdio",
        other => {
            return Err(anyhow!(
                "Unsupported transport '{}' (expected 'stdio' or 'http').",
                other
            ))
        }
    };
    let http_url = format!("http://127.0.0.1:{http_port}/mcp");

    let (config_path, extra_config_path, skill_dir) = match harness_norm.as_str() {
        "antigravity" => {
            let legacy_cfg = home.join(".gemini").join("antigravity").join("mcp_config.json");
            let migrated_dir = home.join(".gemini").join("config");
            let migrated_cfg = migrated_dir.join("mcp_config.json");
            let use_migrated = migrated_dir.is_dir() || migrated_cfg.is_file();
            let skill_dir = migrated_dir.join("skills").join("omicwork");
            if use_migrated {
                (migrated_cfg, Some(legacy_cfg), skill_dir)
            } else {
                (legacy_cfg, None, skill_dir)
            }
        }
        "codex" => (
            home.join(".codex").join("config.toml"),
            None,
            home.join(".codex").join("skills").join("omicwork"),
        ),
        "claude" => (
            home.join(".claude.json"),
            None,
            home.join(".claude").join("skills").join("omicwork"),
        ),
        other => {
            return Err(anyhow!(
                "Unsupported harness '{}' (expected 'antigravity', 'codex', or 'claude').",
                other
            ))
        }
    };

    if harness_norm == "codex" {
        let existing = if config_path.is_file() {
            fs::read_to_string(&config_path).with_context(|| {
                format!("Failed to read existing Codex config: {}", config_path.display())
            })?
        } else {
            String::new()
        };
        let block = format_codex_toml_block("orion_omicwork", transport_norm, stdio_bin, &http_url);
        let merged = upsert_codex_toml_mcp_server(&existing, "orion_omicwork", &block);
        atomic_write_utf8(&config_path, &merged)?;
    } else {
        let server_entry = if harness_norm == "claude" {
            if transport_norm == "http" {
                json!({
                    "type": "http",
                    "url": http_url
                })
            } else {
                json!({
                    "type": "stdio",
                    "command": stdio_bin,
                    "args": []
                })
            }
        } else if transport_norm == "http" {
            json!({
                "url": http_url
            })
        } else {
            json!({
                "command": stdio_bin,
                "args": []
            })
        };

        upsert_json_mcp_config(&config_path, "orion_omicwork", server_entry.clone())?;
        if let Some(ref extra_path) = extra_config_path {
            upsert_json_mcp_config(extra_path, "orion_omicwork", server_entry)?;
        }
    }

    let skill_path_opt = if install_skill {
        let skill_md_path = skill_dir.join("SKILL.md");
        let logo_path = skill_dir.join("logo.svg");
        atomic_write_utf8(&skill_md_path, OMICWORK_SKILL_MD)?;
        atomic_write_utf8(&logo_path, OMICWORK_LOGO_SVG)?;
        Some(skill_md_path.to_string_lossy().into_owned())
    } else {
        None
    };

    let config_str = config_path.to_string_lossy().into_owned();
    let config_summary = if let Some(ref extra) = extra_config_path {
        format!("{} (and {})", config_str, extra.display())
    } else {
        config_str.clone()
    };
    let msg = if let Some(ref sp) = skill_path_opt {
        format!(
            "Configured {} ({} mode) at {} and installed /omicwork skill at {}.",
            harness_norm, transport_norm, config_summary, sp
        )
    } else {
        format!(
            "Configured {} ({} mode) at {}.",
            harness_norm, transport_norm, config_summary
        )
    };

    Ok(InstallHarnessResult {
        ok: true,
        message: msg,
        config_path: config_str,
        skill_path: skill_path_opt,
    })
}

pub fn install_harness_config(
    harness: &str,
    transport: &str,
    http_port: u16,
    install_skill: bool,
) -> Result<InstallHarnessResult> {
    let home = dirs::home_dir()
        .ok_or_else(|| anyhow!("Unable to resolve user home directory."))?;
    let stdio_bin = resolve_orion_mcp_binary_path();
    install_harness_config_in_home(&home, &stdio_bin, harness, transport, http_port, install_skill)
}

// ============================================================
// Unit Tests
// ============================================================

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_codex_toml_upsert_preserves_other_sections_and_is_idempotent() {
        let initial = r#"model = "gpt-5.4"

[projects.'D:\科研\VMS']
trust_level = "trusted"

[mcp_servers.zotero]
command = "cmd"
args = [ "/c", "zotero-mcp" ]

[mcp_servers.zotero.env]
ZOTERO_LOCAL = "true"

[[skills.config]]
path = 'C:\Users\admin\.codex\skills\demo\SKILL.md'
enabled = false
"#;

        let stdio_block = format_codex_toml_block(
            "orion_omicwork",
            "stdio",
            r"D:\Orion\orion-mcp.exe",
            "http://127.0.0.1:47891/mcp",
        );
        let merged1 = upsert_codex_toml_mcp_server(initial, "orion_omicwork", &stdio_block);
        assert!(merged1.contains("[mcp_servers.zotero]"));
        assert!(merged1.contains("ZOTERO_LOCAL = \"true\""));
        assert!(merged1.contains("[[skills.config]]"));
        assert!(merged1.contains("[mcp_servers.orion_omicwork]"));
        assert!(merged1.contains(r"command = 'D:\Orion\orion-mcp.exe'"));

        let (found, transport, target) = inspect_codex_toml_server(&merged1, "orion_omicwork");
        assert!(found);
        assert_eq!(transport.as_deref(), Some("stdio"));
        assert_eq!(target.as_deref(), Some(r"D:\Orion\orion-mcp.exe"));

        // Switch to HTTP mode -> replaces section cleanly without duplicates
        let http_block = format_codex_toml_block(
            "orion_omicwork",
            "http",
            r"D:\Orion\orion-mcp.exe",
            "http://127.0.0.1:47891/mcp",
        );
        let merged2 = upsert_codex_toml_mcp_server(&merged1, "orion_omicwork", &http_block);
        assert_eq!(merged2.matches("[mcp_servers.orion_omicwork]").count(), 1);
        assert!(!merged2.contains("orion-mcp.exe"));
        assert!(merged2.contains("url = \"http://127.0.0.1:47891/mcp\""));
        assert!(merged2.contains("[mcp_servers.zotero]"));

        let (found2, transport2, target2) = inspect_codex_toml_server(&merged2, "orion_omicwork");
        assert!(found2);
        assert_eq!(transport2.as_deref(), Some("http"));
        assert_eq!(target2.as_deref(), Some("http://127.0.0.1:47891/mcp"));
    }

    #[test]
    fn test_install_harness_config_json_and_skill_preserves_existing_servers() {
        let fake_home = std::env::temp_dir().join(format!("ow-home-{}", Uuid::new_v4()));
        let agy_cfg = fake_home
            .join(".gemini")
            .join("antigravity")
            .join("mcp_config.json");
        fs::create_dir_all(agy_cfg.parent().unwrap()).unwrap();
        fs::write(
            &agy_cfg,
            r#"{
  "mcpServers": {
    "gpsadb": {
      "url": "https://gpsadb.gzdlab.com/mcp"
    }
  }
}"#,
        )
        .unwrap();

        let res = install_harness_config_in_home(
            &fake_home,
            r"D:\Orion\orion-mcp.exe",
            "antigravity",
            "stdio",
            47891,
            true,
        )
        .unwrap();
        assert!(res.ok);
        assert!(res.skill_path.is_some());

        // Existing gpsadb server is 100% preserved
        let raw = fs::read_to_string(&agy_cfg).unwrap();
        let parsed: Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(
            parsed["mcpServers"]["gpsadb"]["url"].as_str(),
            Some("https://gpsadb.gzdlab.com/mcp")
        );
        assert_eq!(
            parsed["mcpServers"]["orion_omicwork"]["command"].as_str(),
            Some(r"D:\Orion\orion-mcp.exe")
        );

        // SKILL.md and logo.svg written cleanly and free of legacy migration fluff
        let skill_md = fake_home.join(".gemini/config/skills/omicwork/SKILL.md");
        let logo_svg = fake_home.join(".gemini/config/skills/omicwork/logo.svg");
        assert!(skill_md.is_file());
        assert!(logo_svg.is_file());
        let skill_text = fs::read_to_string(&skill_md).unwrap();
        assert!(skill_text.lines().count() <= 50);
        assert!(skill_text.contains("pendingFeedback"));
        assert!(skill_text.contains("omicwork_list_projects"));
        assert!(!skill_text.contains("已升级"));
        assert!(!skill_text.contains("omicwork_open_workbench"));
        assert!(!skill_text.contains("sidecar://"));

        // Status inspector sees configured = true & skill_installed = true (legacy-only install)
        let status = get_harness_config_status_in_home(
            &fake_home,
            r"D:\Orion\orion-mcp.exe",
            47891,
            true,
        );
        assert!(status.antigravity.configured);
        assert_eq!(status.antigravity.configured_transport.as_deref(), Some("stdio"));
        assert!(status.antigravity.skill_installed);
        assert!(!status.codex.configured);

        // Migrated install (~/.gemini/config/ exists with its own mcp_config.json):
        // re-running install merges into BOTH ~/.gemini/config/mcp_config.json and ~/.gemini/antigravity/mcp_config.json
        // while preserving existing servers in both files, and status prefers ~/.gemini/config/mcp_config.json!
        let migrated_cfg = fake_home
            .join(".gemini")
            .join("config")
            .join("mcp_config.json");
        fs::create_dir_all(migrated_cfg.parent().unwrap()).unwrap();
        fs::write(
            &migrated_cfg,
            r#"{
  "mcpServers": {
    "existing_migrated": {
      "url": "https://example.org/mcp"
    }
  }
}"#,
        )
        .unwrap();

        let res2 = install_harness_config_in_home(
            &fake_home,
            r"D:\Orion\orion-mcp.exe",
            "antigravity",
            "http",
            47891,
            false,
        )
        .unwrap();
        assert!(res2.ok);
        assert_eq!(res2.config_path, migrated_cfg.to_string_lossy());

        let mig_parsed: Value = serde_json::from_str(&fs::read_to_string(&migrated_cfg).unwrap()).unwrap();
        assert_eq!(
            mig_parsed["mcpServers"]["existing_migrated"]["url"].as_str(),
            Some("https://example.org/mcp")
        );
        assert_eq!(
            mig_parsed["mcpServers"]["orion_omicwork"]["url"].as_str(),
            Some("http://127.0.0.1:47891/mcp")
        );
        let leg_parsed: Value = serde_json::from_str(&fs::read_to_string(&agy_cfg).unwrap()).unwrap();
        assert_eq!(
            leg_parsed["mcpServers"]["gpsadb"]["url"].as_str(),
            Some("https://gpsadb.gzdlab.com/mcp")
        );
        assert_eq!(
            leg_parsed["mcpServers"]["orion_omicwork"]["url"].as_str(),
            Some("http://127.0.0.1:47891/mcp")
        );

        let status2 = get_harness_config_status_in_home(
            &fake_home,
            r"D:\Orion\orion-mcp.exe",
            47891,
            true,
        );
        assert!(status2.antigravity.configured);
        assert_eq!(status2.antigravity.configured_transport.as_deref(), Some("http"));
        assert_eq!(
            status2.antigravity.config_path,
            migrated_cfg.to_string_lossy()
        );

        let _ = fs::remove_dir_all(&fake_home);
    }
}
