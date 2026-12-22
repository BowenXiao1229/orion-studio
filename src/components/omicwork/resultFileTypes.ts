// ============================================================
// OmicWork Results Gallery — File Type Classification & Filtering
// Pure, framework-agnostic helpers (Node native TS strip-types safe)
// ============================================================

export type ResultFileTypeGroup =
  | "image"
  | "pdf"
  | "table"
  | "document"
  | "code"
  | "other";

export type ResultFileTypeFilter = "all" | ResultFileTypeGroup;

export interface ResultFileClassifiable {
  extension?: string | null;
  name?: string | null;
  path?: string | null;
  previewKind?: string | null;
  role?: string | null;
  description?: string | null;
}

export interface ResultFileTypeOption {
  id: ResultFileTypeFilter;
  labelZh: string;
  labelEn: string;
  count: number;
}

export const RESULT_FILE_TYPE_ORDER: readonly ResultFileTypeGroup[] = [
  "image",
  "pdf",
  "table",
  "document",
  "code",
  "other",
];

export const RESULT_FILE_TYPE_LABELS: Readonly<
  Record<ResultFileTypeFilter, { zh: string; en: string }>
> = {
  all: { zh: "全部", en: "All" },
  image: { zh: "图片", en: "Images" },
  pdf: { zh: "PDF", en: "PDF" },
  table: { zh: "数据表", en: "Data & Tables" },
  document: { zh: "文档报告", en: "Reports & Docs" },
  code: { zh: "代码脚本", en: "Scripts" },
  other: { zh: "其他", en: "Other" },
};

const COMPOUND_EXTENSIONS: readonly string[] = [
  ".csv.gz",
  ".tsv.gz",
  ".tab.gz",
  ".vcf.gz",
  ".bed.gz",
  ".gtf.gz",
  ".gff.gz",
  ".gff3.gz",
  ".mtx.gz",
  ".fastq.gz",
  ".fq.gz",
  ".tar.gz",
  ".tar.bz2",
  ".tar.xz",
];

const IMAGE_EXTENSIONS: ReadonlySet<string> = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".svg",
  ".tif",
  ".tiff",
  ".gif",
  ".bmp",
  ".eps",
  ".ai",
  ".avif",
  ".ico",
]);

const PDF_EXTENSIONS: ReadonlySet<string> = new Set([".pdf"]);

const TABLE_DATA_EXTENSIONS: ReadonlySet<string> = new Set([
  ".csv",
  ".tsv",
  ".tab",
  ".xlsx",
  ".xls",
  ".xlsm",
  ".ods",
  ".parquet",
  ".feather",
  ".arrow",
  ".rds",
  ".rdata",
  ".rda",
  ".h5ad",
  ".h5",
  ".hdf5",
  ".loom",
  ".mtx",
  ".json",
  ".jsonl",
  ".ndjson",
  ".bed",
  ".gtf",
  ".gff",
  ".gff3",
  ".vcf",
  ".csv.gz",
  ".tsv.gz",
  ".tab.gz",
  ".mtx.gz",
  ".bed.gz",
  ".gtf.gz",
  ".gff.gz",
  ".gff3.gz",
  ".vcf.gz",
]);

const DOCUMENT_EXTENSIONS: ReadonlySet<string> = new Set([
  ".md",
  ".markdown",
  ".html",
  ".htm",
  ".txt",
  ".docx",
  ".doc",
  ".rtf",
  ".odt",
  ".pptx",
  ".ppt",
  ".tex",
  ".rst",
  ".log",
  ".yaml",
  ".yml",
  ".toml",
  ".xml",
]);

const CODE_EXTENSIONS: ReadonlySet<string> = new Set([
  ".r",
  ".rmd",
  ".qmd",
  ".py",
  ".ipynb",
  ".sh",
  ".bash",
  ".zsh",
  ".ps1",
  ".smk",
  ".nf",
  ".wdl",
  ".sql",
  ".jl",
  ".pl",
  ".js",
  ".jsx",
  ".ts",
  ".tsx",
  ".m",
  ".c",
  ".cpp",
  ".h",
  ".hpp",
  ".rs",
  ".go",
]);

const EXPLICIT_OTHER_EXTENSIONS: ReadonlySet<string> = new Set([
  ".zip",
  ".tar",
  ".tar.gz",
  ".tar.bz2",
  ".tar.xz",
  ".tgz",
  ".gz",
  ".bz2",
  ".xz",
  ".7z",
  ".rar",
  ".bam",
  ".bai",
  ".sam",
  ".cram",
  ".fastq",
  ".fq",
  ".fastq.gz",
  ".fq.gz",
  ".bin",
  ".exe",
  ".dll",
]);

const EXTENSIONLESS_CODE_NAMES: ReadonlySet<string> = new Set([
  "snakefile",
  "makefile",
  "dockerfile",
]);

