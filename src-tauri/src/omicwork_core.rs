use std::collections::{HashMap, HashSet, VecDeque};
use std::fs;
use std::path::{Component, Path, PathBuf};

use anyhow::{anyhow, Result};
use chrono::{DateTime, SecondsFormat, Utc};
use rusqlite::{params, Connection, OptionalExtension};
use uuid::Uuid;

use crate::omicwork_models::{
    BioAssetItem, DecisionNode, DecisionOption, DecisionRevision, NoteItem, OmicWorkCounts,
    OmicWorkDeleteFileCandidate, OmicWorkDeleteFilesPreview, OmicWorkDeleteSessionResult,
    OmicWorkDeleteSkippedFile, OmicWorkGoal, OmicWorkProject, OmicWorkSessionDetail,
    OmicWorkSessionSummary, PendingFeedbackItem, ProposeDecisionInput, PublishMilestoneInput,
    RegisterAssetInput, RegisterAssetItemInput, ResultEvidenceRef, ResultItem, ResultSections,
    SaveNoteInput, StaleReason, StatusInput, SubmitDecisionInput, FALLBACK_PROJECT_NAME,
};
use crate::omicwork_scanner::{
    assert_inside_dir, classify_bio_file, from_posix_rel, has_parent_traversal_segment,
    is_path_inside_dir, list_top_level_sub_dirs, resolve_scan_scope_readonly, to_posix_rel,
};

// ============================================================
// Time, ID & Path Utilities
// ============================================================

pub fn now_iso_ms() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
}

pub fn system_time_to_iso(st: std::time::SystemTime) -> String {
    let dt: DateTime<Utc> = st.into();
    dt.to_rfc3339_opts(SecondsFormat::Millis, true)
}

pub fn normalize_language(raw: Option<&str>) -> String {
    match raw.map(str::trim) {
        Some(s) if s.to_ascii_lowercase().starts_with("en") => "en-US".to_string(),
        _ => "zh-CN".to_string(),
    }
}

pub fn validate_session_id(raw: &str) -> Result<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > 128
        || trimmed == "."
        || trimmed == ".."
        || trimmed.contains("..")
        || !trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
    {
        return Err(anyhow!(
            "Invalid conversationId \"{}\": must match ^[A-Za-z0-9._-]{{1,128}}$ and must not contain \"..\".",
            raw
        ));
    }
    Ok(trimmed.to_string())
}

pub fn normalize_node_id(id: &str) -> String {
    let trimmed = id.trim();
    let mut chars = trimmed.chars();
    if let Some(first) = chars.next() {
        if matches!(
            first,
            'd' | 'D' | 'r' | 'R' | 'm' | 'M' | 'a' | 'A' | 'n' | 'N'
        ) {
            let rest = chars.as_str();
            if !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_digit()) {
                if let Ok(num) = rest.parse::<usize>() {
                    return format!("{}{:02}", first.to_ascii_uppercase(), num);
                }
            }
        }
    }
    trimmed.to_string()
}

pub fn next_node_id(prefix: char, existing_ids: &[String]) -> String {
    let target = prefix.to_ascii_uppercase();
    let mut max_num: usize = 0;
    for raw in existing_ids {
        let trimmed = raw.trim();
        let mut chars = trimmed.chars();
        if let Some(first) = chars.next() {
            if first.to_ascii_uppercase() == target {
                let rest = chars.as_str();
                if !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_digit()) {
                    if let Ok(n) = rest.parse::<usize>() {
                        if n > max_num {
                            max_num = n;
                        }
                    }
                }
            }
        }
    }
    format!("{target}{:02}", max_num + 1)
}

const WINDOWS_RESERVED_NAMES: &[&str] = &[
    "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8",
    "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
];

pub fn slugify(input: &str, max_len: usize) -> String {
    let mut out = String::new();
    let mut last_sep = false;

    for ch in input.chars() {
        if ch.is_alphanumeric() {
            out.push(ch);
            last_sep = false;
        } else if ch == '-' || ch == '_' || ch.is_whitespace() {
            if !last_sep && !out.is_empty() {
                out.push('_');
                last_sep = true;
            }
        } else if !last_sep && !out.is_empty() {
            out.push('_');
            last_sep = true;
        }
    }

    let trimmed = out.trim_matches(|c| c == '.' || c == '_' || c == '-');
    if trimmed.is_empty() {
        return "untitled".to_string();
    }

    let limit = max_len.max(1);
    let mut truncated: String = trimmed.chars().take(limit).collect();
    truncated = truncated
        .trim_end_matches(|c| c == '.' || c == '_' || c == '-')
        .to_string();
    if truncated.is_empty() {
        return "untitled".to_string();
    }
    if WINDOWS_RESERVED_NAMES.contains(&truncated.to_ascii_uppercase().as_str()) {
        return format!("item_{truncated}");
    }
    truncated
}

pub fn strip_windows_verbatim_prefix(raw: &str) -> &str {
    raw.strip_prefix(r"\\?\")
        .or_else(|| raw.strip_prefix("//?/"))
        .unwrap_or(raw)
}

pub fn is_windows_drive_path(s: &str) -> bool {
    let bytes = s.as_bytes();
    bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':'
}

pub fn is_absolute_or_rooted(raw: &str) -> bool {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return false;
    }
    Path::new(trimmed).is_absolute()
        || is_windows_drive_path(trimmed)
        || trimmed.starts_with('/')
        || trimmed.starts_with('\\')
}

/// Lexically cleans a path without requiring it to exist on disk.
/// Expands `~`, resolves `.` / `..`, uppercases Windows drive letters, trims trailing separators
/// (except filesystem roots like `D:\` or `/`).
pub fn normalize_workspace_path(raw: &str) -> Result<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(String::new());
    }
    if trimmed.contains('\0') {
        return Err(anyhow!("Workspace path contains invalid NUL byte."));
    }

    let expanded = if trimmed == "~" {
        dirs::home_dir()
            .ok_or_else(|| anyhow!("Unable to resolve home directory for '~'"))?
            .to_string_lossy()
            .into_owned()
    } else if let Some(rest) = trimmed
        .strip_prefix("~/")
        .or_else(|| trimmed.strip_prefix("~\\"))
    {
        dirs::home_dir()
            .ok_or_else(|| anyhow!("Unable to resolve home directory for '~'"))?
            .join(rest)
            .to_string_lossy()
            .into_owned()
    } else {
        trimmed.to_string()
    };

    let clean_str = strip_windows_verbatim_prefix(&expanded);

    // Handle Windows drive paths consistently even when tested cross-platform
    let path_buf = if is_windows_drive_path(clean_str) || clean_str.starts_with(r"\\") {
        let mut chars = clean_str.chars();
        let fixed = if is_windows_drive_path(clean_str) {
            let first = chars.next().unwrap().to_ascii_uppercase();
            let rest: String = chars.collect();
            format!("{first}{rest}")
        } else {
            clean_str.to_string()
        };
        PathBuf::from(fixed)
    } else {
        let candidate = PathBuf::from(clean_str);
        if candidate.is_absolute() {
            candidate
        } else if let Ok(cwd) = std::env::current_dir() {
            cwd.join(candidate)
        } else {
            candidate
        }
    };

    let normalized = lexically_normalize_path(&path_buf);
    let mut rendered = normalized.to_string_lossy().into_owned();

    // Ensure drive letter uppercase on Windows
    if is_windows_drive_path(&rendered) {
        let mut chars = rendered.chars();
        if let Some(first) = chars.next() {
            let upper = first.to_ascii_uppercase();
            if upper != first {
                rendered = format!("{upper}{}", chars.as_str());
            }
        }
    }

    // Trim trailing slash unless root (e.g. "D:\" or "/")
    let is_root = rendered == "/"
        || rendered == "\\"
        || (rendered.len() == 3
            && is_windows_drive_path(&rendered)
            && (rendered.ends_with('\\') || rendered.ends_with('/')));
    if !is_root {
        while rendered.ends_with('/') || rendered.ends_with('\\') {
            rendered.pop();
            if rendered == "/"
                || rendered == "\\"
                || (rendered.len() == 2 && is_windows_drive_path(&rendered))
            {
                // Keep "D:\" if we trimmed down to "D:" from "D:\"
                break;
            }
        }
    }

    Ok(rendered)
}

pub fn lexically_normalize_path(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                // Only pop Normal components, never pop root/prefix
                let can_pop = matches!(out.components().next_back(), Some(Component::Normal(_)));
                if can_pop {
                    out.pop();
                } else if !out.has_root() {
                    out.push(comp.as_os_str());
                }
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

pub fn workspace_lookup_key(normalized_workspace: &str) -> String {
    let unified = normalized_workspace.replace('\\', "/");
    let trimmed = if unified == "/" {
        unified
    } else {
        unified.trim_end_matches('/').to_string()
    };
    if cfg!(windows) || is_windows_drive_path(&trimmed) {
        trimmed.to_lowercase()
    } else {
        trimmed
    }
}

pub fn derive_project_name(normalized_workspace: &str) -> String {
    let trimmed = normalized_workspace.trim();
    if trimmed.is_empty() {
        return FALLBACK_PROJECT_NAME.to_string();
    }
    let posix = trimmed.replace('\\', "/");
    let stripped = posix.trim_end_matches('/');
    if stripped.is_empty() {
        return trimmed.to_string();
    }
    if let Some(last) = stripped.rsplit('/').next() {
        if !last.is_empty() {
            return last.to_string();
        }
    }
    trimmed.to_string()
}

pub fn normalize_task_dir(
    workspace: Option<&str>,
    raw_task_dir: Option<&str>,
) -> Result<Option<String>> {
    let Some(raw) = raw_task_dir else {
        return Ok(None);
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if trimmed.contains('\0') {
        return Err(anyhow!("taskDir contains invalid NUL byte."));
    }

    // If absolute and inside workspace, convert to relative POSIX path
    if is_absolute_or_rooted(trimmed) {
        if let Some(ws) = workspace.filter(|s| !s.trim().is_empty()) {
            let ws_path = Path::new(ws);
            let cand_path = Path::new(trimmed);
            if is_path_inside_dir(ws_path, cand_path) {
                let rel = to_posix_rel(ws_path, cand_path);
                let clean = rel.trim_matches('/').to_string();
                return Ok(if clean.is_empty() || clean == "." {
                    None
                } else {
                    Some(clean)
                });
            }
        }
        return Err(anyhow!("Invalid taskDir \"{}\": must be relative to workspace.", raw));
    }

    let cleaned = trimmed
        .replace('\\', "/")
        .trim_start_matches("./")
        .trim_end_matches('/')
        .to_string();
    if cleaned.is_empty() || cleaned == "." {
        return Ok(None);
    }
    if has_parent_traversal_segment(&cleaned) {
        return Err(anyhow!("Invalid taskDir \"{}\": contains '..' traversal.", raw));
    }

    // Clean redundant slashes or inner '.' segments
    let parts: Vec<&str> = cleaned
        .split('/')
        .filter(|seg| !seg.is_empty() && *seg != ".")
        .collect();
    if parts.is_empty() {
        return Ok(None);
    }
    Ok(Some(parts.join("/")))
}

pub fn same_asset_path(a: &str, b: &str) -> bool {
    let na = a.replace('\\', "/");
    let nb = b.replace('\\', "/");
    if cfg!(windows) || is_windows_drive_path(&na) || is_windows_drive_path(&nb) {
        na.to_lowercase() == nb.to_lowercase()
    } else {
        na == nb
    }
}

pub fn to_file_uri(abs_path: &Path) -> String {
    let raw = strip_windows_verbatim_prefix(&abs_path.to_string_lossy()).replace('\\', "/");
    if let Some(unc_rest) = raw.strip_prefix("//") {
        let encoded = unc_rest
            .split('/')
            .map(|seg| urlencoding::encode(seg).into_owned())
            .collect::<Vec<_>>()
            .join("/");
        return format!("file://{encoded}");
    }
    if is_windows_drive_path(&raw) {
        let mut parts = raw.split('/');
        let drive = parts.next().unwrap_or("");
        let rest: Vec<String> = parts
            .filter(|s| !s.is_empty())
            .map(|seg| urlencoding::encode(seg).into_owned())
            .collect();
        if rest.is_empty() {
            return format!("file:///{drive}/");
        }
        return format!("file:///{drive}/{}", rest.join("/"));
    }
    let rest: Vec<String> = raw
        .split('/')
        .filter(|s| !s.is_empty())
        .map(|seg| urlencoding::encode(seg).into_owned())
        .collect();
    format!("file:///{}", rest.join("/"))
}

// ============================================================
// DAG Cycle Detection, Topological Sort & Stale Cascade Engine
// ============================================================

pub fn assert_acyclic(nodes: &[(String, Vec<String>)]) -> Result<()> {
    let mut dep_map: HashMap<&str, &[String]> = HashMap::with_capacity(nodes.len());
    for (id, deps) in nodes {
        dep_map.insert(id.as_str(), deps.as_slice());
    }

    let mut visit_state: HashMap<&str, u8> = HashMap::with_capacity(nodes.len());
    let mut stack: Vec<&str> = Vec::new();

    fn dfs<'a>(
        node_id: &'a str,
        dep_map: &HashMap<&'a str, &'a [String]>,
        visit_state: &mut HashMap<&'a str, u8>,
        stack: &mut Vec<&'a str>,
    ) -> Result<()> {
        visit_state.insert(node_id, 1);
        stack.push(node_id);

        if let Some(deps) = dep_map.get(node_id) {
            for dep in *deps {
                let dep_id = dep.as_str();
                if dep_id == node_id {
                    return Err(anyhow!(
                        "Dependency cycle detected: {} -> {}",
                        node_id,
                        node_id
                    ));
                }
                if !dep_map.contains_key(dep_id) {
                    continue;
                }
                let state = *visit_state.get(dep_id).unwrap_or(&0);
                if state == 1 {
                    let start_idx = stack.iter().position(|x| *x == dep_id).unwrap_or(0);
                    let mut cycle: Vec<&str> = stack[start_idx..].to_vec();
                    cycle.push(dep_id);
                    return Err(anyhow!(
                        "Dependency cycle detected: {}",
                        cycle.join(" -> ")
                    ));
                }
                if state == 0 {
                    dfs(dep_id, dep_map, visit_state, stack)?;
                }
            }
        }

        stack.pop();
        visit_state.insert(node_id, 2);
        Ok(())
    }

    for (id, _) in nodes {
        if *visit_state.get(id.as_str()).unwrap_or(&0) == 0 {
            dfs(id.as_str(), &dep_map, &mut visit_state, &mut stack)?;
        }
    }

    Ok(())
}

pub fn topological_sort_results(results: &[ResultItem]) -> Result<Vec<ResultItem>> {
    let nodes: Vec<(String, Vec<String>)> = results
        .iter()
        .map(|r| (r.id.clone(), r.depends_on.clone()))
        .collect();
    assert_acyclic(&nodes)?;

    let mut by_id: HashMap<&str, &ResultItem> = HashMap::with_capacity(results.len());
    let mut order_index: HashMap<&str, usize> = HashMap::with_capacity(results.len());
    let mut in_degree: HashMap<&str, usize> = HashMap::with_capacity(results.len());
    let mut downstream: HashMap<&str, Vec<&str>> = HashMap::with_capacity(results.len());

    for (idx, r) in results.iter().enumerate() {
        by_id.insert(r.id.as_str(), r);
        order_index.insert(r.id.as_str(), idx);
        in_degree.insert(r.id.as_str(), 0);
        downstream.insert(r.id.as_str(), Vec::new());
    }

    for r in results {
        let mut seen: HashSet<&str> = HashSet::new();
        for dep in &r.depends_on {
            let dep_str = dep.as_str();
            if by_id.contains_key(dep_str) && seen.insert(dep_str) {
                *in_degree.get_mut(r.id.as_str()).unwrap() += 1;
                downstream.get_mut(dep_str).unwrap().push(r.id.as_str());
            }
        }
    }

    let mut ready: Vec<&str> = results
        .iter()
        .filter(|r| in_degree[r.id.as_str()] == 0)
        .map(|r| r.id.as_str())
        .collect();

    let mut sorted = Vec::with_capacity(results.len());
    while !ready.is_empty() {
        ready.sort_by_key(|id| order_index[*id]);
        let current_id = ready.remove(0);
        sorted.push(by_id[current_id].clone());
        if let Some(children) = downstream.get(current_id) {
            for &next_id in children {
                let deg = in_degree.get_mut(next_id).unwrap();
                *deg -= 1;
                if *deg == 0 {
                    ready.push(next_id);
                }
            }
        }
    }

    Ok(sorted)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ArtifactKind {
    Result,
    Asset,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DownstreamHit {
    pub id: String,
    pub kind: ArtifactKind,
    pub via_path: Vec<String>,
}

pub fn find_downstream_artifacts(
    results: &[ResultItem],
    assets: &[BioAssetItem],
    root_id: &str,
) -> Vec<DownstreamHit> {
    let mut adjacency: HashMap<String, Vec<(String, ArtifactKind)>> = HashMap::new();

    let mut add_edge = |dep: &str, target_id: &str, kind: ArtifactKind| {
        let list = adjacency.entry(dep.to_string()).or_default();
        if !list.iter().any(|(tid, k)| tid == target_id && *k == kind) {
            list.push((target_id.to_string(), kind));
        }
    };

    for r in results {
        for dep in &r.depends_on {
            add_edge(dep, &r.id, ArtifactKind::Result);
        }
        for asset_id in &r.asset_ids {
            add_edge(&r.id, asset_id, ArtifactKind::Asset);
        }
    }
    for a in assets {
        for dep in &a.depends_on {
            add_edge(dep, &a.id, ArtifactKind::Asset);
        }
    }

    let mut visited: HashSet<String> = HashSet::new();
    visited.insert(format!("root:{root_id}"));
    let mut queue: VecDeque<(String, Vec<String>)> = VecDeque::new();
    queue.push_back((root_id.to_string(), vec![root_id.to_string()]));
    let mut hits = Vec::new();

    while let Some((current_id, current_path)) = queue.pop_front() {
        if let Some(children) = adjacency.get(&current_id) {
            for (child_id, child_kind) in children {
                let kind_str = match child_kind {
                    ArtifactKind::Result => "result",
                    ArtifactKind::Asset => "asset",
                };
                let visit_key = format!("{kind_str}:{child_id}");
                if !visited.insert(visit_key) {
                    continue;
                }
                let mut next_path = current_path.clone();
                next_path.push(child_id.clone());
                hits.push(DownstreamHit {
                    id: child_id.clone(),
                    kind: *child_kind,
                    via_path: next_path.clone(),
                });
                queue.push_back((child_id.clone(), next_path));
            }
        }
    }

    hits
}

pub fn mark_downstream_stale(
    decisions: &[DecisionNode],
    results: &mut [ResultItem],
    assets: &mut [BioAssetItem],
    language: &str,
    changed_decision_id: &str,
    previous_option: Option<&str>,
    new_option: Option<&str>,
    feedback: Option<&str>,
    marked_at: &str,
) -> (Vec<String>, Vec<String>) {
    let decision = decisions.iter().find(|d| d.id == changed_decision_id);
    let decision_title = decision.map(|d| d.title.clone());
    let next_opt = new_option
        .map(str::to_string)
        .or_else(|| decision.and_then(|d| d.selected_option.clone()));
    let prev_opt = previous_option.map(str::to_string);
    let clean_feedback = feedback.map(str::trim).filter(|s| !s.is_empty());

    let hits = find_downstream_artifacts(results, assets, changed_decision_id);
    if hits.is_empty() {
        return (Vec::new(), Vec::new());
    }

    let is_en = language.eq_ignore_ascii_case("en-US");
    let build_reason = |via_path: Vec<String>| -> StaleReason {
        let chain_text = via_path.join(" -> ");
        let title_suffix_en = decision_title
            .as_ref()
            .map(|t| format!(" ({t})"))
            .unwrap_or_default();
        let title_suffix_zh = decision_title
            .as_ref()
            .map(|t| format!("（{t}）"))
            .unwrap_or_default();

        let reason = if let Some(fb) = clean_feedback {
            if is_en {
                format!(
                    "Decision {changed_decision_id}{title_suffix_en} needs changes: \"{fb}\" (chain: {chain_text})."
                )
            } else {
                format!(
                    "上游决策 {changed_decision_id}{title_suffix_zh} 已标记待修改：「{fb}」（影响链路：{chain_text}）。"
                )
            }
        } else if is_en {
            format!(
                "Upstream decision {changed_decision_id}{title_suffix_en} changed from {} to {} via {chain_text}.",
                prev_opt.as_deref().unwrap_or("pending"),
                next_opt.as_deref().unwrap_or("pending")
            )
        } else {
            format!(
                "上游决策 {changed_decision_id}{title_suffix_zh} 已由 {} 变更为 {}（影响链路：{chain_text}）。",
                prev_opt.as_deref().unwrap_or("待拍板"),
                next_opt.as_deref().unwrap_or("待拍板")
            )
        };

        StaleReason {
            decision_id: changed_decision_id.to_string(),
            decision_title: decision_title.clone(),
            previous_option: prev_opt.clone(),
            new_option: next_opt.clone(),
            feedback: clean_feedback.map(str::to_string),
            via_path,
            reason,
            marked_at: marked_at.to_string(),
        }
    };

    let mut stale_result_ids = Vec::new();
    let mut stale_asset_ids = Vec::new();

    for hit in hits {
        let reason = build_reason(hit.via_path);
        match hit.kind {
            ArtifactKind::Result => {
                if let Some(target) = results.iter_mut().find(|r| r.id == hit.id) {
                    target.status = "stale".to_string();
                    target.updated_at = marked_at.to_string();
                    if let Some(existing) = target
                        .stale_reasons
                        .iter_mut()
                        .find(|sr| sr.decision_id == changed_decision_id)
                    {
                        *existing = reason;
                    } else {
                        target.stale_reasons.push(reason);
                    }
                    stale_result_ids.push(target.id.clone());
                }
            }
            ArtifactKind::Asset => {
                if let Some(target) = assets.iter_mut().find(|a| a.id == hit.id) {
                    target.status = "stale".to_string();
                    target.updated_at = marked_at.to_string();
                    if let Some(existing) = target
                        .stale_reasons
                        .iter_mut()
                        .find(|sr| sr.decision_id == changed_decision_id)
                    {
                        *existing = reason;
                    } else {
                        target.stale_reasons.push(reason);
                    }
                    stale_asset_ids.push(target.id.clone());
                }
            }
        }
    }

    (stale_result_ids, stale_asset_ids)
}

pub fn compute_counts(
    decisions: &[DecisionNode],
    results: &[ResultItem],
    assets: &[BioAssetItem],
    notes: &[NoteItem],
    pending_feedback: &[PendingFeedbackItem],
) -> OmicWorkCounts {
    let mut counts = OmicWorkCounts {
        total_decisions: decisions.len(),
        total_results: results.len(),
        total_files: assets.len(),
        total_notes: notes.len(),
        pending_feedback: pending_feedback
            .iter()
            .filter(|f| f.consumed_at.is_none())
            .count(),
        ..Default::default()
    };

    for d in decisions {
        match d.status.as_str() {
            "decided" => counts.decided_decisions += 1,
            "needs_changes" => counts.needs_changes_decisions += 1,
            _ => counts.pending_decisions += 1,
        }
    }

    for r in results {
        if r.status == "stale" {
            counts.stale_results += 1;
        } else {
            counts.valid_results += 1;
        }
    }

    for a in assets {
        match a.category.as_str() {
            "data" => counts.data_assets += 1,
            "code" => counts.code_assets += 1,
            "result" => counts.result_assets += 1,
            _ => counts.other_files += 1,
        }
    }

    counts
}

// ============================================================
// Internal Persistence Layer
// ============================================================

#[derive(Debug, Clone)]
pub(crate) struct ProjectRow {
    pub id: String,
    pub name: String,
    pub workspace_path: String,
    pub pinned: bool,
    pub collapsed: bool,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone)]
pub(crate) struct SessionRecord {
    pub id: String,
    pub project_id: String,
    pub title: String,
    pub workspace_path: String,
    pub task_dir: Option<String>,
    pub language: String,
    pub goal_title: String,
    pub goal_summary: String,
    pub source_harness: String,
    pub decisions: Vec<DecisionNode>,
    pub results: Vec<ResultItem>,
    pub assets: Vec<BioAssetItem>,
    pub notes: Vec<NoteItem>,
    pub pending_feedback: Vec<PendingFeedbackItem>,
    pub pinned: bool,
    pub pinned_at: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    pub last_mcp_activity_at: Option<String>,
}

fn load_all_project_rows(conn: &Connection) -> Result<Vec<ProjectRow>> {
    let mut stmt = conn.prepare(
        "SELECT id, name, workspace_path, pinned, collapsed, created_at, updated_at
         FROM omicwork_projects
         ORDER BY pinned DESC, updated_at DESC, name ASC",
    )?;
    let rows = stmt.query_map([], |row| {
        Ok(ProjectRow {
            id: row.get(0)?,
            name: row.get(1)?,
            workspace_path: row.get(2)?,
            pinned: row.get::<_, i64>(3)? != 0,
            collapsed: row.get::<_, i64>(4)? != 0,
            created_at: row.get(5)?,
            updated_at: row.get(6)?,
        })
    })?;
    let mut out = Vec::new();
    for r in rows {
        out.push(r?);
    }
    Ok(out)
}

pub(crate) fn load_project_row_by_id(
    conn: &Connection,
    project_id: &str,
) -> Result<Option<ProjectRow>> {
    let row = conn
        .query_row(
            "SELECT id, name, workspace_path, pinned, collapsed, created_at, updated_at
             FROM omicwork_projects WHERE id = ?1",
            params![project_id],
            |row| {
                Ok(ProjectRow {
                    id: row.get(0)?,
                    name: row.get(1)?,
                    workspace_path: row.get(2)?,
                    pinned: row.get::<_, i64>(3)? != 0,
                    collapsed: row.get::<_, i64>(4)? != 0,
                    created_at: row.get(5)?,
                    updated_at: row.get(6)?,
                })
            },
        )
        .optional()?;
    Ok(row)
}

/// Strictly resolves or creates a Project by top-level `workspace` path (case-insensitive on Windows).
/// `taskDir` is NEVER split into a separate Project.
/// Returns `(ProjectRow, created_new)`.
pub(crate) fn resolve_or_create_project_row(
    conn: &Connection,
    raw_workspace: Option<&str>,
    existing_project_id: Option<&str>,
    explicit_name: Option<&str>,
) -> Result<(ProjectRow, bool)> {
    let cleaned_ws = match raw_workspace {
        Some(s) if !s.trim().is_empty() => Some(normalize_workspace_path(s)?),
        _ => None,
    };

    if let Some(norm_ws) = cleaned_ws {
        let target_key = workspace_lookup_key(&norm_ws);
        for row in load_all_project_rows(conn)? {
            if !row.workspace_path.is_empty()
                && workspace_lookup_key(&row.workspace_path) == target_key
            {
                return Ok((row, false));
            }
        }
        let now = now_iso_ms();
        let name = explicit_name
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| derive_project_name(&norm_ws));
        let proj = ProjectRow {
            id: format!("proj_{}", Uuid::new_v4().simple()),
            name,
            workspace_path: norm_ws,
            pinned: false,
            collapsed: false,
            created_at: now.clone(),
            updated_at: now,
        };
        conn.execute(
            "INSERT INTO omicwork_projects (id, name, workspace_path, pinned, collapsed, created_at, updated_at)
             VALUES (?1, ?2, ?3, 0, 0, ?4, ?5)",
            params![
                proj.id,
                proj.name,
                proj.workspace_path,
                proj.created_at,
                proj.updated_at
            ],
        )?;
        return Ok((proj, true));
    }

    // No workspace provided: reuse existing session's project if present
    if let Some(pid) = existing_project_id {
        if let Some(existing) = load_project_row_by_id(conn, pid)? {
            return Ok((existing, false));
        }
    }

    // Fallback project with workspace_path = ""
    for row in load_all_project_rows(conn)? {
        if row.workspace_path.is_empty() {
            return Ok((row, false));
        }
    }
    let now = now_iso_ms();
    let proj = ProjectRow {
        id: format!("proj_{}", Uuid::new_v4().simple()),
        name: explicit_name
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| FALLBACK_PROJECT_NAME.to_string()),
        workspace_path: String::new(),
        pinned: false,
        collapsed: false,
        created_at: now.clone(),
        updated_at: now,
    };
    conn.execute(
        "INSERT INTO omicwork_projects (id, name, workspace_path, pinned, collapsed, created_at, updated_at)
         VALUES (?1, ?2, ?3, 0, 0, ?4, ?5)",
        params![
            proj.id,
            proj.name,
            proj.workspace_path,
            proj.created_at,
            proj.updated_at
        ],
    )?;
    Ok((proj, true))
}

