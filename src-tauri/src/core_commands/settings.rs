use std::collections::HashMap;

use anyhow::{anyhow, Result};
use rusqlite::{params, Connection};
use tauri::State;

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
        "codexSavedModels" | "codexSavedModelsJson" => "codex_saved_models_json",
        "ncbiApiKey" => "ncbi_api_key",
        "semanticScholarApiKey" => "semantic_scholar_api_key",
        "openalexApiKey" => "openalex_api_key",
        "aiProviderMode" => "ai_provider_mode",
        "customApiBaseUrl" => "custom_api_base_url",
        "customApiKey" => "custom_api_key",
        "customApiModel" => "custom_api_model",
        "customApiSavedModels" | "customApiSavedModelsJson" => "custom_api_saved_models_json",
        "navOrder" | "nav_order" => "nav_order",
        "language" => "language",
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

pub fn settings_update_inner(
    conn: &Connection,
    updates: HashMap<String, String>,
) -> Result<AppSettings> {
    for (raw_key, value) in updates {
        let key = normalize_setting_key(raw_key.trim());
        if key.is_empty() || is_readonly_flag_key(key) {
            continue;
        }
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
            let mode = match value.trim().to_ascii_lowercase().as_str() {
                "custom_api" => "custom_api",
                _ => "codex_cli",
            };
            db::set_setting(conn, key, mode)?;
            continue;
        }
        if key == "language" {
            let normalized = db::normalize_language_pref(&value);
            db::set_setting(conn, key, normalized)?;
            continue;
        }
        db::set_setting(conn, key, value.trim())?;
    }

    db::load_app_settings(conn)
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
    tx.commit()?;

    Ok(TopicRenameResult {
        ideas_updated,
        events_updated,
        logs_updated,
        daily_notes_updated,
    })
}

#[tauri::command]
pub fn settings_get_all(state: State<'_, AppState>) -> Result<AppSettings, String> {
    let conn = state.lock_db().map_err(|e| e.to_string())?;
    db::load_app_settings(&conn).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn settings_update(
    state: State<'_, AppState>,
    updates: HashMap<String, String>,
) -> Result<AppSettings, String> {
    let conn = state.lock_db().map_err(|e| e.to_string())?;
    settings_update_inner(&conn, updates).map_err(|e| e.to_string())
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
    use crate::core_commands::{ideas, lab, timeline};
    use crate::core_models::{IdeaInput, LabDailyNoteInput, LabLogInput, TimelineEventInput};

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

        let res = topic_rename_references_inner(&conn, "OldLine", "NewLine").unwrap();
        assert_eq!(res.ideas_updated, 1);
        assert_eq!(res.events_updated, 1);
        assert_eq!(res.logs_updated, 1);
        assert_eq!(res.daily_notes_updated, 1);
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
}
