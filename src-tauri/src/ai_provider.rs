use std::collections::HashSet;
use std::fs;

use anyhow::Result;
use serde_json::Value;

use crate::codex_service;
use crate::custom_api;
use crate::db::{self, AppSettings};
use crate::state::AppState;
use crate::zotero_models::{AiModelOption, AiModelsResponse, AiProviderStatus, CustomApiStatus};

const CURATED_CODEX_PRESETS: &[(&str, &str)] = &[
    ("gpt-5.4", "GPT-5.4"),
    ("gpt-5.3-codex", "GPT-5.3 Codex"),
    ("gpt-5.2-codex", "GPT-5.2 Codex"),
    ("gpt-5.1-codex", "GPT-5.1 Codex"),
    ("gpt-5-mini", "GPT-5 Mini"),
    ("o3", "o3"),
    ("o4-mini", "o4-mini"),
];

/// Resolves the active AI provider mode (`"codex_cli"` or `"custom_api"`).
pub fn resolve_effective_provider(
    settings: &AppSettings,
    override_provider: Option<&str>,
) -> String {
    let raw = override_provider
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(settings.ai_provider_mode.as_str());
    match raw.to_ascii_lowercase().as_str() {
        "custom_api" => "custom_api".to_string(),
        _ => "codex_cli".to_string(),
    }
}

/// Resolves the effective model for a given provider (`codex_cli` or `custom_api`).
pub fn resolve_effective_model_for_provider(
    settings: &AppSettings,
    provider: &str,
    override_model: Option<&str>,
) -> String {
    if let Some(m) = override_model.map(str::trim).filter(|s| !s.is_empty()) {
        return m.to_string();
    }
    if provider == "custom_api" {
        let primary = settings.custom_api_model.trim();
        if !primary.is_empty() {
            return primary.to_string();
        }
        return settings
            .custom_api_saved_models
            .iter()
            .map(|s| s.trim())
            .find(|s| !s.is_empty())
            .unwrap_or("")
            .to_string();
    }
    let codex_m = settings.codex_model.trim();
    if !codex_m.is_empty() {
        codex_m.to_string()
    } else {
        "gpt-5.4".to_string()
    }
}

/// Resolves the effective model for the currently configured `settings.ai_provider_mode`.
pub fn resolve_effective_model(settings: &AppSettings, override_model: Option<&str>) -> String {
    resolve_effective_model_for_provider(settings, &settings.ai_provider_mode, override_model)
}

/// Parses `%USERPROFILE%\.codex\models_cache.json` returning models with `visibility == "list"`.
pub fn parse_codex_models_cache_json(content: &str) -> Vec<AiModelOption> {
    let Ok(val) = serde_json::from_str::<Value>(content) else {
        return Vec::new();
    };
    let Some(arr) = val.get("models").and_then(Value::as_array) else {
        return Vec::new();
    };

    let mut out = Vec::new();
    for item in arr {
        let visibility = item
            .get("visibility")
            .and_then(Value::as_str)
            .unwrap_or("list");
        if visibility != "list" {
            continue;
        }
        let slug = item
            .get("slug")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();
        if slug.is_empty() {
            continue;
        }
        let label = item
            .get("display_name")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&slug)
            .to_string();
        let supported_efforts: Vec<String> = item
            .get("supported_reasoning_levels")
            .and_then(Value::as_array)
            .map(|levels| {
                levels
                    .iter()
                    .filter_map(|lv| lv.get("effort").and_then(Value::as_str))
                    .map(String::from)
                    .collect()
            })
            .unwrap_or_else(|| {
                vec![
                    "low".to_string(),
                    "medium".to_string(),
                    "high".to_string(),
                    "xhigh".to_string(),
                ]
            });

        out.push(AiModelOption {
            id: slug,
            label,
            provider: "codex_cli".to_string(),
            source: "cache".to_string(),
            supported_efforts,
        });
    }
    out
}