pub(crate) fn load_session_record(
    conn: &Connection,
    session_id: &str,
) -> Result<Option<SessionRecord>> {
    let row = conn
        .query_row(
            "SELECT id, project_id, title, workspace_path, task_dir, language,
                    goal_title, goal_summary, source_harness,
                    decisions_json, results_json, assets_json, notes_json, pending_feedback_json,
                    pinned, pinned_at, created_at, updated_at, last_mcp_activity_at
             FROM omicwork_sessions
             WHERE id = ?1",
            params![session_id],
            |row| {
                let decisions_raw: String = row.get(9)?;
                let results_raw: String = row.get(10)?;
                let assets_raw: String = row.get(11)?;
                let notes_raw: String = row.get(12)?;
                let feedback_raw: String = row.get(13)?;

                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, Option<String>>(4)?,
                    row.get::<_, String>(5)?,
                    row.get::<_, String>(6)?,
                    row.get::<_, String>(7)?,
                    row.get::<_, String>(8)?,
                    decisions_raw,
                    results_raw,
                    assets_raw,
                    notes_raw,
                    feedback_raw,
                    row.get::<_, i64>(14)? != 0,
                    row.get::<_, Option<String>>(15)?,
                    row.get::<_, String>(16)?,
                    row.get::<_, String>(17)?,
                    row.get::<_, Option<String>>(18)?,
                ))
            },
        )
        .optional()?;

    let Some((
        id,
        project_id,
        title,
        workspace_path,
        task_dir,
        language,
        goal_title,
        goal_summary,
        source_harness,
        decisions_raw,
        results_raw,
        assets_raw,
        notes_raw,
        feedback_raw,
        pinned,
        pinned_at,
        created_at,
        updated_at,
        last_mcp_activity_at,
    )) = row
    else {
        return Ok(None);
    };

    Ok(Some(SessionRecord {
        id,
        project_id,
        title,
        workspace_path,
        task_dir: task_dir.filter(|s| !s.trim().is_empty()),
        language: normalize_language(Some(&language)),
        goal_title,
        goal_summary,
        source_harness,
        decisions: serde_json::from_str(&decisions_raw).unwrap_or_default(),
        results: serde_json::from_str(&results_raw).unwrap_or_default(),
        assets: serde_json::from_str(&assets_raw).unwrap_or_default(),
        notes: serde_json::from_str(&notes_raw).unwrap_or_default(),
        pending_feedback: serde_json::from_str(&feedback_raw).unwrap_or_default(),
        pinned,
        pinned_at: pinned_at.filter(|s| !s.trim().is_empty()),
        created_at,
        updated_at,
        last_mcp_activity_at,
    }))
}

pub(crate) fn save_session_record(conn: &Connection, rec: &SessionRecord) -> Result<()> {
    let decisions_json = serde_json::to_string(&rec.decisions)?;
    let results_json = serde_json::to_string(&rec.results)?;
    let assets_json = serde_json::to_string(&rec.assets)?;
    let notes_json = serde_json::to_string(&rec.notes)?;
    let feedback_json = serde_json::to_string(&rec.pending_feedback)?;

    conn.execute(
        "INSERT INTO omicwork_sessions (
            id, project_id, title, workspace_path, task_dir, language,
            goal_title, goal_summary, source_harness,
            decisions_json, results_json, assets_json, notes_json, pending_feedback_json,
            pinned, pinned_at, created_at, updated_at, last_mcp_activity_at
         ) VALUES (
            ?1, ?2, ?3, ?4, ?5, ?6,
            ?7, ?8, ?9,
            ?10, ?11, ?12, ?13, ?14,
            ?15, ?16, ?17, ?18, ?19
         )
         ON CONFLICT(id) DO UPDATE SET
            project_id = excluded.project_id,
            title = excluded.title,
            workspace_path = excluded.workspace_path,
            task_dir = excluded.task_dir,
            language = excluded.language,
            goal_title = excluded.goal_title,
            goal_summary = excluded.goal_summary,
            source_harness = excluded.source_harness,
            decisions_json = excluded.decisions_json,
            results_json = excluded.results_json,
            assets_json = excluded.assets_json,
            notes_json = excluded.notes_json,
            pending_feedback_json = excluded.pending_feedback_json,
            pinned = excluded.pinned,
            pinned_at = excluded.pinned_at,
            updated_at = excluded.updated_at,
            last_mcp_activity_at = excluded.last_mcp_activity_at",
        params![
            rec.id,
            rec.project_id,
            rec.title,
            rec.workspace_path,
            rec.task_dir,
            rec.language,
            rec.goal_title,
            rec.goal_summary,
            rec.source_harness,
            decisions_json,
            results_json,
            assets_json,
            notes_json,
            feedback_json,
            if rec.pinned { 1 } else { 0 },
            rec.pinned_at,
            rec.created_at,
            rec.updated_at,
            rec.last_mcp_activity_at,
        ],
    )?;

    conn.execute(
        "UPDATE omicwork_projects SET updated_at = ?1 WHERE id = ?2",
        params![rec.updated_at, rec.project_id],
    )?;
    Ok(())
}

pub(crate) fn refresh_asset_stats(rec: &mut SessionRecord) -> bool {
    let mut changed = false;
    let ws = if rec.workspace_path.trim().is_empty() {
        None
    } else {
        Some(Path::new(&rec.workspace_path))
    };

    for asset in &mut rec.assets {
        let abs_opt = if is_absolute_or_rooted(&asset.path) {
            Some(PathBuf::from(&asset.path))
        } else if let Some(ws_path) = ws {
            let cand = from_posix_rel(ws_path, &asset.path);
            if is_path_inside_dir(ws_path, &cand) {
                Some(cand)
            } else {
                None
            }
        } else {
            None
        };

        let Some(abs_path) = abs_opt else {
            continue;
        };

        match fs::metadata(&abs_path) {
            Ok(meta) if meta.is_file() => {
                let size = meta.len();
                let mtime = meta
                    .modified()
                    .map(system_time_to_iso)
                    .unwrap_or_else(|_| asset.updated_at.clone());
                let uri = to_file_uri(&abs_path);
                if !asset.exists
                    || asset.size_bytes != size
                    || asset.updated_at != mtime
                    || asset.file_uri != uri
                {
                    asset.exists = true;
                    asset.size_bytes = size;
                    asset.updated_at = mtime;
                    asset.file_uri = uri;
                    changed = true;
                }
            }
            _ => {
                if asset.exists {
                    asset.exists = false;
                    asset.size_bytes = 0;
                    changed = true;
                }
            }
        }
    }

    let asset_map: HashMap<String, (bool, u64, String)> = rec
        .assets
        .iter()
        .map(|a| (a.id.clone(), (a.exists, a.size_bytes, a.file_uri.clone())))
        .collect();

    for r in &mut rec.results {
        for ev in &mut r.evidences {
            if let Some((exists, size, uri)) = asset_map.get(&ev.asset_id) {
                if ev.exists != *exists || ev.size_bytes != *size || ev.file_uri != *uri {
                    ev.exists = *exists;
                    ev.size_bytes = *size;
                    ev.file_uri = uri.clone();
                    changed = true;
                }
            }
        }
    }

    changed
}

pub(crate) fn build_session_detail(
    conn: &Connection,
    rec: &SessionRecord,
) -> Result<OmicWorkSessionDetail> {
    let project_name = load_project_row_by_id(conn, &rec.project_id)?
        .map(|p| p.name)
        .unwrap_or_else(|| derive_project_name(&rec.workspace_path));

    let workspace_opt = if rec.workspace_path.trim().is_empty() {
        None
    } else {
        Some(rec.workspace_path.clone())
    };

    let available_sub_dirs = workspace_opt
        .as_deref()
        .map(|ws| list_top_level_sub_dirs(ws, 30))
        .unwrap_or_default();

    let scope = resolve_scan_scope_readonly(
        workspace_opt.as_deref(),
        rec.task_dir.as_deref(),
        &rec.assets,
        &rec.language,
        None,
    );

    let counts = compute_counts(
        &rec.decisions,
        &rec.results,
        &rec.assets,
        &rec.notes,
        &rec.pending_feedback,
    );

    let pending_decision_ids = rec
        .decisions
        .iter()
        .filter(|d| d.status == "pending_human")
        .map(|d| d.id.clone())
        .collect();
    let needs_changes_decision_ids = rec
        .decisions
        .iter()
        .filter(|d| d.status == "needs_changes")
        .map(|d| d.id.clone())
        .collect();
    let stale_result_ids = rec
        .results
        .iter()
        .filter(|r| r.status == "stale")
        .map(|r| r.id.clone())
        .collect();
    let stale_asset_ids = rec
        .assets
        .iter()
        .filter(|a| a.status == "stale")
        .map(|a| a.id.clone())
        .collect();

    Ok(OmicWorkSessionDetail {
        id: rec.id.clone(),
        project_id: rec.project_id.clone(),
        project_name,
        title: rec.title.clone(),
        workspace: workspace_opt,
        task_dir: rec.task_dir.clone(),
        scan_scope_label: if scope.label.is_empty() {
            None
        } else {
            Some(scope.label)
        },
        scanned_scope_dirs: scope.scope_dirs,
        available_sub_dirs,
        language: rec.language.clone(),
        source_harness: rec.source_harness.clone(),
        goal: OmicWorkGoal {
            title: rec.goal_title.clone(),
            summary: rec.goal_summary.clone(),
        },
        decisions: rec.decisions.clone(),
        results: rec.results.clone(),
        assets: rec.assets.clone(),
        notes: rec.notes.clone(),
        pending_feedback: rec.pending_feedback.clone(),
        counts,
        pending_decision_ids,
        needs_changes_decision_ids,
        stale_result_ids,
        stale_asset_ids,
        pinned: rec.pinned,
        pinned_at: rec.pinned_at.clone(),
        created_at: rec.created_at.clone(),
        updated_at: rec.updated_at.clone(),
        last_mcp_activity_at: rec.last_mcp_activity_at.clone(),
    })
}

fn summarize_session(rec: &SessionRecord) -> OmicWorkSessionSummary {
    let counts = compute_counts(
        &rec.decisions,
        &rec.results,
        &rec.assets,
        &rec.notes,
        &rec.pending_feedback,
    );
    OmicWorkSessionSummary {
        id: rec.id.clone(),
        project_id: rec.project_id.clone(),
        title: rec.title.clone(),
        goal_title: rec.goal_title.clone(),
        task_dir: rec.task_dir.clone(),
        source_harness: rec.source_harness.clone(),
        pinned: rec.pinned,
        pinned_at: rec.pinned_at.clone(),
        updated_at: rec.updated_at.clone(),
        created_at: rec.created_at.clone(),
        pending_decisions: counts.pending_decisions,
        needs_changes_decisions: counts.needs_changes_decisions,
        stale_results: counts.stale_results,
        pending_feedback_count: counts.pending_feedback,
    }
}

fn load_sessions_for_project(
    conn: &Connection,
    project_id: &str,
    limit: Option<usize>,
) -> Result<Vec<OmicWorkSessionSummary>> {
    let sql = if limit.is_some() {
        "SELECT id, project_id, title, workspace_path, task_dir, language,
                goal_title, goal_summary, source_harness,
                decisions_json, results_json, assets_json, notes_json, pending_feedback_json,
                pinned, pinned_at, created_at, updated_at, last_mcp_activity_at
         FROM omicwork_sessions
         WHERE project_id = ?1
         ORDER BY pinned DESC, COALESCE(pinned_at, '') DESC, updated_at DESC
         LIMIT ?2"
    } else {
        "SELECT id, project_id, title, workspace_path, task_dir, language,
                goal_title, goal_summary, source_harness,
                decisions_json, results_json, assets_json, notes_json, pending_feedback_json,
                pinned, pinned_at, created_at, updated_at, last_mcp_activity_at
         FROM omicwork_sessions
         WHERE project_id = ?1
         ORDER BY pinned DESC, COALESCE(pinned_at, '') DESC, updated_at DESC"
    };

    let mut stmt = conn.prepare(sql)?;
    let map_row = |row: &rusqlite::Row<'_>| -> rusqlite::Result<SessionRecord> {
        let decisions_raw: String = row.get(9)?;
        let results_raw: String = row.get(10)?;
        let assets_raw: String = row.get(11)?;
        let notes_raw: String = row.get(12)?;
        let feedback_raw: String = row.get(13)?;
        Ok(SessionRecord {
            id: row.get(0)?,
            project_id: row.get(1)?,
            title: row.get(2)?,
            workspace_path: row.get(3)?,
            task_dir: row.get::<_, Option<String>>(4)?.filter(|s| !s.trim().is_empty()),
            language: normalize_language(row.get::<_, String>(5).ok().as_deref()),
            goal_title: row.get(6)?,
            goal_summary: row.get(7)?,
            source_harness: row.get(8)?,
            decisions: serde_json::from_str(&decisions_raw).unwrap_or_default(),
            results: serde_json::from_str(&results_raw).unwrap_or_default(),
            assets: serde_json::from_str(&assets_raw).unwrap_or_default(),
            notes: serde_json::from_str(&notes_raw).unwrap_or_default(),
            pending_feedback: serde_json::from_str(&feedback_raw).unwrap_or_default(),
            pinned: row.get::<_, i64>(14)? != 0,
            pinned_at: row.get::<_, Option<String>>(15)?.filter(|s| !s.trim().is_empty()),
            created_at: row.get(16)?,
            updated_at: row.get(17)?,
            last_mcp_activity_at: row.get(18)?,
        })
    };

    let mut out = Vec::new();
    if let Some(lim) = limit {
        let rows = stmt.query_map(params![project_id, lim as i64], map_row)?;
        for r in rows {
            out.push(summarize_session(&r?));
        }
    } else {
        let rows = stmt.query_map(params![project_id], map_row)?;
        for r in rows {
            out.push(summarize_session(&r?));
        }
    }
    Ok(out)
}

fn match_option_id(options: &[DecisionOption], candidate: &str) -> Option<String> {
    let trimmed = candidate.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Some(exact) = options.iter().find(|o| o.id == trimmed) {
        return Some(exact.id.clone());
    }
    options
        .iter()
        .find(|o| o.id.eq_ignore_ascii_case(trimmed))
        .map(|o| o.id.clone())
}

fn ensure_session_record(
    conn: &Connection,
    conversation_id: &str,
    workspace: Option<&str>,
    task_dir: Option<&str>,
    goal_title: Option<&str>,
    goal_summary: Option<&str>,
    language: Option<&str>,
    harness: Option<&str>,
    touch_mcp_activity: bool,
) -> Result<SessionRecord> {
    let safe_id = validate_session_id(conversation_id)?;
    let existing = load_session_record(conn, &safe_id)?;
    let now = now_iso_ms();

    let (project, _) = resolve_or_create_project_row(
        conn,
        workspace,
        existing.as_ref().map(|s| s.project_id.as_str()),
        None,
    )?;

    let effective_ws = if !project.workspace_path.is_empty() {
        project.workspace_path.clone()
    } else {
        existing
            .as_ref()
            .map(|s| s.workspace_path.clone())
            .unwrap_or_default()
    };

    let ws_opt = if effective_ws.is_empty() {
        None
    } else {
        Some(effective_ws.as_str())
    };
    let parsed_task_dir = if task_dir.is_some() {
        Some(normalize_task_dir(ws_opt, task_dir)?)
    } else {
        None
    };

    let mut rec = match existing {
        Some(mut s) => {
            if s.project_id != project.id {
                s.project_id = project.id.clone();
                s.updated_at = now.clone();
            }
            if !effective_ws.is_empty() && s.workspace_path != effective_ws {
                s.workspace_path = effective_ws;
                s.updated_at = now.clone();
            }
            if let Some(td) = parsed_task_dir {
                if s.task_dir != td {
                    s.task_dir = td;
                    s.updated_at = now.clone();
                }
            }
            if let Some(gt) = goal_title.map(str::trim).filter(|v| !v.is_empty()) {
                if s.goal_title != gt {
                    s.goal_title = gt.to_string();
                    if s.title.trim().is_empty() {
                        s.title = gt.to_string();
                    }
                    s.updated_at = now.clone();
                }
            }
            if let Some(gs) = goal_summary.map(str::trim).filter(|v| !v.is_empty()) {
                if s.goal_summary != gs {
                    s.goal_summary = gs.to_string();
                    s.updated_at = now.clone();
                }
            }
            if let Some(lang) = language {
                let norm = normalize_language(Some(lang));
                if s.language != norm {
                    s.language = norm;
                    s.updated_at = now.clone();
                }
            }
            if let Some(h) = harness.map(str::trim).filter(|v| !v.is_empty()) {
                if s.source_harness != h {
                    s.source_harness = h.to_string();
                }
            }
            if touch_mcp_activity {
                s.last_mcp_activity_at = Some(now.clone());
            }
            s
        }
        None => {
            let gt = goal_title.map(str::trim).unwrap_or("").to_string();
            let gs = goal_summary.map(str::trim).unwrap_or("").to_string();
            let td = parsed_task_dir.flatten();
            let init_title = if !gt.is_empty() {
                gt.clone()
            } else if let Some(ref d) = td {
                d.clone()
            } else {
                String::new()
            };
            SessionRecord {
                id: safe_id,
                project_id: project.id,
                title: init_title,
                workspace_path: effective_ws,
                task_dir: td,
                language: normalize_language(language),
                goal_title: gt,
                goal_summary: gs,
                source_harness: harness
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("mcp")
                    .to_string(),
                decisions: Vec::new(),
                results: Vec::new(),
                assets: Vec::new(),
                notes: Vec::new(),
                pending_feedback: Vec::new(),
                pinned: false,
                pinned_at: None,
                created_at: now.clone(),
                updated_at: now.clone(),
                last_mcp_activity_at: if touch_mcp_activity { Some(now) } else { None },
            }
        }
    };

    refresh_asset_stats(&mut rec);
    save_session_record(conn, &rec)?;
    Ok(rec)
}

