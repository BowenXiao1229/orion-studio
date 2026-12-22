use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};

use anyhow::Result;
use chrono::Utc;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};

fn default_language() -> String {
    "auto".to_string()
}

pub fn normalize_language_pref(raw: &str) -> &'static str {
    let lower = raw.trim().to_ascii_lowercase().replace('_', "-");
    match lower.as_str() {
        "" | "auto" | "system" => "auto",
        "zh" | "zh-cn" | "zh-hans" | "zh-sg" | "zh-hans-cn" => "zh-CN",
        "en" | "en-us" | "en-gb" | "en-au" | "en-ca" => "en",
        _ if lower.starts_with("zh-") => "zh-CN",
        _ if lower.starts_with("en-") => "en",
        _ => "auto",
    }
}

fn default_contrast() -> String {
    "default".to_string()
}

pub fn normalize_contrast_pref(raw: &str) -> &'static str {
    match raw.trim().to_ascii_lowercase().as_str() {
        "strong" | "high" => "strong",
        _ => "default",
    }
}

fn default_ai_provider_mode() -> String {
    "codex_cli".to_string()
}

pub fn normalize_ai_provider_mode(raw: &str) -> &'static str {
    match raw.trim().to_ascii_lowercase().as_str() {
        "custom_api" => "custom_api",
        "antigravity_cli" | "agy" | "gemini" | "gemini_agy" => "antigravity_cli",
        _ => "codex_cli",
    }
}

fn default_agy_path() -> String {
    crate::agy_service::detect_default_agy_path()
}

fn default_agy_model() -> String {
    crate::agy_service::DEFAULT_AGY_MODEL.to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppSettings {
    pub theme: String,
    pub zotero_dir: String,
    pub codex_path: String,
    pub codex_model: String,
    pub codex_effort: String,
    pub codex_use_mcp: bool,
    pub research_topics_keywords: Vec<String>,
    pub openalex_email: String,
    pub zotero_web_api_enabled: bool,
    pub zotero_user_id: String,
    pub zotero_api_key_set: bool,
    // Profile, tray, GPT model list & public academic API keys
    pub user_name: String,
    pub user_affiliation: String,
    pub onboarding_completed: bool,
    pub close_to_tray: bool,
    // v1.5.5 Launch at system startup (default: false)
    #[serde(default)]
    pub auto_start: bool,
    pub codex_saved_models: Vec<String>,
    pub ncbi_api_key_set: bool,
    pub semantic_scholar_api_key_set: bool,
    pub openalex_api_key_set: bool,
    // Tri-Engine AI Provider (Codex CLI vs Antigravity CLI vs Custom OpenAI-Compatible API)
    #[serde(default = "default_ai_provider_mode")]
    pub ai_provider_mode: String, // "codex_cli" | "antigravity_cli" | "custom_api"
    #[serde(default = "default_agy_path")]
    pub agy_path: String,
    #[serde(default = "default_agy_model")]
    pub agy_model: String,
    #[serde(default)]
    pub agy_saved_models: Vec<String>,
    pub custom_api_base_url: String,
    pub custom_api_key_set: bool,
    pub custom_api_model: String,
    pub custom_api_saved_models: Vec<String>,
    // v1.5 UI layout preferences
    pub nav_order: Vec<String>,
    // v1.5.2 UI language preference ("auto" | "zh-CN" | "en")
    #[serde(default = "default_language")]
    pub language: String,
    // v1.5.7 UI contrast preference ("default" | "strong")
    #[serde(default = "default_contrast")]
    pub contrast: String,
}

pub const FACTORY_SEED_TIMESTAMP: &str = "1970-01-01T00:00:00Z";

pub fn now_iso() -> String {
    Utc::now().format("%Y-%m-%dT%H:%M:%SZ").to_string()
}

/// Parses Mozilla/Zotero `prefs.js` content to extract `(use_data_dir, data_dir)`.
pub fn parse_zotero_prefs_js(content: &str) -> (bool, Option<String>) {
    let mut use_data_dir = false;
    let mut data_dir: Option<String> = None;

    for raw_line in content.lines() {
        let line = raw_line.trim();
        if !line.starts_with("user_pref(") {
            continue;
        }
        if line.contains("\"extensions.zotero.useDataDir\"") {
            if let Some(comma_idx) = line.find(',') {
                let rhs = line[comma_idx + 1..]
                    .trim()
                    .trim_end_matches(';')
                    .trim_end_matches(')')
                    .trim();
                if rhs.eq_ignore_ascii_case("true") {
                    use_data_dir = true;
                } else if rhs.eq_ignore_ascii_case("false") {
                    use_data_dir = false;
                }
            }
        } else if line.contains("\"extensions.zotero.dataDir\"") {
            if let Some(comma_idx) = line.find(',') {
                let rhs = line[comma_idx + 1..]
                    .trim()
                    .trim_end_matches(';')
                    .trim_end_matches(')')
                    .trim();
                if let Ok(decoded) = serde_json::from_str::<String>(rhs) {
                    let clean = decoded.trim().to_string();
                    if !clean.is_empty() {
                        data_dir = Some(clean);
                    }
                }
            }
        }
    }

    (use_data_dir, data_dir)
}

/// Detects local Zotero data directory from Zotero profile `prefs.js`, falling back to
/// `~/Zotero` (or empty string if home dir cannot be resolved).
pub fn detect_default_zotero_dir() -> String {
    let mut profile_roots: Vec<PathBuf> = Vec::new();
    if let Some(config_dir) = dirs::config_dir() {
        #[cfg(target_os = "macos")]
        {
            // macOS stores Zotero profiles in ~/Library/Application Support/Zotero/Profiles
            profile_roots.push(config_dir.join("Zotero").join("Profiles"));
            profile_roots.push(config_dir.join("Zotero").join("Zotero").join("Profiles"));
        }
        #[cfg(not(target_os = "macos"))]
        {
            // Windows uses %APPDATA%\Zotero\Zotero\Profiles
            profile_roots.push(config_dir.join("Zotero").join("Zotero").join("Profiles"));
            profile_roots.push(config_dir.join("Zotero").join("Profiles"));
        }
    }
    #[cfg(target_os = "linux")]
    if let Some(home) = dirs::home_dir() {
        profile_roots.push(home.join(".zotero").join("zotero"));
    }

    for profiles_root in profile_roots {
        if let Ok(entries) = fs::read_dir(&profiles_root) {
            let mut profile_dirs: Vec<PathBuf> = entries
                .flatten()
                .map(|e| e.path())
                .filter(|p| p.is_dir())
                .collect();
            profile_dirs.sort_by_key(|p| {
                let name = p
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or("")
                    .to_ascii_lowercase();
                if name.contains("default") {
                    0
                } else {
                    1
                }
            });

            for profile_dir in profile_dirs {
                let prefs_path = profile_dir.join("prefs.js");
                if let Ok(content) = fs::read_to_string(&prefs_path) {
                    let (use_data_dir, maybe_dir) = parse_zotero_prefs_js(&content);
                    if use_data_dir {
                        if let Some(dir) = maybe_dir {
                            if Path::new(&dir).exists() {
                                return dir;
                            }
                        }
                    }
                }
            }
        }
    }

    if let Some(home) = dirs::home_dir() {
        return home.join("Zotero").to_string_lossy().into_owned();
    }
    String::new()
}

/// Detects `codex` binary across standard Windows/macOS/npm/Homebrew install locations and `PATH`.
pub fn detect_default_codex_path() -> String {
    #[cfg(windows)]
    {
        if let Some(local) = dirs::data_local_dir() {
            let candidate = local
                .join("Programs")
                .join("OpenAI")
                .join("Codex")
                .join("bin")
                .join("codex.exe");
            if candidate.exists() {
                return candidate.to_string_lossy().into_owned();
            }
        }

        if let Some(roaming) = dirs::config_dir() {
            for name in ["codex.cmd", "codex.exe"] {
                let npm_candidate = roaming.join("npm").join(name);
                if npm_candidate.exists() {
                    return npm_candidate.to_string_lossy().into_owned();
                }
            }
        }
    }

    #[cfg(not(windows))]
    {
        let mut unix_candidates: Vec<PathBuf> = vec![
            PathBuf::from("/opt/homebrew/bin/codex"),
            PathBuf::from("/usr/local/bin/codex"),
        ];
        if let Some(home) = dirs::home_dir() {
            unix_candidates.push(home.join(".npm-global").join("bin").join("codex"));
            unix_candidates.push(home.join(".local").join("bin").join("codex"));
            unix_candidates.push(home.join(".volta").join("bin").join("codex"));
            unix_candidates.push(home.join(".asdf").join("shims").join("codex"));
            unix_candidates.push(home.join(".fnm").join("current").join("bin").join("codex"));
        }
        for candidate in unix_candidates {
            if candidate.is_file() {
                return candidate.to_string_lossy().into_owned();
            }
        }
    }

    if let Some(path_var) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path_var) {
            #[cfg(windows)]
            let names: &[&str] = &["codex.exe", "codex.cmd", "codex"];
            #[cfg(not(windows))]
            let names: &[&str] = &["codex"];
            for name in names {
                let candidate = dir.join(name);
                if candidate.is_file() {
                    return candidate.to_string_lossy().into_owned();
                }
            }
        }
    }

    "codex".to_string()
}

