import { useMemo, useState } from "react";
import {
  Code2,
  ExternalLink,
  Eye,
  FolderOpen,
  Search,
} from "lucide-react";
import type {
  BioAssetItem,
  ScanWorkspaceSummary,
} from "../../types/omicwork";
import { formatOmicBytes } from "../../lib/omicworkApi";
import { useI18n } from "../I18nContext";
import { Badge, EmptyState } from "../SharedUi";
import { ScanControlsBar } from "./ScanControlsBar";
import type { PreviewTarget } from "./FilePreviewModal";

type CodeLangFilter = "all" | "r" | "python" | "other";

export interface CodeTabProps {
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
  onJumpToDecision: (decisionId: string) => void;
}

function classifyLangGroup(asset: BioAssetItem): "r" | "python" | "other" {
  const lang = (asset.language ?? "").toLowerCase();
  const ext = asset.extension.toLowerCase();
  if (
    lang === "r" ||
    lang === "rmd" ||
    lang === "quarto" ||
    ext === ".r" ||
    ext === ".rmd" ||
    ext === ".qmd"
  ) {
    return "r";
  }
  if (
    lang === "python" ||
    lang === "jupyter" ||
    ext === ".py" ||
    ext === ".ipynb"
  ) {
    return "python";
  }
  return "other";
}

function formatLangBadge(asset: BioAssetItem): string {
  if (asset.language) {
    if (asset.language === "Python") return "Py";
    if (asset.language === "Shell") return "Sh";
    return asset.language;
  }
  return asset.extension ? asset.extension.replace(/^\./, "").toUpperCase() : "CODE";
}

export function CodeTab({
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
  onJumpToDecision,
}: CodeTabProps) {
  const { tr } = useI18n();
  const [query, setQuery] = useState("");
  const [langFilter, setLangFilter] = useState<CodeLangFilter>("all");

  const codeAssets = useMemo(
    () => assets.filter((a) => a.category === "code"),
    [assets],
  );

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return codeAssets.filter((a) => {
      if (langFilter !== "all" && classifyLangGroup(a) !== langFilter) {
        return false;
      }
      if (!q) return true;
      return (
        a.name.toLowerCase().includes(q) ||
        a.path.toLowerCase().includes(q) ||
        a.description.toLowerCase().includes(q) ||
        (a.language ?? "").toLowerCase().includes(q)
      );
    });
  }, [codeAssets, langFilter, query]);

  return (
    <div className="space-y-3">
      {/* Search + Language Filter */}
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
            placeholder={tr("搜索脚本文件名、语言或用途...", "Search scripts, language, or description...")}
          />
        </div>

        <div className="orion-segment">
          {(
            [
              ["all", tr("全部", "All")],
              ["r", "R / Rmd"],
              ["python", "Python"],
              ["other", tr("其他", "Other")],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              data-active={langFilter === key ? "true" : "false"}
              className="orion-segment-item px-2.5 py-1 text-[11.5px]"
              onClick={() => setLangFilter(key)}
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

      {codeAssets.length === 0 ? (
        <div className="orion-card">
          <EmptyState
            compact
            icon={<Code2 className="h-5 w-5" />}
            title={tr("暂无分析脚本记录", "No analysis scripts registered")}
            description={tr(
              "R / Python / Shell / Snakemake 等分析脚本会在扫描或由 AI 登记后展示，并标注关联的上游决策编号。",
              "R, Python, Shell, or workflow scripts appear here with clickable upstream decision references.",
            )}
          />
        </div>
      ) : filtered.length === 0 ? (
        <div className="orion-card">
          <EmptyState
            compact
            title={tr("没有匹配的脚本文件", "No matching scripts")}
          />
        </div>
      ) : (
        <div className="space-y-2">
          {filtered.map((asset) => {
            const linkedDecisions = asset.dependsOn.filter((id) => /^D\d+/i.test(id));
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
                      <Code2 className="h-3.5 w-3.5 shrink-0" style={{ color: "var(--purple)" }} />
                      <span className="truncate">{asset.name}</span>
                    </button>
                    <Badge variant="purple" size="xs" className="font-mono">
                      {formatLangBadge(asset)}
                    </Badge>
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

                  <div className="flex flex-wrap items-center gap-1.5">
                    <span
                      className="truncate font-mono text-[11px]"
                      style={{ color: "var(--text-muted)" }}
                      title={asset.path}
                    >
                      {asset.path}
                    </span>
                    {linkedDecisions.map((dId) => (
                      <Badge
                        key={dId}
                        variant="accent"
                        size="xs"
                        className="font-mono"
                        onClick={() => onJumpToDecision(dId)}
                        title={tr("跳转到决策 {id}", "Jump to decision {id}", { id: dId })}
                      >
                        {dId}
                      </Badge>
                    ))}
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
                      <Eye className="h-3.5 w-3.5" />
                      <span>{tr("查看代码", "Inspect")}</span>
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