fn upsert_asset_internal(
    rec: &mut SessionRecord,
    item: &RegisterAssetItemInput,
    source: &str,
    now: &str,
) -> Result<BioAssetItem> {
    let raw_path = item.path.trim();
    if raw_path.is_empty() {
        return Err(anyhow!("Asset path must be non-empty."));
    }
    if raw_path.contains('\0') {
        return Err(anyhow!("Asset path contains invalid NUL byte."));
    }

    let ws_opt = if rec.workspace_path.trim().is_empty() {
        None
    } else {
        Some(Path::new(&rec.workspace_path))
    };

    let (abs_path, display_path, is_external) = if is_absolute_or_rooted(raw_path) {
        if has_parent_traversal_segment(raw_path) {
            return Err(anyhow!(
                "Access denied: absolute path \"{}\" must not contain \"..\" traversal segments.",
                raw_path
            ));
        }
        let norm_abs = PathBuf::from(normalize_workspace_path(raw_path)?);
        if let Some(ws_path) = ws_opt {
            if is_path_inside_dir(ws_path, &norm_abs) {
                let verified = assert_inside_dir(ws_path, &norm_abs)?;
                let rel = to_posix_rel(ws_path, &verified);
                (verified, rel, false)
            } else {
                let meta = fs::metadata(&norm_abs).map_err(|_| {
                    anyhow!(
                        "External asset path does not exist or is not accessible: \"{}\".",
                        raw_path
                    )
                })?;
                if !meta.is_file() {
                    return Err(anyhow!(
                        "External asset path is not a regular file: \"{}\".",
                        raw_path
                    ));
                }
                let disp = norm_abs.to_string_lossy().replace('\\', "/");
                (norm_abs, disp, true)
            }
        } else {
            let meta = fs::metadata(&norm_abs).map_err(|_| {
                anyhow!(
                    "External asset path does not exist or is not accessible: \"{}\".",
                    raw_path
                )
            })?;
            if !meta.is_file() {
                return Err(anyhow!(
                    "External asset path is not a regular file: \"{}\".",
                    raw_path
                ));
            }
            let disp = norm_abs.to_string_lossy().replace('\\', "/");
            (norm_abs, disp, true)
        }
    } else if let Some(ws_path) = ws_opt {
        if has_parent_traversal_segment(raw_path) {
            return Err(anyhow!(
                "Access denied: relative path \"{}\" must not contain \"..\" traversal segments.",
                raw_path
            ));
        }
        let cand = from_posix_rel(ws_path, raw_path);
        let verified = assert_inside_dir(ws_path, &cand)?;
        let rel = to_posix_rel(ws_path, &verified);
        (verified, rel, false)
    } else {
        return Err(anyhow!(
            "Relative asset path \"{}\" requires a bound workspace on session \"{}\".",
            raw_path,
            rec.id
        ));
    };

    let meta_opt = fs::metadata(&abs_path).ok().filter(|m| m.is_file());
    let exists = meta_opt.is_some();
    let size_bytes = meta_opt.as_ref().map(|m| m.len()).unwrap_or(0);
    let file_updated_at = meta_opt
        .as_ref()
        .and_then(|m| m.modified().ok())
        .map(system_time_to_iso)
        .unwrap_or_else(|| now.to_string());
    let file_uri = to_file_uri(&abs_path);
    let classified = classify_bio_file(&abs_path);

    let category = item
        .category
        .as_deref()
        .map(str::trim)
        .filter(|s| matches!(*s, "data" | "code" | "result" | "file"))
        .unwrap_or(&classified.category)
        .to_string();

    let role = item
        .role
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| {
            if category == "result" && classified.preview_kind == "table" {
                "result_table".to_string()
            } else {
                classified.role.clone()
            }
        });

    let mut depends_on: Vec<String> = Vec::new();
    if let Some(ref raw_deps) = item.depends_on {
        for dep in raw_deps {
            let norm = normalize_node_id(dep);
            if !norm.is_empty() && !depends_on.contains(&norm) {
                depends_on.push(norm);
            }
        }
    }

    if let Some(existing) = rec
        .assets
        .iter_mut()
        .find(|a| same_asset_path(&a.path, &display_path))
    {
        existing.exists = exists;
        existing.size_bytes = size_bytes;
        existing.updated_at = file_updated_at;
        existing.file_uri = file_uri;
        existing.external = is_external;
        existing.extension = classified.extension;
        existing.language = classified.language;
        existing.preview_kind = classified.preview_kind;

        if source == "agent" {
            existing.source = "agent".to_string();
            if item.category.is_some() {
                existing.category = category;
            }
            if item.role.is_some() {
                existing.role = role;
            }
            if let Some(desc) = item.description.as_deref().map(str::trim) {
                if !desc.is_empty() {
                    existing.description = desc.to_string();
                }
            }
            if item.depends_on.is_some() {
                existing.depends_on = depends_on;
            }
            existing.status = "valid".to_string();
            existing.stale_reasons.clear();
        }
        return Ok(existing.clone());
    }

    let existing_ids: Vec<String> = rec.assets.iter().map(|a| a.id.clone()).collect();
    let id = next_node_id('A', &existing_ids);
    let name = abs_path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or(&display_path)
        .to_string();

    let asset = BioAssetItem {
        id,
        category,
        role,
        name,
        path: display_path,
        file_uri,
        description: item
            .description
            .as_deref()
            .map(str::trim)
            .unwrap_or("")
            .to_string(),
        depends_on,
        status: "valid".to_string(),
        stale_reasons: Vec::new(),
        source: source.to_string(),
        external: is_external,
        extension: classified.extension,
        language: classified.language,
        preview_kind: classified.preview_kind,
        exists,
        size_bytes,
        updated_at: file_updated_at,
    };
    rec.assets.push(asset.clone());
    Ok(asset)
}

// ============================================================
// Public Core API on `&Connection`
// ============================================================

pub fn list_projects(
    conn: &Connection,
    include_sessions: bool,
    limit_per_project: Option<usize>,
) -> Result<Vec<OmicWorkProject>> {
    let rows = load_all_project_rows(conn)?;
    let mut out = Vec::with_capacity(rows.len());
    for row in rows {
        let sessions = if include_sessions {
            load_sessions_for_project(conn, &row.id, limit_per_project)?
        } else {
            Vec::new()
        };
        out.push(OmicWorkProject {
            id: row.id,
            name: row.name,
            workspace_path: row.workspace_path,
            pinned: row.pinned,
            collapsed: row.collapsed,
            created_at: row.created_at,
            updated_at: row.updated_at,
            sessions,
        });
    }
    Ok(out)
}

pub fn create_project(
    conn: &Connection,
    workspace_path: &str,
    name: Option<&str>,
) -> Result<OmicWorkProject> {
    let trimmed = workspace_path.trim();
    if trimmed.is_empty() {
        return Err(anyhow!("workspace_path must be non-empty."));
    }
    let (row, created) = resolve_or_create_project_row(conn, Some(trimmed), None, name)?;
    let mut final_row = row;
    if !created {
        if let Some(n) = name.map(str::trim).filter(|s| !s.is_empty()) {
            if final_row.name != n {
                let now = now_iso_ms();
                conn.execute(
                    "UPDATE omicwork_projects SET name = ?1, updated_at = ?2 WHERE id = ?3",
                    params![n, now, final_row.id],
                )?;
                final_row.name = n.to_string();
                final_row.updated_at = now;
            }
        }
    }
    let sessions = load_sessions_for_project(conn, &final_row.id, None)?;
    Ok(OmicWorkProject {
        id: final_row.id,
        name: final_row.name,
        workspace_path: final_row.workspace_path,
        pinned: final_row.pinned,
        collapsed: final_row.collapsed,
        created_at: final_row.created_at,
        updated_at: final_row.updated_at,
        sessions,
    })
}

pub fn update_project(
    conn: &Connection,
    project_id: &str,
    name: Option<&str>,
    pinned: Option<bool>,
    collapsed: Option<bool>,
) -> Result<OmicWorkProject> {
    let mut row = load_project_row_by_id(conn, project_id)?
        .ok_or_else(|| anyhow!("Project '{}' not found.", project_id))?;

    if let Some(n) = name.map(str::trim).filter(|s| !s.is_empty()) {
        row.name = n.to_string();
    }
    if let Some(p) = pinned {
        row.pinned = p;
    }
    if let Some(c) = collapsed {
        row.collapsed = c;
    }
    row.updated_at = now_iso_ms();

    conn.execute(
        "UPDATE omicwork_projects
         SET name = ?1, pinned = ?2, collapsed = ?3, updated_at = ?4
         WHERE id = ?5",
        params![
            row.name,
            if row.pinned { 1 } else { 0 },
            if row.collapsed { 1 } else { 0 },
            row.updated_at,
            row.id
        ],
    )?;

    let sessions = load_sessions_for_project(conn, &row.id, None)?;
    Ok(OmicWorkProject {
        id: row.id,
        name: row.name,
        workspace_path: row.workspace_path,
        pinned: row.pinned,
        collapsed: row.collapsed,
        created_at: row.created_at,
        updated_at: row.updated_at,
        sessions,
    })
}

pub fn delete_project(conn: &Connection, project_id: &str) -> Result<()> {
    let affected = conn.execute(
        "DELETE FROM omicwork_projects WHERE id = ?1",
        params![project_id],
    )?;
    if affected == 0 {
        return Err(anyhow!("Project '{}' not found.", project_id));
    }
    Ok(())
}

pub fn create_local_session(
    conn: &Connection,
    project_id: &str,
    title: Option<&str>,
    task_dir: Option<&str>,
) -> Result<OmicWorkSessionDetail> {
    let proj = load_project_row_by_id(conn, project_id)?
        .ok_or_else(|| anyhow!("Project '{}' not found.", project_id))?;

    let ws_opt = if proj.workspace_path.is_empty() {
        None
    } else {
        Some(proj.workspace_path.as_str())
    };
    let clean_task_dir = normalize_task_dir(ws_opt, task_dir)?;
    let now = now_iso_ms();
    let session_id = format!("ow-{}", Uuid::new_v4().simple());
    let clean_title = title
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| clean_task_dir.clone())
        .unwrap_or_else(|| "新分析会话".to_string());

    let rec = SessionRecord {
        id: session_id,
        project_id: proj.id,
        title: clean_title,
        workspace_path: proj.workspace_path,
        task_dir: clean_task_dir,
        language: "zh-CN".to_string(),
        goal_title: String::new(),
        goal_summary: String::new(),
        source_harness: "orion_local".to_string(),
        decisions: Vec::new(),
        results: Vec::new(),
        assets: Vec::new(),
        notes: Vec::new(),
        pending_feedback: Vec::new(),
        pinned: false,
        pinned_at: None,
        created_at: now.clone(),
        updated_at: now,
        last_mcp_activity_at: None,
    };

    save_session_record(conn, &rec)?;
    build_session_detail(conn, &rec)
}

pub fn rename_session(
    conn: &Connection,
    session_id: &str,
    title: &str,
) -> Result<OmicWorkSessionDetail> {
    let clean = title.trim();
    if clean.is_empty() {
        return Err(anyhow!("Session title must be non-empty."));
    }
    let mut rec = load_session_record(conn, session_id)?
        .ok_or_else(|| anyhow!("OmicWork session '{}' not found.", session_id))?;
    rec.title = clean.to_string();
    rec.updated_at = now_iso_ms();
    save_session_record(conn, &rec)?;
    build_session_detail(conn, &rec)
}

pub fn set_session_pinned(
    conn: &Connection,
    session_id: &str,
    pinned: bool,
) -> Result<OmicWorkSessionDetail> {
    let mut rec = load_session_record(conn, session_id)?
        .ok_or_else(|| anyhow!("OmicWork session '{}' not found.", session_id))?;
    rec.pinned = pinned;
    rec.pinned_at = if pinned { Some(now_iso_ms()) } else { None };
    conn.execute(
        "UPDATE omicwork_sessions SET pinned = ?1, pinned_at = ?2 WHERE id = ?3",
        params![if rec.pinned { 1 } else { 0 }, rec.pinned_at, rec.id],
    )?;
    build_session_detail(conn, &rec)
}

// ============================================================
// Safe Exclusive Local File Cleanup for Session Deletion
// ============================================================

fn path_comparable_segments(path: &Path) -> Vec<String> {
    let raw = strip_windows_verbatim_prefix(&path.to_string_lossy()).to_string();
    let norm = lexically_normalize_path(Path::new(&raw));
    let ci = cfg!(windows) || is_windows_drive_path(&raw);
    norm.components()
        .filter_map(|c| match c {
            Component::RootDir => Some("/".to_string()),
            other => {
                let s = other.as_os_str().to_string_lossy();
                if s.is_empty() {
                    None
                } else if ci {
                    Some(s.to_lowercase())
                } else {
                    Some(s.into_owned())
                }
            }
        })
        .collect()
}

fn path_lookup_key(path: &Path) -> String {
    let raw = strip_windows_verbatim_prefix(&path.to_string_lossy()).to_string();
    let norm = lexically_normalize_path(Path::new(&raw));
    workspace_lookup_key(&norm.to_string_lossy())
}

fn segments_strictly_inside(base_segs: &[String], cand_segs: &[String]) -> bool {
    !base_segs.is_empty()
        && cand_segs.len() > base_segs.len()
        && base_segs.iter().zip(cand_segs.iter()).all(|(a, b)| a == b)
}

fn segments_equal(a: &[String], b: &[String]) -> bool {
    !a.is_empty() && a.len() == b.len() && a.iter().zip(b.iter()).all(|(x, y)| x == y)
}

enum SafeFileCheck {
    Safe {
        abs_path: PathBuf,
        canonical_key: String,
        size_bytes: u64,
    },
    Missing,
    OutsideWorkspace,
    Unsafe(&'static str),
}

fn verify_strict_regular_file_in_workspace(
    workspace_root: &Path,
    real_workspace: &Path,
    candidate_abs: &Path,
) -> SafeFileCheck {
    let cand_str = candidate_abs.to_string_lossy();
    if cand_str.contains('\0') {
        return SafeFileCheck::Unsafe("invalid_nul_byte");
    }

    let ws_segs = path_comparable_segments(workspace_root);
    let cand_segs = path_comparable_segments(candidate_abs);
    if segments_equal(&ws_segs, &cand_segs) {
        return SafeFileCheck::Unsafe("workspace_root_protected");
    }
    if !segments_strictly_inside(&ws_segs, &cand_segs) {
        return SafeFileCheck::OutsideWorkspace;
    }

    // Walk every component below `workspace_root` using `symlink_metadata` so neither the target
    // nor any intermediate directory can be a symlink / junction escaping the workspace.
    let rel_posix = to_posix_rel(workspace_root, candidate_abs);
    if rel_posix.is_empty() || rel_posix == "." || has_parent_traversal_segment(&rel_posix) {
        return SafeFileCheck::Unsafe("invalid_relative_path");
    }
    let rel_parts: Vec<&str> = rel_posix
        .split('/')
        .filter(|s| !s.is_empty() && *s != ".")
        .collect();
    if rel_parts.is_empty() {
        return SafeFileCheck::Unsafe("workspace_root_protected");
    }

    let mut cur = workspace_root.to_path_buf();
    for (idx, part) in rel_parts.iter().enumerate() {
        cur.push(part);
        let is_last = idx + 1 == rel_parts.len();
        let meta = match fs::symlink_metadata(&cur) {
            Ok(m) => m,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                return SafeFileCheck::Missing;
            }
            Err(_) => return SafeFileCheck::Unsafe("unreadable_metadata"),
        };
        if meta.file_type().is_symlink() {
            return SafeFileCheck::Unsafe("symlink_protected");
        }
        if is_last {
            if !meta.is_file() {
                return SafeFileCheck::Unsafe("not_regular_file");
            }
            let Ok(real_file) = fs::canonicalize(&cur) else {
                return SafeFileCheck::Unsafe("canonicalize_failed");
            };
            let real_ws_segs = path_comparable_segments(real_workspace);
            let real_file_segs = path_comparable_segments(&real_file);
            if segments_equal(&real_ws_segs, &real_file_segs) {
                return SafeFileCheck::Unsafe("workspace_root_protected");
            }
            if !segments_strictly_inside(&real_ws_segs, &real_file_segs) {
                return SafeFileCheck::Unsafe("symlink_escape_blocked");
            }
            let clean_abs = PathBuf::from(strip_windows_verbatim_prefix(
                &real_file.to_string_lossy(),
            ));
            let canonical_key = path_lookup_key(&real_file);
            return SafeFileCheck::Safe {
                abs_path: clean_abs,
                canonical_key,
                size_bytes: meta.len(),
            };
        } else if !meta.is_dir() {
            return SafeFileCheck::Unsafe("invalid_parent_component");
        }
    }

    SafeFileCheck::Unsafe("invalid_path")
}

struct SessionDeletePlan {
    preview: OmicWorkDeleteFilesPreview,
    real_workspace: Option<PathBuf>,
    protected_dirs: HashSet<String>,
}

fn collect_other_sessions_references(
    conn: &Connection,
    exclude_session_id: &str,
) -> Result<(HashSet<String>, HashSet<String>)> {
    let mut project_ws_map: HashMap<String, String> = HashMap::new();
    for proj in load_all_project_rows(conn)? {
        project_ws_map.insert(proj.id, proj.workspace_path);
    }

    let mut stmt = conn.prepare(
        "SELECT project_id, workspace_path, task_dir, assets_json, results_json
         FROM omicwork_sessions
         WHERE id != ?1",
    )?;
    let rows = stmt.query_map(params![exclude_session_id], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, Option<String>>(2)?,
            row.get::<_, String>(3)?,
            row.get::<_, String>(4)?,
        ))
    })?;

    let mut shared_file_keys: HashSet<String> = HashSet::new();
    let mut protected_dirs: HashSet<String> = HashSet::new();

    let mut record_ref_path = |ws_opt: Option<&Path>, raw_path: &str| {
        let trimmed = raw_path.trim();
        if trimmed.is_empty() || trimmed.contains('\0') {
            return;
        }
        let cand_opt = if is_absolute_or_rooted(trimmed) {
            normalize_workspace_path(trimmed).ok().map(PathBuf::from)
        } else if let Some(ws) = ws_opt {
            if !has_parent_traversal_segment(trimmed) {
                Some(from_posix_rel(ws, trimmed))
            } else {
                None
            }
        } else {
            None
        };
        if let Some(cand) = cand_opt {
            shared_file_keys.insert(path_lookup_key(&cand));
            if let Ok(real) = fs::canonicalize(&cand) {
                shared_file_keys.insert(path_lookup_key(&real));
            }
        }
    };

    for row in rows {
        let (project_id, ws_raw, task_dir_opt, assets_raw, results_raw) = row?;
        let eff_ws = if !ws_raw.trim().is_empty() {
            ws_raw
        } else {
            project_ws_map
                .get(&project_id)
                .cloned()
                .unwrap_or_default()
        };
        let ws_path_buf = if eff_ws.trim().is_empty() {
            None
        } else {
            Some(PathBuf::from(&eff_ws))
        };
        let ws_opt = ws_path_buf.as_deref();

        // Protect any other session's task_dir and its ancestor directories inside workspace
        if let (Some(ws), Some(td)) = (ws_opt, task_dir_opt.as_deref().map(str::trim).filter(|s| !s.is_empty())) {
            if !has_parent_traversal_segment(td) {
                let mut td_path = from_posix_rel(ws, td);
                let ws_key = path_lookup_key(ws);
                loop {
                    let key = path_lookup_key(&td_path);
                    protected_dirs.insert(key.clone());
                    if let Ok(real_td) = fs::canonicalize(&td_path) {
                        protected_dirs.insert(path_lookup_key(&real_td));
                    }
                    if key == ws_key {
                        break;
                    }
                    match td_path.parent() {
                        Some(parent) if parent != td_path => td_path = parent.to_path_buf(),
                        _ => break,
                    }
                }
            }
        }

        let assets: Vec<BioAssetItem> = serde_json::from_str(&assets_raw).unwrap_or_default();
        for a in &assets {
            record_ref_path(ws_opt, &a.path);
        }
        let results: Vec<ResultItem> = serde_json::from_str(&results_raw).unwrap_or_default();
        for r in &results {
            for ev in &r.evidences {
                record_ref_path(ws_opt, &ev.path);
            }
        }
    }

    Ok((shared_file_keys, protected_dirs))
}

