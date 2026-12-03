import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { isTauriRuntime } from "./tauri";

// ============================================================
// Local Sync Folder Cross-Platform Sync Types
// ============================================================

export type FolderSyncMode = "smart_merge" | "push" | "pull";

export interface SyncableStats {
  totalRecords: number;
  tableCounts: Record<string, number>;
  mediaFilesCount: number;
  mediaTotalBytes: number;
  backupsCount: number;
}

export interface FolderSyncSummary {
  mode: FolderSyncMode | string;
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

export interface SyncFolderLockFile {
  lockId: string;
  deviceId: string;
  hostName: string;
  pid: number;
  acquiredAt: string;
  appVersion: string;
}

export interface SyncConflictFile {
  relativePath: string;
  fullPath: string;
  sizeBytes: number;
  modifiedAt: string;
  kind: "conflict_copy" | "icloud_placeholder" | string;
}

export interface SyncFolderPackageInfo {
  exists: boolean;
  accessible: boolean;
  writable: boolean;
  hasSyncPackage: boolean;
  manifestValid: boolean;
  integrityError?: string | null;
  schemaVersion?: number | null;
  updatedAt?: string | null;
  lastDeviceId?: string | null;
  lastDeviceName?: string | null;
  lastDeviceOs?: string | null;
  totalRecords?: number | null;
  mediaCount?: number | null;
  dataSizeBytes?: number | null;
  activeLock?: SyncFolderLockFile | null;
}

export interface FolderSyncStatus {
  configured: boolean;
  folderPath: string;
  autoSync: boolean;
  deviceId: string;
  lastSyncAt?: string | null;
  lastSyncSummary?: FolderSyncSummary | null;
  syncableStats: SyncableStats;
  packageInfo: SyncFolderPackageInfo;
  conflictFiles: SyncConflictFile[];
}

export interface FolderSyncResult {
  ok: boolean;
  mode: FolderSyncMode | string;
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
  folderPath: string;
  conflictFiles: SyncConflictFile[];
  message: string;
}

export interface SyncProgressEvent {
  stage:
    | "folder"
    | "read"
    | "backup"
    | "merge"
    | "media_download"
    | "media_upload"
    | "write"
    | "done"
    | "error"
    | string;
  message: string;
  current: number;
  total: number;
}

export interface SyncBackupInfo {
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

export function syncGetStatus(): Promise<FolderSyncStatus> {
  return assertDesktop<FolderSyncStatus>("sync_get_status");
}

export function syncSetFolder(folderPath: string): Promise<FolderSyncStatus> {
  return assertDesktop<FolderSyncStatus>("sync_set_folder", { folderPath });
}

export function syncSetAutoSync(enabled: boolean): Promise<FolderSyncStatus> {
  return assertDesktop<FolderSyncStatus>("sync_set_auto_sync", { enabled });
}

export function syncNow(mode: FolderSyncMode = "smart_merge"): Promise<FolderSyncResult> {
  return assertDesktop<FolderSyncResult>("sync_now", { mode });
}

export function syncListBackups(): Promise<SyncBackupInfo[]> {
  return assertDesktop<SyncBackupInfo[]>("sync_list_backups");
}

export function syncOpenFolder(): Promise<string> {
  return assertDesktop<string>("sync_open_folder");
}

export async function listenSyncProgress(
  handler: (payload: SyncProgressEvent) => void,
): Promise<UnlistenFn> {
  if (!isTauriRuntime()) return noopUnlisten;
  return listen<SyncProgressEvent>("sync:progress", (ev) => handler(ev.payload));
}

/**
 * Convenience helper for `App.tsx` startup: silently runs a bidirectional smart merge
 * if a local sync folder is configured, accessible, healthy, and `autoSync` is enabled.
 */
export async function runStartupFolderAutoSync(): Promise<FolderSyncResult | null> {
  if (!isTauriRuntime()) return null;
  try {
    const status = await syncGetStatus();
    if (!status.configured || !status.autoSync) return null;
    if (!status.packageInfo.exists || !status.packageInfo.accessible) return null;
    const res = await syncNow("smart_merge");
    if (res.pulledRecords > 0 || res.deletedLocally > 0) {
      window.dispatchEvent(new Event("orion:settings-updated"));
      window.dispatchEvent(new Event("orion:research-lines-updated"));
      window.dispatchEvent(new Event("orion:sync-completed"));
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
