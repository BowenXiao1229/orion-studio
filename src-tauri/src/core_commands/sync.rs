use tauri::{AppHandle, State};

use crate::folder_sync::{
    self, FolderSyncResult, FolderSyncStatus, SyncBackupInfo, SyncMode,
};
use crate::state::AppState;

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
    let parsed_mode = SyncMode::parse(mode.as_deref().unwrap_or("smart_merge"))
        .map_err(|e| e.to_string())?;
    folder_sync::sync_now(&app, &state, parsed_mode)
        .await
        .map_err(|e| e.to_string())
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