fn build_session_delete_plan(conn: &Connection, session_id: &str) -> Result<SessionDeletePlan> {
    let rec = load_session_record(conn, session_id)?
        .ok_or_else(|| anyhow!("OmicWork session '{}' not found.", session_id))?;

    let effective_ws_str = if !rec.workspace_path.trim().is_empty() {
        rec.workspace_path.clone()
    } else {
        load_project_row_by_id(conn, &rec.project_id)?
            .map(|p| p.workspace_path)
            .unwrap_or_default()
    };
    let workspace_opt = if effective_ws_str.trim().is_empty() {
        None
    } else {
        Some(effective_ws_str.clone())
    };
    let session_title = if !rec.title.trim().is_empty() {
        rec.title.clone()
    } else if !rec.goal_title.trim().is_empty() {
        rec.goal_title.clone()
    } else {
        rec.id.clone()
    };

    let (shared_file_keys, protected_dirs) = collect_other_sessions_references(conn, &rec.id)?;

    let real_workspace = workspace_opt.as_deref().and_then(|ws| {
        let p = Path::new(ws);
        if p.is_dir() {
            fs::canonicalize(p)
                .ok()
                .map(|c| PathBuf::from(strip_windows_verbatim_prefix(&c.to_string_lossy())))
        } else {
            None
        }
    });

    let mut deletable_files: Vec<OmicWorkDeleteFileCandidate> = Vec::new();
    let mut skipped_files: Vec<OmicWorkDeleteSkippedFile> = Vec::new();
    let mut seen_deletable_keys: HashSet<String> = HashSet::new();
    let mut total_deletable_bytes: u64 = 0;
    let mut skipped_shared_count: usize = 0;
    let mut skipped_external_count: usize = 0;
    let mut skipped_missing_count: usize = 0;
    let mut skipped_unsafe_count: usize = 0;

    for asset in &rec.assets {
        let raw_path = asset.path.trim();
        if raw_path.is_empty() {
            skipped_unsafe_count += 1;
            skipped_files.push(OmicWorkDeleteSkippedFile {
                path: asset.name.clone(),
                reason: "empty_path".to_string(),
            });
            continue;
        }
        if asset.external {
            skipped_external_count += 1;
            skipped_files.push(OmicWorkDeleteSkippedFile {
                path: raw_path.to_string(),
                reason: "external_outside_workspace".to_string(),
            });
            continue;
        }
        if raw_path.contains('\0') || has_parent_traversal_segment(raw_path) {
            skipped_unsafe_count += 1;
            skipped_files.push(OmicWorkDeleteSkippedFile {
                path: raw_path.to_string(),
                reason: "path_traversal_blocked".to_string(),
            });
            continue;
        }

        let (Some(ws_str), Some(ref real_ws)) = (workspace_opt.as_deref(), real_workspace.as_ref())
        else {
            skipped_external_count += 1;
            skipped_files.push(OmicWorkDeleteSkippedFile {
                path: raw_path.to_string(),
                reason: "workspace_unavailable".to_string(),
            });
            continue;
        };
        let ws_path = Path::new(ws_str);

        let cand_abs_raw = if is_absolute_or_rooted(raw_path) {
            match normalize_workspace_path(raw_path) {
                Ok(norm) => PathBuf::from(norm),
                Err(_) => {
                    skipped_unsafe_count += 1;
                    skipped_files.push(OmicWorkDeleteSkippedFile {
                        path: raw_path.to_string(),
                        reason: "invalid_path".to_string(),
                    });
                    continue;
                }
            }
        } else {
            from_posix_rel(ws_path, raw_path)
        };

        let lexical_key = path_lookup_key(&cand_abs_raw);
        if shared_file_keys.contains(&lexical_key) {
            skipped_shared_count += 1;
            skipped_files.push(OmicWorkDeleteSkippedFile {
                path: raw_path.to_string(),
                reason: "shared_with_other_session".to_string(),
            });
            continue;
        }

        // Map candidate into canonical `real_ws` so Windows 8.3 short paths or macOS `/var -> /private/var`
        // never mismatch while still enforcing strict workspace containment & symlink checks below `real_ws`.
        let ws_segs = path_comparable_segments(ws_path);
        let real_ws_segs = path_comparable_segments(real_ws);
        let cand_raw_segs = path_comparable_segments(&cand_abs_raw);
        let cand_under_real_ws = if segments_equal(&ws_segs, &cand_raw_segs)
            || segments_equal(&real_ws_segs, &cand_raw_segs)
        {
            real_ws.to_path_buf()
        } else if segments_strictly_inside(&ws_segs, &cand_raw_segs) {
            let rel = to_posix_rel(ws_path, &cand_abs_raw);
            from_posix_rel(real_ws, &rel)
        } else if segments_strictly_inside(&real_ws_segs, &cand_raw_segs) {
            cand_abs_raw.clone()
        } else {
            skipped_external_count += 1;
            skipped_files.push(OmicWorkDeleteSkippedFile {
                path: raw_path.to_string(),
                reason: "outside_workspace".to_string(),
            });
            continue;
        };

        let real_lexical_key = path_lookup_key(&cand_under_real_ws);
        if shared_file_keys.contains(&real_lexical_key) {
            skipped_shared_count += 1;
            skipped_files.push(OmicWorkDeleteSkippedFile {
                path: raw_path.to_string(),
                reason: "shared_with_other_session".to_string(),
            });
            continue;
        }

        match verify_strict_regular_file_in_workspace(real_ws, real_ws, &cand_under_real_ws) {
            SafeFileCheck::Missing => {
                skipped_missing_count += 1;
                skipped_files.push(OmicWorkDeleteSkippedFile {
                    path: raw_path.to_string(),
                    reason: "file_missing".to_string(),
                });
            }
            SafeFileCheck::OutsideWorkspace => {
                skipped_external_count += 1;
                skipped_files.push(OmicWorkDeleteSkippedFile {
                    path: raw_path.to_string(),
                    reason: "outside_workspace".to_string(),
                });
            }
            SafeFileCheck::Unsafe(reason) => {
                skipped_unsafe_count += 1;
                skipped_files.push(OmicWorkDeleteSkippedFile {
                    path: raw_path.to_string(),
                    reason: reason.to_string(),
                });
            }
            SafeFileCheck::Safe {
                abs_path,
                canonical_key,
                size_bytes,
            } => {
                if shared_file_keys.contains(&canonical_key) {
                    skipped_shared_count += 1;
                    skipped_files.push(OmicWorkDeleteSkippedFile {
                        path: raw_path.to_string(),
                        reason: "shared_with_other_session".to_string(),
                    });
                    continue;
                }
                if !seen_deletable_keys.insert(canonical_key) {
                    continue;
                }
                let display_rel = to_posix_rel(real_ws, &abs_path);
                let display_path = if display_rel.is_empty() || display_rel.starts_with("..") {
                    raw_path.to_string()
                } else {
                    display_rel
                };
                total_deletable_bytes = total_deletable_bytes.saturating_add(size_bytes);
                deletable_files.push(OmicWorkDeleteFileCandidate {
                    asset_id: asset.id.clone(),
                    path: display_path,
                    abs_path: abs_path.to_string_lossy().into_owned(),
                    size_bytes,
                    category: asset.category.clone(),
                    role: asset.role.clone(),
                });
            }
        }
    }

    deletable_files.sort_by(|a, b| a.path.to_lowercase().cmp(&b.path.to_lowercase()));
    let total_deletable_count = deletable_files.len();

    Ok(SessionDeletePlan {
        preview: OmicWorkDeleteFilesPreview {
            session_id: rec.id,
            session_title,
            workspace: workspace_opt,
            deletable_files,
            total_deletable_count,
            total_deletable_bytes,
            skipped_shared_count,
            skipped_external_count,
            skipped_missing_count,
            skipped_unsafe_count,
            skipped_files,
        },
        real_workspace,
        protected_dirs,
    })
}

fn cleanup_empty_subdirs(
    real_workspace: &Path,
    candidate_parents: &HashSet<PathBuf>,
    protected_dirs: &HashSet<String>,
) -> usize {
    let real_ws_segs = path_comparable_segments(real_workspace);
    let real_ws_key = path_lookup_key(real_workspace);

    let mut dirs: Vec<PathBuf> = candidate_parents.iter().cloned().collect();
    // Sort deepest directories first so child empty dirs are pruned before their parents.
    dirs.sort_by(|a, b| {
        path_comparable_segments(b)
            .len()
            .cmp(&path_comparable_segments(a).len())
    });

    let mut removed_count: usize = 0;
    for start_dir in dirs {
        let mut current = start_dir;
        loop {
            let cur_key = path_lookup_key(&current);
            if cur_key == real_ws_key || protected_dirs.contains(&cur_key) {
                break;
            }
            let Ok(meta) = fs::symlink_metadata(&current) else {
                break;
            };
            if meta.file_type().is_symlink() || !meta.is_dir() {
                break;
            }
            let Ok(real_cur) = fs::canonicalize(&current) else {
                break;
            };
            let real_cur_key = path_lookup_key(&real_cur);
            if real_cur_key == real_ws_key || protected_dirs.contains(&real_cur_key) {
                break;
            }
            let real_cur_segs = path_comparable_segments(&real_cur);
            if !segments_strictly_inside(&real_ws_segs, &real_cur_segs) {
                break;
            }

            let is_empty = match fs::read_dir(&current) {
                Ok(mut it) => it.next().is_none(),
                Err(_) => false,
            };
            if !is_empty {
                break;
            }

            // `remove_dir` is inherently safe: OS refuses to remove any non-empty directory.
            if fs::remove_dir(&current).is_ok() {
                removed_count += 1;
                match current.parent() {
                    Some(parent) if parent != current => current = parent.to_path_buf(),
                    _ => break,
                }
            } else {
                break;
            }
        }
    }
    removed_count
}

pub fn preview_session_delete_files(
    conn: &Connection,
    session_id: &str,
) -> Result<OmicWorkDeleteFilesPreview> {
    let plan = build_session_delete_plan(conn, session_id)?;
    Ok(plan.preview)
}

pub fn delete_session_with_options(
    conn: &Connection,
    session_id: &str,
    delete_files: bool,
) -> Result<OmicWorkDeleteSessionResult> {
    if !delete_files {
        let affected = conn.execute(
            "DELETE FROM omicwork_sessions WHERE id = ?1",
            params![session_id],
        )?;
        if affected == 0 {
            return Err(anyhow!("OmicWork session '{}' not found.", session_id));
        }
        return Ok(OmicWorkDeleteSessionResult {
            session_id: session_id.to_string(),
            delete_files: false,
            deleted_file_count: 0,
            deleted_bytes: 0,
            removed_empty_dirs: 0,
            skipped_files: Vec::new(),
            failed_files: Vec::new(),
        });
    }

    let plan = build_session_delete_plan(conn, session_id)?;
    let mut deleted_file_count: usize = 0;
    let mut deleted_bytes: u64 = 0;
    let mut skipped_files = plan.preview.skipped_files.clone();
    let mut failed_files: Vec<OmicWorkDeleteSkippedFile> = Vec::new();
    let mut candidate_empty_dirs: HashSet<PathBuf> = HashSet::new();

    if let Some(ref real_ws) = plan.real_workspace {
        for candidate in &plan.preview.deletable_files {
            let cand_path = PathBuf::from(&candidate.abs_path);
            // Re-verify right before unlink (TOCTOU symlink/boundary guard)
            match verify_strict_regular_file_in_workspace(real_ws, real_ws, &cand_path) {
                SafeFileCheck::Safe {
                    abs_path,
                    size_bytes,
                    ..
                } => match fs::remove_file(&abs_path) {
                    Ok(()) => {
                        deleted_file_count += 1;
                        deleted_bytes = deleted_bytes.saturating_add(size_bytes);
                        if let Some(parent) = abs_path.parent() {
                            candidate_empty_dirs.insert(parent.to_path_buf());
                        }
                    }
                    Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                        skipped_files.push(OmicWorkDeleteSkippedFile {
                            path: candidate.path.clone(),
                            reason: "file_missing".to_string(),
                        });
                    }
                    Err(err) => {
                        failed_files.push(OmicWorkDeleteSkippedFile {
                            path: candidate.path.clone(),
                            reason: err.to_string(),
                        });
                    }
                },
                SafeFileCheck::Missing => {
                    skipped_files.push(OmicWorkDeleteSkippedFile {
                        path: candidate.path.clone(),
                        reason: "file_missing".to_string(),
                    });
                }
                SafeFileCheck::OutsideWorkspace => {
                    skipped_files.push(OmicWorkDeleteSkippedFile {
                        path: candidate.path.clone(),
                        reason: "outside_workspace".to_string(),
                    });
                }
                SafeFileCheck::Unsafe(reason) => {
                    skipped_files.push(OmicWorkDeleteSkippedFile {
                        path: candidate.path.clone(),
                        reason: reason.to_string(),
                    });
                }
            }
        }
    }

    let removed_empty_dirs = if let Some(ref real_ws) = plan.real_workspace {
        if !candidate_empty_dirs.is_empty() {
            cleanup_empty_subdirs(real_ws, &candidate_empty_dirs, &plan.protected_dirs)
        } else {
            0
        }
    } else {
        0
    };

    let affected = conn.execute(
        "DELETE FROM omicwork_sessions WHERE id = ?1",
        params![session_id],
    )?;
    if affected == 0 {
        return Err(anyhow!("OmicWork session '{}' not found.", session_id));
    }

    Ok(OmicWorkDeleteSessionResult {
        session_id: session_id.to_string(),
        delete_files: true,
        deleted_file_count,
        deleted_bytes,
        removed_empty_dirs,
        skipped_files,
        failed_files,
    })
}

pub fn delete_session(conn: &Connection, session_id: &str) -> Result<()> {
    delete_session_with_options(conn, session_id, false)?;
    Ok(())
}

pub fn get_session_detail_opt(
    conn: &Connection,
    session_id: &str,
) -> Result<Option<OmicWorkSessionDetail>> {
    let Some(mut rec) = load_session_record(conn, session_id)? else {
        return Ok(None);
    };
    if refresh_asset_stats(&mut rec) {
        save_session_record(conn, &rec)?;
    }
    Ok(Some(build_session_detail(conn, &rec)?))
}

pub fn get_session_detail(conn: &Connection, session_id: &str) -> Result<OmicWorkSessionDetail> {
    get_session_detail_opt(conn, session_id)?
        .ok_or_else(|| anyhow!("OmicWork session '{}' not found.", session_id))
}

pub fn status_upsert_opt(
    conn: &Connection,
    input: StatusInput,
) -> Result<Option<OmicWorkSessionDetail>> {
    let safe_id = validate_session_id(&input.conversation_id)?;
    let should_init = input.initialize_if_missing.unwrap_or(true);
    let exists = load_session_record(conn, &safe_id)?.is_some();

    if !exists && !should_init {
        return Ok(None);
    }

    let mut rec = ensure_session_record(
        conn,
        &safe_id,
        input.workspace.as_deref(),
        input.task_dir.as_deref(),
        input.goal_title.as_deref(),
        input.goal_summary.as_deref(),
        input.language.as_deref(),
        input.harness.as_deref(),
        true,
    )?;

    if let Some(ref ack_ids) = input.acknowledge_feedback_ids {
        if !ack_ids.is_empty() {
            let now = now_iso_ms();
            let ack_set: HashSet<&str> = ack_ids.iter().map(String::as_str).collect();
            let mut changed = false;
            for item in &mut rec.pending_feedback {
                if item.consumed_at.is_none() && ack_set.contains(item.id.as_str()) {
                    item.consumed_at = Some(now.clone());
                    changed = true;
                }
            }
            if changed {
                rec.updated_at = now;
                save_session_record(conn, &rec)?;
            }
        }
    }

    Ok(Some(build_session_detail(conn, &rec)?))
}

pub fn status_upsert(conn: &Connection, input: StatusInput) -> Result<OmicWorkSessionDetail> {
    let conv_id = input.conversation_id.clone();
    status_upsert_opt(conn, input)?.ok_or_else(|| {
        anyhow!(
            "No OmicWork session found for conversation \"{}\".",
            conv_id.trim()
        )
    })
}

pub fn propose_decision(
    conn: &Connection,
    input: ProposeDecisionInput,
) -> Result<(OmicWorkSessionDetail, DecisionNode)> {
    if input.options.len() < 2 || input.options.len() > 4 {
        return Err(anyhow!("A decision must provide between 2 and 4 options."));
    }
    let title = input.title.trim();
    if title.is_empty() {
        return Err(anyhow!("Decision title must be non-empty."));
    }

    let mut rec = ensure_session_record(
        conn,
        &input.conversation_id,
        input.workspace.as_deref(),
        input.task_dir.as_deref(),
        input.goal_title.as_deref(),
        input.goal_summary.as_deref(),
        input.language.as_deref(),
        input.harness.as_deref(),
        true,
    )?;

    let now = now_iso_ms();
    let default_letters = ["A", "B", "C", "D"];
    let mut seen_ids: HashSet<String> = HashSet::new();
    let mut options: Vec<DecisionOption> = Vec::with_capacity(input.options.len());

    for (idx, opt) in input.options.iter().enumerate() {
        let id = opt
            .id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| s.to_ascii_uppercase())
            .unwrap_or_else(|| {
                default_letters
                    .get(idx)
                    .map(|s| (*s).to_string())
                    .unwrap_or_else(|| format!("OPT{}", idx + 1))
            });
        if !seen_ids.insert(id.clone()) {
            return Err(anyhow!("Duplicate decision option ID: \"{}\"", id));
        }
        options.push(DecisionOption {
            id,
            label: opt.label.trim().to_string(),
            summary: opt.summary.trim().to_string(),
            pros: opt
                .pros
                .iter()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect(),
            cons: opt
                .cons
                .iter()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect(),
            impact: opt.impact.trim().to_string(),
        });
    }

    let recommended_option = if let Some(ref rec_opt) = input.recommended_option {
        let trimmed = rec_opt.trim();
        if trimmed.is_empty() {
            None
        } else {
            let matched = match_option_id(&options, trimmed).ok_or_else(|| {
                let valid = options
                    .iter()
                    .map(|o| o.id.as_str())
                    .collect::<Vec<_>>()
                    .join(", ");
                anyhow!(
                    "recommendedOption \"{}\" does not match provided options ({}).",
                    trimmed,
                    valid
                )
            })?;
            Some(matched)
        }
    } else {
        None
    };

    let requested_id = input
        .decision_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(normalize_node_id);

    let rationale = input
        .recommendation_rationale
        .as_deref()
        .map(str::trim)
        .unwrap_or("")
        .to_string();

    let decision = if let Some(ref req_id) = requested_id {
        if let Some(existing) = rec.decisions.iter_mut().find(|d| d.id == *req_id) {
            existing.title = title.to_string();
            existing.background = input.background.trim().to_string();
            existing.options = options;
            existing.recommended_option = recommended_option;
            existing.recommendation_rationale = rationale;
            existing.updated_at = now.clone();
            existing.clone()
        } else {
            let node = DecisionNode {
                id: req_id.clone(),
                slug: slugify(title, 48),
                title: title.to_string(),
                background: input.background.trim().to_string(),
                status: "pending_human".to_string(),
                options,
                recommended_option,
                recommendation_rationale: rationale,
                selected_option: None,
                human_note: String::new(),
                change_request: None,
                change_requested_at: None,
                created_at: now.clone(),
                updated_at: now.clone(),
                decided_at: None,
                revisions: Vec::new(),
            };
            rec.decisions.push(node.clone());
            node
        }
    } else {
        let existing_ids: Vec<String> = rec.decisions.iter().map(|d| d.id.clone()).collect();
        let id = next_node_id('D', &existing_ids);
        let node = DecisionNode {
            id,
            slug: slugify(title, 48),
            title: title.to_string(),
            background: input.background.trim().to_string(),
            status: "pending_human".to_string(),
            options,
            recommended_option,
            recommendation_rationale: rationale,
            selected_option: None,
            human_note: String::new(),
            change_request: None,
            change_requested_at: None,
            created_at: now.clone(),
            updated_at: now.clone(),
            decided_at: None,
            revisions: Vec::new(),
        };
        rec.decisions.push(node.clone());
        node
    };

    rec.updated_at = now.clone();
    rec.last_mcp_activity_at = Some(now);
    save_session_record(conn, &rec)?;
    let detail = build_session_detail(conn, &rec)?;
    Ok((detail, decision))
}

pub fn submit_decision(
    conn: &Connection,
    input: SubmitDecisionInput,
    source: &str,
) -> Result<(OmicWorkSessionDetail, DecisionNode, Vec<String>, Vec<String>)> {
    let safe_id = validate_session_id(&input.conversation_id)?;
    let mut rec = load_session_record(conn, &safe_id)?.ok_or_else(|| {
        anyhow!(
            "No OmicWork session found for conversation \"{}\". Initialize it first.",
            safe_id
        )
    })?;

    if let Some(ws) = input.workspace.as_deref().filter(|s| !s.trim().is_empty()) {
        let (proj, _) =
            resolve_or_create_project_row(conn, Some(ws), Some(&rec.project_id), None)?;
        rec.project_id = proj.id;
        rec.workspace_path = proj.workspace_path;
    }

    let target_id = normalize_node_id(&input.decision_id);
    let decision_idx = rec
        .decisions
        .iter()
        .position(|d| d.id == target_id)
        .ok_or_else(|| anyhow!("Decision \"{}\" not found.", target_id))?;

    let matched_option_id =
        match_option_id(&rec.decisions[decision_idx].options, &input.selected_option).ok_or_else(
            || {
                let valid = rec.decisions[decision_idx]
                    .options
                    .iter()
                    .map(|o| o.id.as_str())
                    .collect::<Vec<_>>()
                    .join(", ");
                anyhow!(
                    "Invalid option \"{}\" for decision {}. Valid options: {}.",
                    input.selected_option,
                    target_id,
                    valid
                )
            },
        )?;

    let matched_option_label = rec.decisions[decision_idx]
        .options
        .iter()
        .find(|o| o.id == matched_option_id)
        .map(|o| o.label.clone())
        .unwrap_or_else(|| matched_option_id.clone());

    let now = now_iso_ms();
    let prev_selected = rec.decisions[decision_idx].selected_option.clone();
    let option_changed = prev_selected.as_deref() != Some(matched_option_id.as_str());

    let decision_snapshot = {
        let decision = &mut rec.decisions[decision_idx];
        decision.selected_option = Some(matched_option_id.clone());
        decision.status = "decided".to_string();
        decision.change_request = None;
        decision.change_requested_at = None;
        if let Some(ref note) = input.human_note {
            decision.human_note = note.trim().to_string();
        }
        decision.decided_at = Some(now.clone());
        decision.updated_at = now.clone();
        decision.revisions.push(DecisionRevision {
            previous_option: prev_selected.clone(),
            new_option: Some(matched_option_id.clone()),
            status_after: Some("decided".to_string()),
            note: if decision.human_note.is_empty() {
                None
            } else {
                Some(decision.human_note.clone())
            },
            feedback: None,
            changed_at: now.clone(),
            source: source.to_string(),
        });
        decision.clone()
    };

    let (stale_result_ids, stale_asset_ids) = if option_changed {
        mark_downstream_stale(
            &rec.decisions,
            &mut rec.results,
            &mut rec.assets,
            &rec.language,
            &decision_snapshot.id,
            prev_selected.as_deref(),
            Some(&matched_option_id),
            None,
            &now,
        )
    } else {
        (Vec::new(), Vec::new())
    };

    if source == "ui" {
        let summary = if rec.language.eq_ignore_ascii_case("en-US") {
            format!(
                "Decision {} ({}) confirmed as Option {} ({})",
                decision_snapshot.id, decision_snapshot.title, matched_option_id, matched_option_label
            )
        } else {
            format!(
                "决策 {}（{}）已拍板选择方案 {}（{}）",
                decision_snapshot.id, decision_snapshot.title, matched_option_id, matched_option_label
            )
        };
        let mut detail_parts = Vec::new();
        if let Some(ref prev) = prev_selected {
            if prev != &matched_option_id {
                detail_parts.push(format!("选项变更: {} -> {}", prev, matched_option_id));
            }
        }
        if !decision_snapshot.human_note.is_empty() {
            detail_parts.push(format!("批注: {}", decision_snapshot.human_note));
        }
        rec.pending_feedback.push(PendingFeedbackItem {
            id: format!("fb_{}", Uuid::new_v4().simple()),
            kind: "decision_submitted".to_string(),
            target_id: decision_snapshot.id.clone(),
            summary,
            detail: detail_parts.join("；"),
            stale_result_ids: stale_result_ids.clone(),
            stale_asset_ids: stale_asset_ids.clone(),
            created_at: now.clone(),
            consumed_at: None,
        });
    } else if source == "tool" {
        // Consume any unconsumed UI feedback targeting this decision
        for fb in &mut rec.pending_feedback {
            if fb.consumed_at.is_none()
                && fb.target_id == decision_snapshot.id
                && matches!(fb.kind.as_str(), "decision_submitted" | "needs_changes")
            {
                fb.consumed_at = Some(now.clone());
            }
        }
        rec.last_mcp_activity_at = Some(now.clone());
    }

    rec.updated_at = now;
    save_session_record(conn, &rec)?;
    let detail = build_session_detail(conn, &rec)?;
    Ok((detail, decision_snapshot, stale_result_ids, stale_asset_ids))
}