/// Parses top-level `model = "..."` from `~/.codex/config.toml` content.
pub fn parse_codex_config_model(toml_content: &str) -> Option<String> {
    for raw_line in toml_content.lines() {
        let trimmed = raw_line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        if trimmed.starts_with('[') {
            break;
        }
        if let Some(rest) = trimmed.strip_prefix("model") {
            let rest = rest.trim_start();
            if let Some(after_eq) = rest.strip_prefix('=') {
                let val_part = after_eq.split('#').next().unwrap_or("").trim();
                let unquoted = if val_part.len() >= 2
                    && ((val_part.starts_with('"') && val_part.ends_with('"'))
                        || (val_part.starts_with('\'') && val_part.ends_with('\'')))
                {
                    &val_part[1..val_part.len() - 1]
                } else {
                    val_part
                };
                let clean = unquoted.trim();
                if !clean.is_empty() {
                    return Some(clean.to_string());
                }
            }
        }
    }
    None
}

/// Reads default Codex model from `~/.codex/config.toml` if present, else `"gpt-5.4"`.
pub fn detect_default_codex_model() -> String {
    if let Some(home) = dirs::home_dir() {
        let cfg = home.join(".codex").join("config.toml");
        if let Ok(content) = fs::read_to_string(&cfg) {
            if let Some(model) = parse_codex_config_model(&content) {
                return model;
            }
        }
    }
    "gpt-5.4".to_string()
}

pub fn configure_connection_pragmas(conn: &Connection) -> Result<()> {
    conn.execute_batch(
        "PRAGMA journal_mode = WAL;
         PRAGMA busy_timeout = 5000;
         PRAGMA foreign_keys = ON;
         PRAGMA synchronous = NORMAL;",
    )?;
    Ok(())
}

pub fn init_db(conn: &Connection) -> Result<()> {
    configure_connection_pragmas(conn)?;
    conn.execute_batch(SCHEMA_SQL)?;
    migrate_schema(conn)?;
    seed_default_settings(conn)?;
    crate::lab_seed_sops::seed_builtin_lab_sops_once(conn)?;
    Ok(())
}

/// Safely wipes all user tables in-place on an open SQLite connection, re-initializes the full
/// schema, default settings, and built-in SOP library via [`init_db`], and reclaims physical disk
/// space via WAL truncation + `VACUUM`. Returns the sorted list of cleared table names.
pub fn reset_database(conn: &mut Connection) -> Result<Vec<String>> {
    let tables: Vec<String> = {
        let mut stmt = conn.prepare(
            "SELECT name FROM sqlite_master
             WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
             ORDER BY name ASC",
        )?;
        let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
        let mut names = Vec::new();
        for row in rows {
            names.push(row?);
        }
        names
    };

    // Disable foreign keys outside the transaction so DROP TABLE succeeds in any order.
    conn.execute_batch("PRAGMA foreign_keys = OFF;")?;

    let drop_outcome: Result<()> = (|| {
        let tx = conn.transaction()?;
        for table in &tables {
            let escaped = table.replace('"', "\"\"");
            tx.execute(&format!("DROP TABLE IF EXISTS \"{escaped}\""), [])?;
        }
        tx.commit()?;
        Ok(())
    })();

    // Always restore foreign key enforcement before propagating any error.
    let _ = conn.execute_batch("PRAGMA foreign_keys = ON;");
    drop_outcome?;

    // Re-create tables/indexes, seed fresh default settings, and re-seed built-in SOP templates.
    init_db(conn)?;

    // Flush & truncate WAL, scrub freed pages with VACUUM, then truncate WAL again so `orion.db-wal`
    // shrinks cleanly without closing the live handle (preventing Windows file-lock conflicts).
    let _ = conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);");
    conn.execute_batch("VACUUM;")?;
    let _ = conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);");
    conn.execute_batch("PRAGMA foreign_keys = ON;")?;

    Ok(tables)
}

fn table_has_column(conn: &Connection, table: &str, column: &str) -> Result<bool> {
    let sql = format!("PRAGMA table_info({table})");
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map([], |row| row.get::<_, String>(1))?;
    for col in rows {
        if col?.eq_ignore_ascii_case(column) {
            return Ok(true);
        }
    }
    Ok(false)
}

fn migrate_schema(conn: &Connection) -> Result<()> {
    // v1.1 migration: add scholars.pubmed_query if upgrading from v1.0 DB
    if !table_has_column(conn, "scholars", "pubmed_query")? {
        conn.execute(
            "ALTER TABLE scholars ADD COLUMN pubmed_query TEXT NOT NULL DEFAULT ''",
            [],
        )?;
    }
    // v1.2 migration: add scholar_papers.abstract_zh if upgrading from v1.0/v1.1 DB
    if !table_has_column(conn, "scholar_papers", "abstract_zh")? {
        conn.execute(
            "ALTER TABLE scholar_papers ADD COLUMN abstract_zh TEXT NOT NULL DEFAULT ''",
            [],
        )?;
    }
    // v1.5 migration: add scholars.avatar_url, ideas.image_path, zotero_messages.quoted_image_path
    if !table_has_column(conn, "scholars", "avatar_url")? {
        conn.execute(
            "ALTER TABLE scholars ADD COLUMN avatar_url TEXT NOT NULL DEFAULT ''",
            [],
        )?;
    }
    if !table_has_column(conn, "ideas", "image_path")? {
        conn.execute(
            "ALTER TABLE ideas ADD COLUMN image_path TEXT NOT NULL DEFAULT ''",
            [],
        )?;
    }
    if !table_has_column(conn, "zotero_messages", "quoted_image_path")? {
        conn.execute(
            "ALTER TABLE zotero_messages ADD COLUMN quoted_image_path TEXT",
            [],
        )?;
    }
    // v1.5.7 migration: add expenses.delivery_note_path if upgrading from v1.5.6 DB
    if !table_has_column(conn, "expenses", "delivery_note_path")? {
        conn.execute(
            "ALTER TABLE expenses ADD COLUMN delivery_note_path TEXT NOT NULL DEFAULT ''",
            [],
        )?;
    }
    // v1.6 migration: add lab_daily_notes.images_json if upgrading from v1.5.x DB
    if !table_has_column(conn, "lab_daily_notes", "images_json")? {
        conn.execute(
            "ALTER TABLE lab_daily_notes ADD COLUMN images_json TEXT NOT NULL DEFAULT '[]'",
            [],
        )?;
    }
    // v1.6.7 migration: add `updated_at` to `research_topics` and `scholar_papers` so edits
    // (rename/color/keywords/active, read/star/abstract_zh/ai_summary) sync cleanly via LWW.
    if !table_has_column(conn, "research_topics", "updated_at")? {
        conn.execute(
            "ALTER TABLE research_topics ADD COLUMN updated_at TEXT NOT NULL DEFAULT ''",
            [],
        )?;
    }
    conn.execute(
        "UPDATE research_topics SET updated_at = created_at WHERE TRIM(updated_at) = ''",
        [],
    )?;
    if !table_has_column(conn, "scholar_papers", "updated_at")? {
        conn.execute(
            "ALTER TABLE scholar_papers ADD COLUMN updated_at TEXT NOT NULL DEFAULT ''",
            [],
        )?;
    }
    conn.execute(
        "UPDATE scholar_papers SET updated_at = created_at WHERE TRIM(updated_at) = ''",
        [],
    )?;
    // v1.8.4 migration: add `pinned` and `pinned_at` to `omicwork_sessions` for pinned session sorting
    if !table_has_column(conn, "omicwork_sessions", "pinned")? {
        conn.execute(
            "ALTER TABLE omicwork_sessions ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0",
            [],
        )?;
    }
    if !table_has_column(conn, "omicwork_sessions", "pinned_at")? {
        conn.execute(
            "ALTER TABLE omicwork_sessions ADD COLUMN pinned_at TEXT",
            [],
        )?;
    }
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_omicwork_sessions_project_pinned_updated
         ON omicwork_sessions(project_id, pinned DESC, pinned_at DESC, updated_at DESC)",
        [],
    )?;
    Ok(())
}