/// Pure builder merging local Codex cache, `config.toml` default, saved models, and
/// fallback presets (only appended when `models_cache.json` yields zero visible models).
pub fn build_codex_model_list(
    cache_json: Option<&str>,
    config_toml: Option<&str>,
    settings: &AppSettings,
) -> AiModelsResponse {
    let mut models: Vec<AiModelOption> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();

    let push_unique =
        |list: &mut Vec<AiModelOption>, seen: &mut HashSet<String>, opt: AiModelOption| {
            let key = opt.id.trim().to_ascii_lowercase();
            if !key.is_empty() && seen.insert(key) {
                list.push(opt);
            }
        };

    // 1. Parse models_cache.json (visibility == "list")
    let mut found_in_cache = false;
    if let Some(content) = cache_json {
        let cached = parse_codex_models_cache_json(content);
        if !cached.is_empty() {
            found_in_cache = true;
            for m in cached {
                push_unique(&mut models, &mut seen, m);
            }
        }
    }

    // 2. Promote ~/.codex/config.toml active default model to index 0
    if let Some(content) = config_toml {
        if let Some(cfg_model) = db::parse_codex_config_model(content) {
            let key = cfg_model.to_ascii_lowercase();
            if let Some(pos) = models.iter().position(|m| m.id.to_ascii_lowercase() == key) {
                let item = models.remove(pos);
                models.insert(0, item);
            } else if seen.insert(key) {
                models.insert(
                    0,
                    AiModelOption {
                        id: cfg_model.clone(),
                        label: cfg_model,
                        provider: "codex_cli".to_string(),
                        source: "cache".to_string(),
                        supported_efforts: vec![
                            "low".into(),
                            "medium".into(),
                            "high".into(),
                            "xhigh".into(),
                        ],
                    },
                );
            }
        }
    }

    // 3. User's configured default & manually saved Codex model slugs
    if !settings.codex_model.trim().is_empty() {
        push_unique(
            &mut models,
            &mut seen,
            AiModelOption {
                id: settings.codex_model.trim().to_string(),
                label: settings.codex_model.trim().to_string(),
                provider: "codex_cli".to_string(),
                source: "manual".to_string(),
                supported_efforts: vec![
                    "low".into(),
                    "medium".into(),
                    "high".into(),
                    "xhigh".into(),
                ],
            },
        );
    }

    for saved in &settings.codex_saved_models {
        let trimmed = saved.trim();
        if !trimmed.is_empty() {
            push_unique(
                &mut models,
                &mut seen,
                AiModelOption {
                    id: trimmed.to_string(),
                    label: trimmed.to_string(),
                    provider: "codex_cli".to_string(),
                    source: "manual".to_string(),
                    supported_efforts: vec![
                        "low".into(),
                        "medium".into(),
                        "high".into(),
                        "xhigh".into(),
                    ],
                },
            );
        }
    }

    // 4. Only append curated GPT fallback presets when local models_cache.json yielded 0 models
    if !found_in_cache {
        for &(id, label) in CURATED_CODEX_PRESETS {
            push_unique(
                &mut models,
                &mut seen,
                AiModelOption {
                    id: id.to_string(),
                    label: label.to_string(),
                    provider: "codex_cli".to_string(),
                    source: "preset".to_string(),
                    supported_efforts: vec!["low".into(), "medium".into(), "high".into()],
                },
            );
        }
    }

    AiModelsResponse {
        provider: "codex_cli".to_string(),
        models,
        discovery_ok: true,
        error: None,
    }
}

/// Builds the merged list of available GPT models from local `~/.codex/models_cache.json`,
/// `~/.codex/config.toml`, saved settings, and fallback presets when cache is absent/empty.
pub fn list_codex_models_from_settings(settings: &AppSettings) -> AiModelsResponse {
    let (cache_json, config_toml) = match dirs::home_dir() {
        Some(home) => {
            let codex_dir = home.join(".codex");
            (
                fs::read_to_string(codex_dir.join("models_cache.json")).ok(),
                fs::read_to_string(codex_dir.join("config.toml")).ok(),
            )
        }
        None => (None, None),
    };
    build_codex_model_list(cache_json.as_deref(), config_toml.as_deref(), settings)
}