pub fn request_decision_change(
    conn: &Connection,
    session_id: &str,
    decision_id: &str,
    feedback: &str,
    new_option: Option<&str>,
    source: &str,
) -> Result<(OmicWorkSessionDetail, DecisionNode, Vec<String>, Vec<String>)> {
    let safe_id = validate_session_id(session_id)?;
    let clean_feedback = feedback.trim();
    if clean_feedback.is_empty() {
        return Err(anyhow!("feedback must be a non-empty string."));
    }

    let mut rec = load_session_record(conn, &safe_id)?
        .ok_or_else(|| anyhow!("No OmicWork session found for conversation \"{}\".", safe_id))?;

    let target_id = normalize_node_id(decision_id);
    let decision_idx = rec
        .decisions
        .iter()
        .position(|d| d.id == target_id)
        .ok_or_else(|| anyhow!("Decision \"{}\" not found.", target_id))?;

    let prev_selected = rec.decisions[decision_idx].selected_option.clone();
    let mut next_selected = prev_selected.clone();

    if let Some(opt_raw) = new_option.map(str::trim).filter(|s| !s.is_empty()) {
        let matched = match_option_id(&rec.decisions[decision_idx].options, opt_raw).ok_or_else(
            || {
                let valid = rec.decisions[decision_idx]
                    .options
                    .iter()
                    .map(|o| o.id.as_str())
                    .collect::<Vec<_>>()
                    .join(", ");
                anyhow!(
                    "Invalid newOption \"{}\" for decision {}. Valid options: {}.",
                    opt_raw,
                    target_id,
                    valid
                )
            },
        )?;
        next_selected = Some(matched);
    }

    let now = now_iso_ms();
    let decision_snapshot = {
        let decision = &mut rec.decisions[decision_idx];
        decision.selected_option = next_selected.clone();
        decision.status = "needs_changes".to_string();
        decision.change_request = Some(clean_feedback.to_string());
        decision.change_requested_at = Some(now.clone());
        decision.updated_at = now.clone();
        decision.revisions.push(DecisionRevision {
            previous_option: prev_selected.clone(),
            new_option: next_selected.clone(),
            status_after: Some("needs_changes".to_string()),
            note: None,
            feedback: Some(clean_feedback.to_string()),
            changed_at: now.clone(),
            source: source.to_string(),
        });
        decision.clone()
    };

    let (stale_result_ids, stale_asset_ids) = mark_downstream_stale(
        &rec.decisions,
        &mut rec.results,
        &mut rec.assets,
        &rec.language,
        &decision_snapshot.id,
        prev_selected.as_deref(),
        next_selected.as_deref(),
        Some(clean_feedback),
        &now,
    );

    let summary = if rec.language.eq_ignore_ascii_case("en-US") {
        format!(
            "Decision {} ({}) marked Needs changes",
            decision_snapshot.id, decision_snapshot.title
        )
    } else {
        format!(
            "决策 {}（{}）提交了待修改意见 (Needs changes)",
            decision_snapshot.id, decision_snapshot.title
        )
    };
    let mut detail_text = clean_feedback.to_string();
    if next_selected != prev_selected {
        if let Some(ref opt) = next_selected {
            detail_text = format!(
                "{}（建议切换至方案 {}）",
                clean_feedback, opt
            );
        }
    }

    rec.pending_feedback.push(PendingFeedbackItem {
        id: format!("fb_{}", Uuid::new_v4().simple()),
        kind: "needs_changes".to_string(),
        target_id: decision_snapshot.id.clone(),
        summary,
        detail: detail_text,
        stale_result_ids: stale_result_ids.clone(),
        stale_asset_ids: stale_asset_ids.clone(),
        created_at: now.clone(),
        consumed_at: None,
    });

    rec.updated_at = now;
    save_session_record(conn, &rec)?;
    let detail = build_session_detail(conn, &rec)?;
    Ok((detail, decision_snapshot, stale_result_ids, stale_asset_ids))
}

pub fn update_goal(
    conn: &Connection,
    session_id: &str,
    title: &str,
    summary: &str,
    source: &str,
) -> Result<OmicWorkSessionDetail> {
    let safe_id = validate_session_id(session_id)?;
    let mut rec = load_session_record(conn, &safe_id)?
        .ok_or_else(|| anyhow!("OmicWork session '{}' not found.", safe_id))?;

    let now = now_iso_ms();
    let clean_title = title.trim().to_string();
    let clean_summary = summary.trim().to_string();
    rec.goal_title = clean_title.clone();
    rec.goal_summary = clean_summary.clone();
    if rec.title.trim().is_empty() && !clean_title.is_empty() {
        rec.title = clean_title.clone();
    }
    rec.updated_at = now.clone();

    if source == "ui" {
        let fb_summary = if rec.language.eq_ignore_ascii_case("en-US") {
            format!("Analysis goal updated: {}", clean_title)
        } else {
            format!("分析目标已更新：{}", clean_title)
        };
        rec.pending_feedback.push(PendingFeedbackItem {
            id: format!("fb_{}", Uuid::new_v4().simple()),
            kind: "goal_updated".to_string(),
            target_id: "GOAL".to_string(),
            summary: fb_summary,
            detail: clean_summary,
            stale_result_ids: Vec::new(),
            stale_asset_ids: Vec::new(),
            created_at: now,
            consumed_at: None,
        });
    } else if source == "tool" {
        rec.last_mcp_activity_at = Some(now);
    }

    save_session_record(conn, &rec)?;
    build_session_detail(conn, &rec)
}

pub fn register_assets(
    conn: &Connection,
    input: RegisterAssetInput,
) -> Result<(OmicWorkSessionDetail, Vec<BioAssetItem>)> {
    let mut items: Vec<RegisterAssetItemInput> = Vec::new();
    if let Some(ref p) = input.path {
        if !p.trim().is_empty() {
            items.push(RegisterAssetItemInput {
                path: p.clone(),
                category: input.category.clone(),
                role: input.role.clone(),
                description: input.description.clone(),
                depends_on: input.depends_on.clone(),
            });
        }
    }
    if let Some(ref batch) = input.assets {
        items.extend(batch.iter().cloned());
    }
    if items.is_empty() {
        return Err(anyhow!(
            "Provide either `path` or a non-empty `assets` array to register."
        ));
    }

    let mut rec = ensure_session_record(
        conn,
        &input.conversation_id,
        input.workspace.as_deref(),
        input.task_dir.as_deref(),
        None,
        None,
        None,
        input.harness.as_deref(),
        true,
    )?;

    let now = now_iso_ms();
    let mut registered = Vec::with_capacity(items.len());
    for item in &items {
        let asset = upsert_asset_internal(&mut rec, item, "agent", &now)?;
        registered.push(asset);
    }

    rec.updated_at = now.clone();
    rec.last_mcp_activity_at = Some(now);
    save_session_record(conn, &rec)?;
    let detail = build_session_detail(conn, &rec)?;
    Ok((detail, registered))
}

pub fn publish_milestone(
    conn: &Connection,
    input: PublishMilestoneInput,
) -> Result<(OmicWorkSessionDetail, ResultItem)> {
    let title = input.title.trim();
    if title.is_empty() {
        return Err(anyhow!("Milestone title must be non-empty."));
    }

    let mut rec = ensure_session_record(
        conn,
        &input.conversation_id,
        input.workspace.as_deref(),
        input.task_dir.as_deref(),
        input.goal_title.as_deref(),
        input.goal_summary.as_deref(),
        input.language.as_deref(),
        input.harness.as_deref(),
        true,
    )?;

    let requested_id = input
        .milestone_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(normalize_node_id);

    let existing_idx = requested_id
        .as_ref()
        .and_then(|rid| rec.results.iter().position(|r| r.id == *rid));

    let id = existing_idx
        .map(|i| rec.results[i].id.clone())
        .or(requested_id)
        .unwrap_or_else(|| {
            let existing_ids: Vec<String> = rec.results.iter().map(|r| r.id.clone()).collect();
            next_node_id('R', &existing_ids)
        });

    let mut depends_on: Vec<String> = Vec::new();
    if let Some(ref raw_deps) = input.depends_on {
        for dep in raw_deps {
            let norm = normalize_node_id(dep);
            if !norm.is_empty() && !depends_on.contains(&norm) {
                depends_on.push(norm);
            }
        }
    }

    // DAG cycle detection across results
    let mut candidate_nodes: Vec<(String, Vec<String>)> = rec
        .results
        .iter()
        .filter(|r| r.id != id)
        .map(|r| (r.id.clone(), r.depends_on.clone()))
        .collect();
    candidate_nodes.push((id.clone(), depends_on.clone()));
    assert_acyclic(&candidate_nodes)?;

    let now = now_iso_ms();
    let slug = existing_idx
        .map(|i| rec.results[i].slug.clone())
        .unwrap_or_else(|| slugify(title, 48));

    let (asset_ids, evidences) = if let Some(ref ev_inputs) = input.evidences {
        let mut a_ids = Vec::new();
        let mut evs = Vec::new();
        for ev in ev_inputs {
            let mut asset_deps = depends_on.clone();
            if !asset_deps.contains(&id) {
                asset_deps.push(id.clone());
            }
            let asset = upsert_asset_internal(
                &mut rec,
                &RegisterAssetItemInput {
                    path: ev.path.clone(),
                    category: Some(
                        ev.category
                            .clone()
                            .unwrap_or_else(|| "result".to_string()),
                    ),
                    role: ev.role.clone(),
                    description: ev.description.clone().or_else(|| ev.label.clone()),
                    depends_on: Some(asset_deps),
                },
                "agent",
                &now,
            )?;
            if !a_ids.contains(&asset.id) {
                a_ids.push(asset.id.clone());
            }
            evs.push(ResultEvidenceRef {
                asset_id: asset.id.clone(),
                path: asset.path.clone(),
                label: ev
                    .label
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
                    .unwrap_or_else(|| asset.name.clone()),
                description: ev
                    .description
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
                    .or_else(|| {
                        if asset.description.is_empty() {
                            None
                        } else {
                            Some(asset.description.clone())
                        }
                    }),
                category: asset.category.clone(),
                role: asset.role.clone(),
                preview_kind: asset.preview_kind.clone(),
                file_uri: asset.file_uri.clone(),
                external: asset.external,
                exists: asset.exists,
                size_bytes: asset.size_bytes,
            });
        }
        (a_ids, evs)
    } else if let Some(idx) = existing_idx {
        let a_ids = rec.results[idx].asset_ids.clone();
        let evs = rec.results[idx].evidences.clone();
        for aid in &a_ids {
            if let Some(asset) = rec.assets.iter_mut().find(|a| a.id == *aid) {
                asset.status = "valid".to_string();
                asset.stale_reasons.clear();
            }
        }
        (a_ids, evs)
    } else {
        (Vec::new(), Vec::new())
    };

    let auto_decisions_followed = || -> String {
        if depends_on.is_empty() {
            return if rec.language.eq_ignore_ascii_case("en-US") {
                "No explicit dependencies".to_string()
            } else {
                "无显式依赖".to_string()
            };
        }
        depends_on
            .iter()
            .map(|dep_id| {
                if let Some(d) = rec.decisions.iter().find(|item| item.id == *dep_id) {
                    let choice = d
                        .selected_option
                        .as_deref()
                        .and_then(|sel| {
                            d.options
                                .iter()
                                .find(|o| o.id == sel)
                                .map(|o| format!("{} ({})", o.id, o.label))
                                .or_else(|| Some(sel.to_string()))
                        })
                        .unwrap_or_else(|| d.status.clone());
                    format!("- **{} ({})**：{}", d.id, d.title, choice)
                } else if let Some(r) = rec.results.iter().find(|item| item.id == *dep_id) {
                    format!("- **{} ({})**", r.id, r.title)
                } else {
                    format!("- **{}**", dep_id)
                }
            })
            .collect::<Vec<_>>()
            .join("\n")
    };

    let sections = ResultSections {
        question_answered: input.question_answered.trim().to_string(),
        decisions_followed: input
            .decisions_followed
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(auto_decisions_followed),
        findings_and_evidence: input.findings_and_evidence.trim().to_string(),
        next_attention: input.next_attention.trim().to_string(),
    };

    let result = if let Some(idx) = existing_idx {
        let existing = &mut rec.results[idx];
        existing.title = title.to_string();
        existing.summary = input.summary.trim().to_string();
        existing.depends_on = depends_on;
        existing.sections = sections;
        existing.asset_ids = asset_ids;
        existing.evidences = evidences;
        existing.status = "valid".to_string();
        existing.stale_reasons.clear();
        existing.updated_at = now.clone();
        existing.clone()
    } else {
        let item = ResultItem {
            id: id.clone(),
            slug,
            title: title.to_string(),
            status: "valid".to_string(),
            depends_on,
            summary: input.summary.trim().to_string(),
            sections,
            asset_ids,
            evidences,
            stale_reasons: Vec::new(),
            created_at: now.clone(),
            updated_at: now.clone(),
        };
        rec.results.push(item.clone());
        item
    };

    // Consume any stale feedback targeting this result once all its affected results are valid
    let stale_results_now: HashSet<String> = rec
        .results
        .iter()
        .filter(|r| r.status == "stale")
        .map(|r| r.id.clone())
        .collect();
    let needs_changes_now: HashSet<String> = rec
        .decisions
        .iter()
        .filter(|d| d.status == "needs_changes")
        .map(|d| d.id.clone())
        .collect();

    for fb in &mut rec.pending_feedback {
        if fb.consumed_at.is_none()
            && (fb.target_id == result.id || fb.stale_result_ids.contains(&result.id))
        {
            let any_still_stale = fb
                .stale_result_ids
                .iter()
                .any(|rid| stale_results_now.contains(rid));
            let target_needs_changes = needs_changes_now.contains(&fb.target_id);
            if !any_still_stale && !target_needs_changes {
                fb.consumed_at = Some(now.clone());
            }
        }
    }

    rec.updated_at = now.clone();
    rec.last_mcp_activity_at = Some(now);
    save_session_record(conn, &rec)?;
    let detail = build_session_detail(conn, &rec)?;
    Ok((detail, result))
}

pub fn save_note(
    conn: &Connection,
    input: SaveNoteInput,
) -> Result<(OmicWorkSessionDetail, Option<NoteItem>)> {
    let is_ai_author = input
        .author
        .as_deref()
        .map(|a| a.eq_ignore_ascii_case("ai"))
        .unwrap_or(false);

    let mut rec = ensure_session_record(
        conn,
        &input.conversation_id,
        input.workspace.as_deref(),
        None,
        None,
        None,
        None,
        input.harness.as_deref(),
        is_ai_author,
    )?;

    let now = now_iso_ms();

    if input.delete == Some(true) {
        let note_id = input
            .note_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| anyhow!("noteId is required when delete is true."))?;
        let target_id = normalize_node_id(note_id);
        let before = rec.notes.len();
        rec.notes.retain(|n| n.id != target_id);
        if rec.notes.len() == before {
            return Err(anyhow!("Note \"{}\" not found.", target_id));
        }
        rec.updated_at = now;
        save_session_record(conn, &rec)?;
        let detail = build_session_detail(conn, &rec)?;
        return Ok((detail, None));
    }

    let content = input
        .content
        .as_deref()
        .map(str::trim)
        .unwrap_or("")
        .to_string();
    if content.is_empty() {
        return Err(anyhow!("Note content must be non-empty."));
    }

    let mut clean_tags: Vec<String> = Vec::new();
    if let Some(ref tags) = input.tags {
        for tag in tags {
            let t = tag.trim();
            if !t.is_empty() && !clean_tags.iter().any(|x| x == t) {
                clean_tags.push(t.to_string());
            }
        }
    }

    let note = if let Some(ref raw_id) = input.note_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        let target_id = normalize_node_id(raw_id);
        let existing = rec
            .notes
            .iter_mut()
            .find(|n| n.id == target_id)
            .ok_or_else(|| anyhow!("Note \"{}\" not found.", target_id))?;
        if let Some(ref t) = input.title {
            existing.title = t.trim().to_string();
        }
        existing.content = content;
        if input.tags.is_some() {
            existing.tags = clean_tags;
        }
        existing.updated_at = now.clone();
        existing.clone()
    } else {
        let existing_ids: Vec<String> = rec.notes.iter().map(|n| n.id.clone()).collect();
        let id = next_node_id('N', &existing_ids);
        let author = if is_ai_author {
            "ai".to_string()
        } else {
            "human".to_string()
        };
        let item = NoteItem {
            id,
            author: author.clone(),
            title: input
                .title
                .as_deref()
                .map(str::trim)
                .unwrap_or("")
                .to_string(),
            content: content.clone(),
            tags: clean_tags,
            created_at: now.clone(),
            updated_at: now.clone(),
        };
        rec.notes.insert(0, item.clone());

        if author == "human" && input.record_feedback == Some(true) {
            let summary = if rec.language.eq_ignore_ascii_case("en-US") {
                format!(
                    "Human note {} added{}",
                    item.id,
                    if item.title.is_empty() {
                        String::new()
                    } else {
                        format!(": {}", item.title)
                    }
                )
            } else {
                format!(
                    "新增人工分析笔记 {}{}",
                    item.id,
                    if item.title.is_empty() {
                        String::new()
                    } else {
                        format!("：{}", item.title)
                    }
                )
            };
            rec.pending_feedback.push(PendingFeedbackItem {
                id: format!("fb_{}", Uuid::new_v4().simple()),
                kind: "note_added".to_string(),
                target_id: item.id.clone(),
                summary,
                detail: content,
                stale_result_ids: Vec::new(),
                stale_asset_ids: Vec::new(),
                created_at: now.clone(),
                consumed_at: None,
            });
        }

        item
    };

    rec.updated_at = now.clone();
    if is_ai_author {
        rec.last_mcp_activity_at = Some(now);
    }
    save_session_record(conn, &rec)?;
    let detail = build_session_detail(conn, &rec)?;
    Ok((detail, Some(note)))
}

pub struct DeletePendingFeedbackOutcome {
    pub session: OmicWorkSessionDetail,
    pub deleted_feedback_id: String,
    pub restored_decision_id: Option<String>,
    pub restored_decision_status: Option<String>,
    pub cleared_stale_results: Vec<String>,
    pub cleared_stale_assets: Vec<String>,
}

fn is_change_request_feedback_kind(kind: &str) -> bool {
    matches!(kind, "needs_changes" | "decision_change_requested")
}

fn strip_suggested_option_suffix(detail: &str) -> String {
    let trimmed = detail.trim();
    if let Some(pos) = trimmed.rfind("（建议切换至方案 ") {
        if trimmed.ends_with('）') {
            return trimmed[..pos].trim().to_string();
        }
    }
    trimmed.to_string()
}

fn rewrite_stale_reason_with_feedback(
    language: &str,
    decision_id: &str,
    decision_title: Option<&str>,
    feedback: &str,
    via_path: &[String],
) -> String {
    let chain_text = via_path.join(" -> ");
    if language.eq_ignore_ascii_case("en-US") {
        let title_suffix = decision_title
            .map(|t| format!(" ({t})"))
            .unwrap_or_default();
        format!(
            "Decision {decision_id}{title_suffix} needs changes: \"{feedback}\" (chain: {chain_text})."
        )
    } else {
        let title_suffix = decision_title
            .map(|t| format!("（{t}）"))
            .unwrap_or_default();
        format!(
            "上游决策 {decision_id}{title_suffix} 已标记待修改：「{feedback}」（影响链路：{chain_text}）。"
        )
    }
}