function extractBasename(raw?: string | null): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return "";
  const withoutQuery = trimmed.split(/[?#]/, 1)[0] ?? trimmed;
  const normalized = withoutQuery.replace(/\\/g, "/");
  const lastSlash = normalized.lastIndexOf("/");
  return lastSlash >= 0 ? normalized.slice(lastSlash + 1) : normalized;
}

function extractExtensionFromBasename(baseName: string): string {
  const lower = baseName.trim().toLowerCase();
  if (!lower) return "";
  for (const compound of COMPOUND_EXTENSIONS) {
    if (lower.endsWith(compound) && lower.length > compound.length) {
      return compound;
    }
  }
  const dotIdx = lower.lastIndexOf(".");
  if (dotIdx > 0 && dotIdx < lower.length - 1) {
    return lower.slice(dotIdx);
  }
  return "";
}

function normalizeRawExtension(raw?: string | null): string {
  const trimmed = (raw ?? "").trim().toLowerCase();
  if (!trimmed || trimmed === ".") return "";
  return trimmed.startsWith(".") ? trimmed : `.${trimmed}`;
}

/**
 * Extracts a normalized lowercase extension with leading dot (e.g. ".png", ".csv.gz"),
 * preferring compound bioinformatics extensions when present in name/path.
 */
export function extractResultFileExtension(
  item: Pick<ResultFileClassifiable, "extension" | "name" | "path">,
): string {
  const pathBase = extractBasename(item.path);
  const nameBase = extractBasename(item.name);
  const fromPath = extractExtensionFromBasename(pathBase);
  const fromName = extractExtensionFromBasename(nameBase);
  const fromField = normalizeRawExtension(item.extension);

  // Prefer compound extensions (e.g. ".csv.gz") over a truncated ".gz" extension field.
  if (fromField && COMPOUND_EXTENSIONS.includes(fromField)) {
    return fromField;
  }
  if (fromPath && COMPOUND_EXTENSIONS.includes(fromPath)) {
    return fromPath;
  }
  if (fromName && COMPOUND_EXTENSIONS.includes(fromName)) {
    return fromName;
  }

  return fromField || fromPath || fromName;
}

/**
 * Classifies a result asset into a concise bioinformatics-friendly file type group.
 * Extension matching takes priority so formats like `.pdf`, `.tiff`, `.docx`, `.ipynb`
 * stay predictable even when backend `previewKind` or `role` is generic.
 */
export function classifyResultFileType(item: ResultFileClassifiable): ResultFileTypeGroup {
  const ext = extractResultFileExtension(item);

  if (ext) {
    if (IMAGE_EXTENSIONS.has(ext)) return "image";
    if (PDF_EXTENSIONS.has(ext)) return "pdf";
    if (TABLE_DATA_EXTENSIONS.has(ext)) return "table";
    if (DOCUMENT_EXTENSIONS.has(ext)) return "document";
    if (CODE_EXTENSIONS.has(ext)) return "code";
    if (EXPLICIT_OTHER_EXTENSIONS.has(ext)) return "other";
  }

  const baseLower = (extractBasename(item.name) || extractBasename(item.path)).toLowerCase();
  if (baseLower && EXTENSIONLESS_CODE_NAMES.has(baseLower)) {
    return "code";
  }

  const previewKind = (item.previewKind ?? "").trim().toLowerCase();
  if (previewKind === "image") return "image";
  if (previewKind === "pdf") return "pdf";
  if (previewKind === "table" || previewKind === "json") return "table";
  if (previewKind === "markdown" || previewKind === "text") return "document";
  if (previewKind === "code") return "code";

  const role = (item.role ?? "").trim().toLowerCase();
  if (
    role === "result_table" ||
    role === "matrix" ||
    role === "metadata" ||
    role === "raw_data" ||
    role === "cleaned_data"
  ) {
    return "table";
  }
  if (role === "report") return "document";
  if (role === "script" || role === "notebook") return "code";
  if (role === "figure") return "image";

  return "other";
}

/**
 * Counts files across "all" and every result file type group.
 */
export function countResultFileTypes<T extends ResultFileClassifiable>(
  items: readonly T[],
): Record<ResultFileTypeFilter, number> {
  const counts: Record<ResultFileTypeFilter, number> = {
    all: items.length,
    image: 0,
    pdf: 0,
    table: 0,
    document: 0,
    code: 0,
    other: 0,
  };

  for (const item of items) {
    const group = classifyResultFileType(item);
    counts[group] += 1;
  }

  return counts;
}

/**
 * Builds filter pill options: always includes "all", followed only by
 * non-empty file type categories in canonical display order.
 */
export function buildResultFileTypeOptions<T extends ResultFileClassifiable>(
  items: readonly T[],
): ResultFileTypeOption[] {
  const counts = countResultFileTypes(items);
  const options: ResultFileTypeOption[] = [
    {
      id: "all",
      labelZh: RESULT_FILE_TYPE_LABELS.all.zh,
      labelEn: RESULT_FILE_TYPE_LABELS.all.en,
      count: counts.all,
    },
  ];

  for (const group of RESULT_FILE_TYPE_ORDER) {
    if (counts[group] > 0) {
      options.push({
        id: group,
        labelZh: RESULT_FILE_TYPE_LABELS[group].zh,
        labelEn: RESULT_FILE_TYPE_LABELS[group].en,
        count: counts[group],
      });
    }
  }

  return options;
}

/**
 * Prevents the UI from getting stuck on an empty/disappeared category after
 * rescanning, clearing scanned assets, or switching sessions.
 */
export function resolveActiveResultFileFilter<T extends ResultFileClassifiable>(
  activeFilter: ResultFileTypeFilter,
  items: readonly T[],
): ResultFileTypeFilter {
  if (activeFilter === "all") return "all";
  const counts = countResultFileTypes(items);
  return counts[activeFilter] > 0 ? activeFilter : "all";
}

/**
 * Filters result files by type group and optional free-text search query.
 */
export function filterResultFiles<T extends ResultFileClassifiable>(
  items: readonly T[],
  filter: ResultFileTypeFilter,
  query = "",
): T[] {
  const normalizedQuery = query.trim().toLowerCase();
  return items.filter((item) => {
    if (filter !== "all" && classifyResultFileType(item) !== filter) {
      return false;
    }
    if (!normalizedQuery) return true;
    const ext = extractResultFileExtension(item);
    return (
      (item.name ?? "").toLowerCase().includes(normalizedQuery) ||
      (item.path ?? "").toLowerCase().includes(normalizedQuery) ||
      (item.description ?? "").toLowerCase().includes(normalizedQuery) ||
      ext.includes(normalizedQuery)
    );
  });
}