pub fn list_codex_models(state: &AppState) -> Result<AiModelsResponse> {
    let settings = {
        let conn = state.lock_db()?;
        db::load_app_settings(&conn)?
    };
    Ok(list_codex_models_from_settings(&settings))
}

/// Async model lister supporting both `codex_cli` and `custom_api` (with optional draft
/// `base_url` & `api_key` overrides for live discovery in Settings before saving).
pub async fn list_models_for_provider(
    state: &AppState,
    provider_override: Option<&str>,
    base_url_override: Option<&str>,
    api_key_override: Option<&str>,
) -> Result<AiModelsResponse> {
    let (settings, saved_api_key) = {
        let conn = state.lock_db()?;
        let st = db::load_app_settings(&conn)?;
        let key = db::get_secret_setting(&conn, "custom_api_key")?;
        (st, key)
    };

    let target = resolve_effective_provider(&settings, provider_override);
    if target == "custom_api" {
        let effective_url = base_url_override
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(settings.custom_api_base_url.as_str());
        let effective_key = api_key_override
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .or(saved_api_key);
        Ok(custom_api::discover_custom_api_models(
            effective_url,
            effective_key.as_deref(),
            &settings.custom_api_model,
            &settings.custom_api_saved_models,
        )
        .await)
    } else {
        Ok(list_codex_models_from_settings(&settings))
    }
}

