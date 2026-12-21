import { useMemo, useState } from "react";
import {
  Code2,
  Database,
  ExternalLink,
  Eye,
  FileText,
  Folder,
  FolderOpen,
  Image as ImageIcon,
  Search,
} from "lucide-react";
import type {
  AssetCategory,
  BioAssetItem,
  ScanWorkspaceSummary,
} from "../../types/omicwork";
import { formatOmicBytes } from "../../lib/omicworkApi";
import { useI18n } from "../I18nContext";
import { Badge, EmptyState } from "../SharedUi";
import { ScanControlsBar } from "./ScanControlsBar";
import type { PreviewTarget } from "./FilePreviewModal";

export interface FilesTabProps {
  assets: BioAssetItem[];
  hasWorkspace: boolean;
  taskDir: string | null;
  scanScopeLabel: string | null;
  scannedScopeDirs: string[];
  availableSubDirs: string[];
  hasScannedAssets: boolean;
  busyScan: boolean;
  busyClearScanned: boolean;
  lastScanSummary: ScanWorkspaceSummary | null;
  onScanWorkspace: (subDir?: string) => Promise<{ ok: boolean }>;
  onClearScannedAssets: () => Promise<{ ok: boolean; clearedCount: number }>;
  onPreviewFile: (target: PreviewTarget) => void;
  onOpenPath: (path: string, revealInFolder?: boolean) => Promise<void>;
}

