use std::collections::HashMap;

use anyhow::Result;
use rusqlite::Connection;
use tauri::State;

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
        "research_topics_keywords" | "codex_saved_models_json" | "custom_api_saved_models_json"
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
        db::set_setting(conn, key, value.trim())?;
    }

    db::load_app_settings(conn)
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
