use std::collections::HashMap;

use anyhow::{anyhow, Result};
use rusqlite::{params, Connection};
use tauri::State;

use crate::autostart::{self, AutoStartBackend, SystemAutoStart};
use crate::core_models::TopicRenameResult;
use crate::db::{self, AppSettings};
use crate::state::AppState;

fn normalize_setting_key(raw: &str) -> &str {
    match raw {
        "zoteroDir" => "zotero_dir",
        "codexPath" => "codex_path",
        "codexModel" => "codex_model",
        "codexEffort" => "codex_effort",
        "codexUseMcp" => "codex_use_mcp",
        "researchTopicsKeywords" => "research_topics_keywords",
        "openalexEmail" => "openalex_email",
        "zoteroWebApiEnabled" => "zotero_web_api_enabled",
        "zoteroUserId" => "zotero_user_id",
        "zoteroApiKey" => "zotero_api_key",
        "userName" => "user_name",
        "userAffiliation" => "user_affiliation",
        "onboardingCompleted" => "onboarding_completed",
        "closeToTray" => "close_to_tray",
        "autoStart" | "auto_start" => "auto_start",
        "codexSavedModels" | "codexSavedModelsJson" => "codex_saved_models_json",
        "ncbiApiKey" => "ncbi_api_key",
        "semanticScholarApiKey" => "semantic_scholar_api_key",
        "openalexApiKey" => "openalex_api_key",
        "aiProviderMode" | "ai_provider_mode" => "ai_provider_mode",
        "agyPath" | "agy_path" => "agy_path",
        "agyModel" | "agy_model" => "agy_model",
        "agySavedModels" | "agySavedModelsJson" | "agy_saved_models" | "agy_saved_models_json" => {
            "agy_saved_models_json"
        }
        "customApiBaseUrl" => "custom_api_base_url",
        "customApiKey" => "custom_api_key",
        "customApiModel" => "custom_api_model",
        "customApiSavedModels" | "customApiSavedModelsJson" => "custom_api_saved_models_json",
        "navOrder" | "nav_order" => "nav_order",
        "language" => "language",
        "contrast" | "uiContrast" | "ui_contrast" => "contrast",
        other => other,
    }
}

fn is_readonly_flag_key(key: &str) -> bool {
    matches!(
        key,
        "zoteroApiKeySet"
            | "zotero_api_key_set"
            | "ncbiApiKeySet"
            | "ncbi_api_key_set"
            | "semanticScholarApiKeySet"
            | "semantic_scholar_api_key_set"
            | "openalexApiKeySet"
            | "openalex_api_key_set"
            | "customApiKeySet"
            | "custom_api_key_set"
    )
}

fn is_secret_setting_key(key: &str) -> bool {
    matches!(
        key,
        "zotero_api_key"
            | "ncbi_api_key"
            | "semantic_scholar_api_key"
            | "openalex_api_key"
            | "custom_api_key"
    )
}

fn is_string_list_setting_key(key: &str) -> bool {
    matches!(
        key,
        "research_topics_keywords"
            | "codex_saved_models_json"
            | "agy_saved_models_json"
            | "custom_api_saved_models_json"
            | "nav_order"
    )
}

fn normalize_string_list_json(raw: &str) -> Result<String> {
    let trimmed = raw.trim();
    let parsed: Vec<String> = if let Ok(vec) = serde_json::from_str::<Vec<String>>(trimmed) {
        vec
    } else if trimmed.is_empty() {
        Vec::new()
    } else {
        trimmed
            .split([',', '，', '\n'])
            .map(|s| s.trim().to_string())
            .collect()
    };

    let mut deduped = Vec::new();
    for item in parsed {
        let clean = item.trim().to_string();
        if !clean.is_empty() && !deduped.contains(&clean) {
            deduped.push(clean);
        }
    }
    Ok(serde_json::to_string(&deduped)?)
}

struct NoopAutoStart;

impl AutoStartBackend for NoopAutoStart {
    fn is_enabled(&self) -> Result<bool> {
        Err(anyhow!("noop"))
    }

    fn set_enabled(&self, _enabled: bool) -> Result<()> {
        Ok(())
    }
}

pub fn settings_get_all_with_backend(
    conn: &Connection,
    backend: &dyn AutoStartBackend,
) -> Result<AppSettings> {
    let mut settings = db::load_app_settings(conn)?;
    if let Ok(system_enabled) = backend.is_enabled() {
        if settings.auto_start != system_enabled {
            let _ = db::set_setting(
                conn,
                "auto_start",
                if system_enabled { "true" } else { "false" },
            );
            settings.auto_start = system_enabled;
        }
    }
    Ok(settings)
}