pub fn delete_pending_feedback(
    conn: &Connection,
    session_id: &str,
    feedback_id: &str,
) -> Result<DeletePendingFeedbackOutcome> {
    let safe_id = validate_session_id(session_id)?;
    let clean_feedback_id = feedback_id.trim();
    if clean_feedback_id.is_empty() {
        return Err(anyhow!("feedbackId 不能为空。"));
    }

    let mut rec = load_session_record(conn, &safe_id)?
        .ok_or_else(|| anyhow!("OmicWork session '{}' not found.", safe_id))?;

    let fb_idx = rec
        .pending_feedback
        .iter()
        .position(|f| f.id == clean_feedback_id)
        .ok_or_else(|| anyhow!("未找到待同步意见「{clean_feedback_id}」（可能已被撤销或删除）。"))?;

    if rec.pending_feedback[fb_idx].consumed_at.is_some() {
        return Err(anyhow!("该意见已被确认同步，无法撤销。"));
    }

    let removed = rec.pending_feedback.remove(fb_idx);
    let now = now_iso_ms();
    let mut restored_decision_id: Option<String> = None;
    let mut restored_decision_status: Option<String> = None;
    let mut cleared_stale_results: Vec<String> = Vec::new();
    let mut cleared_stale_assets: Vec<String> = Vec::new();

    if is_change_request_feedback_kind(&removed.kind) {
        let target_decision_id = normalize_node_id(&removed.target_id);
        let removed_feedback_fallback = strip_suggested_option_suffix(&removed.detail);

        let remaining_latest: Option<(String, String)> = rec
            .pending_feedback
            .iter()
            .filter(|item| {
                item.consumed_at.is_none()
                    && normalize_node_id(&item.target_id) == target_decision_id
                    && is_change_request_feedback_kind(&item.kind)
            })
            .max_by(|a, b| a.created_at.cmp(&b.created_at))
            .map(|item| (item.created_at.clone(), strip_suggested_option_suffix(&item.detail)));

        if let Some(d_idx) = rec.decisions.iter().position(|d| d.id == target_decision_id) {
            if rec.decisions[d_idx].status == "needs_changes" {
                let decision_title = rec.decisions[d_idx].title.clone();

                // Remove the matching `needs_changes` revision entry only while still `needs_changes`
                // so a decision already restored to `decided` via MCP keeps its historical revisions intact.
                let removed_rev_idx = rec.decisions[d_idx]
                    .revisions
                    .iter()
                    .rposition(|rev| {
                        rev.status_after.as_deref() == Some("needs_changes")
                            && rev.changed_at == removed.created_at
                    })
                    .or_else(|| {
                        if removed_feedback_fallback.is_empty() {
                            return None;
                        }
                        rec.decisions[d_idx].revisions.iter().rposition(|rev| {
                            rev.status_after.as_deref() == Some("needs_changes")
                                && rev.feedback.as_deref().map(str::trim)
                                    == Some(removed_feedback_fallback.as_str())
                        })
                    });
                if let Some(r_idx) = removed_rev_idx {
                    rec.decisions[d_idx].revisions.remove(r_idx);
                }

                // Check both remaining unconsumed change requests AND any residual `needs_changes`
                // revision after the last `decided` revision (e.g. an already-consumed earlier CR).
                let last_decided_pos = rec.decisions[d_idx].revisions.iter().rposition(|rev| {
                    rev.status_after.as_deref() == Some("decided")
                        || (rev.status_after.is_none() && rev.new_option.is_some())
                });
                let residual_rev_after_decided = {
                    let start = last_decided_pos.map(|i| i + 1).unwrap_or(0);
                    rec.decisions[d_idx].revisions[start..]
                        .iter()
                        .rev()
                        .find(|rev| rev.status_after.as_deref() == Some("needs_changes"))
                        .cloned()
                };

                let rollback_target: Option<(String, String, Option<Option<String>>)> =
                    if let Some((latest_created_at, latest_detail_fallback)) = remaining_latest {
                        let latest_rev_match = rec.decisions[d_idx]
                            .revisions
                            .iter()
                            .rev()
                            .find(|rev| {
                                rev.status_after.as_deref() == Some("needs_changes")
                                    && rev.changed_at == latest_created_at
                            })
                            .or(residual_rev_after_decided.as_ref())
                            .cloned();

                        let latest_feedback = latest_rev_match
                            .as_ref()
                            .and_then(|rev| rev.feedback.clone())
                            .map(|s| s.trim().to_string())
                            .filter(|s| !s.is_empty())
                            .unwrap_or(latest_detail_fallback);

                        Some((
                            latest_created_at,
                            latest_feedback,
                            latest_rev_match.map(|rev| rev.new_option),
                        ))
                    } else {
                        residual_rev_after_decided.map(|rev| {
                            let fb_text = rev
                                .feedback
                                .as_deref()
                                .map(str::trim)
                                .unwrap_or("")
                                .to_string();
                            (rev.changed_at, fb_text, Some(rev.new_option))
                        })
                    };

                if let Some((latest_created_at, latest_feedback, next_selected_opt)) =
                    rollback_target
                {
                    // Another pending OR already-consumed change request remains after the last `decided` revision:
                    // keep `needs_changes` and roll back prompt/timestamp/stale attribution to that entry.
                    {
                        let decision = &mut rec.decisions[d_idx];
                        if let Some(opt) = next_selected_opt {
                            decision.selected_option = opt;
                        }
                        decision.change_request = (!latest_feedback.is_empty())
                            .then(|| latest_feedback.clone());
                        decision.change_requested_at = Some(latest_created_at.clone());
                        decision.updated_at = now.clone();
                        restored_decision_id = Some(decision.id.clone());
                        restored_decision_status = Some(decision.status.clone());
                    }

                    for r in &mut rec.results {
                        for sr in &mut r.stale_reasons {
                            if sr.decision_id == target_decision_id
                                && sr.feedback.is_some()
                                && sr.marked_at == removed.created_at
                            {
                                sr.feedback = (!latest_feedback.is_empty())
                                    .then(|| latest_feedback.clone());
                                sr.marked_at = latest_created_at.clone();
                                sr.reason = rewrite_stale_reason_with_feedback(
                                    &rec.language,
                                    &target_decision_id,
                                    Some(decision_title.as_str()),
                                    &latest_feedback,
                                    &sr.via_path,
                                );
                                r.updated_at = now.clone();
                            }
                        }
                    }
                    for a in &mut rec.assets {
                        for sr in &mut a.stale_reasons {
                            if sr.decision_id == target_decision_id
                                && sr.feedback.is_some()
                                && sr.marked_at == removed.created_at
                            {
                                sr.feedback = (!latest_feedback.is_empty())
                                    .then(|| latest_feedback.clone());
                                sr.marked_at = latest_created_at.clone();
                                sr.reason = rewrite_stale_reason_with_feedback(
                                    &rec.language,
                                    &target_decision_id,
                                    Some(decision_title.as_str()),
                                    &latest_feedback,
                                    &sr.via_path,
                                );
                                a.updated_at = now.clone();
                            }
                        }
                    }
                } else {
                    // No other change request remains after the last `decided` revision: restore prior state
                    let prior_decided = last_decided_pos
                        .and_then(|pos| rec.decisions[d_idx].revisions.get(pos))
                        .cloned();

                    {
                        let decision = &mut rec.decisions[d_idx];
                        if let Some(prev) = prior_decided {
                            decision.status = "decided".to_string();
                            decision.selected_option = prev.new_option;
                            decision.human_note = prev.note.unwrap_or_default();
                            decision.decided_at = Some(prev.changed_at);
                        } else {
                            decision.status = "pending_human".to_string();
                            decision.selected_option = None;
                            decision.human_note = String::new();
                            decision.decided_at = None;
                        }
                        decision.change_request = None;
                        decision.change_requested_at = None;
                        decision.updated_at = now.clone();
                        restored_decision_id = Some(decision.id.clone());
                        restored_decision_status = Some(decision.status.clone());
                    }

                    // Remove stale reasons caused solely by the undone change request
                    for r in &mut rec.results {
                        let before = r.stale_reasons.len();
                        r.stale_reasons.retain(|sr| {
                            !(sr.decision_id == target_decision_id
                                && sr.feedback.is_some()
                                && sr.marked_at == removed.created_at)
                        });
                        if r.stale_reasons.len() != before {
                            if r.stale_reasons.is_empty() && r.status == "stale" {
                                r.status = "valid".to_string();
                                cleared_stale_results.push(r.id.clone());
                            }
                            r.updated_at = now.clone();
                        }
                    }
                    for a in &mut rec.assets {
                        let before = a.stale_reasons.len();
                        a.stale_reasons.retain(|sr| {
                            !(sr.decision_id == target_decision_id
                                && sr.feedback.is_some()
                                && sr.marked_at == removed.created_at)
                        });
                        if a.stale_reasons.len() != before {
                            if a.stale_reasons.is_empty() && a.status == "stale" {
                                a.status = "valid".to_string();
                                cleared_stale_assets.push(a.id.clone());
                            }
                            a.updated_at = now.clone();
                        }
                    }
                }
            }
        }
    }

    rec.updated_at = now;
    save_session_record(conn, &rec)?;
    let session = build_session_detail(conn, &rec)?;
    Ok(DeletePendingFeedbackOutcome {
        session,
        deleted_feedback_id: removed.id,
        restored_decision_id,
        restored_decision_status,
        cleared_stale_results,
        cleared_stale_assets,
    })
}

pub fn acknowledge_feedback(
    conn: &Connection,
    session_id: &str,
    feedback_ids: Option<Vec<String>>,
) -> Result<OmicWorkSessionDetail> {
    let safe_id = validate_session_id(session_id)?;
    let mut rec = load_session_record(conn, &safe_id)?
        .ok_or_else(|| anyhow!("OmicWork session '{}' not found.", safe_id))?;

    let now = now_iso_ms();
    let mut changed = false;

    match feedback_ids {
        Some(ids) => {
            let target: HashSet<String> = ids.into_iter().collect();
            for item in &mut rec.pending_feedback {
                if item.consumed_at.is_none() && target.contains(&item.id) {
                    item.consumed_at = Some(now.clone());
                    changed = true;
                }
            }
        }
        None => {
            for item in &mut rec.pending_feedback {
                if item.consumed_at.is_none() {
                    item.consumed_at = Some(now.clone());
                    changed = true;
                }
            }
        }
    }

    if changed {
        rec.updated_at = now;
        save_session_record(conn, &rec)?;
    }
    build_session_detail(conn, &rec)
}

