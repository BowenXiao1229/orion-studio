use tauri::State;

use crate::state::AppState;
use crate::zotero_models::{
    CreateAnnotationInput, CreateNoteInput, DeleteAnnotationInput, DeleteAnnotationResult,
    SaveClipImageInput, SaveClipImageResult, UpdateAnnotationInput, ZoteroAnnotation,
    ZoteroCollection, ZoteroFlushResult, ZoteroItemDetail, ZoteroItemFilter, ZoteroItemSummary,
    ZoteroNote, ZoteroPendingWrite, ZoteroStatus,
};
use crate::{zotero_service, zotero_writeback};

#[tauri::command]
pub async fn zotero_get_status(state: State<'_, AppState>) -> Result<ZoteroStatus, String> {
    zotero_service::get_status(&state)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn zotero_list_collections(
    state: State<'_, AppState>,
) -> Result<Vec<ZoteroCollection>, String> {
    zotero_service::list_collections(&state)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn zotero_list_items(
    state: State<'_, AppState>,
    filter: Option<ZoteroItemFilter>,
) -> Result<Vec<ZoteroItemSummary>, String> {
    zotero_service::list_items(&state, filter)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn zotero_get_item_detail(
    state: State<'_, AppState>,
    item_key: String,
) -> Result<ZoteroItemDetail, String> {
    zotero_service::get_item_detail(&state, &item_key)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn zotero_read_pdf_base64(
    state: State<'_, AppState>,
    attachment_key: String,
) -> Result<String, String> {
    zotero_service::read_pdf_base64(&state, &attachment_key)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn zotero_create_annotation(
    state: State<'_, AppState>,
    payload: CreateAnnotationInput,
) -> Result<ZoteroAnnotation, String> {
    zotero_writeback::create_annotation(&state, payload)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn zotero_update_annotation(
    state: State<'_, AppState>,
    payload: UpdateAnnotationInput,
) -> Result<ZoteroAnnotation, String> {
    zotero_writeback::update_annotation(&state, payload)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn zotero_delete_annotation(
    state: State<'_, AppState>,
    payload: DeleteAnnotationInput,
) -> Result<DeleteAnnotationResult, String> {
    zotero_writeback::delete_annotation(&state, payload)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn zotero_save_clip_image(
    state: State<'_, AppState>,
    payload: SaveClipImageInput,
) -> Result<SaveClipImageResult, String> {
    zotero_service::save_clip_image(&state, payload).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn zotero_delete_pending_write(
    state: State<'_, AppState>,
    pending_write_id: String,
) -> Result<(), String> {
    zotero_writeback::delete_pending_write(&state, &pending_write_id).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn zotero_create_note(
    state: State<'_, AppState>,
    payload: CreateNoteInput,
) -> Result<ZoteroNote, String> {
    zotero_writeback::create_note(&state, payload)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn zotero_list_pending_writes(
    state: State<'_, AppState>,
    item_key: Option<String>,
) -> Result<Vec<ZoteroPendingWrite>, String> {
    zotero_writeback::list_pending_writes(&state, item_key.as_deref()).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn zotero_flush_pending_writes(
    state: State<'_, AppState>,
) -> Result<ZoteroFlushResult, String> {
    zotero_writeback::flush_pending_writes(&state)
        .await
        .map_err(|e| e.to_string())
}