pub fn settings_update_with_backend(
    conn: &Connection,
    updates: HashMap<String, String>,
    backend: &dyn AutoStartBackend,
) -> Result<AppSettings> {
    let mut pending_auto_start: Option<bool> = None;
    let mut other_updates: Vec<(String, String)> = Vec::with_capacity(updates.len());

    for (raw_key, value) in updates {
        let key = normalize_setting_key(raw_key.trim());
        if key.is_empty() || is_readonly_flag_key(key) {
            continue;
        }
        if key == "auto_start" {
            let parsed = autostart::parse_bool_setting(&value)?;
            pending_auto_start = Some(parsed);
            continue;
        }
        other_updates.push((key.to_string(), value));
    }

    // Apply system auto-start change before persisting to DB so OS errors never leave DB out of sync.
    if let Some(enabled) = pending_auto_start {
        backend.set_enabled(enabled)?;
        db::set_setting(conn, "auto_start", if enabled { "true" } else { "false" })?;
    }

    for (key, value) in other_updates {
        let key = key.as_str();
        if is_secret_setting_key(key) {
            let trimmed = value.trim();
            if trimmed.is_empty() {
                // Ignore accidental blank submissions so an existing key isn't wiped unintentionally
                continue;
            }
            if trimmed == "__CLEAR__" {
                db::set_setting(conn, key, "")?;
            } else {
                db::set_setting(conn, key, trimmed)?;
            }
            continue;
        }
        if is_string_list_setting_key(key) {
            let normalized = normalize_string_list_json(&value)?;
            db::set_setting(conn, key, &normalized)?;
            continue;
        }
        if key == "ai_provider_mode" {
            let mode = db::normalize_ai_provider_mode(&value);
            db::set_setting(conn, key, mode)?;
            continue;
        }
        if key == "language" {
            let normalized = db::normalize_language_pref(&value);
            db::set_setting(conn, key, normalized)?;
            continue;
        }
        if key == "contrast" {
            let normalized = db::normalize_contrast_pref(&value);
            db::set_setting(conn, key, normalized)?;
            continue;
        }
        db::set_setting(conn, key, value.trim())?;
    }

    let mut settings = db::load_app_settings(conn)?;
    if let Some(enabled) = pending_auto_start {
        settings.auto_start = enabled;
    } else if let Ok(system_enabled) = backend.is_enabled() {
        if settings.auto_start != system_enabled {
            let _ = db::set_setting(
                conn,
                "auto_start",
                if system_enabled { "true" } else { "false" },
            );
            settings.auto_start = system_enabled;
        }
    }
    Ok(settings)
}

pub fn settings_update_inner(
    conn: &Connection,
    updates: HashMap<String, String>,
) -> Result<AppSettings> {
    settings_update_with_backend(conn, updates, &NoopAutoStart)
}

pub fn autostart_get_status_with_backend(
    conn: &Connection,
    backend: &dyn AutoStartBackend,
) -> Result<bool> {
    let enabled = backend.is_enabled()?;
    let _ = db::set_setting(conn, "auto_start", if enabled { "true" } else { "false" });
    Ok(enabled)
}

pub fn autostart_set_enabled_with_backend(
    conn: &Connection,
    enabled: bool,
    backend: &dyn AutoStartBackend,
) -> Result<bool> {
    backend.set_enabled(enabled)?;
    db::set_setting(conn, "auto_start", if enabled { "true" } else { "false" })?;
    Ok(enabled)
}