pub fn get_setting(conn: &Connection, key: &str) -> Result<Option<String>> {
    let value = conn
        .query_row(
            "SELECT value FROM app_settings WHERE key = ?1",
            params![key],
            |row| row.get::<_, String>(0),
        )
        .optional()?;
    Ok(value)
}

/// Internal helper for write-only secrets (`zotero_api_key`, `ncbi_api_key`).
/// Never expose return values directly to frontend DTOs or logs.
pub fn get_secret_setting(conn: &Connection, key: &str) -> Result<Option<String>> {
    Ok(get_setting(conn, key)?
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty()))
}

pub fn set_setting(conn: &Connection, key: &str, value: &str) -> Result<()> {
    let now = now_iso();
    conn.execute(
        "INSERT INTO app_settings (key, value, updated_at)
         VALUES (?1, ?2, ?3)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
        params![key, value, now],
    )?;
    Ok(())
}

/// Best-effort deletion tombstone recorder for cross-device Smart Merge folder sync.
/// Ensures deleted records propagate across devices instead of resurrecting on next sync.
pub fn record_sync_tombstone(conn: &Connection, table_name: &str, record_id: &str) {
    let table = table_name.trim();
    let id = record_id.trim();
    if table.is_empty() || id.is_empty() {
        return;
    }
    let now = now_iso();
    let _ = conn.execute(
        "INSERT INTO sync_tombstones (table_name, record_id, deleted_at)
         VALUES (?1, ?2, ?3)
         ON CONFLICT(table_name, record_id) DO UPDATE SET deleted_at = excluded.deleted_at",
        params![table, id, now],
    );
}

/// Best-effort deletion tombstone clearer used when an explicit record ID is re-created
/// (e.g. re-importing a deleted built-in SOP or upserting a known ID).
pub fn clear_sync_tombstone(conn: &Connection, table_name: &str, record_id: &str) {
    let table = table_name.trim();
    let id = record_id.trim();
    if table.is_empty() || id.is_empty() {
        return;
    }
    let _ = conn.execute(
        "DELETE FROM sync_tombstones WHERE table_name = ?1 AND record_id = ?2",
        params![table, id],
    );
}

pub fn get_all_settings_map(conn: &Connection) -> Result<HashMap<String, String>> {
    let mut stmt = conn.prepare("SELECT key, value FROM app_settings")?;
    let rows = stmt.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))?;
    let mut map = HashMap::new();
    for item in rows {
        let (k, v) = item?;
        map.insert(k, v);
    }
    Ok(map)
}

fn parse_string_list_setting(raw: &str) -> Vec<String> {
    serde_json::from_str::<Vec<String>>(raw).unwrap_or_else(|_| {
        raw.split([',', '，', '\n'])
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect()
    })
}

pub fn load_app_settings(conn: &Connection) -> Result<AppSettings> {
    let map = get_all_settings_map(conn)?;
    let get = |key: &str, default: &str| -> String {
        map.get(key)
            .cloned()
            .unwrap_or_else(|| default.to_string())
    };
    let get_bool = |key: &str, default: bool| -> bool {
        match map.get(key).map(|s| s.trim().to_ascii_lowercase()) {
            Some(ref v) if v == "true" || v == "1" => true,
            Some(ref v) if v == "false" || v == "0" => false,
            _ => default,
        }
    };
    let is_secret_set = |key: &str| -> bool {
        map.get(key)
            .map(|s| !s.trim().is_empty())
            .unwrap_or(false)
    };

    let keywords_raw = get("research_topics_keywords", DEFAULT_RESEARCH_KEYWORDS_JSON);
    let research_topics_keywords = parse_string_list_setting(&keywords_raw);
    let codex_saved_models = parse_string_list_setting(&get("codex_saved_models_json", "[]"));
    let agy_saved_models = parse_string_list_setting(&get("agy_saved_models_json", "[]"));
    let custom_api_saved_models =
        parse_string_list_setting(&get("custom_api_saved_models_json", "[]"));
    let nav_order = parse_string_list_setting(&get("nav_order", "[]"));
    let ai_provider_mode =
        normalize_ai_provider_mode(&get("ai_provider_mode", "codex_cli")).to_string();

    Ok(AppSettings {
        theme: get("theme", "dark"),
        zotero_dir: get("zotero_dir", &detect_default_zotero_dir()),
        codex_path: get("codex_path", &detect_default_codex_path()),
        codex_model: get("codex_model", &detect_default_codex_model()),
        codex_effort: get("codex_effort", "medium"),
        codex_use_mcp: get_bool("codex_use_mcp", false),
        research_topics_keywords,
        openalex_email: get("openalex_email", ""),
        zotero_web_api_enabled: get_bool("zotero_web_api_enabled", false),
        zotero_user_id: get("zotero_user_id", ""),
        zotero_api_key_set: is_secret_set("zotero_api_key"),
        user_name: get("user_name", ""),
        user_affiliation: get("user_affiliation", ""),
        onboarding_completed: get_bool("onboarding_completed", false),
        close_to_tray: get_bool("close_to_tray", true),
        auto_start: get_bool("auto_start", false),
        codex_saved_models,
        ncbi_api_key_set: is_secret_set("ncbi_api_key"),
        semantic_scholar_api_key_set: is_secret_set("semantic_scholar_api_key"),
        openalex_api_key_set: is_secret_set("openalex_api_key"),
        ai_provider_mode,
        agy_path: get("agy_path", &default_agy_path()),
        agy_model: {
            let m = get("agy_model", crate::agy_service::DEFAULT_AGY_MODEL);
            if m.trim().is_empty() {
                crate::agy_service::DEFAULT_AGY_MODEL.to_string()
            } else {
                m
            }
        },
        agy_saved_models,
        custom_api_base_url: get("custom_api_base_url", ""),
        custom_api_key_set: is_secret_set("custom_api_key"),
        custom_api_model: get("custom_api_model", ""),
        custom_api_saved_models,
        nav_order,
        language: normalize_language_pref(&get("language", "auto")).to_string(),
        contrast: normalize_contrast_pref(&get("contrast", "default")).to_string(),
    })
}

const DEFAULT_RESEARCH_KEYWORDS_JSON: &str = "[]";

fn seed_default_settings(conn: &Connection) -> Result<()> {
    // Use fixed epoch timestamp for factory defaults so a freshly installed device's untouched
    // defaults never beat real user-modified settings during cross-device LWW Smart Merge.
    let seed_ts = FACTORY_SEED_TIMESTAMP;
    let zotero_dir = detect_default_zotero_dir();
    let codex_path = detect_default_codex_path();
    let codex_model = detect_default_codex_model();
    let agy_path = default_agy_path();

    let defaults: [(&str, &str); 34] = [
        ("theme", "dark"),
        ("zotero_dir", &zotero_dir),
        ("codex_path", &codex_path),
        ("codex_model", &codex_model),
        ("codex_effort", "medium"),
        ("codex_use_mcp", "false"),
        ("research_topics_keywords", DEFAULT_RESEARCH_KEYWORDS_JSON),
        ("openalex_email", ""),
        ("zotero_web_api_enabled", "false"),
        ("zotero_user_id", ""),
        ("zotero_api_key", ""),
        ("user_name", ""),
        ("user_affiliation", ""),
        ("onboarding_completed", "false"),
        ("close_to_tray", "true"),
        ("auto_start", "false"),
        ("codex_saved_models_json", "[]"),
        ("ncbi_api_key", ""),
        ("semantic_scholar_api_key", ""),
        ("openalex_api_key", ""),
        ("ai_provider_mode", "codex_cli"),
        ("agy_path", &agy_path),
        ("agy_model", crate::agy_service::DEFAULT_AGY_MODEL),
        ("agy_saved_models_json", "[]"),
        ("agy_cached_models_json", "[]"),
        ("custom_api_base_url", ""),
        ("custom_api_key", ""),
        ("custom_api_model", ""),
        ("custom_api_saved_models_json", "[]"),
        ("nav_order", "[]"),
        ("language", "auto"),
        ("contrast", "default"),
        // Local-only OmicWork MCP server defaults (excluded from cross-device sync)
        ("omicwork_mcp_http_enabled", "true"),
        ("omicwork_mcp_http_port", "47891"),
    ];

    let mut stmt = conn.prepare(
        "INSERT OR IGNORE INTO app_settings (key, value, updated_at) VALUES (?1, ?2, ?3)",
    )?;
    for (key, value) in defaults {
        stmt.execute(params![key, value, seed_ts])?;
    }
    Ok(())
}

