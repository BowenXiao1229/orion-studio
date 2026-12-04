use tauri::{AppHandle, State};

use crate::auto_sync::AutoSyncRuntimeState;
use crate::folder_sync::{
    self, FolderSyncResult, FolderSyncStatus, SyncBackupInfo, SyncMode,
};
use crate::state::AppState;
use crate::webdav_sync::{
    self, WebDavConfigInput, WebDavRemotePackageInfo, WebDavSyncResult, WebDavSyncStatus,
    WebDavVerifyResult,
};

#[tauri::command]
pub fn sync_get_status(state: State<'_, AppState>) -> Result<FolderSyncStatus, String> {
    folder_sync::get_status_inner(&state).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn sync_set_folder(
    state: State<'_, AppState>,
    folder_path: String,
) -> Result<FolderSyncStatus, String> {
    folder_sync::set_sync_folder_inner(&state, &folder_path).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn sync_set_auto_sync(
    state: State<'_, AppState>,
    enabled: bool,
) -> Result<FolderSyncStatus, String> {
    folder_sync::set_auto_sync_inner(&state, enabled).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn sync_now(
    app: AppHandle,
    state: State<'_, AppState>,
    mode: Option<String>,
) -> Result<FolderSyncResult, String> {
    Box::pin(async move {
        let parsed_mode = SyncMode::parse(mode.as_deref().unwrap_or("smart_merge"))
            .map_err(|e| e.to_string())?;
        folder_sync::sync_now(&app, &state, parsed_mode)
            .await
            .map_err(|e| e.to_string())
    })
    .await
}

#[tauri::command]
pub fn sync_list_backups(state: State<'_, AppState>) -> Result<Vec<SyncBackupInfo>, String> {
    let data_dir = folder_sync::resolve_data_dir_from_db_path(&state.db_path);
    folder_sync::list_local_pre_sync_backups(&data_dir).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn sync_open_folder(state: State<'_, AppState>) -> Result<String, String> {
    folder_sync::open_sync_folder_in_file_manager(&state).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn sync_get_active_provider(state: State<'_, AppState>) -> Result<String, String> {
    webdav_sync::get_active_sync_provider_inner(&state).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn sync_set_active_provider(
    state: State<'_, AppState>,
    provider: String,
) -> Result<String, String> {
    webdav_sync::set_active_sync_provider_inner(&state, &provider).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn sync_webdav_get_status(state: State<'_, AppState>) -> Result<WebDavSyncStatus, String> {
    webdav_sync::webdav_get_status_inner(&state).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn sync_webdav_save_config(
    state: State<'_, AppState>,
    config: WebDavConfigInput,
) -> Result<WebDavSyncStatus, String> {
    webdav_sync::webdav_save_config_inner(&state, config).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn sync_webdav_clear_config(state: State<'_, AppState>) -> Result<WebDavSyncStatus, String> {
    webdav_sync::webdav_clear_config_inner(&state).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn sync_webdav_set_auto_sync(
    state: State<'_, AppState>,
    enabled: bool,
) -> Result<WebDavSyncStatus, String> {
    webdav_sync::webdav_set_auto_sync_inner(&state, enabled).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn sync_webdav_verify(
    state: State<'_, AppState>,
    config: WebDavConfigInput,
    save_on_success: Option<bool>,
) -> Result<WebDavVerifyResult, String> {
    Box::pin(async move {
        webdav_sync::webdav_verify_inner(&state, config, save_on_success.unwrap_or(true))
            .await
            .map_err(|e| e.to_string())
    })
    .await
}

#[tauri::command]
pub async fn sync_webdav_inspect_remote(
    state: State<'_, AppState>,
) -> Result<WebDavRemotePackageInfo, String> {
    Box::pin(async move {
        webdav_sync::webdav_inspect_remote_inner(&state)
            .await
            .map_err(|e| e.to_string())
    })
    .await
}

#[tauri::command]
pub async fn sync_webdav_sync_now(
    app: AppHandle,
    state: State<'_, AppState>,
    mode: Option<String>,
) -> Result<WebDavSyncResult, String> {
    Box::pin(async move {
        let parsed_mode = SyncMode::parse(mode.as_deref().unwrap_or("smart_merge"))
            .map_err(|e| e.to_string())?;
        webdav_sync::sync_webdav_now(&app, &state, parsed_mode)
            .await
            .map_err(|e| e.to_string())
    })
    .await
}

#[tauri::command]
pub fn sync_get_auto_sync_state(
    state: State<'_, AppState>,
) -> Result<AutoSyncRuntimeState, String> {
    state
        .auto_sync
        .get_runtime_state(&state)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn sync_set_auto_sync_schedule(
    state: State<'_, AppState>,
    debounce_secs: u64,
    poll_interval_secs: u64,
) -> Result<AutoSyncRuntimeState, String> {
    state
        .auto_sync
        .set_schedule(&state, debounce_secs, poll_interval_secs)
        .map_err(|e| e.to_string())
}