/// Lightweight revision fingerprint combining SQLite `PRAGMA data_version` and OmicWork row
/// timestamps/counts so frontend polling detects BOTH external `orion-mcp` writes and same-process edits.
pub fn get_db_revision(conn: &Connection) -> Result<i64> {
    let data_version: i64 = conn
        .query_row("PRAGMA data_version;", [], |r| r.get(0))
        .unwrap_or(0);
    let (proj_count, proj_max): (i64, String) = conn
        .query_row(
            "SELECT COUNT(*), COALESCE(MAX(updated_at), '') FROM omicwork_projects",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap_or((0, String::new()));
    let (sess_count, sess_max, sess_pinned_count, sess_pinned_max): (i64, String, i64, String) =
        conn.query_row(
            "SELECT COUNT(*), COALESCE(MAX(updated_at), ''), COALESCE(SUM(pinned), 0), COALESCE(MAX(pinned_at), '') FROM omicwork_sessions",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .unwrap_or((0, String::new(), 0, String::new()));

    // FNV-1a 64-bit hash clamped to positive i64
    let mut hash: u64 = 0xcbf29ce484222325;
    let payload = format!(
        "{data_version}|{proj_count}|{proj_max}|{sess_count}|{sess_max}|{sess_pinned_count}|{sess_pinned_max}"
    );
    for b in payload.as_bytes() {
        hash ^= *b as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    Ok((hash & 0x7FFF_FFFF_FFFF_FFFF) as i64)
}

// ============================================================
// Feedback Prompt Builder & Standalone Markdown Exporter
// ============================================================

pub fn build_feedback_prompt(detail: &OmicWorkSessionDetail) -> String {
    let is_en = detail.language.eq_ignore_ascii_case("en-US");
    let unconsumed: Vec<&PendingFeedbackItem> = detail
        .pending_feedback
        .iter()
        .filter(|f| f.consumed_at.is_none())
        .collect();
    let needs_changes: Vec<&DecisionNode> = detail
        .decisions
        .iter()
        .filter(|d| d.status == "needs_changes")
        .collect();
    let stale_results: Vec<&ResultItem> = detail
        .results
        .iter()
        .filter(|r| r.status == "stale")
        .collect();
    let stale_assets: Vec<&BioAssetItem> = detail
        .assets
        .iter()
        .filter(|a| a.status == "stale")
        .collect();

    let mut lines: Vec<String> = Vec::new();
    let ws_display = detail.workspace.as_deref().unwrap_or("(none)");

    if is_en {
        lines.push("I updated decisions/feedback in Orion Studio OmicWork. Please sync and process them:".to_string());
        lines.push(String::new());
        lines.push(format!("- `conversationId`: `{}`", detail.id));
        lines.push(format!("- `workspace`: `{}`", ws_display));
        if let Some(ref td) = detail.task_dir {
            lines.push(format!("- `taskDir`: `{}`", td));
        }
    } else {
        lines.push("我已在 Orion Studio OmicWork 中提交了最新的拍板/修改反馈，请同步状态并按以下清单处理：".to_string());
        lines.push(String::new());
        lines.push(format!("- `conversationId`：`{}`", detail.id));
        lines.push(format!("- `workspace`：`{}`", ws_display));
        if let Some(ref td) = detail.task_dir {
            lines.push(format!("- `taskDir`：`{}`", td));
        }
    }

    if !unconsumed.is_empty() {
        lines.push(String::new());
        lines.push(if is_en {
            "### Pending UI Feedback".to_string()
        } else {
            "### 待处理界面反馈".to_string()
        });
        for fb in &unconsumed {
            let mut item = format!("- **[{} / {}]** {}", fb.kind, fb.target_id, fb.summary);
            if !fb.detail.trim().is_empty() {
                item.push_str(&format!(" — {}", fb.detail.trim()));
            }
            lines.push(item);
        }
    }

    if !needs_changes.is_empty() {
        lines.push(String::new());
        lines.push(if is_en {
            "### Decisions Marked `Needs changes`".to_string()
        } else {
            "### 标为 `Needs changes` 的决策".to_string()
        });
        for d in &needs_changes {
            let req = d.change_request.as_deref().unwrap_or("(no details)");
            let sel = d
                .selected_option
                .as_deref()
                .map(|o| format!(" [current option: {o}]"))
                .unwrap_or_default();
            lines.push(format!("- **{} ({})**{}: {}", d.id, d.title, sel, req));
        }
    }

    if !stale_results.is_empty() || !stale_assets.is_empty() {
        lines.push(String::new());
        lines.push(if is_en {
            "### Affected Stale Artifacts (Re-run ONLY these in DAG order)".to_string()
        } else {
            "### 受影响的过期产出（仅按 DAG 拓扑顺序重做以下项，保留其他 valid 结果不动）"
                .to_string()
        });
        for r in &stale_results {
            let reasons = r
                .stale_reasons
                .iter()
                .map(|sr| sr.reason.as_str())
                .collect::<Vec<_>>()
                .join("; ");
            lines.push(format!(
                "- Result **{} ({})**{}",
                r.id,
                r.title,
                if reasons.is_empty() {
                    String::new()
                } else {
                    format!(" — {}", reasons)
                }
            ));
        }
        for a in &stale_assets {
            lines.push(format!("- Asset **{}** (`{}`)", a.id, a.path));
        }
    }

    let ack_ids: Vec<String> = unconsumed.iter().map(|f| format!("\"{}\"", f.id)).collect();
    lines.push(String::new());
    if is_en {
        lines.push("### Next Steps".to_string());
        if ack_ids.is_empty() {
            lines.push(format!(
                "1. Call `omicwork_status` with `conversationId: \"{}\"` and `workspace: \"{}\"` to read the latest state.",
                detail.id, ws_display
            ));
        } else {
            lines.push(format!(
                "1. Call `omicwork_status` with `conversationId: \"{}\"`, `workspace: \"{}\"`, and `acknowledgeFeedbackIds: [{}]`.",
                detail.id,
                ws_display,
                ack_ids.join(", ")
            ));
        }
        lines.push("2. Process any `Needs changes` feedback and re-run ONLY affected `stale` results in DAG topological order (leave unrelated `valid` results untouched).".to_string());
        lines.push("3. Call `omicwork_submit_decision` and `omicwork_publish_milestone` (with the original `milestoneId`) so cards return to `decided` / `valid`.".to_string());
    } else {
        lines.push("### 执行要求".to_string());
        if ack_ids.is_empty() {
            lines.push(format!(
                "1. 先调用 `omicwork_status`（`conversationId: \"{}\"`，`workspace: \"{}\"`）读取最新状态。",
                detail.id, ws_display
            ));
        } else {
            lines.push(format!(
                "1. 先调用 `omicwork_status`（`conversationId: \"{}\"`，`workspace: \"{}\"`，`acknowledgeFeedbackIds: [{}]`）确认接收以上反馈。",
                detail.id,
                ws_display,
                ack_ids.join(", ")
            ));
        }
        lines.push("2. 针对 `Needs changes` 与变更选项，严格按 DAG 拓扑顺序仅重做受影响的 `stale` 结果与关联产出，绝不动其他 `valid` 结果。".to_string());
        lines.push("3. 完成后调用 `omicwork_submit_decision` 恢复决策绿点，并传原 `milestoneId` 调用 `omicwork_publish_milestone` 将结果恢复为 `valid`。".to_string());
    }

    lines.join("\n")
}

pub fn export_session_markdown(detail: &OmicWorkSessionDetail) -> String {
    let is_en = detail.language.eq_ignore_ascii_case("en-US");
    let heading_title = if !detail.goal.title.trim().is_empty() {
        detail.goal.title.trim()
    } else if !detail.title.trim().is_empty() {
        detail.title.trim()
    } else {
        detail.id.as_str()
    };

    let mut lines: Vec<String> = vec![
        format!("# OmicWork — {}", heading_title),
        String::new(),
        format!("- **Project**: {}", detail.project_name),
        format!("- **Session ID**: `{}`", detail.id),
        format!(
            "- **Workspace**: {}",
            detail
                .workspace
                .as_deref()
                .map(|w| format!("`{w}`"))
                .unwrap_or_else(|| "(None)".to_string())
        ),
    ];

    if let Some(ref td) = detail.task_dir {
        lines.push(format!("- **Task Subdir**: `{}`", td));
    }
    lines.push(format!("- **Source Harness**: `{}`", detail.source_harness));
    lines.push(format!("- **Updated**: {}", detail.updated_at));

    // Goal
    lines.push(String::new());
    lines.push(if is_en { "## Goal" } else { "## 研究目标 (Goal)" }.to_string());
    lines.push(String::new());
    if detail.goal.title.trim().is_empty() && detail.goal.summary.trim().is_empty() {
        lines.push(if is_en { "(None)" } else { "（尚未设定）" }.to_string());
    } else {
        if !detail.goal.title.trim().is_empty() {
            lines.push(format!("**{}**", detail.goal.title.trim()));
        }
        if !detail.goal.summary.trim().is_empty() {
            lines.push(String::new());
            lines.push(detail.goal.summary.trim().to_string());
        }
    }

    // Status Summary
    let c = &detail.counts;
    lines.push(String::new());
    lines.push(if is_en { "## Status Summary" } else { "## 状态总览" }.to_string());
    lines.push(String::new());
    lines.push("| Metric | Count |".to_string());
    lines.push("| :--- | ---: |".to_string());
    lines.push(format!(
        "| Decisions (Decided / Pending / Needs changes) | {} / {} / {} |",
        c.decided_decisions, c.pending_decisions, c.needs_changes_decisions
    ));
    lines.push(format!(
        "| Results (Valid / Stale) | {} / {} |",
        c.valid_results, c.stale_results
    ));
    lines.push(format!(
        "| Assets (Data / Code / Result / Other) | {} / {} / {} / {} |",
        c.data_assets, c.code_assets, c.result_assets, c.other_files
    ));
    lines.push(format!("| Notes | {} |", c.total_notes));

    // Decisions
    lines.push(String::new());
    lines.push(if is_en { "## Decisions" } else { "## 关键决策记录 (Decisions)" }.to_string());
    lines.push(String::new());
    if detail.decisions.is_empty() {
        lines.push(if is_en { "(None)" } else { "（暂无决策记录）" }.to_string());
    } else {
        for d in &detail.decisions {
            let status_tag = match d.status.as_str() {
                "decided" => "Decided",
                "needs_changes" => "Needs changes",
                _ => "Pending",
            };
            lines.push(format!("### {}: {} [{}]", d.id, d.title, status_tag));
            lines.push(String::new());
            if !d.background.trim().is_empty() {
                lines.push(d.background.trim().to_string());
                lines.push(String::new());
            }
            for opt in &d.options {
                let is_sel = d.selected_option.as_deref() == Some(opt.id.as_str());
                let is_rec = d.recommended_option.as_deref() == Some(opt.id.as_str());
                let mark = if is_sel { "[x]" } else { "[ ]" };
                let rec = if is_rec { " _(AI Recommended)_" } else { "" };
                lines.push(format!("- {} **Option {}. {}**{}", mark, opt.id, opt.label, rec));
                if !opt.summary.trim().is_empty() {
                    lines.push(format!("  - {}", opt.summary.trim()));
                }
                if !opt.pros.is_empty() {
                    lines.push(format!("  - **Pros**: {}", opt.pros.join("; ")));
                }
                if !opt.cons.is_empty() {
                    lines.push(format!("  - **Cons**: {}", opt.cons.join("; ")));
                }
                if !opt.impact.trim().is_empty() {
                    lines.push(format!("  - **Impact**: {}", opt.impact.trim()));
                }
            }
            if !d.recommendation_rationale.trim().is_empty() {
                lines.push(String::new());
                lines.push(format!(
                    "> **AI Rationale**: {}",
                    d.recommendation_rationale.trim()
                ));
            }
            if !d.human_note.trim().is_empty() {
                lines.push(String::new());
                lines.push(format!("> **Human Note**: {}", d.human_note.trim()));
            }
            if let Some(ref cr) = d.change_request {
                if !cr.trim().is_empty() {
                    lines.push(String::new());
                    lines.push(format!("> **Needs Changes Feedback**: {}", cr.trim()));
                }
            }
            lines.push(String::new());
        }
    }

    // Results (4-section plain-language cards)
    lines.push(if is_en { "## Results & Milestones" } else { "## 阶段结论与证据 (Results)" }.to_string());
    lines.push(String::new());
    if detail.results.is_empty() {
        lines.push(if is_en { "(None)" } else { "（暂无已发布阶段结论）" }.to_string());
        lines.push(String::new());
    } else {
        let ordered = topological_sort_results(&detail.results)
            .unwrap_or_else(|_| detail.results.clone());
        for r in ordered {
            let deps = if r.depends_on.is_empty() {
                String::new()
            } else {
                format!(" · Depends on: {}", r.depends_on.join(", "))
            };
            lines.push(format!("### {}: {} [{}]{}", r.id, r.title, r.status, deps));
            lines.push(String::new());
            if !r.summary.trim().is_empty() {
                lines.push(format!("**Summary**: {}", r.summary.trim()));
                lines.push(String::new());
            }
            if !r.stale_reasons.is_empty() {
                lines.push("> **Stale Reasons**:".to_string());
                for sr in &r.stale_reasons {
                    lines.push(format!("> - {}", sr.reason));
                }
                lines.push(String::new());
            }
            lines.push(format!(
                "#### {}",
                if is_en {
                    "Question Answered"
                } else {
                    "本步回答了什么问题"
                }
            ));
            lines.push(r.sections.question_answered.trim().to_string());
            lines.push(String::new());

            lines.push(format!(
                "#### {}",
                if is_en {
                    "Upstream Decisions Followed"
                } else {
                    "遵循了哪几个前置决策"
                }
            ));
            lines.push(r.sections.decisions_followed.trim().to_string());
            lines.push(String::new());

            lines.push(format!(
                "#### {}",
                if is_en {
                    "Key Findings & Evidence"
                } else {
                    "核心发现与证据解读"
                }
            ));
            lines.push(r.sections.findings_and_evidence.trim().to_string());
            lines.push(String::new());

            lines.push(format!(
                "#### {}",
                if is_en {
                    "Next Attention"
                } else {
                    "下一步需要人关注什么"
                }
            ));
            lines.push(r.sections.next_attention.trim().to_string());
            lines.push(String::new());

            if !r.evidences.is_empty() {
                lines.push(format!(
                    "**{}**:",
                    if is_en { "Evidences" } else { "关键图表与汇总表" }
                ));
                for ev in &r.evidences {
                    let ext_tag = if ev.external { " *(external)*" } else { "" };
                    let desc = ev
                        .description
                        .as_deref()
                        .filter(|s| !s.trim().is_empty())
                        .map(|d| format!(" — {d}"))
                        .unwrap_or_default();
                    lines.push(format!("- **{}** (`{}`){}{}", ev.label, ev.path, ext_tag, desc));
                }
                lines.push(String::new());
            }
        }
    }

    // Registered Assets table
    lines.push(if is_en { "## Assets" } else { "## 资产清单 (Assets)" }.to_string());
    lines.push(String::new());
    if detail.assets.is_empty() {
        lines.push(if is_en { "(None)" } else { "（暂无资产）" }.to_string());
    } else {
        lines.push("| ID | Category | Role | Path | Status | Source | Description |".to_string());
        lines.push("| :--- | :--- | :--- | :--- | :--- | :--- | :--- |".to_string());
        let esc = |s: &str| s.replace('|', "\\|").replace('\n', " ");
        for a in &detail.assets {
            lines.push(format!(
                "| {} | {} | {} | `{}` | {} | {} | {} |",
                a.id,
                a.category,
                a.role,
                esc(&a.path),
                a.status,
                a.source,
                esc(&a.description)
            ));
        }
    }

    // Notes
    lines.push(String::new());
    lines.push(if is_en { "## Notes" } else { "## 分析笔记 (Notes)" }.to_string());
    lines.push(String::new());
    if detail.notes.is_empty() {
        lines.push(if is_en { "(None)" } else { "（暂无笔记）" }.to_string());
    } else {
        for n in &detail.notes {
            let title = if n.title.trim().is_empty() {
                n.id.as_str()
            } else {
                n.title.trim()
            };
            let tags = if n.tags.is_empty() {
                String::new()
            } else {
                format!(" · tags: `{}`", n.tags.join(", "))
            };
            lines.push(format!("### {} [{}]{}", title, n.author, tags));
            lines.push(String::new());
            lines.push(n.content.trim().to_string());
            lines.push(String::new());
        }
    }

    format!("{}\n", lines.join("\n").trim_end())
}

// ============================================================
// Unit Tests
// ============================================================

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db;
    use crate::omicwork_models::{ProposeDecisionOptionInput, PublishEvidenceRefInput};

    fn test_conn() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        db::init_db(&conn).unwrap();
        conn
    }

    #[test]
    fn test_project_resolution_top_level_workspace_never_splits_task_dir() {
        let conn = test_conn();

        let s1 = status_upsert(
            &conn,
            StatusInput {
                conversation_id: "conv-a".to_string(),
                workspace: Some(r"d:\科研\VMS\".to_string()),
                task_dir: Some("subA".to_string()),
                goal_title: Some("Analysis A".to_string()),
                ..Default::default()
            },
        )
        .unwrap();

        let s2 = status_upsert(
            &conn,
            StatusInput {
                conversation_id: "conv-b".to_string(),
                workspace: Some(r"D:\科研\VMS".to_string()),
                task_dir: Some("subB/nested".to_string()),
                goal_title: Some("Analysis B".to_string()),
                ..Default::default()
            },
        )
        .unwrap();

        // Both sessions must share the exact same top-level project "VMS"
        assert_eq!(s1.project_id, s2.project_id);
        assert_eq!(s1.project_name, "VMS");
        assert_eq!(s1.task_dir.as_deref(), Some("subA"));
        assert_eq!(s2.task_dir.as_deref(), Some("subB/nested"));

        let projects = list_projects(&conn, true, None).unwrap();
        assert_eq!(projects.len(), 1);
        assert_eq!(projects[0].name, "VMS");
        assert_eq!(projects[0].sessions.len(), 2);

        // Omitting workspace on existing session must reuse its project
        let s1_again = status_upsert(
            &conn,
            StatusInput {
                conversation_id: "conv-a".to_string(),
                workspace: None,
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(s1_again.project_id, s1.project_id);

        // Omitting workspace on brand-new session falls back to "General / 未指定目录"
        let s3 = status_upsert(
            &conn,
            StatusInput {
                conversation_id: "conv-no-ws".to_string(),
                workspace: None,
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(s3.project_name, FALLBACK_PROJECT_NAME);
        assert_eq!(s3.workspace, None);
    }

    #[test]
    fn test_dag_cycle_detection_and_selective_stale_cascade() {
        let conn = test_conn();
        let ws_dir = std::env::temp_dir().join(format!("ow-dag-{}", Uuid::new_v4()));
        fs::create_dir_all(&ws_dir).unwrap();
        let fig1 = ws_dir.join("fig1.png");
        let fig2 = ws_dir.join("fig2.png");
        fs::write(&fig1, b"fake-png-1").unwrap();
        fs::write(&fig2, b"fake-png-2").unwrap();
        let ws_str = ws_dir.to_string_lossy().into_owned();

        let make_opts = || {
            vec![
                ProposeDecisionOptionInput {
                    id: Some("A".into()),
                    label: "Option A".into(),
                    summary: "Use A".into(),
                    pros: vec!["fast".into()],
                    cons: vec!["rough".into()],
                    impact: "affects R01".into(),
                },
                ProposeDecisionOptionInput {
                    id: Some("B".into()),
                    label: "Option B".into(),
                    summary: "Use B".into(),
                    pros: vec!["accurate".into()],
                    cons: vec!["slow".into()],
                    impact: "affects R01".into(),
                },
            ]
        };

        // Propose D01 and D02 (independent branches)
        let (_, d01) = propose_decision(
            &conn,
            ProposeDecisionInput {
                conversation_id: "conv-dag".into(),
                workspace: Some(ws_str.clone()),
                task_dir: None,
                decision_id: None,
                title: "Threshold".into(),
                background: "Pick threshold".into(),
                options: make_opts(),
                recommended_option: Some("A".into()),
                recommendation_rationale: Some("Default".into()),
                goal_title: Some("DEG Study".into()),
                goal_summary: Some("Find DEGs".into()),
                language: Some("zh-CN".into()),
                harness: Some("antigravity".into()),
            },
        )
        .unwrap();
        assert_eq!(d01.id, "D01");

        let (_, d02) = propose_decision(
            &conn,
            ProposeDecisionInput {
                conversation_id: "conv-dag".into(),
                workspace: Some(ws_str.clone()),
                task_dir: None,
                decision_id: None,
                title: "Independent QC".into(),
                background: "QC branch".into(),
                options: make_opts(),
                recommended_option: Some("A".into()),
                recommendation_rationale: None,
                goal_title: None,
                goal_summary: None,
                language: None,
                harness: None,
            },
        )
        .unwrap();
        assert_eq!(d02.id, "D02");

        // Decide both D01=A and D02=A
        submit_decision(
            &conn,
            SubmitDecisionInput {
                conversation_id: "conv-dag".into(),
                workspace: Some(ws_str.clone()),
                decision_id: "D01".into(),
                selected_option: "A".into(),
                human_note: None,
            },
            "tool",
        )
        .unwrap();
        submit_decision(
            &conn,
            SubmitDecisionInput {
                conversation_id: "conv-dag".into(),
                workspace: Some(ws_str.clone()),
                decision_id: "D02".into(),
                selected_option: "A".into(),
                human_note: None,
            },
            "tool",
        )
        .unwrap();

        // Publish R01 (depends on D01, evidence fig1.png), R02 (depends on R01), R03 (depends on D02, evidence fig2.png)
        publish_milestone(
            &conn,
            PublishMilestoneInput {
                conversation_id: "conv-dag".into(),
                workspace: Some(ws_str.clone()),
                task_dir: None,
                milestone_id: None,
                title: "DEG Table".into(),
                summary: "1500 DEGs".into(),
                depends_on: Some(vec!["D01".into()]),
                question_answered: "How many DEGs?".into(),
                decisions_followed: None,
                findings_and_evidence: "See fig1".into(),
                next_attention: "Check top genes".into(),
                evidences: Some(vec![PublishEvidenceRefInput {
                    path: "fig1.png".into(),
                    label: Some("Volcano".into()),
                    description: None,
                    category: None,
                    role: None,
                }]),
                goal_title: None,
                goal_summary: None,
                language: None,
                harness: None,
            },
        )
        .unwrap();

        publish_milestone(
            &conn,
            PublishMilestoneInput {
                conversation_id: "conv-dag".into(),
                workspace: Some(ws_str.clone()),
                task_dir: None,
                milestone_id: None,
                title: "Pathway Enrichment".into(),
                summary: "Top pathways".into(),
                depends_on: Some(vec!["R01".into()]),
                question_answered: "Which pathways?".into(),
                decisions_followed: None,
                findings_and_evidence: "TNF signaling".into(),
                next_attention: "Validate".into(),
                evidences: None,
                goal_title: None,
                goal_summary: None,
                language: None,
                harness: None,
            },
        )
        .unwrap();

        publish_milestone(
            &conn,
            PublishMilestoneInput {
                conversation_id: "conv-dag".into(),
                workspace: Some(ws_str.clone()),
                task_dir: None,
                milestone_id: None,
                title: "QC Summary".into(),
                summary: "Samples clean".into(),
                depends_on: Some(vec!["D02".into()]),
                question_answered: "Any outlier?".into(),
                decisions_followed: None,
                findings_and_evidence: "See fig2".into(),
                next_attention: "None".into(),
                evidences: Some(vec![PublishEvidenceRefInput {
                    path: "fig2.png".into(),
                    label: Some("QC Plot".into()),
                    description: None,
                    category: None,
                    role: None,
                }]),
                goal_title: None,
                goal_summary: None,
                language: None,
                harness: None,
            },
        )
        .unwrap();

        // Cycle rejection: making R01 depend on R02 must fail!
        let cycle_err = publish_milestone(
            &conn,
            PublishMilestoneInput {
                conversation_id: "conv-dag".into(),
                workspace: Some(ws_str.clone()),
                task_dir: None,
                milestone_id: Some("R01".into()),
                title: "Cyclic".into(),
                summary: "Bad".into(),
                depends_on: Some(vec!["R02".into()]),
                question_answered: "Q".into(),
                decisions_followed: None,
                findings_and_evidence: "F".into(),
                next_attention: "N".into(),
                evidences: None,
                goal_title: None,
                goal_summary: None,
                language: None,
                harness: None,
            },
        );
        assert!(cycle_err.is_err());

        // Request decision change on D01 from UI -> R01, R02, and A01 (fig1) become stale; R03 and A02 (fig2) stay valid!
        let (detail, d01_after, stale_r, stale_a) = request_decision_change(
            &conn,
            "conv-dag",
            "D01",
            "Switch to FDR < 0.01",
            Some("B"),
            "ui",
        )
        .unwrap();

        assert_eq!(d01_after.status, "needs_changes");
        assert_eq!(d01_after.selected_option.as_deref(), Some("B"));
        assert_eq!(stale_r, vec!["R01".to_string(), "R02".to_string()]);
        assert_eq!(stale_a, vec!["A01".to_string()]);
        assert_eq!(detail.stale_result_ids, vec!["R01", "R02"]);
        assert_eq!(detail.stale_asset_ids, vec!["A01"]);
        // Unrelated branch R03 and A02 remain valid!
        assert_eq!(
            detail.results.iter().find(|r| r.id == "R03").unwrap().status,
            "valid"
        );
        assert_eq!(
            detail.assets.iter().find(|a| a.id == "A02").unwrap().status,
            "valid"
        );
        // Transitive via_path verified on R02
        let r02 = detail.results.iter().find(|r| r.id == "R02").unwrap();
        assert_eq!(r02.stale_reasons[0].via_path, vec!["D01", "R01", "R02"]);
        // Pending feedback recorded
        assert_eq!(detail.counts.pending_feedback, 1);
        assert_eq!(detail.pending_feedback[0].kind, "needs_changes");

        // Feedback prompt & Markdown export contain key info
        let prompt = build_feedback_prompt(&detail);
        assert!(prompt.contains("conv-dag"));
        assert!(prompt.contains("Switch to FDR < 0.01"));
        assert!(prompt.contains("R01"));
        assert!(prompt.contains("R02"));

        let md = export_session_markdown(&detail);
        assert!(md.contains("DEG Study"));
        assert!(md.contains("Pathway Enrichment"));
        assert!(md.contains("fig1.png"));

        // Tool submits revised D01 -> consumes feedback targeting D01 and restores decided
        let (after_submit, d01_final, _, _) = submit_decision(
            &conn,
            SubmitDecisionInput {
                conversation_id: "conv-dag".into(),
                workspace: Some(ws_str.clone()),
                decision_id: "D01".into(),
                selected_option: "B".into(),
                human_note: Some("Updated to FDR < 0.01".into()),
            },
            "tool",
        )
        .unwrap();
        assert_eq!(d01_final.status, "decided");
        assert_eq!(after_submit.counts.pending_feedback, 0);

        // Re-publishing R01 restores it to valid and clears stale_reasons
        let (after_pub, r01_refreshed) = publish_milestone(
            &conn,
            PublishMilestoneInput {
                conversation_id: "conv-dag".into(),
                workspace: Some(ws_str.clone()),
                task_dir: None,
                milestone_id: Some("R01".into()),
                title: "DEG Table (FDR<0.01)".into(),
                summary: "920 DEGs".into(),
                depends_on: Some(vec!["D01".into()]),
                question_answered: "How many DEGs?".into(),
                decisions_followed: None,
                findings_and_evidence: "Updated".into(),
                next_attention: "Re-run R02".into(),
                evidences: None,
                goal_title: None,
                goal_summary: None,
                language: None,
                harness: None,
            },
        )
        .unwrap();
        assert_eq!(r01_refreshed.status, "valid");
        assert!(r01_refreshed.stale_reasons.is_empty());
        assert_eq!(after_pub.stale_result_ids, vec!["R02"]);

        let _ = fs::remove_dir_all(&ws_dir);
    }

    #[test]
    fn test_register_external_asset_zero_copy_and_block_traversal() {
        let conn = test_conn();
        let ws_dir = std::env::temp_dir().join(format!("ow-ws-{}", Uuid::new_v4()));
        let ext_dir = std::env::temp_dir().join(format!("ow-ext-{}", Uuid::new_v4()));
        fs::create_dir_all(&ws_dir).unwrap();
        fs::create_dir_all(&ext_dir).unwrap();

        let ext_file = ext_dir.join("raw_counts.tsv");
        fs::write(&ext_file, "gene\ts1\nTP53\t120\n").unwrap();

        // Register real external file -> succeeds with external = true and ZERO copy into ws_dir
        let (detail, assets) = register_assets(
            &conn,
            RegisterAssetInput {
                conversation_id: "conv-ext".into(),
                workspace: Some(ws_dir.to_string_lossy().into_owned()),
                path: Some(ext_file.to_string_lossy().into_owned()),
                description: Some("Shared cohort matrix".into()),
                ..Default::default()
            },
        )
        .unwrap();

        assert_eq!(assets.len(), 1);
        assert!(assets[0].external);
        assert_eq!(assets[0].category, "data");
        assert_eq!(detail.assets.len(), 1);
        // Workspace dir remains completely untouched (0 files copied)
        assert_eq!(fs::read_dir(&ws_dir).unwrap().count(), 0);

        // Relative path traversal must be blocked
        let traversal = register_assets(
            &conn,
            RegisterAssetInput {
                conversation_id: "conv-ext".into(),
                workspace: Some(ws_dir.to_string_lossy().into_owned()),
                path: Some("../escape.tsv".into()),
                ..Default::default()
            },
        );
        assert!(traversal.is_err());

        let _ = fs::remove_dir_all(&ws_dir);
        let _ = fs::remove_dir_all(&ext_dir);
    }

    #[test]
    fn test_project_session_notes_feedback_and_revision_crud() {
        let conn = test_conn();
        let rev0 = get_db_revision(&conn).unwrap();

        // status_upsert_opt with initialize_if_missing = false returns Ok(None)
        let missing = status_upsert_opt(
            &conn,
            StatusInput {
                conversation_id: "nonexistent-conv".into(),
                initialize_if_missing: Some(false),
                ..Default::default()
            },
        )
        .unwrap();
        assert!(missing.is_none());

        // Project create + update (rename, pin, collapse)
        let proj = create_project(&conn, r"D:\科研\CohortX", None).unwrap();
        assert_eq!(proj.name, "CohortX");
        let proj_upd = update_project(&conn, &proj.id, Some("Cohort X Main"), Some(true), Some(true)).unwrap();
        assert_eq!(proj_upd.name, "Cohort X Main");
        assert!(proj_upd.pinned);
        assert!(proj_upd.collapsed);

        // Local session create + rename
        let sess = create_local_session(&conn, &proj.id, Some("QC Run 1"), Some("qc_sub")).unwrap();
        assert_eq!(sess.title, "QC Run 1");
        assert_eq!(sess.task_dir.as_deref(), Some("qc_sub"));
        let renamed = rename_session(&conn, &sess.id, "QC Run Final").unwrap();
        assert_eq!(renamed.title, "QC Run Final");

        // Notes CRUD + feedback acknowledgment
        let (after_note, note) = save_note(
            &conn,
            SaveNoteInput {
                conversation_id: sess.id.clone(),
                title: Some("Batch note".into()),
                content: Some("Batch 2 shows higher MT%".into()),
                tags: Some(vec!["qc".into(), "batch".into()]),
                author: Some("human".into()),
                record_feedback: Some(true),
                ..Default::default()
            },
        )
        .unwrap();
        let note_id = note.unwrap().id;
        assert_eq!(note_id, "N01");
        assert_eq!(after_note.counts.total_notes, 1);
        assert_eq!(after_note.counts.pending_feedback, 1);

        let after_ack = acknowledge_feedback(&conn, &sess.id, None).unwrap();
        assert_eq!(after_ack.counts.pending_feedback, 0);

        let (after_del, deleted) = save_note(
            &conn,
            SaveNoteInput {
                conversation_id: sess.id.clone(),
                note_id: Some(note_id),
                delete: Some(true),
                ..Default::default()
            },
        )
        .unwrap();
        assert!(deleted.is_none());
        assert_eq!(after_del.counts.total_notes, 0);

        let rev1 = get_db_revision(&conn).unwrap();
        assert_ne!(rev0, rev1);

        // Cascade delete project removes sessions
        delete_project(&conn, &proj.id).unwrap();
        assert!(get_session_detail_opt(&conn, &sess.id).unwrap().is_none());
    }

    #[test]
    fn test_delete_pending_feedback_restores_decided_and_pending_and_handles_multiple() {
        let conn = test_conn();
        let proj = create_project(&conn, r"D:\科研\UndoFeedbackTest", None).unwrap();
        let sess = create_local_session(&conn, &proj.id, Some("Undo Test"), None).unwrap();

        let make_opts = || {
            vec![
                ProposeDecisionOptionInput {
                    id: Some("A".into()),
                    label: "Option A".into(),
                    summary: "Use A".into(),
                    pros: vec![],
                    cons: vec![],
                    impact: "R01".into(),
                },
                ProposeDecisionOptionInput {
                    id: Some("B".into()),
                    label: "Option B".into(),
                    summary: "Use B".into(),
                    pros: vec![],
                    cons: vec![],
                    impact: "R01".into(),
                },
            ]
        };

        // D01: decided (A, note "keep A") -> CR1 -> CR2 -> undo CR2 -> undo CR1
        propose_decision(
            &conn,
            ProposeDecisionInput {
                conversation_id: sess.id.clone(),
                workspace: None,
                task_dir: None,
                decision_id: None,
                title: "Cutoff".into(),
                background: "Choose cutoff".into(),
                options: make_opts(),
                recommended_option: Some("A".into()),
                recommendation_rationale: None,
                goal_title: Some("Goal".into()),
                goal_summary: Some("Summary".into()),
                language: Some("zh-CN".into()),
                harness: Some("antigravity".into()),
            },
        )
        .unwrap();

        submit_decision(
            &conn,
            SubmitDecisionInput {
                conversation_id: sess.id.clone(),
                workspace: None,
                decision_id: "D01".into(),
                selected_option: "A".into(),
                human_note: Some("keep A".into()),
            },
            "tool",
        )
        .unwrap();

        publish_milestone(
            &conn,
            PublishMilestoneInput {
                conversation_id: sess.id.clone(),
                workspace: None,
                task_dir: None,
                milestone_id: None,
                title: "Step 1".into(),
                summary: "ok".into(),
                depends_on: Some(vec!["D01".into()]),
                question_answered: "Q".into(),
                decisions_followed: None,
                findings_and_evidence: "F".into(),
                next_attention: "N".into(),
                evidences: None,
                goal_title: None,
                goal_summary: None,
                language: None,
                harness: None,
            },
        )
        .unwrap();

        let (after_cr1, _, _, _) =
            request_decision_change(&conn, &sess.id, "D01", "First change", Some("B"), "ui")
                .unwrap();
        let fb1 = after_cr1.pending_feedback[0].id.clone();

        // Ensure distinct timestamp for CR2
        std::thread::sleep(std::time::Duration::from_millis(5));
        let (after_cr2, _, _, _) =
            request_decision_change(&conn, &sess.id, "D01", "Second change", None, "ui").unwrap();
        let fb2 = after_cr2
            .pending_feedback
            .iter()
            .find(|f| f.id != fb1)
            .unwrap()
            .id
            .clone();

        // Undo CR2 -> still needs_changes, shows CR1 feedback
        let undo2 = delete_pending_feedback(&conn, &sess.id, &fb2).unwrap();
        let d01_mid = undo2
            .session
            .decisions
            .iter()
            .find(|d| d.id == "D01")
            .unwrap();
        assert_eq!(d01_mid.status, "needs_changes");
        assert_eq!(d01_mid.change_request.as_deref(), Some("First change"));
        assert_eq!(d01_mid.selected_option.as_deref(), Some("B"));
        assert_eq!(
            undo2.session.results.iter().find(|r| r.id == "R01").unwrap().status,
            "stale"
        );
        assert!(!build_feedback_prompt(&undo2.session).contains("Second change"));
        assert!(build_feedback_prompt(&undo2.session).contains("First change"));

        // Undo CR1 -> restores decided (A, "keep A") and clears stale on R01
        let undo1 = delete_pending_feedback(&conn, &sess.id, &fb1).unwrap();
        assert_eq!(undo1.restored_decision_id.as_deref(), Some("D01"));
        assert_eq!(undo1.restored_decision_status.as_deref(), Some("decided"));
        assert_eq!(undo1.cleared_stale_results, vec!["R01".to_string()]);
        let d01_done = undo1
            .session
            .decisions
            .iter()
            .find(|d| d.id == "D01")
            .unwrap();
        assert_eq!(d01_done.status, "decided");
        assert_eq!(d01_done.selected_option.as_deref(), Some("A"));
        assert_eq!(d01_done.human_note, "keep A");
        assert!(d01_done.change_request.is_none());
        assert_eq!(
            undo1.session.results.iter().find(|r| r.id == "R01").unwrap().status,
            "valid"
        );
        assert!(!build_feedback_prompt(&undo1.session).contains("First change"));

        // Missing ID returns error
        assert!(delete_pending_feedback(&conn, &sess.id, &fb1).is_err());

        // D02: originally pending_human -> CR -> undo -> restores pending_human with no selected_option
        propose_decision(
            &conn,
            ProposeDecisionInput {
                conversation_id: sess.id.clone(),
                workspace: None,
                task_dir: None,
                decision_id: None,
                title: "Pending fork".into(),
                background: "Not yet decided".into(),
                options: make_opts(),
                recommended_option: Some("A".into()),
                recommendation_rationale: None,
                goal_title: None,
                goal_summary: None,
                language: None,
                harness: None,
            },
        )
        .unwrap();
        let (after_pcr, _, _, _) =
            request_decision_change(&conn, &sess.id, "D02", "Clarify options", Some("B"), "ui")
                .unwrap();
        let fb_p = after_pcr.pending_feedback.last().unwrap().id.clone();
        let undo_p = delete_pending_feedback(&conn, &sess.id, &fb_p).unwrap();
        let d02 = undo_p
            .session
            .decisions
            .iter()
            .find(|d| d.id == "D02")
            .unwrap();
        assert_eq!(d02.status, "pending_human");
        assert!(d02.selected_option.is_none());
        assert!(d02.decided_at.is_none());
        assert!(d02.change_request.is_none());

        // Already consumed feedback cannot be deleted
        let (after_note, _) = save_note(
            &conn,
            SaveNoteInput {
                conversation_id: sess.id.clone(),
                title: Some("Note".into()),
                content: Some("Body".into()),
                author: Some("human".into()),
                record_feedback: Some(true),
                ..Default::default()
            },
        )
        .unwrap();
        let fb_note = after_note.pending_feedback.last().unwrap().id.clone();
        acknowledge_feedback(&conn, &sess.id, Some(vec![fb_note.clone()])).unwrap();
        assert!(delete_pending_feedback(&conn, &sess.id, &fb_note).is_err());

        // Consumed CR1 + new CR2 -> undoing CR2 MUST keep `needs_changes` attributed to CR1 (and R01 stale)
        let (after_c1, _, _, _) =
            request_decision_change(&conn, &sess.id, "D01", "Consumed CR1", Some("B"), "ui")
                .unwrap();
        let fb_c1 = after_c1.pending_feedback.last().unwrap().id.clone();
        acknowledge_feedback(&conn, &sess.id, Some(vec![fb_c1])).unwrap();
        std::thread::sleep(std::time::Duration::from_millis(5));
        let (after_c2, _, _, _) =
            request_decision_change(&conn, &sess.id, "D01", "Unconsumed CR2", None, "ui").unwrap();
        let fb_c2 = after_c2.pending_feedback.last().unwrap().id.clone();

        let undo_c2 = delete_pending_feedback(&conn, &sess.id, &fb_c2).unwrap();
        let d01_c1 = undo_c2
            .session
            .decisions
            .iter()
            .find(|d| d.id == "D01")
            .unwrap();
        assert_eq!(d01_c1.status, "needs_changes");
        assert_eq!(d01_c1.change_request.as_deref(), Some("Consumed CR1"));
        assert_eq!(d01_c1.selected_option.as_deref(), Some("B"));
        assert!(undo_c2.cleared_stale_results.is_empty());
        assert_eq!(
            undo_c2.session.results.iter().find(|r| r.id == "R01").unwrap().status,
            "stale"
        );
        assert_eq!(
            undo_c2.session.results.iter().find(|r| r.id == "R01").unwrap().stale_reasons[0]
                .feedback
                .as_deref(),
            Some("Consumed CR1")
        );

        // If MCP submit_decision already restored D01 to `decided`, deleting a stale unconsumed CR
        // must NOT erase historical revisions on D01.
        let (after_c3, _, _, _) =
            request_decision_change(&conn, &sess.id, "D01", "Lingering CR3", Some("A"), "ui")
                .unwrap();
        let fb_c3 = after_c3.pending_feedback.last().unwrap().id.clone();
        let rev_count_before_mcp_submit = after_c3
            .decisions
            .iter()
            .find(|d| d.id == "D01")
            .unwrap()
            .revisions
            .len();
        // Inject a synthetic unconsumed CR targeting D01 after MCP decided it (simulate stale pending feedback)
        submit_decision(
            &conn,
            SubmitDecisionInput {
                conversation_id: sess.id.clone(),
                workspace: None,
                decision_id: "D01".into(),
                selected_option: "A".into(),
                human_note: Some("Resolved via MCP".into()),
            },
            "tool",
        )
        .unwrap();
        let mut rec = load_session_record(&conn, &sess.id).unwrap().unwrap();
        let created_at = rec
            .decisions
            .iter()
            .find(|d| d.id == "D01")
            .unwrap()
            .revisions
            .iter()
            .rev()
            .find(|r| r.status_after.as_deref() == Some("needs_changes"))
            .unwrap()
            .changed_at
            .clone();
        rec.pending_feedback.push(PendingFeedbackItem {
            id: format!("{fb_c3}_dup"),
            kind: "needs_changes".into(),
            target_id: "D01".into(),
            summary: "Dup".into(),
            detail: "Lingering CR3".into(),
            stale_result_ids: vec![],
            stale_asset_ids: vec![],
            created_at,
            consumed_at: None,
        });
        save_session_record(&conn, &rec).unwrap();
        let expected_rev_len = rev_count_before_mcp_submit + 1;
        let undo_lingering =
            delete_pending_feedback(&conn, &sess.id, &format!("{fb_c3}_dup")).unwrap();
        let d01_after_lingering = undo_lingering
            .session
            .decisions
            .iter()
            .find(|d| d.id == "D01")
            .unwrap();
        assert_eq!(d01_after_lingering.status, "decided");
        assert_eq!(d01_after_lingering.revisions.len(), expected_rev_len);
    }

    #[test]
    fn test_session_pinning_order_and_unpin() {
        let conn = test_conn();
        let proj = create_project(&conn, r"D:\科研\PinOrderTest", None).unwrap();

        let s1 = create_local_session(&conn, &proj.id, Some("Session Oldest"), None).unwrap();
        std::thread::sleep(std::time::Duration::from_millis(8));
        let s2 = create_local_session(&conn, &proj.id, Some("Session Middle"), None).unwrap();
        std::thread::sleep(std::time::Duration::from_millis(8));
        let s3 = create_local_session(&conn, &proj.id, Some("Session Newest"), None).unwrap();

        // Default order: newest updated_at first
        let list0 = list_projects(&conn, true, None).unwrap();
        let ids0: Vec<String> = list0[0].sessions.iter().map(|s| s.id.clone()).collect();
        assert_eq!(ids0, vec![s3.id.clone(), s2.id.clone(), s1.id.clone()]);
        assert!(list0[0].sessions.iter().all(|s| !s.pinned));

        let rev_before_pin = get_db_revision(&conn).unwrap();

        // Pin oldest session s1 -> jumps to top, keeps original updated_at
        let s1_pinned = set_session_pinned(&conn, &s1.id, true).unwrap();
        assert!(s1_pinned.pinned);
        assert!(s1_pinned.pinned_at.is_some());
        assert_eq!(s1_pinned.updated_at, s1.updated_at);

        let rev_after_pin = get_db_revision(&conn).unwrap();
        assert_ne!(rev_before_pin, rev_after_pin);

        let list1 = list_projects(&conn, true, None).unwrap();
        let ids1: Vec<String> = list1[0].sessions.iter().map(|s| s.id.clone()).collect();
        assert_eq!(ids1, vec![s1.id.clone(), s3.id.clone(), s2.id.clone()]);
        assert!(list1[0].sessions[0].pinned);

        // Pin s2 later -> most recently pinned sits above s1
        std::thread::sleep(std::time::Duration::from_millis(8));
        let s2_pinned = set_session_pinned(&conn, &s2.id, true).unwrap();
        assert!(s2_pinned.pinned);
        let list2 = list_projects(&conn, true, None).unwrap();
        let ids2: Vec<String> = list2[0].sessions.iter().map(|s| s.id.clone()).collect();
        assert_eq!(ids2, vec![s2.id.clone(), s1.id.clone(), s3.id.clone()]);

        // Unpin s2 -> returns to natural updated_at order behind s1 (pinned) and s3 (newer)
        let s2_unpinned = set_session_pinned(&conn, &s2.id, false).unwrap();
        assert!(!s2_unpinned.pinned);
        assert!(s2_unpinned.pinned_at.is_none());
        let list3 = list_projects(&conn, true, None).unwrap();
        let ids3: Vec<String> = list3[0].sessions.iter().map(|s| s.id.clone()).collect();
        assert_eq!(ids3, vec![s1.id.clone(), s3.id.clone(), s2.id.clone()]);
    }

    #[test]
    fn test_delete_session_without_files_keeps_disk_files_intact() {
        let conn = test_conn();
        let ws_dir = std::env::temp_dir().join(format!("ow-del-only-{}", Uuid::new_v4()));
        fs::create_dir_all(ws_dir.join("step1")).unwrap();
        let exclusive_file = ws_dir.join("step1").join("volcano.png");
        fs::write(&exclusive_file, b"png-bytes").unwrap();
        let ws_str = ws_dir.to_string_lossy().into_owned();

        let (sess, _) = register_assets(
            &conn,
            RegisterAssetInput {
                conversation_id: "conv-del-only".into(),
                workspace: Some(ws_str),
                task_dir: Some("step1".into()),
                path: Some("step1/volcano.png".into()),
                ..Default::default()
            },
        )
        .unwrap();

        let outcome = delete_session_with_options(&conn, &sess.id, false).unwrap();
        assert!(!outcome.delete_files);
        assert_eq!(outcome.deleted_file_count, 0);
        assert_eq!(outcome.removed_empty_dirs, 0);
        assert!(get_session_detail_opt(&conn, &sess.id).unwrap().is_none());
        assert!(exclusive_file.is_file(), "delete_files=false must NEVER delete disk files");
        assert!(ws_dir.is_dir());

        let _ = fs::remove_dir_all(&ws_dir);
    }

    #[test]
    fn test_delete_session_with_files_only_deletes_exclusive_and_protects_shared_external_and_root() {
        let conn = test_conn();
        let sandbox = std::env::temp_dir().join(format!("ow-del-safe-{}", Uuid::new_v4()));
        let ws_dir = sandbox.join("workspace");
        let ext_dir = sandbox.join("external_cohort");
        fs::create_dir_all(ws_dir.join("step_a").join("nested")).unwrap();
        fs::create_dir_all(ws_dir.join("step_b_protected")).unwrap();
        fs::create_dir_all(ws_dir.join("shared")).unwrap();
        fs::create_dir_all(&ext_dir).unwrap();

        let excl_1 = ws_dir.join("step_a").join("exclusive_1.png");
        let excl_2 = ws_dir.join("step_a").join("nested").join("exclusive_2.tsv");
        let excl_in_b = ws_dir.join("step_b_protected").join("a_temp.png");
        let shared_file = ws_dir.join("shared").join("cohort.csv");
        let untracked_file = ws_dir.join("untracked_raw.fastq");
        let ext_file = ext_dir.join("external_matrix.h5ad");
        let outside_secret = sandbox.join("outside_secret.txt");
        let outside_abs_sneaky = sandbox.join("outside_abs.csv");

        fs::write(&excl_1, b"exclusive-1-payload").unwrap();
        fs::write(&excl_2, b"gene\tlogFC\nTP53\t2.1\n").unwrap();
        fs::write(&excl_in_b, b"temp-fig").unwrap();
        fs::write(&shared_file, b"sample,group\ns1,ctrl\n").unwrap();
        fs::write(&untracked_file, b"@READ1\nACGT\n+\nIIII\n").unwrap();
        fs::write(&ext_file, b"h5ad-external").unwrap();
        fs::write(&outside_secret, b"do-not-delete").unwrap();
        fs::write(&outside_abs_sneaky, b"do-not-delete-abs").unwrap();

        let ws_str = ws_dir.to_string_lossy().into_owned();

        // Session A owns exclusive files, a shared file, an external file, and a file inside B's task_dir
        let (sess_a, _) = register_assets(
            &conn,
            RegisterAssetInput {
                conversation_id: "conv-sess-a".into(),
                workspace: Some(ws_str.clone()),
                task_dir: Some("step_a".into()),
                assets: Some(vec![
                    RegisterAssetItemInput {
                        path: "step_a/exclusive_1.png".into(),
                        category: None,
                        role: None,
                        description: None,
                        depends_on: None,
                    },
                    RegisterAssetItemInput {
                        path: "step_a/nested/exclusive_2.tsv".into(),
                        category: None,
                        role: None,
                        description: None,
                        depends_on: None,
                    },
                    RegisterAssetItemInput {
                        path: "step_b_protected/a_temp.png".into(),
                        category: None,
                        role: None,
                        description: None,
                        depends_on: None,
                    },
                    RegisterAssetItemInput {
                        path: "shared/cohort.csv".into(),
                        category: None,
                        role: None,
                        description: None,
                        depends_on: None,
                    },
                    RegisterAssetItemInput {
                        path: ext_file.to_string_lossy().into_owned(),
                        category: None,
                        role: None,
                        description: None,
                        depends_on: None,
                    },
                ]),
                ..Default::default()
            },
        )
        .unwrap();

        // Session B shares workspace, references `shared/cohort.csv`, and owns `task_dir = "step_b_protected"`
        let (sess_b, _) = register_assets(
            &conn,
            RegisterAssetInput {
                conversation_id: "conv-sess-b".into(),
                workspace: Some(ws_str.clone()),
                task_dir: Some("step_b_protected".into()),
                path: Some("shared/cohort.csv".into()),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(sess_a.project_id, sess_b.project_id);

        // Inject adversarial/malformed asset rows directly into Session A to verify defense-in-depth:
        // (1) workspace root itself, (2) '..' traversal to real outside file,
        // (3) non-external flagged absolute outside file, (4) missing file.
        let mut rec_a = load_session_record(&conn, &sess_a.id).unwrap().unwrap();
        let make_synthetic = |id: &str, path: String| BioAssetItem {
            id: id.into(),
            category: "file".into(),
            role: "other".into(),
            name: "synthetic".into(),
            path,
            file_uri: String::new(),
            description: String::new(),
            depends_on: vec![],
            status: "valid".into(),
            stale_reasons: vec![],
            source: "agent".into(),
            external: false,
            extension: String::new(),
            language: None,
            preview_kind: "other".into(),
            exists: true,
            size_bytes: 10,
            updated_at: now_iso_ms(),
        };
        rec_a.assets.push(make_synthetic("A90", ws_str.clone()));
        rec_a.assets.push(make_synthetic("A91", "../outside_secret.txt".into()));
        rec_a.assets.push(make_synthetic(
            "A92",
            outside_abs_sneaky.to_string_lossy().into_owned(),
        ));
        rec_a.assets.push(make_synthetic("A93", "step_a/already_gone.png".into()));
        save_session_record(&conn, &rec_a).unwrap();

        // Preview must accurately separate deletable exclusive files from protected ones
        let preview = preview_session_delete_files(&conn, &sess_a.id).unwrap();
        assert_eq!(preview.total_deletable_count, 3);
        let preview_paths: Vec<String> = preview.deletable_files.iter().map(|f| f.path.clone()).collect();
        assert_eq!(
            preview_paths,
            vec![
                "step_a/exclusive_1.png".to_string(),
                "step_a/nested/exclusive_2.tsv".to_string(),
                "step_b_protected/a_temp.png".to_string(),
            ]
        );
        assert_eq!(preview.skipped_shared_count, 1);
        assert_eq!(preview.skipped_external_count, 2); // external_matrix.h5ad + outside_abs_sneaky
        assert_eq!(preview.skipped_missing_count, 1); // already_gone.png
        assert_eq!(preview.skipped_unsafe_count, 2); // workspace root + ../outside_secret.txt

        // Execute delete with files
        let result = delete_session_with_options(&conn, &sess_a.id, true).unwrap();
        assert!(result.delete_files);
        assert_eq!(result.deleted_file_count, 3);
        assert!(result.failed_files.is_empty());

        // Exclusive files deleted; empty exclusive dirs (`step_a/nested`, `step_a`) cleaned up
        assert!(!excl_1.exists());
        assert!(!excl_2.exists());
        assert!(!excl_in_b.exists());
        assert!(!ws_dir.join("step_a").join("nested").exists());
        assert!(!ws_dir.join("step_a").exists());

        // Protected files & directories MUST remain completely untouched!
        assert!(ws_dir.is_dir(), "Project workspace root must NEVER be deleted");
        assert!(
            ws_dir.join("step_b_protected").is_dir(),
            "Another session's task_dir must NEVER be removed even when empty"
        );
        assert!(shared_file.is_file(), "Shared file referenced by Session B must NOT be deleted");
        assert!(untracked_file.is_file(), "Untracked workspace file must NOT be deleted");
        assert!(ext_file.is_file(), "External asset outside workspace must NOT be deleted");
        assert!(outside_secret.is_file(), "Traversal target outside workspace must NOT be deleted");
        assert!(outside_abs_sneaky.is_file(), "Absolute outside path must NOT be deleted");

        // Session A deleted from DB; Session B still intact
        assert!(get_session_detail_opt(&conn, &sess_a.id).unwrap().is_none());
        assert!(get_session_detail_opt(&conn, &sess_b.id).unwrap().is_some());

        // Also test last session in a project deleting its sole workspace file -> workspace root STILL preserved!
        let solo_ws = sandbox.join("solo_workspace");
        fs::create_dir_all(&solo_ws).unwrap();
        let solo_file = solo_ws.join("only_plot.png");
        fs::write(&solo_file, b"solo-plot").unwrap();
        let (sess_c, _) = register_assets(
            &conn,
            RegisterAssetInput {
                conversation_id: "conv-solo-c".into(),
                workspace: Some(solo_ws.to_string_lossy().into_owned()),
                path: Some("only_plot.png".into()),
                ..Default::default()
            },
        )
        .unwrap();
        let solo_res = delete_session_with_options(&conn, &sess_c.id, true).unwrap();
        assert_eq!(solo_res.deleted_file_count, 1);
        assert!(!solo_file.exists());
        assert!(
            solo_ws.is_dir(),
            "Empty project root directory must STILL remain intact after deleting last session's files"
        );

        let _ = fs::remove_dir_all(&sandbox);
    }

    #[test]
    fn test_delete_session_with_files_blocks_symlink_escape_when_supported() {
        let conn = test_conn();
        let sandbox = std::env::temp_dir().join(format!("ow-del-sym-{}", Uuid::new_v4()));
        let ws_dir = sandbox.join("ws");
        let outside_dir = sandbox.join("outside");
        fs::create_dir_all(&ws_dir).unwrap();
        fs::create_dir_all(&outside_dir).unwrap();

        let outside_target = outside_dir.join("victim.txt");
        fs::write(&outside_target, b"precious-outside-data").unwrap();
        let link_path = ws_dir.join("escape_link.txt");

        #[cfg(unix)]
        let symlink_created = std::os::unix::fs::symlink(&outside_target, &link_path).is_ok();
        #[cfg(windows)]
        let symlink_created = std::os::windows::fs::symlink_file(&outside_target, &link_path).is_ok();

        if !symlink_created {
            let _ = fs::remove_dir_all(&sandbox);
            return;
        }

        let proj = create_project(&conn, &ws_dir.to_string_lossy(), None).unwrap();
        let sess = create_local_session(&conn, &proj.id, Some("Symlink Guard"), None).unwrap();
        let mut rec = load_session_record(&conn, &sess.id).unwrap().unwrap();
        rec.assets.push(BioAssetItem {
            id: "A01".into(),
            category: "data".into(),
            role: "raw_data".into(),
            name: "escape_link.txt".into(),
            path: "escape_link.txt".into(),
            file_uri: String::new(),
            description: String::new(),
            depends_on: vec![],
            status: "valid".into(),
            stale_reasons: vec![],
            source: "agent".into(),
            external: false,
            extension: ".txt".into(),
            language: None,
            preview_kind: "text".into(),
            exists: true,
            size_bytes: 21,
            updated_at: now_iso_ms(),
        });
        save_session_record(&conn, &rec).unwrap();

        let preview = preview_session_delete_files(&conn, &sess.id).unwrap();
        assert_eq!(preview.total_deletable_count, 0);
        assert_eq!(preview.skipped_unsafe_count, 1);

        let res = delete_session_with_options(&conn, &sess.id, true).unwrap();
        assert_eq!(res.deleted_file_count, 0);
        assert!(outside_target.is_file(), "Symlink target outside workspace must NEVER be deleted");
        assert!(fs::symlink_metadata(&link_path).is_ok(), "Symlink itself must be skipped safely");

        let _ = fs::remove_dir_all(&sandbox);
    }
}