export function FilesTab({
  assets,
  hasWorkspace,
  taskDir,
  scanScopeLabel,
  scannedScopeDirs,
  availableSubDirs,
  hasScannedAssets,
  busyScan,
  busyClearScanned,
  lastScanSummary,
  onScanWorkspace,
  onClearScannedAssets,
  onPreviewFile,
  onOpenPath,
}: FilesTabProps) {
  const { tr } = useI18n();
  const [query, setQuery] = useState("");
  const [categoryFilter, setCategoryFilter] = useState<"all" | AssetCategory>("all");

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return assets.filter((a) => {
      if (categoryFilter !== "all" && a.category !== categoryFilter) return false;
      if (!q) return true;
      return (
        a.name.toLowerCase().includes(q) ||
        a.path.toLowerCase().includes(q) ||
        a.description.toLowerCase().includes(q) ||
        a.extension.toLowerCase().includes(q)
      );
    });
  }, [assets, categoryFilter, query]);

  const categoryLabel = (cat: AssetCategory): string => {
    switch (cat) {
      case "data":
        return tr("数据", "Data");
      case "code":
        return tr("代码", "Code");
      case "result":
        return tr("结果", "Result");
      default:
        return tr("文件", "File");
    }
  };

  return (
    <div className="space-y-3">
      {/* Search + Category Filter */}
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="relative min-w-[200px] flex-1">
          <Search
            className="pointer-events-none absolute top-1/2 left-3 h-3.5 w-3.5 -translate-y-1/2"
            style={{ color: "var(--text-muted)" }}
          />
          <input
            type="search"
            className="orion-input h-8 w-full pr-3 pl-8 text-[12.5px]"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={tr("搜索全部工作区文件...", "Search all workspace files...")}
          />
        </div>

        <div className="orion-segment">
          {(
            [
              ["all", tr("全部", "All")],
              ["data", tr("数据", "Data")],
              ["code", tr("代码", "Code")],
              ["result", tr("结果", "Results")],
              ["file", tr("其他", "Other")],
            ] as const
          ).map(([cat, label]) => (
            <button
              key={cat}
              type="button"
              data-active={categoryFilter === cat ? "true" : "false"}
              className="orion-segment-item px-2.5 py-1 text-[11.5px]"
              onClick={() => setCategoryFilter(cat)}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      <ScanControlsBar
        hasWorkspace={hasWorkspace}
        taskDir={taskDir}
        scanScopeLabel={scanScopeLabel}
        scannedScopeDirs={scannedScopeDirs}
        availableSubDirs={availableSubDirs}
        hasScannedAssets={hasScannedAssets}
        busyScan={busyScan}
        busyClearScanned={busyClearScanned}
        lastScanSummary={lastScanSummary}
        onScanWorkspace={onScanWorkspace}
        onClearScannedAssets={onClearScannedAssets}
      />

      {assets.length === 0 ? (
        <div className="orion-card">
          <EmptyState
            compact
            icon={<Folder className="h-5 w-5" />}
            title={tr("当前会话暂无文件索引", "No files indexed in this session")}
            description={tr(
              "点击上方「扫描工作区」即可按 4 级防串台作用域索引本地目录，或由 AI 通过 MCP 工具直接登记关键路径。",
              "Scan the workspace above or let your AI register files via MCP.",
            )}
          />
        </div>
      ) : filtered.length === 0 ? (
        <div className="orion-card">
          <EmptyState
            compact
            title={tr("没有匹配的文件", "No matching files")}
          />
        </div>
      ) : (
        <div className="orion-card divide-y overflow-hidden" style={{ borderColor: "var(--border-subtle)" }}>
          {filtered.map((asset) => {
            const Icon =
              asset.category === "data"
                ? Database
                : asset.category === "code"
                  ? Code2
                  : asset.category === "result"
                    ? ImageIcon
                    : FileText;

            return (
              <div
                key={asset.id}
                className="flex flex-wrap items-center justify-between gap-2.5 px-3.5 py-2.5 transition-colors hover:bg-[var(--bg-hover)]"
                style={{ borderColor: "var(--border-subtle)" }}
              >
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() =>
                        onPreviewFile({
                          path: asset.path,
                          name: asset.name,
                          previewKind: asset.previewKind,
                          external: asset.external,
                          status: asset.status,
                          sizeBytes: asset.sizeBytes,
                        })
                      }
                      className="inline-flex cursor-pointer items-center gap-1.5 text-[12.5px] font-medium transition-colors hover:text-[var(--accent)]"
                      style={{ color: "var(--text-primary)" }}
                      title={asset.path}
                    >
                      <Icon className="h-3.5 w-3.5 shrink-0" style={{ color: "var(--text-muted)" }} />
                      <span className="truncate">{asset.name}</span>
                    </button>
                    <Badge variant="default" size="xs">
                      {categoryLabel(asset.category)}
                    </Badge>
                    <Badge variant={asset.source === "agent" ? "emerald" : "muted"} size="xs">
                      {asset.source === "agent" ? tr("会话", "Session") : tr("扫描", "Scanned")}
                    </Badge>
                    {asset.external && (
                      <Badge variant="accent" size="xs">
                        {tr("外部", "External")}
                      </Badge>
                    )}
                    <span className="font-mono text-[10.5px] tabular-nums" style={{ color: "var(--text-muted)" }}>
                      {formatOmicBytes(asset.sizeBytes)}
                    </span>
                    {asset.status === "stale" && (
                      <Badge variant="amber" size="xs" dot>
                        {tr("待更新", "Stale")}
                      </Badge>
                    )}
                    {!asset.exists && (
                      <Badge variant="danger" size="xs">
                        {tr("缺失", "Missing")}
                      </Badge>
                    )}
                  </div>
                  <div
                    className="mt-0.5 truncate font-mono text-[11px]"
                    style={{ color: "var(--text-muted)" }}
                    title={asset.path}
                  >
                    {asset.path}
                  </div>
                </div>

                <div className="flex shrink-0 items-center gap-1">
                  {asset.exists && (
                    <button
                      type="button"
                      className="orion-btn-ghost h-7 px-2 text-[11.5px]"
                      onClick={() =>
                        onPreviewFile({
                          path: asset.path,
                          name: asset.name,
                          previewKind: asset.previewKind,
                          external: asset.external,
                          status: asset.status,
                          sizeBytes: asset.sizeBytes,
                        })
                      }
                    >
                      <Eye className="h-3.5 w-3.5" />
                      <span>{tr("预览", "Preview")}</span>
                    </button>
                  )}
                  <button
                    type="button"
                    className="orion-btn-ghost h-7 w-7 p-0"
                    title={tr("定位文件", "Reveal in folder")}
                    onClick={() => void onOpenPath(asset.path, true)}
                  >
                    <FolderOpen className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    className="orion-btn-ghost h-7 w-7 p-0"
                    title={tr("系统打开", "Open with system app")}
                    onClick={() => void onOpenPath(asset.path, false)}
                  >
                    <ExternalLink className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
