import { invoke } from "@tauri-apps/api/core";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import type {
  LabDailyNote,
  LabMentionRef,
  LabSopBatchDeleteResult,
  LabSopBatchUpdatePayload,
  LabSopBatchUpdateResult,
} from "../types/orion";
import { isTauriRuntime } from "./tauri";

// ============================================================
// Types for Lab Daily Note Images & Lab All-Records Export
// (Kept in a dedicated module to stay isolated from src/types/orion.ts)
// ============================================================

export interface LabNoteImage {
  id: string;
  path: string;
  caption?: string | null;
  createdAt: string;
}

export interface LabDailyNoteWithImages extends LabDailyNote {
  images: LabNoteImage[];
}

export interface LabDailyNoteUpsertInput {
  id?: string | null;
  date: string; // YYYY-MM-DD
  content: string;
  mentions?: LabMentionRef[];
  images?: LabNoteImage[];
  researchLine?: string;
  moodTag?: string;
}

export interface LabDailyNoteFilter {
  date?: string | null;
  dateFrom?: string | null;
  dateTo?: string | null;
  researchLine?: string | null;
  moodTag?: string | null;
  search?: string | null;
  limit?: number;
}

export type LabExportFormat = "markdown_zip" | "pdf" | "json";

export interface LabExportFilters {
  dateFrom?: string | null;
  dateTo?: string | null;
  researchLine?: string | null;
  includeNotes?: boolean;
  includeLogs?: boolean;
  includeSops?: boolean;
}

export interface LabExportSummary {
  notesCount: number;
  imagesCount: number;
  logsCount: number;
  sopsCount: number;
  dateMin: string | null;
  dateMax: string | null;
}

export interface LabExportPayload {
  outputPath: string;
  format: LabExportFormat;
  title?: string | null;
  locale?: string | null;
  dateFrom?: string | null;
  dateTo?: string | null;
  researchLine?: string | null;
  includeNotes: boolean;
  includeLogs: boolean;
  includeSops: boolean;
  embedImages?: boolean;
}

export interface LabExportPreviewInput {
  title?: string | null;
  locale?: string | null;
  dateFrom?: string | null;
  dateTo?: string | null;
  researchLine?: string | null;
  includeNotes: boolean;
  includeLogs: boolean;
  includeSops: boolean;
}

export interface LabExportResult {
  ok: boolean;
  format: LabExportFormat | string;
  outputPath: string;
  notesCount: number;
  imagesCount: number;
  logsCount: number;
  sopsCount: number;
  fileSizeBytes: number;
  engine: string;
  fallbackRecommended: boolean;
  message: string;
}

// ============================================================
// Internal helper
// ============================================================

function invokeLab<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  if (!isTauriRuntime()) {
    return Promise.reject(
      new Error(`Tauri runtime unavailable (command "${cmd}" requires Orion Studio desktop app).`),
    );
  }
  return invoke<T>(cmd, args);
}

function normalizeNote(note: LabDailyNoteWithImages): LabDailyNoteWithImages {
  return {
    ...note,
    mentions: Array.isArray(note.mentions) ? note.mentions : [],
    images: Array.isArray(note.images) ? note.images : [],
  };
}

// ============================================================
// Lab SOP Batch Operations
// ============================================================

export function labSopBatchDelete(ids: string[]): Promise<LabSopBatchDeleteResult> {
  return invokeLab<LabSopBatchDeleteResult>("lab_sop_batch_delete", { ids });
}

export function labSopBatchUpdate(
  payload: LabSopBatchUpdatePayload,
): Promise<LabSopBatchUpdateResult> {
  return invokeLab<LabSopBatchUpdateResult>("lab_sop_batch_update", { payload });
}

// ============================================================
// Daily Notes & Image Attachment Commands
// ============================================================

export async function labDailyNoteListV2(
  filter?: LabDailyNoteFilter,
): Promise<LabDailyNoteWithImages[]> {
  const rows = await invokeLab<LabDailyNoteWithImages[]>("lab_daily_note_list", {
    date: filter?.date || undefined,
    limit: filter?.limit,
    dateFrom: filter?.dateFrom || undefined,
    dateTo: filter?.dateTo || undefined,
    researchLine: filter?.researchLine || undefined,
    moodTag: filter?.moodTag || undefined,
    search: filter?.search || undefined,
  });
  return rows.map(normalizeNote);
}

export async function labDailyNoteUpsertV2(
  payload: LabDailyNoteUpsertInput,
): Promise<LabDailyNoteWithImages> {
  const saved = await invokeLab<LabDailyNoteWithImages>("lab_daily_note_upsert", {
    payload,
  });
  return normalizeNote(saved);
}

export function labNoteSaveImage(params: {
  dataUri?: string | null;
  sourcePath?: string | null;
  caption?: string | null;
}): Promise<LabNoteImage> {
  return invokeLab<LabNoteImage>("lab_note_save_image", {
    dataUri: params.dataUri ?? null,
    sourcePath: params.sourcePath ?? null,
    caption: params.caption ?? null,
  });
}

export function labNoteDeleteOrphanImage(path: string): Promise<boolean> {
  return invokeLab<boolean>("lab_note_delete_orphan_image", { path });
}

// ============================================================
// Lab All-Records Export Commands
// ============================================================

export function labExportSummary(filters?: LabExportFilters): Promise<LabExportSummary> {
  return invokeLab<LabExportSummary>("lab_export_summary", {
    filters: filters
      ? {
          dateFrom: filters.dateFrom || null,
          dateTo: filters.dateTo || null,
          researchLine: filters.researchLine || null,
          includeNotes: filters.includeNotes ?? true,
          includeLogs: filters.includeLogs ?? true,
          includeSops: filters.includeSops ?? false,
        }
      : undefined,
  });
}

export function labExportAllRecords(payload: LabExportPayload): Promise<LabExportResult> {
  return invokeLab<LabExportResult>("lab_export_all_records", { payload });
}

export function labExportPreviewHtml(payload: LabExportPreviewInput): Promise<string> {
  return invokeLab<string>("lab_export_preview_html", { payload });
}

export function labExportOpenPath(
  path: string,
  revealInFolder = false,
): Promise<void> {
  return invokeLab<void>("lab_export_open_path", {
    path,
    revealInFolder,
  });
}

// ============================================================
// Client-side Image Utilities
// ============================================================

export const MAX_LAB_IMAGE_FILE_BYTES = 15 * 1024 * 1024; // 15 MB

export function readBlobAsDataUri(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === "string") {
        resolve(reader.result);
      } else {
        reject(new Error("Failed to read image as Data URI"));
      }
    };
    reader.onerror = () => reject(reader.error ?? new Error("Image read error"));
    reader.readAsDataURL(blob);
  });
}

export async function pickLabImageFiles(filterLabel = "Images"): Promise<string[]> {
  if (!isTauriRuntime()) return [];
  const selected = (await openDialog({
    directory: false,
    multiple: true,
    filters: [
      {
        name: filterLabel,
        extensions: ["png", "jpg", "jpeg", "webp", "gif"],
      },
    ],
  })) as string | string[] | null;
  if (!selected) return [];
  if (typeof selected === "string") return selected.trim() ? [selected] : [];
  if (Array.isArray(selected)) {
    return selected.filter((p): p is string => typeof p === "string" && p.trim().length > 0);
  }
  return [];
}

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}
