pub mod academic_search;
pub mod agy_service;
pub mod ai_provider;
pub mod auto_sync;
pub mod autostart;
pub mod citation_export;
pub mod codex_commands;
pub mod codex_service;
pub mod core_commands;
pub mod core_models;
pub mod custom_api;
pub mod db;
pub mod expense_media;
pub mod expense_pdf;
pub mod folder_sync;
pub mod journal_metrics;
pub mod lab_export;
pub mod lab_media;
pub mod lab_seed_sops;
pub mod local_maintenance;
pub mod macos_window;
pub mod oa_pdf;
pub mod omicwork_ai;
pub mod omicwork_commands;
pub mod omicwork_core;
pub mod omicwork_http;
pub mod omicwork_mcp;
pub mod omicwork_migration;
pub mod omicwork_models;
pub mod omicwork_scanner;
pub mod openalex;
pub mod patrol_engine;
pub mod pubmed;
pub mod scholar_ai;
pub mod scholar_avatar;
pub mod state;
pub mod tray;
pub mod update_check;
pub mod webdav_sync;
pub mod zotero_commands;
pub mod zotero_models;
pub mod zotero_service;
pub mod zotero_writeback;

use serde_json::{json, Value};
use tauri::Manager;

#[tauri::command]
fn health_check() -> Value {
    json!({
        "status": "ok",
        "app": "Orion Studio",
        "version": env!("CARGO_PKG_VERSION")
    })
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            tray::restore_main_window(app);
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_fs::init())
        .setup(|app| {
            let app_state = state::AppState::init()?;
            app.manage(app_state);
            macos_window::configure_main_window(app)?;
            macos_window::setup_macos_menu(app)?;
            tray::setup_tray(app)?;
            auto_sync::start_background_scheduler(app.handle().clone());
            omicwork_http::auto_start_if_enabled(app.handle().clone());
            Ok(())
        })
        .on_window_event(tray::handle_window_event)
        .invoke_handler(tauri::generate_handler![
            health_check,
            tray::app_quit,
            tray::tray_set_language,
            macos_window::macos_set_window_theme,
            update_check::app_check_github_update,
            update_check::app_start_update,
            update_check::app_cancel_update,
            // Dashboard & Settings (6)
            core_commands::dashboard::dashboard_get_overview,
            core_commands::settings::settings_get_all,
            core_commands::settings::settings_update,
            core_commands::settings::autostart_get_status,
            core_commands::settings::autostart_set_enabled,
            core_commands::settings::topic_rename_references,
            // Local Storage Maintenance & Reset (4)
            local_maintenance::storage_get_usage,
            local_maintenance::storage_scan_unused_cache,
            local_maintenance::storage_clean_unused_cache,
            local_maintenance::storage_reset_all_local_data,
            // Scholars, Topics, AI Search, Avatars & Patrol (17)
            core_commands::scholars::scholar_list,
            core_commands::scholars::scholar_upsert,
            core_commands::scholars::scholar_delete,
            core_commands::scholars::scholar_search_openalex_authors,
            core_commands::scholars::scholar_search_authors,
            core_commands::scholars::scholar_sync_openalex,
            core_commands::scholars::scholar_list_papers,
            core_commands::scholars::scholar_capture_paper,
            core_commands::scholars::scholar_update_paper_flags,
            core_commands::scholars::scholar_batch_update_paper_flags,
            core_commands::scholars::topic_list,
            core_commands::scholars::topic_upsert,
            core_commands::scholars::topic_delete,
            core_commands::scholars::patrol_list_runs,
            scholar_ai::scholar_ai_search,
            scholar_avatar::scholar_resolve_avatar,
            scholar_avatar::scholar_set_avatar,
            journal_metrics::journal_lookup_metric,
            journal_metrics::scholar_enrich_journal_metrics,
            // Idea Vault (4)
            core_commands::ideas::idea_list,
            core_commands::ideas::idea_create,
            core_commands::ideas::idea_update,
            core_commands::ideas::idea_delete,
            // Timeline & Submissions (3)
            core_commands::timeline::timeline_list,
            core_commands::timeline::timeline_upsert,
            core_commands::timeline::timeline_delete,
            // Lab SOPs, Experiment Logs, Daily Notes, Images & Export (19)
            core_commands::lab::lab_sop_list,
            core_commands::lab::lab_sop_upsert,
            core_commands::lab::lab_sop_delete,
            core_commands::lab::lab_sop_batch_delete,
            core_commands::lab::lab_sop_batch_update,
            core_commands::lab::lab_sop_sync_builtin,
            core_commands::lab::lab_sop_import_markdown,
            core_commands::lab::lab_log_list,
            core_commands::lab::lab_log_upsert,
            core_commands::lab::lab_log_delete,
            core_commands::lab::lab_daily_note_list,
            core_commands::lab::lab_daily_note_upsert,
            core_commands::lab::lab_daily_note_delete,
            core_commands::lab::lab_note_save_image,
            core_commands::lab::lab_note_delete_orphan_image,
            lab_export::lab_export_summary,
            lab_export::lab_export_all_records,
            lab_export::lab_export_preview_html,
            lab_export::lab_export_open_path,
            // Cross-Device Sync: Local Sync Folder + WebDAV + Background Auto-Sync (17)
            core_commands::sync::sync_get_status,
            core_commands::sync::sync_set_folder,
            core_commands::sync::sync_set_auto_sync,
            core_commands::sync::sync_now,
            core_commands::sync::sync_list_backups,
            core_commands::sync::sync_open_folder,
            core_commands::sync::sync_get_active_provider,
            core_commands::sync::sync_set_active_provider,
            core_commands::sync::sync_webdav_get_status,
            core_commands::sync::sync_webdav_save_config,
            core_commands::sync::sync_webdav_clear_config,
            core_commands::sync::sync_webdav_set_auto_sync,
            core_commands::sync::sync_webdav_verify,
            core_commands::sync::sync_webdav_inspect_remote,
            core_commands::sync::sync_webdav_sync_now,
            core_commands::sync::sync_get_auto_sync_state,
            core_commands::sync::sync_set_auto_sync_schedule,
            // Accounting / Expense Tracking (10)
            core_commands::expenses::expense_list,
            core_commands::expenses::expense_upsert,
            core_commands::expenses::expense_delete,
            core_commands::expenses::expense_get_summary,
            expense_media::expense_fetch_product_meta,
            expense_media::expense_save_image,
            expense_media::expense_save_delivery_note,
            expense_pdf::expense_export_pdf,
            expense_pdf::expense_open_path,
            expense_pdf::expense_export_csv,
            // Zotero Reader & Safe Write-Back (13)
            zotero_commands::zotero_get_status,
            zotero_commands::zotero_list_collections,
            zotero_commands::zotero_list_items,
            zotero_commands::zotero_get_item_detail,
            zotero_commands::zotero_read_pdf_base64,
            zotero_commands::zotero_create_annotation,
            zotero_commands::zotero_update_annotation,
            zotero_commands::zotero_delete_annotation,
            zotero_commands::zotero_save_clip_image,
            zotero_commands::zotero_delete_pending_write,
            zotero_commands::zotero_create_note,
            zotero_commands::zotero_list_pending_writes,
            zotero_commands::zotero_flush_pending_writes,
            // Multi AI Provider, In-App Codex Login/Logout, Antigravity (Gemini) CLI & Model Discovery (12)
            codex_commands::codex_get_status,
            codex_commands::codex_login_start,
            codex_commands::codex_login_cancel,
            codex_commands::codex_login_with_api_key,
            codex_commands::codex_logout,
            codex_commands::agy_get_status,
            codex_commands::agy_refresh_models,
            codex_commands::agy_launch_login,
            codex_commands::ai_get_status,
            codex_commands::ai_list_models,
            codex_commands::codex_list_models,
            codex_commands::ai_test_custom_api,
            // Native Login-Free Academic Search, MeSH, IDs, OA PDF & Citation Export (7)
            codex_commands::academic_search_papers,
            codex_commands::academic_lookup_mesh,
            codex_commands::academic_get_paper_by_id,
            codex_commands::academic_convert_ids,
            codex_commands::academic_resolve_oa_pdf,
            codex_commands::academic_download_oa_pdf,
            codex_commands::academic_export_citation,
            // Unified AI Workflows (Codex CLI + Custom OpenAI-Compatible API) (8)
            codex_commands::codex_get_paper_session,
            codex_commands::codex_reset_paper_session,
            codex_commands::codex_send_paper_message,
            codex_commands::codex_quick_prompt,
            codex_commands::codex_cancel,
            codex_commands::scholar_run_codex_patrol,
            codex_commands::scholar_translate_abstract,
            codex_commands::idea_ai_organize,
            // OmicWork Desktop Workbench & Dual-Mode MCP Server (30)
            omicwork_commands::omicwork_list_projects,
            omicwork_commands::omicwork_create_project,
            omicwork_commands::omicwork_update_project,
            omicwork_commands::omicwork_delete_project,
            omicwork_commands::omicwork_get_session,
            omicwork_commands::omicwork_create_session,
            omicwork_commands::omicwork_rename_session,
            omicwork_commands::omicwork_pin_session,
            omicwork_commands::omicwork_preview_session_delete_files,
            omicwork_commands::omicwork_delete_session,
            omicwork_commands::omicwork_update_goal,
            omicwork_commands::omicwork_submit_decision,
            omicwork_commands::omicwork_request_decision_change,
            omicwork_commands::omicwork_save_note,
            omicwork_commands::omicwork_scan_workspace,
            omicwork_commands::omicwork_clear_scanned,
            omicwork_commands::omicwork_preview_file,
            omicwork_commands::omicwork_preview_table,
            omicwork_commands::omicwork_open_path,
            omicwork_commands::omicwork_delete_pending_feedback,
            omicwork_commands::omicwork_acknowledge_feedback,
            omicwork_commands::omicwork_build_feedback_prompt,
            omicwork_commands::omicwork_export_markdown,
            omicwork_commands::omicwork_mcp_get_status,
            omicwork_commands::omicwork_mcp_update_config,
            omicwork_commands::omicwork_mcp_install_harness,
            omicwork_commands::omicwork_get_db_revision,
            omicwork_ai::omicwork_run_ai_task,
            omicwork_ai::omicwork_cancel_ai_task,
            omicwork_ai::omicwork_apply_milestone_draft,
        ])
        .build(tauri::generate_context!())
        .expect("error while building Orion Studio");

    app.run(|app_handle, event| match event {
        tauri::RunEvent::Exit => {
            tray::cleanup_tray(app_handle);
        }
        tauri::RunEvent::ExitRequested { code, api, .. } => {
            if code.is_none() {
                if let Some(app_state) = app_handle.try_state::<state::AppState>() {
                    if !app_state.exiting.load(std::sync::atomic::Ordering::SeqCst) {
                        api.prevent_exit();
                        auto_sync::flush_and_exit(app_handle.clone());
                    }
                }
            }
        }
        #[cfg(target_os = "macos")]
        tauri::RunEvent::Reopen { .. } => {
            tray::restore_main_window(app_handle);
        }
        _ => {}
    });
}