const SCHEMA_SQL: &str = r#"
PRAGMA journal_mode = WAL;
PRAGMA busy_timeout = 5000;
PRAGMA foreign_keys = ON;
PRAGMA synchronous = NORMAL;

-- ============================================================
-- MODULE 1: SCHOLAR PATROL (学界巡检)
-- ============================================================
CREATE TABLE IF NOT EXISTS scholars (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  affiliation TEXT NOT NULL DEFAULT '',
  research_focus TEXT NOT NULL DEFAULT '',
  homepage_url TEXT NOT NULL DEFAULT '',
  orcid TEXT NOT NULL DEFAULT '',
  openalex_id TEXT NOT NULL DEFAULT '',
  google_scholar_id TEXT NOT NULL DEFAULT '',
  pubmed_query TEXT NOT NULL DEFAULT '',
  avatar_url TEXT NOT NULL DEFAULT '',
  h_index INTEGER NOT NULL DEFAULT 0,
  works_count INTEGER NOT NULL DEFAULT 0,
  citations_count INTEGER NOT NULL DEFAULT 0,
  tags_json TEXT NOT NULL DEFAULT '[]',
  active INTEGER NOT NULL DEFAULT 1,
  last_synced_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS research_topics (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  keywords_json TEXT NOT NULL DEFAULT '[]',
  description TEXT NOT NULL DEFAULT '',
  color TEXT NOT NULL DEFAULT '#6366f1',
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS scholar_papers (
  id TEXT PRIMARY KEY,
  scholar_id TEXT REFERENCES scholars(id) ON DELETE SET NULL,
  topic_id TEXT REFERENCES research_topics(id) ON DELETE SET NULL,
  external_id TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  authors_json TEXT NOT NULL DEFAULT '[]',
  venue TEXT NOT NULL DEFAULT '',
  year INTEGER,
  published_date TEXT NOT NULL DEFAULT '',
  doi TEXT NOT NULL DEFAULT '',
  url TEXT NOT NULL DEFAULT '',
  pdf_url TEXT NOT NULL DEFAULT '',
  abstract_text TEXT NOT NULL DEFAULT '',
  abstract_zh TEXT NOT NULL DEFAULT '',
  ai_summary TEXT NOT NULL DEFAULT '',
  key_takeaway TEXT NOT NULL DEFAULT '',
  relevance_score INTEGER NOT NULL DEFAULT 50,
  matched_topics_json TEXT NOT NULL DEFAULT '[]',
  source TEXT NOT NULL DEFAULT 'openalex',
  is_read INTEGER NOT NULL DEFAULT 0,
  is_starred INTEGER NOT NULL DEFAULT 0,
  imported_to_zotero INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_scholar_papers_scholar ON scholar_papers(scholar_id);
CREATE INDEX IF NOT EXISTS idx_scholar_papers_date ON scholar_papers(published_date DESC);

CREATE TABLE IF NOT EXISTS patrol_runs (
  id TEXT PRIMARY KEY,
  mode TEXT NOT NULL,
  status TEXT NOT NULL,
  scholars_checked INTEGER NOT NULL DEFAULT 0,
  new_papers_count INTEGER NOT NULL DEFAULT 0,
  summary_markdown TEXT NOT NULL DEFAULT '',
  error_message TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT
);

-- ============================================================
-- MODULE 2: IDEA VAULT (灵感仓库)
-- ============================================================
CREATE TABLE IF NOT EXISTS ideas (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  content TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'inbox',
  research_line TEXT NOT NULL DEFAULT '',
  tags_json TEXT NOT NULL DEFAULT '[]',
  source TEXT NOT NULL DEFAULT '',
  priority TEXT NOT NULL DEFAULT 'medium',
  linked_zotero_key TEXT,
  linked_lab_id TEXT,
  organized_markdown TEXT NOT NULL DEFAULT '',
  image_path TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ideas_status ON ideas(status);
CREATE INDEX IF NOT EXISTS idx_ideas_updated ON ideas(updated_at DESC);

-- ============================================================
-- MODULE 3: RESEARCH TIMELINE & SUBMISSIONS (研究时间线 / 投稿追踪)
-- ============================================================
CREATE TABLE IF NOT EXISTS timeline_events (
  id TEXT PRIMARY KEY,
  event_type TEXT NOT NULL DEFAULT 'milestone',
  title TEXT NOT NULL,
  subtitle TEXT NOT NULL DEFAULT '',
  target_date TEXT NOT NULL,
  end_date TEXT,
  research_line TEXT NOT NULL DEFAULT '',
  venue TEXT NOT NULL DEFAULT '',
  tier_tags_json TEXT NOT NULL DEFAULT '[]',
  acceptance_rate TEXT NOT NULL DEFAULT '',
  starred INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'planned',
  progress INTEGER NOT NULL DEFAULT 0,
  notes TEXT NOT NULL DEFAULT '',
  linked_idea_id TEXT REFERENCES ideas(id) ON DELETE SET NULL,
  linked_lab_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_timeline_date ON timeline_events(target_date ASC);
CREATE INDEX IF NOT EXISTS idx_timeline_type ON timeline_events(event_type);

-- ============================================================
-- MODULE 4: ZOTERO AI READER & SAFE WRITE-BACK QUEUE
-- ============================================================
CREATE TABLE IF NOT EXISTS zotero_sessions (
  id TEXT PRIMARY KEY,
  zotero_item_key TEXT NOT NULL UNIQUE,
  paper_title TEXT NOT NULL DEFAULT '',
  attachment_key TEXT,
  codex_thread_id TEXT,
  model TEXT NOT NULL DEFAULT 'gpt-5.4',
  reasoning_effort TEXT NOT NULL DEFAULT 'medium',
  use_mcp INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS zotero_messages (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES zotero_sessions(id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  quoted_text TEXT,
  quoted_page INTEGER,
  quoted_image_path TEXT,
  usage_json TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_zotero_messages_session ON zotero_messages(session_id, created_at ASC);

CREATE TABLE IF NOT EXISTS zotero_pending_writes (
  id TEXT PRIMARY KEY,
  write_type TEXT NOT NULL,
  target_item_key TEXT NOT NULL,
  target_attachment_key TEXT,
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  zotero_created_key TEXT,
  error_message TEXT,
  created_at TEXT NOT NULL,
  synced_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_zotero_pending_status ON zotero_pending_writes(status);
CREATE INDEX IF NOT EXISTS idx_zotero_pending_target ON zotero_pending_writes(target_item_key);

-- ============================================================
-- MODULE 5: LAB SOPs, EXPERIMENT LOGS & DAILY NOTES (实验协议与记录)
-- ============================================================
CREATE TABLE IF NOT EXISTS lab_sops (
  id TEXT PRIMARY KEY,
  category TEXT NOT NULL DEFAULT 'wet',
  group_name TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL,
  tags_json TEXT NOT NULL DEFAULT '[]',
  summary TEXT NOT NULL DEFAULT '',
  objective TEXT NOT NULL DEFAULT '',
  principle TEXT NOT NULL DEFAULT '',
  sample_types TEXT NOT NULL DEFAULT '',
  reagents_or_env TEXT NOT NULL DEFAULT '',
  steps_json TEXT NOT NULL DEFAULT '[]',
  version TEXT NOT NULL DEFAULT 'v1.0',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_lab_sops_category ON lab_sops(category);

CREATE TABLE IF NOT EXISTS lab_logs (
  id TEXT PRIMARY KEY,
  sop_id TEXT REFERENCES lab_sops(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  date TEXT NOT NULL,
  research_line TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'running',
  step_checks_json TEXT NOT NULL DEFAULT '[]',
  observations TEXT NOT NULL DEFAULT '',
  conclusions TEXT NOT NULL DEFAULT '',
  next_actions TEXT NOT NULL DEFAULT '',
  linked_timeline_id TEXT REFERENCES timeline_events(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_lab_logs_date ON lab_logs(date DESC);
CREATE INDEX IF NOT EXISTS idx_lab_logs_sop ON lab_logs(sop_id);

CREATE TABLE IF NOT EXISTS lab_daily_notes (
  id TEXT PRIMARY KEY,
  date TEXT NOT NULL,
  content TEXT NOT NULL DEFAULT '',
  mentions_json TEXT NOT NULL DEFAULT '[]',
  images_json TEXT NOT NULL DEFAULT '[]',
  research_line TEXT NOT NULL DEFAULT '',
  mood_tag TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_lab_daily_notes_date ON lab_daily_notes(date DESC, created_at DESC);

-- ============================================================
-- MODULE 6: APP SETTINGS & JOURNAL METRICS CACHE
-- ============================================================
CREATE TABLE IF NOT EXISTS app_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS journal_metrics_cache (
  venue_key TEXT PRIMARY KEY,
  canonical_name TEXT NOT NULL DEFAULT '',
  issn TEXT NOT NULL DEFAULT '',
  cas_zone INTEGER,
  cas_top INTEGER NOT NULL DEFAULT 0,
  cas_category TEXT NOT NULL DEFAULT '',
  impact_factor REAL,
  jcr_quartile TEXT NOT NULL DEFAULT '',
  two_yr_citedness REAL,
  metrics_source TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL
);

-- ============================================================
-- MODULE 7: ACCOUNTING / EXPENSE TRACKING (实验记账)
-- ============================================================
CREATE TABLE IF NOT EXISTS expenses (
  id TEXT PRIMARY KEY,
  item_name TEXT NOT NULL,
  research_line TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL DEFAULT 'reagent',
  vendor TEXT NOT NULL DEFAULT '',
  catalog_no TEXT NOT NULL DEFAULT '',
  spec TEXT NOT NULL DEFAULT '',
  experiment_purpose TEXT NOT NULL DEFAULT '',
  linked_sop_id TEXT REFERENCES lab_sops(id) ON DELETE SET NULL,
  linked_log_id TEXT REFERENCES lab_logs(id) ON DELETE SET NULL,
  product_url TEXT NOT NULL DEFAULT '',
  image_path TEXT NOT NULL DEFAULT '',
  image_source_url TEXT NOT NULL DEFAULT '',
  delivery_note_path TEXT NOT NULL DEFAULT '',
  unit_price REAL NOT NULL DEFAULT 0.0,
  quantity REAL NOT NULL DEFAULT 1.0,
  total_amount REAL NOT NULL DEFAULT 0.0,
  currency TEXT NOT NULL DEFAULT 'CNY',
  purchase_date TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'purchased',
  invoice_no TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_expenses_research_line ON expenses(research_line);
CREATE INDEX IF NOT EXISTS idx_expenses_purchase_date ON expenses(purchase_date DESC, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_expenses_category ON expenses(category);
CREATE INDEX IF NOT EXISTS idx_expenses_status ON expenses(status);

-- ============================================================
-- MODULE 8: CLOUD SYNC TOMBSTONES (跨设备删除墓碑)
-- ============================================================
CREATE TABLE IF NOT EXISTS sync_tombstones (
  table_name TEXT NOT NULL,
  record_id TEXT NOT NULL,
  deleted_at TEXT NOT NULL,
  PRIMARY KEY (table_name, record_id)
);
CREATE INDEX IF NOT EXISTS idx_sync_tombstones_deleted_at ON sync_tombstones(deleted_at DESC);

-- ============================================================
-- MODULE 9: OMICWORK LOCAL-ONLY WORKBENCH (生信协作工作台，严格本地不参与同步)
-- ============================================================
CREATE TABLE IF NOT EXISTS omicwork_projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  workspace_path TEXT NOT NULL UNIQUE,
  pinned INTEGER NOT NULL DEFAULT 0,
  collapsed INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS omicwork_sessions (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES omicwork_projects(id) ON DELETE CASCADE,
  title TEXT NOT NULL DEFAULT '',
  workspace_path TEXT NOT NULL DEFAULT '',
  task_dir TEXT,
  language TEXT NOT NULL DEFAULT 'zh-CN',
  goal_title TEXT NOT NULL DEFAULT '',
  goal_summary TEXT NOT NULL DEFAULT '',
  source_harness TEXT NOT NULL DEFAULT 'mcp',
  decisions_json TEXT NOT NULL DEFAULT '[]',
  results_json TEXT NOT NULL DEFAULT '[]',
  assets_json TEXT NOT NULL DEFAULT '[]',
  notes_json TEXT NOT NULL DEFAULT '[]',
  pending_feedback_json TEXT NOT NULL DEFAULT '[]',
  pinned INTEGER NOT NULL DEFAULT 0,
  pinned_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_mcp_activity_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_omicwork_sessions_project_updated ON omicwork_sessions(project_id, updated_at DESC);
"#;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_init_db_schema_seeds_and_idempotency() {
        let conn = Connection::open_in_memory().expect("open in-memory sqlite");
        init_db(&conn).expect("first init_db");
        // Calling a second time must be idempotent
        init_db(&conn).expect("second init_db");

        let table_count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(table_count, 18, "Expected exactly 18 tables");
        assert_eq!(
            get_setting(&conn, "omicwork_mcp_http_enabled").unwrap().as_deref(),
            Some("true")
        );
        assert_eq!(
            get_setting(&conn, "omicwork_mcp_http_port").unwrap().as_deref(),
            Some("47891")
        );

        let wet_count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM lab_sops WHERE category = 'wet'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        let dry_count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM lab_sops WHERE category = 'dry'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(wet_count, 8);
        assert_eq!(dry_count, 4);

        let topic_count: i64 = conn
            .query_row("SELECT COUNT(*) FROM research_topics", [], |r| r.get(0))
            .unwrap();
        assert_eq!(topic_count, 0, "Open-source fresh DB must start with 0 personal topics");

        let settings = load_app_settings(&conn).unwrap();
        assert_eq!(settings.theme, "dark");
        assert!(!settings.codex_model.is_empty());
        assert_eq!(settings.codex_effort, "medium");
        assert!(!settings.codex_use_mcp);
        assert!(settings.research_topics_keywords.is_empty());
        assert!(!settings.zotero_api_key_set);
        assert!(settings.close_to_tray);
        assert!(!settings.auto_start);
        assert!(!settings.onboarding_completed);
        assert!(!settings.ncbi_api_key_set);
        assert!(!settings.semantic_scholar_api_key_set);
        assert!(!settings.openalex_api_key_set);
        assert_eq!(settings.ai_provider_mode, "codex_cli");
        assert_eq!(settings.agy_model, crate::agy_service::DEFAULT_AGY_MODEL);
        assert!(settings.agy_saved_models.is_empty());
        assert!(settings.custom_api_base_url.is_empty());
        assert!(!settings.custom_api_key_set);
        assert!(settings.custom_api_model.is_empty());
        assert!(settings.custom_api_saved_models.is_empty());
        assert!(settings.nav_order.is_empty());
        assert_eq!(settings.language, "auto");
        assert_eq!(settings.contrast, "default");

        set_setting(&conn, "zotero_api_key", "secret-dummy-value").unwrap();
        set_setting(&conn, "ncbi_api_key", "ncbi-secret-key").unwrap();
        set_setting(&conn, "semantic_scholar_api_key", "s2-secret-key").unwrap();
        set_setting(&conn, "custom_api_key", "sk-custom-secret-key").unwrap();
        set_setting(&conn, "ai_provider_mode", "custom_api").unwrap();
        let updated = load_app_settings(&conn).unwrap();
        assert!(updated.zotero_api_key_set);
        assert!(updated.ncbi_api_key_set);
        assert!(updated.semantic_scholar_api_key_set);
        assert!(updated.custom_api_key_set);
        assert_eq!(updated.ai_provider_mode, "custom_api");
        let serialized = serde_json::to_string(&updated).unwrap();
        assert!(!serialized.contains("secret-dummy-value"));
        assert!(!serialized.contains("ncbi-secret-key"));
        assert!(!serialized.contains("s2-secret-key"));
        assert!(!serialized.contains("sk-custom-secret-key"));
        assert!(serialized.contains("\"zoteroApiKeySet\":true"));
        assert!(serialized.contains("\"ncbiApiKeySet\":true"));
        assert!(serialized.contains("\"semanticScholarApiKeySet\":true"));
        assert!(serialized.contains("\"customApiKeySet\":true"));
        assert!(serialized.contains("\"aiProviderMode\":\"custom_api\""));
        assert!(serialized.contains("\"autoStart\":false"));
        assert!(serialized.contains("\"contrast\":\"default\""));

        // Verify serde default fallback when `autoStart` is absent in JSON
        let mut json_val = serde_json::to_value(&updated).unwrap();
        json_val.as_object_mut().unwrap().remove("autoStart");
        let deserialized: AppSettings = serde_json::from_value(json_val).unwrap();
        assert!(!deserialized.auto_start);
    }

    #[test]
    fn test_v15_migrations_idempotent() {
        let legacy = Connection::open_in_memory().unwrap();
        legacy
            .execute_batch(
                "CREATE TABLE scholars (
                    id TEXT PRIMARY KEY,
                    name TEXT NOT NULL,
                    pubmed_query TEXT NOT NULL DEFAULT '',
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                );
                INSERT INTO scholars (id, name, created_at, updated_at)
                VALUES ('s1', 'Alice', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
                CREATE TABLE ideas (
                    id TEXT PRIMARY KEY,
                    title TEXT NOT NULL,
                    status TEXT NOT NULL DEFAULT 'inbox',
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                );
                INSERT INTO ideas (id, title, created_at, updated_at)
                VALUES ('i1', 'Legacy Idea', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
                CREATE TABLE zotero_sessions (
                    id TEXT PRIMARY KEY,
                    zotero_item_key TEXT NOT NULL UNIQUE,
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                );
                INSERT INTO zotero_sessions (id, zotero_item_key, created_at, updated_at)
                VALUES ('zs1', 'ITEM1234', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
                CREATE TABLE zotero_messages (
                    id TEXT PRIMARY KEY,
                    session_id TEXT NOT NULL,
                    role TEXT NOT NULL,
                    content TEXT NOT NULL,
                    quoted_text TEXT,
                    quoted_page INTEGER,
                    usage_json TEXT,
                    created_at TEXT NOT NULL
                );
                INSERT INTO zotero_messages (id, session_id, role, content, created_at)
                VALUES ('m1', 'zs1', 'user', 'Hello', '2026-01-01T00:00:00Z');",
            )
            .unwrap();

        assert!(!table_has_column(&legacy, "scholars", "avatar_url").unwrap());
        assert!(!table_has_column(&legacy, "ideas", "image_path").unwrap());
        assert!(!table_has_column(&legacy, "zotero_messages", "quoted_image_path").unwrap());

        init_db(&legacy).unwrap();
        init_db(&legacy).unwrap();

        assert!(table_has_column(&legacy, "scholars", "avatar_url").unwrap());
        assert!(table_has_column(&legacy, "ideas", "image_path").unwrap());
        assert!(table_has_column(&legacy, "zotero_messages", "quoted_image_path").unwrap());

        let avatar: String = legacy
            .query_row("SELECT avatar_url FROM scholars WHERE id = 's1'", [], |r| r.get(0))
            .unwrap();
        let img: String = legacy
            .query_row("SELECT image_path FROM ideas WHERE id = 'i1'", [], |r| r.get(0))
            .unwrap();
        let quoted_img: Option<String> = legacy
            .query_row(
                "SELECT quoted_image_path FROM zotero_messages WHERE id = 'm1'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        let daily_notes_exists: i64 = legacy
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'lab_daily_notes'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(avatar, "");
        assert_eq!(img, "");
        assert_eq!(quoted_img, None);
        assert_eq!(daily_notes_exists, 1);
    }

    #[test]
    fn test_parse_zotero_prefs_and_codex_config_and_migration() {
        let prefs = r#"
// Mozilla User Preferences
user_pref("extensions.zotero.dataDir", "D:\\Research\\ZoteroData");
user_pref("extensions.zotero.useDataDir", true);
"#;
        let (use_dir, dir) = parse_zotero_prefs_js(prefs);
        assert!(use_dir);
        assert_eq!(dir.as_deref(), Some(r"D:\Research\ZoteroData"));

        let cfg = r#"
# user codex config
model = "gpt-5.4"
[windows]
model = "should-ignore-section"
"#;
        assert_eq!(parse_codex_config_model(cfg).as_deref(), Some("gpt-5.4"));

        // Verify idempotent v1.0 -> v1.1 scholars.pubmed_query migration
        let legacy = Connection::open_in_memory().unwrap();
        legacy
            .execute_batch(
                "CREATE TABLE scholars (
                    id TEXT PRIMARY KEY,
                    name TEXT NOT NULL,
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                );",
            )
            .unwrap();
        assert!(!table_has_column(&legacy, "scholars", "pubmed_query").unwrap());
        init_db(&legacy).unwrap();
        assert!(table_has_column(&legacy, "scholars", "pubmed_query").unwrap());
        init_db(&legacy).unwrap();
    }

    #[test]
    fn test_v12_scholar_papers_abstract_zh_migration_idempotent() {
        let legacy = Connection::open_in_memory().unwrap();
        legacy
            .execute_batch(
                "CREATE TABLE scholar_papers (
                    id TEXT PRIMARY KEY,
                    scholar_id TEXT,
                    topic_id TEXT,
                    external_id TEXT NOT NULL UNIQUE,
                    title TEXT NOT NULL,
                    authors_json TEXT NOT NULL DEFAULT '[]',
                    venue TEXT NOT NULL DEFAULT '',
                    year INTEGER,
                    published_date TEXT NOT NULL DEFAULT '',
                    doi TEXT NOT NULL DEFAULT '',
                    url TEXT NOT NULL DEFAULT '',
                    pdf_url TEXT NOT NULL DEFAULT '',
                    abstract_text TEXT NOT NULL DEFAULT '',
                    ai_summary TEXT NOT NULL DEFAULT '',
                    key_takeaway TEXT NOT NULL DEFAULT '',
                    relevance_score INTEGER NOT NULL DEFAULT 50,
                    matched_topics_json TEXT NOT NULL DEFAULT '[]',
                    source TEXT NOT NULL DEFAULT 'openalex',
                    is_read INTEGER NOT NULL DEFAULT 0,
                    is_starred INTEGER NOT NULL DEFAULT 0,
                    imported_to_zotero INTEGER NOT NULL DEFAULT 0,
                    created_at TEXT NOT NULL
                );
                INSERT INTO scholar_papers (
                    id, external_id, title, abstract_text, created_at
                ) VALUES (
                    'legacy-paper-1', 'doi:10.1000/legacy', 'Legacy Paper',
                    'Original English abstract.', '2026-01-01T00:00:00Z'
                );",
            )
            .unwrap();

        assert!(!table_has_column(&legacy, "scholar_papers", "abstract_zh").unwrap());
        init_db(&legacy).unwrap();
        assert!(table_has_column(&legacy, "scholar_papers", "abstract_zh").unwrap());

        let initial_zh: String = legacy
            .query_row(
                "SELECT abstract_zh FROM scholar_papers WHERE id = 'legacy-paper-1'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(initial_zh, "");

        legacy
            .execute(
                "UPDATE scholar_papers SET abstract_zh = ?1 WHERE id = 'legacy-paper-1'",
                params!["原始英文摘要的中文译文。"],
            )
            .unwrap();

        // Second init_db must be idempotent and keep existing translated abstract intact
        init_db(&legacy).unwrap();
        let persisted_zh: String = legacy
            .query_row(
                "SELECT abstract_zh FROM scholar_papers WHERE id = 'legacy-paper-1'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(persisted_zh, "原始英文摘要的中文译文。");
    }

    #[test]
    fn test_language_setting_default_and_persistence() {
        let conn = Connection::open_in_memory().unwrap();
        init_db(&conn).unwrap();

        set_setting(&conn, "theme", "light").unwrap();
        set_setting(&conn, "user_name", "Dr. Researcher").unwrap();

        let initial = load_app_settings(&conn).unwrap();
        assert_eq!(initial.language, "auto");
        assert_eq!(initial.theme, "light");
        assert_eq!(initial.user_name, "Dr. Researcher");

        set_setting(&conn, "language", "en").unwrap();
        let en_settings = load_app_settings(&conn).unwrap();
        assert_eq!(en_settings.language, "en");
        assert_eq!(en_settings.theme, "light");
        assert_eq!(en_settings.user_name, "Dr. Researcher");

        set_setting(&conn, "language", "zh-CN").unwrap();
        // Re-running init_db must not overwrite user's chosen language
        init_db(&conn).unwrap();
        let zh_settings = load_app_settings(&conn).unwrap();
        assert_eq!(zh_settings.language, "zh-CN");
        assert_eq!(zh_settings.theme, "light");
        assert_eq!(zh_settings.user_name, "Dr. Researcher");

        // Verify serde default fallback when `language` is absent in JSON
        let mut json_val = serde_json::to_value(&zh_settings).unwrap();
        json_val.as_object_mut().unwrap().remove("language");
        let deserialized: AppSettings = serde_json::from_value(json_val).unwrap();
        assert_eq!(deserialized.language, "auto");
    }

    #[test]
    fn test_contrast_setting_default_and_persistence() {
        let conn = Connection::open_in_memory().unwrap();
        init_db(&conn).unwrap();

        assert_eq!(normalize_contrast_pref("strong"), "strong");
        assert_eq!(normalize_contrast_pref("HIGH"), "strong");
        assert_eq!(normalize_contrast_pref("  Strong "), "strong");
        assert_eq!(normalize_contrast_pref("default"), "default");
        assert_eq!(normalize_contrast_pref(""), "default");
        assert_eq!(normalize_contrast_pref("unknown"), "default");

        let initial = load_app_settings(&conn).unwrap();
        assert_eq!(initial.contrast, "default");

        set_setting(&conn, "contrast", "strong").unwrap();
        // Re-running init_db must not overwrite user's chosen contrast preference
        init_db(&conn).unwrap();
        let persisted = load_app_settings(&conn).unwrap();
        assert_eq!(persisted.contrast, "strong");

        // Verify serde default fallback when `contrast` is absent in JSON
        let mut json_val = serde_json::to_value(&persisted).unwrap();
        json_val.as_object_mut().unwrap().remove("contrast");
        let deserialized: AppSettings = serde_json::from_value(json_val).unwrap();
        assert_eq!(deserialized.contrast, "default");
    }

    #[test]
    fn test_v157_expenses_delivery_note_migration_idempotent() {
        let legacy = Connection::open_in_memory().unwrap();
        legacy
            .execute_batch(
                "CREATE TABLE expenses (
                    id TEXT PRIMARY KEY,
                    item_name TEXT NOT NULL,
                    research_line TEXT NOT NULL DEFAULT '',
                    category TEXT NOT NULL DEFAULT 'reagent',
                    vendor TEXT NOT NULL DEFAULT '',
                    catalog_no TEXT NOT NULL DEFAULT '',
                    spec TEXT NOT NULL DEFAULT '',
                    experiment_purpose TEXT NOT NULL DEFAULT '',
                    linked_sop_id TEXT,
                    linked_log_id TEXT,
                    product_url TEXT NOT NULL DEFAULT '',
                    image_path TEXT NOT NULL DEFAULT '',
                    image_source_url TEXT NOT NULL DEFAULT '',
                    unit_price REAL NOT NULL DEFAULT 0.0,
                    quantity REAL NOT NULL DEFAULT 1.0,
                    total_amount REAL NOT NULL DEFAULT 0.0,
                    currency TEXT NOT NULL DEFAULT 'CNY',
                    purchase_date TEXT NOT NULL,
                    status TEXT NOT NULL DEFAULT 'purchased',
                    invoice_no TEXT NOT NULL DEFAULT '',
                    notes TEXT NOT NULL DEFAULT '',
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                );
                INSERT INTO expenses (
                    id, item_name, research_line, vendor, image_path,
                    unit_price, quantity, total_amount, currency, purchase_date,
                    status, invoice_no, notes, created_at, updated_at
                ) VALUES (
                    'legacy-exp-1', 'PBS Buffer 1X', 'Line Alpha', 'BioVendor',
                    'C:\\data\\media\\expenses\\exp_old.png',
                    120.0, 2.0, 240.0, 'CNY', '2026-10-20',
                    'purchased', 'INV-100', 'Stored at 4C',
                    '2026-10-20T08:00:00Z', '2026-10-20T08:00:00Z'
                );",
            )
            .unwrap();

        assert!(!table_has_column(&legacy, "expenses", "delivery_note_path").unwrap());
        init_db(&legacy).unwrap();
        assert!(table_has_column(&legacy, "expenses", "delivery_note_path").unwrap());

        let (item_name, line, total, dn_path): (String, String, f64, String) = legacy
            .query_row(
                "SELECT item_name, research_line, total_amount, delivery_note_path FROM expenses WHERE id = 'legacy-exp-1'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .unwrap();
        assert_eq!(item_name, "PBS Buffer 1X");
        assert_eq!(line, "Line Alpha");
        assert_eq!(total, 240.0);
        assert_eq!(dn_path, "");

        legacy
            .execute(
                "UPDATE expenses SET delivery_note_path = ?1 WHERE id = 'legacy-exp-1'",
                params![r"C:\data\media\expenses\dn_abc123.pdf"],
            )
            .unwrap();

        // Second init_db must be idempotent and keep existing rows & delivery_note_path intact
        init_db(&legacy).unwrap();
        let persisted_dn: String = legacy
            .query_row(
                "SELECT delivery_note_path FROM expenses WHERE id = 'legacy-exp-1'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(persisted_dn, r"C:\data\media\expenses\dn_abc123.pdf");
    }

    #[test]
    fn test_v16_lab_daily_notes_images_and_tombstones_migration_idempotent() {
        let legacy = Connection::open_in_memory().unwrap();
        legacy
            .execute_batch(
                "CREATE TABLE lab_daily_notes (
                    id TEXT PRIMARY KEY,
                    date TEXT NOT NULL,
                    content TEXT NOT NULL DEFAULT '',
                    mentions_json TEXT NOT NULL DEFAULT '[]',
                    research_line TEXT NOT NULL DEFAULT '',
                    mood_tag TEXT NOT NULL DEFAULT '',
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                );
                INSERT INTO lab_daily_notes (id, date, content, created_at, updated_at)
                VALUES ('n1', '2026-12-01', 'Legacy quick note', '2026-12-01T08:00:00Z', '2026-12-01T08:00:00Z');",
            )
            .unwrap();

        assert!(!table_has_column(&legacy, "lab_daily_notes", "images_json").unwrap());
        init_db(&legacy).unwrap();
        init_db(&legacy).unwrap();

        assert!(table_has_column(&legacy, "lab_daily_notes", "images_json").unwrap());
        let imgs: String = legacy
            .query_row(
                "SELECT images_json FROM lab_daily_notes WHERE id = 'n1'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(imgs, "[]");

        let tomb_exists: i64 = legacy
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'sync_tombstones'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(tomb_exists, 1);

        record_sync_tombstone(&legacy, "ideas", "idea-1");
        record_sync_tombstone(&legacy, "ideas", "idea-1");
        record_sync_tombstone(&legacy, "", "ignored");
        let tomb_count: i64 = legacy
            .query_row(
                "SELECT COUNT(*) FROM sync_tombstones WHERE table_name = 'ideas' AND record_id = 'idea-1'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(tomb_count, 1);
    }

    #[test]
    fn test_parse_codex_config_model_single_quote_char_no_panic() {
        assert_eq!(parse_codex_config_model("model = \""), Some("\"".to_string()));
        assert_eq!(parse_codex_config_model("model = '"), Some("'".to_string()));
        assert_eq!(parse_codex_config_model("model = \"\""), None);
        assert_eq!(parse_codex_config_model("model = ''"), None);
        assert_eq!(
            parse_codex_config_model("model = \"gpt-5.4\""),
            Some("gpt-5.4".to_string())
        );
        assert_eq!(
            parse_codex_config_model("model = 'gpt-5.4'"),
            Some("gpt-5.4".to_string())
        );
    }

    #[test]
    fn test_v167_research_topics_and_scholar_papers_updated_at_migration_idempotent() {
        let legacy = Connection::open_in_memory().unwrap();
        legacy
            .execute_batch(
                "CREATE TABLE research_topics (
                    id TEXT PRIMARY KEY,
                    name TEXT NOT NULL,
                    keywords_json TEXT NOT NULL DEFAULT '[]',
                    description TEXT NOT NULL DEFAULT '',
                    color TEXT NOT NULL DEFAULT '#6366f1',
                    active INTEGER NOT NULL DEFAULT 1,
                    created_at TEXT NOT NULL
                );
                INSERT INTO research_topics (id, name, keywords_json, description, color, active, created_at)
                VALUES ('topic-1', 'Spatial Omics', '[\"Visium\"]', 'desc', '#10b981', 1, '2026-02-01T08:00:00Z');

                CREATE TABLE scholar_papers (
                    id TEXT PRIMARY KEY,
                    scholar_id TEXT,
                    topic_id TEXT,
                    external_id TEXT NOT NULL UNIQUE,
                    title TEXT NOT NULL,
                    authors_json TEXT NOT NULL DEFAULT '[]',
                    venue TEXT NOT NULL DEFAULT '',
                    year INTEGER,
                    published_date TEXT NOT NULL DEFAULT '',
                    doi TEXT NOT NULL DEFAULT '',
                    url TEXT NOT NULL DEFAULT '',
                    pdf_url TEXT NOT NULL DEFAULT '',
                    abstract_text TEXT NOT NULL DEFAULT '',
                    abstract_zh TEXT NOT NULL DEFAULT '',
                    ai_summary TEXT NOT NULL DEFAULT '',
                    key_takeaway TEXT NOT NULL DEFAULT '',
                    relevance_score INTEGER NOT NULL DEFAULT 50,
                    matched_topics_json TEXT NOT NULL DEFAULT '[]',
                    source TEXT NOT NULL DEFAULT 'openalex',
                    is_read INTEGER NOT NULL DEFAULT 0,
                    is_starred INTEGER NOT NULL DEFAULT 0,
                    imported_to_zotero INTEGER NOT NULL DEFAULT 0,
                    created_at TEXT NOT NULL
                );
                INSERT INTO scholar_papers (id, topic_id, external_id, title, created_at)
                VALUES ('paper-1', 'topic-1', 'W111', 'Legacy Paper', '2026-02-02T09:00:00Z');",
            )
            .unwrap();

        assert!(!table_has_column(&legacy, "research_topics", "updated_at").unwrap());
        assert!(!table_has_column(&legacy, "scholar_papers", "updated_at").unwrap());

        init_db(&legacy).unwrap();
        assert!(table_has_column(&legacy, "research_topics", "updated_at").unwrap());
        assert!(table_has_column(&legacy, "scholar_papers", "updated_at").unwrap());

        let topic_upd: String = legacy
            .query_row(
                "SELECT updated_at FROM research_topics WHERE id = 'topic-1'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        let paper_upd: String = legacy
            .query_row(
                "SELECT updated_at FROM scholar_papers WHERE id = 'paper-1'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(topic_upd, "2026-02-01T08:00:00Z");
        assert_eq!(paper_upd, "2026-02-02T09:00:00Z");

        // Update timestamps and re-run init_db: must be idempotent and preserve newer updated_at
        legacy
            .execute(
                "UPDATE research_topics SET updated_at = '2026-05-01T10:00:00Z' WHERE id = 'topic-1'",
                [],
            )
            .unwrap();
        legacy
            .execute(
                "UPDATE scholar_papers SET updated_at = '2026-05-02T11:00:00Z' WHERE id = 'paper-1'",
                [],
            )
            .unwrap();

        init_db(&legacy).unwrap();
        let topic_upd2: String = legacy
            .query_row(
                "SELECT updated_at FROM research_topics WHERE id = 'topic-1'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        let paper_upd2: String = legacy
            .query_row(
                "SELECT updated_at FROM scholar_papers WHERE id = 'paper-1'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(topic_upd2, "2026-05-01T10:00:00Z");
        assert_eq!(paper_upd2, "2026-05-02T11:00:00Z");
    }

    #[test]
    fn test_factory_seed_settings_use_epoch_timestamp_and_clear_tombstone() {
        let conn = Connection::open_in_memory().unwrap();
        init_db(&conn).unwrap();

        for key in ["theme", "contrast", "language", "onboarding_completed"] {
            let ts: String = conn
                .query_row(
                    "SELECT updated_at FROM app_settings WHERE key = ?1",
                    params![key],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(
                ts, FACTORY_SEED_TIMESTAMP,
                "Factory default setting '{key}' should carry epoch timestamp"
            );
        }

        set_setting(&conn, "theme", "light").unwrap();
        let theme_ts: String = conn
            .query_row(
                "SELECT updated_at FROM app_settings WHERE key = 'theme'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert!(theme_ts.as_str() > FACTORY_SEED_TIMESTAMP);

        record_sync_tombstone(&conn, "research_topics", "t-clear");
        let before: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM sync_tombstones WHERE table_name = 'research_topics' AND record_id = 't-clear'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(before, 1);
        clear_sync_tombstone(&conn, "research_topics", "t-clear");
        let after: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM sync_tombstones WHERE table_name = 'research_topics' AND record_id = 't-clear'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(after, 0);
    }

    #[test]
    fn test_v184_omicwork_sessions_pinned_migration_idempotent() {
        let legacy = Connection::open_in_memory().unwrap();
        legacy
            .execute_batch(
                "CREATE TABLE omicwork_projects (
                    id TEXT PRIMARY KEY,
                    name TEXT NOT NULL,
                    workspace_path TEXT NOT NULL UNIQUE,
                    pinned INTEGER NOT NULL DEFAULT 0,
                    collapsed INTEGER NOT NULL DEFAULT 0,
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                );
                INSERT INTO omicwork_projects (id, name, workspace_path, created_at, updated_at)
                VALUES ('proj-legacy', 'LegacyBio', 'D:\\LegacyBio', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z');

                CREATE TABLE omicwork_sessions (
                    id TEXT PRIMARY KEY,
                    project_id TEXT NOT NULL REFERENCES omicwork_projects(id) ON DELETE CASCADE,
                    title TEXT NOT NULL DEFAULT '',
                    workspace_path TEXT NOT NULL DEFAULT '',
                    task_dir TEXT,
                    language TEXT NOT NULL DEFAULT 'zh-CN',
                    goal_title TEXT NOT NULL DEFAULT '',
                    goal_summary TEXT NOT NULL DEFAULT '',
                    source_harness TEXT NOT NULL DEFAULT 'mcp',
                    decisions_json TEXT NOT NULL DEFAULT '[]',
                    results_json TEXT NOT NULL DEFAULT '[]',
                    assets_json TEXT NOT NULL DEFAULT '[]',
                    notes_json TEXT NOT NULL DEFAULT '[]',
                    pending_feedback_json TEXT NOT NULL DEFAULT '[]',
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL,
                    last_mcp_activity_at TEXT
                );
                INSERT INTO omicwork_sessions (id, project_id, title, workspace_path, created_at, updated_at)
                VALUES ('ow-legacy-1', 'proj-legacy', 'Old Session', 'D:\\LegacyBio', '2026-12-01T01:00:00Z', '2026-12-01T01:00:00Z');",
            )
            .unwrap();

        assert!(!table_has_column(&legacy, "omicwork_sessions", "pinned").unwrap());
        assert!(!table_has_column(&legacy, "omicwork_sessions", "pinned_at").unwrap());

        init_db(&legacy).unwrap();
        init_db(&legacy).unwrap();

        assert!(table_has_column(&legacy, "omicwork_sessions", "pinned").unwrap());
        assert!(table_has_column(&legacy, "omicwork_sessions", "pinned_at").unwrap());

        let (pinned, pinned_at): (i64, Option<String>) = legacy
            .query_row(
                "SELECT pinned, pinned_at FROM omicwork_sessions WHERE id = 'ow-legacy-1'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(pinned, 0);
        assert_eq!(pinned_at, None);

        legacy
            .execute(
                "UPDATE omicwork_sessions SET pinned = 1, pinned_at = '2026-12-20T10:00:00.000Z' WHERE id = 'ow-legacy-1'",
                [],
            )
            .unwrap();
        init_db(&legacy).unwrap();

        let (pinned_after, pinned_at_after): (i64, Option<String>) = legacy
            .query_row(
                "SELECT pinned, pinned_at FROM omicwork_sessions WHERE id = 'ow-legacy-1'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(pinned_after, 1);
        assert_eq!(pinned_at_after.as_deref(), Some("2026-12-20T10:00:00.000Z"));
    }
}
