import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { isTauriRuntime } from "./tauri";

// ============================================================
// Google Drive Cross-Platform Sync Types
// ============================================================

export type GDriveSyncMode = "smart_merge" | "push" | "pull";

export interface GDriveSyncableStats {
  totalRecords: number;
  tableCounts: Record<string, number>;
  mediaFilesCount: number;
  mediaTotalBytes: number;
  backupsCount: number;
}

export interface GDriveSyncSummary {
  mode: GDriveSyncMode | string;
  syncedAt: string;
  pushedRecords: number;
  pulledRecords: number;
  deletedLocally: number;
  deletedRemotely: number;
  mediaUploaded: number;
  mediaDownloaded: number;
  mediaSkipped: number;
  totalRecords: number;
  backupPath?: string | null;
  message: string;
}

export interface GDriveStatus {
  configured: boolean;
  connected: boolean;
  clientId: string;
  clientIdMasked: string;
  clientSecretSet: boolean;
  accountEmail: string;
  syncFolderId: string;
  driveFolderUrl?: string | null;
  autoSync: boolean;
  deviceId: string;
  lastSyncAt?: string | null;
  lastSyncSummary?: GDriveSyncSummary | null;
  syncableStats: GDriveSyncableStats;
}

export interface GDriveSyncResult {
  ok: boolean;
  mode: GDriveSyncMode | string;
  syncedAt: string;
  pushedRecords: number;
  pulledRecords: number;
  deletedLocally: number;
  deletedRemotely: number;
  mediaUploaded: number;
  mediaDownloaded: number;
  mediaSkipped: number;
  totalRecords: number;
  backupPath?: string | null;
  driveFolderUrl?: string | null;
  message: string;
}

export interface GDriveProgressEvent {
  stage:
    | "auth"
    | "folder"
    | "backup"
    | "download"
    | "merge"
    | "media_download"
    | "media_upload"
    | "upload"
    | "done"
    | "error"
    | string;
  message: string;
  current: number;
  total: number;
}

export interface GDriveAuthStartedEvent {
  authUrl: string;
  redirectUri: string;
}

export interface GDriveBackupInfo {
  filename: string;
  path: string;
  sizeBytes: number;
  createdAt: string;
}

// ============================================================
// Tauri IPC Wrappers
// ============================================================

function assertDesktop<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  if (!isTauriRuntime()) {
    return Promise.reject(
      new Error(`Tauri runtime unavailable (command "${cmd}" requires Orion Studio desktop app).`),
    );
  }
  return invoke<T>(cmd, args);
}

const noopUnlisten: UnlistenFn = () => {};

export function gdriveGetStatus(): Promise<GDriveStatus> {
  return assertDesktop<GDriveStatus>("gdrive_get_status");
}

export function gdriveSaveCredentials(params: {
  clientId: string;
  clientSecret?: string | null;
  autoSync?: boolean;
}): Promise<GDriveStatus> {
  return assertDesktop<GDriveStatus>("gdrive_save_credentials", {
    clientId: params.clientId,
    clientSecret: params.clientSecret ?? null,
    autoSync: params.autoSync ?? null,
  });
}

export function gdriveConnect(): Promise<GDriveStatus> {
  return assertDesktop<GDriveStatus>("gdrive_connect");
}

export function gdriveCancelConnect(): Promise<void> {
  return assertDesktop<void>("gdrive_cancel_connect");
}

export function gdriveDisconnect(clearCredentials = false): Promise<GDriveStatus> {
  return assertDesktop<GDriveStatus>("gdrive_disconnect", { clearCredentials });
}

export function gdriveSyncNow(mode: GDriveSyncMode = "smart_merge"): Promise<GDriveSyncResult> {
  return assertDesktop<GDriveSyncResult>("gdrive_sync_now", { mode });
}

export function gdriveListBackups(): Promise<GDriveBackupInfo[]> {
  return assertDesktop<GDriveBackupInfo[]>("gdrive_list_backups");
}

export function gdriveOpenDriveFolder(): Promise<string> {
  return assertDesktop<string>("gdrive_open_drive_folder");
}

export async function listenGDriveSyncProgress(
  handler: (payload: GDriveProgressEvent) => void,
): Promise<UnlistenFn> {
  if (!isTauriRuntime()) return noopUnlisten;
  return listen<GDriveProgressEvent>("gdrive:sync-progress", (ev) => handler(ev.payload));
}

export async function listenGDriveAuthStarted(
  handler: (payload: GDriveAuthStartedEvent) => void,
): Promise<UnlistenFn> {
  if (!isTauriRuntime()) return noopUnlisten;
  return listen<GDriveAuthStartedEvent>("gdrive:auth-started", (ev) => handler(ev.payload));
}

/**
 * Convenience helper for `App.tsx` startup: silently runs a bidirectional smart merge
 * if Google Drive is connected and `autoSync` is enabled.
 */
export async function runStartupGoogleDriveAutoSync(): Promise<GDriveSyncResult | null> {
  if (!isTauriRuntime()) return null;
  try {
    const status = await gdriveGetStatus();
    if (!status.connected || !status.autoSync) return null;
    const res = await gdriveSyncNow("smart_merge");
    if (res.pulledRecords > 0 || res.deletedLocally > 0) {
      window.dispatchEvent(new Event("orion:settings-updated"));
      window.dispatchEvent(new Event("orion:research-lines-updated"));
      window.dispatchEvent(new Event("orion:gdrive-synced"));
    }
    return res;
  } catch {
    return null;
  }
}

export function formatSyncBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}
