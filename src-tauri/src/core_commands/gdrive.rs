use tauri::{AppHandle, State};

use crate::gdrive_sync::{
    self, GDriveBackupInfo, GDriveCredentialsInput, GDriveStatus, GDriveSyncResult, SyncMode,
};
use crate::state::AppState;

#[tauri::command]
pub fn gdrive_get_status(state: State<'_, AppState>) -> Result<GDriveStatus, String> {
    gdrive_sync::get_status_inner(&state).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn gdrive_save_credentials(
    state: State<'_, AppState>,
    client_id: String,
    client_secret: Option<String>,
    auto_sync: Option<bool>,
) -> Result<GDriveStatus, String> {
    let input = GDriveCredentialsInput {
        client_id,
        client_secret,
        auto_sync,
    };
    gdrive_sync::save_credentials_inner(&state, input).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn gdrive_connect(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<GDriveStatus, String> {
    gdrive_sync::connect_google_drive(&app, &state)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn gdrive_cancel_connect() -> Result<(), String> {
    gdrive_sync::cancel_active_oauth_connect().await;
    Ok(())
}

#[tauri::command]
pub async fn gdrive_disconnect(
    state: State<'_, AppState>,
    clear_credentials: Option<bool>,
) -> Result<GDriveStatus, String> {
    gdrive_sync::disconnect_google_drive(&state, clear_credentials.unwrap_or(false))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn gdrive_sync_now(
    app: AppHandle,
    state: State<'_, AppState>,
    mode: Option<String>,
) -> Result<GDriveSyncResult, String> {
    let parsed_mode = SyncMode::parse(mode.as_deref().unwrap_or("smart_merge"))
        .map_err(|e| e.to_string())?;
    gdrive_sync::sync_now(&app, &state, parsed_mode)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn gdrive_list_backups(state: State<'_, AppState>) -> Result<Vec<GDriveBackupInfo>, String> {
    let data_dir = gdrive_sync::resolve_data_dir_from_db_path(&state.db_path);
    gdrive_sync::list_local_pre_sync_backups(&data_dir).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn gdrive_open_drive_folder(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<String, String> {
    gdrive_sync::open_drive_folder_in_browser(&app, &state).map_err(|e| e.to_string())
}
