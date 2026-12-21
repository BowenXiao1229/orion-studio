import { useMemo, useState } from "react";
import {
  Database,
  ExternalLink,
  Eye,
  FolderOpen,
  Search,
  Table2,
} from "lucide-react";
import type {
  AssetSource,
  BioAssetItem,
  ScanWorkspaceSummary,
} from "../../types/omicwork";
import { formatOmicBytes } from "../../lib/omicworkApi";
import { useI18n } from "../I18nContext";
import { Badge, EmptyState } from "../SharedUi";
import { ScanControlsBar } from "./ScanControlsBar";
import type { PreviewTarget } from "./FilePreviewModal";

export interface DataTabProps {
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

const ROLE_LABELS: Record<string, [string, string]> = {
  raw_data: ["原始数据", "Raw Data"],
  cleaned_data: ["清洗数据", "Cleaned Data"],
  metadata: ["样本表", "Metadata"],
  matrix: ["表达矩阵", "Matrix"],
};

export function DataTab({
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
}: DataTabProps) {
  const { tr } = useI18n();
  const [query, setQuery] = useState("");
  const [sourceFilter, setSourceFilter] = useState<"all" | AssetSource>("all");

  const dataAssets = useMemo(
    () => assets.filter((a) => a.category === "data"),
    [assets],
  );

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return dataAssets.filter((a) => {
      if (sourceFilter !== "all" && a.source !== sourceFilter) return false;
      if (!q) return true;
      return (
        a.name.toLowerCase().includes(q) ||
        a.path.toLowerCase().includes(q) ||
        a.description.toLowerCase().includes(q) ||
        a.extension.toLowerCase().includes(q) ||
        a.role.toLowerCase().includes(q)
      );
    });
  }, [dataAssets, query, sourceFilter]);

  return (
    <div className="space-y-3">
      {/* Search + Filter */}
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
            placeholder={tr("搜索数据文件名、路径或说明...", "Search data files, paths, or notes...")}
          />
        </div>

        <div className="orion-segment">
          {(
            [
              ["all", tr("全部", "All")],
              ["agent", tr("会话登记", "Session")],
              ["scan", tr("工作区扫描", "Scanned")],
            ] as const
          ).map(([src, label]) => (
            <button
              key={src}
              type="button"
              data-active={sourceFilter === src ? "true" : "false"}
              className="orion-segment-item px-2.5 py-1 text-[11.5px]"
              onClick={() => setSourceFilter(src)}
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

      {dataAssets.length === 0 ? (
        <div className="orion-card">
          <EmptyState
            compact
            icon={<Database className="h-5 w-5" />}
            title={tr("暂无登记的数据资产", "No data assets registered")}
            description={tr(
              "仅记录文件路径引用，绝不复制或搬移大体积生信数据。点击上方「扫描工作区」或由 AI 通过 omicwork_register_asset 登记。",
              "Paths are referenced in place without copying large bioinformatics files. Scan the workspace or register assets via MCP.",
            )}
          />
        </div>
      ) : filtered.length === 0 ? (
        <div className="orion-card">
          <EmptyState
            compact
            title={tr("没有匹配的数据文件", "No matching data files")}
          />
        </div>
      ) : (
        <div className="space-y-2">
          {filtered.map((asset) => {
            const extLabel = asset.extension
              ? asset.extension.replace(/^\./, "").toUpperCase()
              : "DATA";
            const rolePair = ROLE_LABELS[asset.role];
            const isTable = asset.previewKind === "table";

            return (
              <article
                key={asset.id}
                className="orion-card flex flex-wrap items-start justify-between gap-3 px-4 py-3 transition-colors hover:border-[var(--border-strong)]"
              >
                <div className="min-w-0 flex-1 space-y-1">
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
                      className="inline-flex cursor-pointer items-center gap-1.5 text-[13px] font-semibold transition-colors hover:text-[var(--accent)]"
                      style={{ color: "var(--text-primary)" }}
                      title={asset.path}
                    >
                      <Database className="h-3.5 w-3.5 shrink-0" style={{ color: "var(--accent)" }} />
                      <span className="truncate">{asset.name}</span>
                    </button>
                    <Badge variant="default" size="xs" className="font-mono">
                      {extLabel}
                    </Badge>
                    {rolePair && (
                      <Badge variant="purple" size="xs">
                        {tr(rolePair[0], rolePair[1])}
                      </Badge>
                    )}
                    <Badge variant="muted" size="xs" className="tabular-nums">
                      {formatOmicBytes(asset.sizeBytes)}
                    </Badge>
                    <Badge variant={asset.source === "agent" ? "emerald" : "default"} size="xs">
                      {asset.source === "agent" ? tr("会话", "Session") : tr("扫描", "Scanned")}
                    </Badge>
                    {asset.external && (
                      <Badge variant="accent" size="xs">
                        {tr("外部只读", "External read-only")}
                      </Badge>
                    )}
                    {asset.status === "stale" && (
                      <Badge variant="amber" size="xs" dot>
                        {tr("待更新", "Stale")}
                      </Badge>
                    )}
                    {!asset.exists && (
                      <Badge variant="danger" size="xs">
                        {tr("路径缺失", "Missing")}
                      </Badge>
                    )}
                  </div>

                  {asset.description && (
                    <p className="text-[12px] leading-snug" style={{ color: "var(--text-secondary)" }}>
                      {asset.description}
                    </p>
                  )}

                  <div
                    className="truncate font-mono text-[11px]"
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
                      className="orion-btn-secondary h-7 px-2.5 text-[11.5px]"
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
                      {isTable ? (
                        <Table2 className="h-3.5 w-3.5" />
                      ) : (
                        <Eye className="h-3.5 w-3.5" />
                      )}
                      <span>{isTable ? tr("预览表格", "Table") : tr("预览", "Preview")}</span>
                    </button>
                  )}
                  <button
                    type="button"
                    className="orion-btn-ghost h-7 w-7 p-0"
                    title={tr("在文件夹中显示", "Reveal in folder")}
                    onClick={() => void onOpenPath(asset.path, true)}
                  >
                    <FolderOpen className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    className="orion-btn-ghost h-7 w-7 p-0"
                    title={tr("系统默认程序打开", "Open with system app")}
                    onClick={() => void onOpenPath(asset.path, false)}
                  >
                    <ExternalLink className="h-3.5 w-3.5" />
                  </button>
                </div>
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}