/// Returns unified status across both `codex_cli` and `custom_api` providers.
pub async fn get_unified_ai_status(state: &AppState) -> Result<AiProviderStatus> {
    let settings = {
        let conn = state.lock_db()?;
        db::load_app_settings(&conn)?
    };
    let codex = codex_service::get_codex_status(state).await?;

    let base_url_ok = custom_api::normalize_base_url(&settings.custom_api_base_url).is_ok();
    let custom_model = resolve_effective_model_for_provider(&settings, "custom_api", None);
    let custom_configured = base_url_ok && !custom_model.is_empty();
    let custom_summary = if custom_configured {
        format!("已配置自定义 API（模型：{custom_model}）")
    } else if !base_url_ok {
        "未配置自定义 API Base URL".to_string()
    } else {
        "已配置 Base URL，请拉取或手动输入模型名称".to_string()
    };

    let custom_api_status = CustomApiStatus {
        configured: custom_configured,
        base_url: settings.custom_api_base_url.clone(),
        api_key_set: settings.custom_api_key_set,
        model: custom_model.clone(),
        saved_models_count: settings.custom_api_saved_models.len(),
        summary: custom_summary.clone(),
    };

    let active_provider = resolve_effective_provider(&settings, None);
    let (ready, summary, active_model) = if active_provider == "custom_api" {
        (custom_configured, custom_summary, custom_model)
    } else {
        (
            codex.binary_exists && codex.authenticated,
            codex.auth_summary.clone(),
            resolve_effective_model_for_provider(&settings, "codex_cli", None),
        )
    };

    Ok(AiProviderStatus {
        active_provider,
        ready,
        summary,
        active_model,
        codex,
        custom_api: custom_api_status,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dummy_settings(codex_model: &str, saved: Vec<&str>) -> AppSettings {
        AppSettings {
            theme: "dark".into(),
            zotero_dir: String::new(),
            codex_path: "codex".into(),
            codex_model: codex_model.into(),
            codex_effort: "medium".into(),
            codex_use_mcp: false,
            research_topics_keywords: Vec::new(),
            openalex_email: String::new(),
            zotero_web_api_enabled: false,
            zotero_user_id: String::new(),
            zotero_api_key_set: false,
            user_name: String::new(),
            user_affiliation: String::new(),
            onboarding_completed: false,
            close_to_tray: true,
            auto_start: false,
            codex_saved_models: saved.into_iter().map(String::from).collect(),
            ncbi_api_key_set: false,
            semantic_scholar_api_key_set: false,
            openalex_api_key_set: false,
            ai_provider_mode: "codex_cli".into(),
            custom_api_base_url: String::new(),
            custom_api_key_set: false,
            custom_api_model: String::new(),
            custom_api_saved_models: Vec::new(),
            nav_order: Vec::new(),
            language: "auto".into(),
            contrast: "default".into(),
        }
    }

    #[test]
    fn test_parse_codex_models_cache_filters_hidden_and_reads_efforts() {
        let cache = r#"{
            "models": [
                {
                    "slug": "gpt-5.3-codex",
                    "display_name": "GPT-5.3 Codex",
                    "visibility": "list",
                    "supported_reasoning_levels": [{"effort": "low"}, {"effort": "high"}]
                },
                {
                    "slug": "gpt-5.4",
                    "display_name": "GPT-5.4",
                    "visibility": "list",
                    "supported_reasoning_levels": [
                        {"effort": "low"},
                        {"effort": "medium"},
                        {"effort": "high"},
                        {"effort": "xhigh"}
                    ]
                },
                {
                    "slug": "gpt-reserve",
                    "display_name": "GPT-Reserve",
                    "visibility": "hide"
                }
            ]
        }"#;
        let parsed = parse_codex_models_cache_json(cache);
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0].id, "gpt-5.3-codex");
        assert_eq!(parsed[1].id, "gpt-5.4");
        assert_eq!(
            parsed[1].supported_efforts,
            vec!["low", "medium", "high", "xhigh"]
        );
    }

    #[test]
    fn test_build_codex_model_list_cache_present_vs_empty_fallback() {
        let cache = r#"{
            "models": [
                {"slug": "gpt-5.3-codex", "display_name": "GPT-5.3 Codex", "visibility": "list"},
                {"slug": "gpt-5.4", "display_name": "GPT-5.4", "visibility": "list"},
                {"slug": "codex-auto-review", "display_name": "Hidden", "visibility": "hide"}
            ]
        }"#;
        let cfg = "model = \"gpt-5.4\"\n";
        let st = dummy_settings("gpt-5.4", vec!["custom-codex-slug"]);

        // 1. Cache present: config.toml model promoted to index 0, NO fallback presets appended!
        let with_cache = build_codex_model_list(Some(cache), Some(cfg), &st);
        let ids: Vec<&str> = with_cache.models.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(ids, vec!["gpt-5.4", "gpt-5.3-codex", "custom-codex-slug"]);
        assert!(!ids.contains(&"o3"));
        assert!(!ids.contains(&"codex-auto-review"));

        // 2. Cache empty/missing: curated GPT fallback presets ARE appended cleanly
        let st_empty = dummy_settings("gpt-5.4", vec![]);
        let without_cache = build_codex_model_list(None, None, &st_empty);
        let fallback_ids: Vec<&str> = without_cache.models.iter().map(|m| m.id.as_str()).collect();
        assert!(fallback_ids.contains(&"gpt-5.4"));
        assert!(fallback_ids.contains(&"o3"));
        assert!(without_cache.models.iter().any(|m| m.source == "preset"));
    }

    #[test]
    fn test_provider_and_model_resolution() {
        let mut st = dummy_settings("gpt-5.4", vec![]);
        st.ai_provider_mode = "custom_api".into();
        st.custom_api_model = "deepseek-chat".into();
        assert_eq!(resolve_effective_provider(&st, None), "custom_api");
        assert_eq!(resolve_effective_model(&st, None), "deepseek-chat");
        assert_eq!(
            resolve_effective_model(&st, Some("qwen-max")),
            "qwen-max"
        );
        assert_eq!(resolve_effective_provider(&st, Some("codex_cli")), "codex_cli");
    }
}