pub fn topic_rename_references_inner(
    conn: &Connection,
    old_name: &str,
    new_name: &str,
) -> Result<TopicRenameResult> {
    let old_clean = old_name.trim();
    let new_clean = new_name.trim();
    if old_clean.is_empty() {
        return Err(anyhow!("Original research line name cannot be empty"));
    }
    if old_clean == new_clean {
        return Ok(TopicRenameResult::default());
    }

    let now = db::now_iso();
    let tx = conn.unchecked_transaction()?;
    let ideas_updated = tx.execute(
        "UPDATE ideas SET research_line = ?1, updated_at = ?2 WHERE TRIM(research_line) = ?3",
        params![new_clean, now, old_clean],
    )?;
    let events_updated = tx.execute(
        "UPDATE timeline_events SET research_line = ?1, updated_at = ?2 WHERE TRIM(research_line) = ?3",
        params![new_clean, now, old_clean],
    )?;
    let logs_updated = tx.execute(
        "UPDATE lab_logs SET research_line = ?1, updated_at = ?2 WHERE TRIM(research_line) = ?3",
        params![new_clean, now, old_clean],
    )?;
    let daily_notes_updated = tx.execute(
        "UPDATE lab_daily_notes SET research_line = ?1, updated_at = ?2 WHERE TRIM(research_line) = ?3",
        params![new_clean, now, old_clean],
    )?;
    let expenses_updated = tx.execute(
        "UPDATE expenses SET research_line = ?1, updated_at = ?2 WHERE TRIM(research_line) = ?3",
        params![new_clean, now, old_clean],
    )?;
    tx.commit()?;

    Ok(TopicRenameResult {
        ideas_updated,
        events_updated,
        logs_updated,
        daily_notes_updated,
        expenses_updated,
    })
}

#[tauri::command]
pub fn settings_get_all(state: State<'_, AppState>) -> Result<AppSettings, String> {
    let conn = state.lock_db().map_err(|e| e.to_string())?;
    settings_get_all_with_backend(&conn, &SystemAutoStart).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn settings_update(
    state: State<'_, AppState>,
    updates: HashMap<String, String>,
) -> Result<AppSettings, String> {
    let conn = state.lock_db().map_err(|e| e.to_string())?;
    settings_update_with_backend(&conn, updates, &SystemAutoStart).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn autostart_get_status(state: State<'_, AppState>) -> Result<bool, String> {
    let conn = state.lock_db().map_err(|e| e.to_string())?;
    autostart_get_status_with_backend(&conn, &SystemAutoStart).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn autostart_set_enabled(state: State<'_, AppState>, enabled: bool) -> Result<bool, String> {
    let conn = state.lock_db().map_err(|e| e.to_string())?;
    autostart_set_enabled_with_backend(&conn, enabled, &SystemAutoStart).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn topic_rename_references(
    state: State<'_, AppState>,
    old_name: String,
    new_name: String,
) -> Result<TopicRenameResult, String> {
    let conn = state.lock_db().map_err(|e| e.to_string())?;
    topic_rename_references_inner(&conn, &old_name, &new_name).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core_commands::{expenses, ideas, lab, timeline};
    use crate::core_models::{
        ExpenseInput, IdeaInput, LabDailyNoteInput, LabLogInput, TimelineEventInput,
    };

    #[test]
    fn test_nav_order_setting_and_topic_rename_cascade() {
        let conn = Connection::open_in_memory().unwrap();
        db::init_db(&conn).unwrap();

        let mut updates = HashMap::new();
        updates.insert(
            "navOrder".into(),
            r#"["lab","dashboard","ideas","lab"]"#.into(),
        );
        let settings = settings_update_inner(&conn, updates).unwrap();
        assert_eq!(settings.nav_order, vec!["lab", "dashboard", "ideas"]);

        ideas::idea_create_inner(
            &conn,
            IdeaInput {
                title: "Test idea".into(),
                research_line: Some("OldLine".into()),
                ..Default::default()
            },
        )
        .unwrap();
        timeline::timeline_upsert_inner(
            &conn,
            TimelineEventInput {
                event_type: "milestone".into(),
                title: "Test event".into(),
                target_date: "2026-12-01".into(),
                research_line: Some("OldLine".into()),
                ..Default::default()
            },
        )
        .unwrap();
        lab::lab_log_upsert_inner(
            &conn,
            LabLogInput {
                title: "Test log".into(),
                date: "2026-11-28".into(),
                research_line: Some("OldLine".into()),
                ..Default::default()
            },
        )
        .unwrap();
        lab::lab_daily_note_upsert_inner(
            &conn,
            LabDailyNoteInput {
                date: "2026-11-28".into(),
                content: "Test daily".into(),
                research_line: Some("OldLine".into()),
                ..Default::default()
            },
        )
        .unwrap();
        let exp = expenses::expense_upsert_inner(
            &conn,
            ExpenseInput {
                item_name: "Buffer Solution".into(),
                research_line: Some("OldLine".into()),
                unit_price: Some(120.0),
                quantity: Some(2.0),
                purchase_date: "2026-11-28".into(),
                ..Default::default()
            },
            None,
        )
        .unwrap();

        let res = topic_rename_references_inner(&conn, "OldLine", "NewLine").unwrap();
        assert_eq!(res.ideas_updated, 1);
        assert_eq!(res.events_updated, 1);
        assert_eq!(res.logs_updated, 1);
        assert_eq!(res.daily_notes_updated, 1);
        assert_eq!(res.expenses_updated, 1);
        let refreshed = expenses::expense_get_by_id_inner(&conn, &exp.id).unwrap();
        assert_eq!(refreshed.research_line, "NewLine");
    }

    #[test]
    fn test_language_setting_validation_and_normalization() {
        let conn = Connection::open_in_memory().unwrap();
        db::init_db(&conn).unwrap();

        let initial = db::load_app_settings(&conn).unwrap();
        assert_eq!(initial.language, "auto");

        // Keep unrelated settings intact when updating language
        let mut seed_updates = HashMap::new();
        seed_updates.insert("theme".into(), "light".into());
        seed_updates.insert("userName".into(), "Dr. Orion".into());
        let seeded = settings_update_inner(&conn, seed_updates).unwrap();
        assert_eq!(seeded.theme, "light");
        assert_eq!(seeded.user_name, "Dr. Orion");
        assert_eq!(seeded.language, "auto");

        for (raw, expected) in [
            ("en", "en"),
            ("en-US", "en"),
            ("EN_gb", "en"),
            ("zh", "zh-CN"),
            ("zh-Hans", "zh-CN"),
            ("zh-CN", "zh-CN"),
            ("", "auto"),
            ("auto", "auto"),
            ("unsupported-lang", "auto"),
        ] {
            let mut updates = HashMap::new();
            updates.insert("language".into(), raw.into());
            let updated = settings_update_inner(&conn, updates).unwrap();
            assert_eq!(updated.language, expected, "raw language value: {raw}");
            assert_eq!(updated.theme, "light");
            assert_eq!(updated.user_name, "Dr. Orion");
        }
    }

    #[test]
    fn test_contrast_setting_validation_and_normalization() {
        let conn = Connection::open_in_memory().unwrap();
        db::init_db(&conn).unwrap();

        let initial = db::load_app_settings(&conn).unwrap();
        assert_eq!(initial.contrast, "default");

        let mut seed_updates = HashMap::new();
        seed_updates.insert("theme".into(), "light".into());
        seed_updates.insert("language".into(), "en".into());
        let seeded = settings_update_inner(&conn, seed_updates).unwrap();
        assert_eq!(seeded.theme, "light");
        assert_eq!(seeded.language, "en");
        assert_eq!(seeded.contrast, "default");

        for (key, raw, expected) in [
            ("contrast", "strong", "strong"),
            ("uiContrast", "HIGH", "strong"),
            ("ui_contrast", " Strong ", "strong"),
            ("contrast", "default", "default"),
            ("uiContrast", "", "default"),
            ("ui_contrast", "normal", "default"),
            ("contrast", "invalid-mode", "default"),
        ] {
            let mut updates = HashMap::new();
            updates.insert(key.into(), raw.into());
            let updated = settings_update_inner(&conn, updates).unwrap();
            assert_eq!(
                updated.contrast, expected,
                "key={key}, raw contrast value: {raw}"
            );
            assert_eq!(updated.theme, "light");
            assert_eq!(updated.language, "en");
        }
    }

    #[test]
    fn test_autostart_settings_sync_idempotency_and_rollback() {
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

        struct FakeAutoStart {
            enabled: AtomicBool,
            write_calls: AtomicUsize,
            fail_next_write: AtomicBool,
        }

        impl FakeAutoStart {
            fn new(initial: bool) -> Self {
                Self {
                    enabled: AtomicBool::new(initial),
                    write_calls: AtomicUsize::new(0),
                    fail_next_write: AtomicBool::new(false),
                }
            }
        }

        impl AutoStartBackend for FakeAutoStart {
            fn is_enabled(&self) -> Result<bool> {
                Ok(self.enabled.load(Ordering::SeqCst))
            }

            fn set_enabled(&self, enabled: bool) -> Result<()> {
                self.write_calls.fetch_add(1, Ordering::SeqCst);
                if self.fail_next_write.swap(false, Ordering::SeqCst) {
                    return Err(anyhow!("registry write blocked"));
                }
                self.enabled.store(enabled, Ordering::SeqCst);
                Ok(())
            }
        }

        let conn = Connection::open_in_memory().unwrap();
        db::init_db(&conn).unwrap();
        let backend = FakeAutoStart::new(false);

        // 1. Default must be false
        let initial = settings_get_all_with_backend(&conn, &backend).unwrap();
        assert!(!initial.auto_start);
        assert_eq!(backend.write_calls.load(Ordering::SeqCst), 0);

        // 2. Updating unrelated settings must NOT invoke OS auto-start writes
        let mut theme_only = HashMap::new();
        theme_only.insert("theme".into(), "light".into());
        let after_theme = settings_update_with_backend(&conn, theme_only, &backend).unwrap();
        assert_eq!(after_theme.theme, "light");
        assert!(!after_theme.auto_start);
        assert_eq!(backend.write_calls.load(Ordering::SeqCst), 0);

        // 3. Enable via camelCase `autoStart`
        let mut enable_map = HashMap::new();
        enable_map.insert("autoStart".into(), "true".into());
        let enabled = settings_update_with_backend(&conn, enable_map, &backend).unwrap();
        assert!(enabled.auto_start);
        assert!(backend.is_enabled().unwrap());
        assert_eq!(backend.write_calls.load(Ordering::SeqCst), 1);

        // 4. External drift: user disables in OS -> settings_get_all reconciles to false
        backend.enabled.store(false, Ordering::SeqCst);
        let reconciled = settings_get_all_with_backend(&conn, &backend).unwrap();
        assert!(!reconciled.auto_start);
        assert_eq!(db::get_setting(&conn, "auto_start").unwrap().as_deref(), Some("false"));

        // 5. Registry write failure must not corrupt DB setting
        backend.fail_next_write.store(true, Ordering::SeqCst);
        let mut fail_enable = HashMap::new();
        fail_enable.insert("auto_start".into(), "true".into());
        assert!(settings_update_with_backend(&conn, fail_enable, &backend).is_err());
        assert_eq!(db::get_setting(&conn, "auto_start").unwrap().as_deref(), Some("false"));

        // 6. Invalid boolean is rejected without touching backend
        let before_invalid = backend.write_calls.load(Ordering::SeqCst);
        let mut invalid = HashMap::new();
        invalid.insert("auto_start".into(), "not-a-bool".into());
        assert!(settings_update_with_backend(&conn, invalid, &backend).is_err());
        assert_eq!(backend.write_calls.load(Ordering::SeqCst), before_invalid);

        // 7. Standalone command helpers roundtrip & idempotency
        assert!(autostart_set_enabled_with_backend(&conn, true, &backend).unwrap());
        assert!(autostart_get_status_with_backend(&conn, &backend).unwrap());
        assert!(!autostart_set_enabled_with_backend(&conn, false, &backend).unwrap());
        assert!(!autostart_set_enabled_with_backend(&conn, false, &backend).unwrap());
        assert!(!autostart_get_status_with_backend(&conn, &backend).unwrap());
    }

    #[test]
    fn test_tri_provider_mode_and_agy_settings_roundtrip() {
        let conn = Connection::open_in_memory().unwrap();
        db::init_db(&conn).unwrap();

        let initial = db::load_app_settings(&conn).unwrap();
        assert_eq!(initial.ai_provider_mode, "codex_cli");
        assert_eq!(initial.agy_model, crate::agy_service::DEFAULT_AGY_MODEL);

        let mut updates = HashMap::new();
        updates.insert("aiProviderMode".into(), "antigravity_cli".into());
        updates.insert("agyPath".into(), r"C:\Tools\agy.exe".into());
        updates.insert("agyModel".into(), "gemini-4-neon-high".into());
        updates.insert(
            "agySavedModels".into(),
            r#"["gemini-4-neon-high","gemini-4-carbon-high","gemini-4-neon-high"]"#.into(),
        );
        let updated = settings_update_inner(&conn, updates).unwrap();
        assert_eq!(updated.ai_provider_mode, "antigravity_cli");
        assert_eq!(updated.agy_path, r"C:\Tools\agy.exe");
        assert_eq!(updated.agy_model, "gemini-4-neon-high");
        assert_eq!(
            updated.agy_saved_models,
            vec!["gemini-4-neon-high", "gemini-4-carbon-high"]
        );

        let mut custom_updates = HashMap::new();
        custom_updates.insert("ai_provider_mode".into(), "custom_api".into());
        let custom_mode = settings_update_inner(&conn, custom_updates).unwrap();
        assert_eq!(custom_mode.ai_provider_mode, "custom_api");

        let mut invalid_updates = HashMap::new();
        invalid_updates.insert("ai_provider_mode".into(), "unknown".into());
        let reverted = settings_update_inner(&conn, invalid_updates).unwrap();
        assert_eq!(reverted.ai_provider_mode, "codex_cli");
    }
}
