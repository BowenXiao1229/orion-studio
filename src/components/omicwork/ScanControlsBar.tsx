import { useEffect, useState } from "react";
import { FolderSearch, Loader2, ScanSearch, Trash2 } from "lucide-react";
import type { ScanWorkspaceSummary } from "../../types/omicwork";
import { useI18n } from "../I18nContext";
import { useTheme } from "../ThemeContext";
import { cn } from "../SharedUi";

const OMIC_PALETTE = {
  dark: {
    sage: {
      fg: "#72c479",
      dot: "#65b86c",
      bar: "#65b86c",
      bg: "rgba(101, 184, 108, 0.14)",
      bgSubtle: "rgba(101, 184, 108, 0.06)",
      border: "rgba(114, 196, 121, 0.28)",
    },
    amber: {
      fg: "#e09f5a",
      dot: "#d6924a",
      bar: "#d6924a",
      bg: "rgba(214, 146, 74, 0.14)",
      bgSubtle: "rgba(214, 146, 74, 0.06)",
      border: "rgba(224, 159, 90, 0.28)",
    },
    milestone: {
      fg: "#76b3c8",
      bg: "rgba(118, 179, 200, 0.12)",
      bgSubtle: "rgba(118, 179, 200, 0.09)",
      border: "rgba(118, 179, 200, 0.25)",
    },
  },
  light: {
    sage: {
      fg: "#1f7a37",
      dot: "#2b9348",
      bar: "#2b9348",
      bg: "rgba(43, 147, 72, 0.10)",
      bgSubtle: "rgba(43, 147, 72, 0.045)",
      border: "rgba(43, 147, 72, 0.25)",
    },
    amber: {
      fg: "#b45d09",
      dot: "#d47514",
      bar: "#d47514",
      bg: "rgba(212, 117, 20, 0.10)",
      bgSubtle: "rgba(212, 117, 20, 0.045)",
      border: "rgba(212, 117, 20, 0.26)",
    },
    milestone: {
      fg: "#1d6886",
      bg: "rgba(29, 104, 134, 0.09)",
      bgSubtle: "rgba(29, 104, 134, 0.065)",
      border: "rgba(29, 104, 134, 0.22)",
    },
  },
} as const;

export interface ScanControlsBarProps {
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
  className?: string;
}

export function ScanControlsBar({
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
  className,
}: ScanControlsBarProps) {
  const { tr } = useI18n();
  const { resolvedTheme } = useTheme();
  const pal = OMIC_PALETTE[resolvedTheme];
  const [selectedSubDir, setSelectedSubDir] = useState<string>(taskDir ?? "");
  const [clearedCount, setClearedCount] = useState<number | null>(null);

  useEffect(() => {
    setSelectedSubDir(taskDir ?? "");
  }, [taskDir]);

  const effectiveScopeDisplay =
    scanScopeLabel === "." || (!scanScopeLabel && lastScanSummary?.rootOnly)
      ? tr("仅工作区根目录", "Workspace root only")
      : scanScopeLabel;

  const showSubDirSelect =
    hasWorkspace &&
    availableSubDirs.length > 0 &&
    (!taskDir && scannedScopeDirs.length === 0 ? true : availableSubDirs.length > 1);

  const handleScanClick = async () => {
    setClearedCount(null);
    await onScanWorkspace(selectedSubDir || undefined);
  };

  const handleSubDirChange = async (nextDir: string) => {
    setSelectedSubDir(nextDir);
    setClearedCount(null);
    if (nextDir) {
      await onScanWorkspace(nextDir);
    }
  };

  const handleClearClick = async () => {
    const res = await onClearScannedAssets();
    if (res.ok) {
      setClearedCount(res.clearedCount);
    }
  };

  return (
    <div
      className={cn(
        "flex flex-col gap-1.5 rounded-lg border px-3 py-2",
        className,
      )}
      style={{
        backgroundColor: "var(--bg-surface)",
        borderColor: "var(--border-subtle)",
      }}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span
            className="inline-flex items-center gap-1.5 text-[11.5px] font-medium"
            style={{ color: "var(--text-secondary)" }}
          >
            <FolderSearch
              className="h-3.5 w-3.5"
              style={{ color: hasWorkspace ? pal.milestone.fg : "var(--text-muted)" }}
            />
            {tr("扫描范围", "Scan scope")}
          </span>
          <span
            className="h-3 w-px shrink-0"
            style={{ backgroundColor: "var(--border-subtle)" }}
            aria-hidden="true"
          />
          {effectiveScopeDisplay ? (
            <span
              className="inline-flex max-w-[260px] items-center gap-1.5 rounded-md border px-2 py-0.5 font-mono text-[11px] font-medium"
              style={{
                backgroundColor: pal.milestone.bg,
                borderColor: pal.milestone.border,
                color: pal.milestone.fg,
              }}
              title={effectiveScopeDisplay}
            >
              <span
                className="h-1.5 w-1.5 shrink-0 rounded-full"
                style={{
                  backgroundColor: lastScanSummary?.rootOnly
                    ? pal.amber.dot
                    : pal.sage.dot,
                }}
                aria-hidden="true"
              />
              <span className="truncate">{effectiveScopeDisplay}</span>
            </span>
          ) : (
            <span className="text-[11.5px]" style={{ color: "var(--text-muted)" }}>
              {hasWorkspace
                ? tr("自动识别当前任务目录", "Auto-detect task directory")
                : tr("未绑定工作区目录", "No workspace bound")}
            </span>
          )}

          {showSubDirSelect && (
            <select
              className="orion-select h-7 max-w-[200px] px-2 text-[11.5px]"
              value={selectedSubDir}
              disabled={busyScan}
              aria-label={tr("选择扫描子目录", "Select scan subdirectory")}
              onChange={(e) => void handleSubDirChange(e.target.value)}
            >
              <option value="">{tr("自动范围 (防串台)", "Auto scope (anti-crosstalk)")}</option>
              {availableSubDirs.map((dir) => (
                <option key={dir} value={dir}>
                  {dir}/
                </option>
              ))}
            </select>
          )}
        </div>

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            className="orion-btn-secondary h-7 px-2.5 text-[11.5px]"
            disabled={busyScan || !hasWorkspace}
            title={
              hasWorkspace
                ? tr("扫描当前任务范围内的生信数据、脚本和图表文件", "Scan bioinformatics files in scope")
                : tr("当前会话尚未绑定本地工作区路径", "No workspace directory bound")
            }
            onClick={() => void handleScanClick()}
          >
            {busyScan ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <ScanSearch className="h-3.5 w-3.5" style={{ color: "var(--text-secondary)" }} />
            )}
            <span>{busyScan ? tr("扫描中...", "Scanning...") : tr("扫描工作区", "Scan workspace")}</span>
          </button>

          {hasScannedAssets && (
            <button
              type="button"
              className="orion-btn-ghost h-7 px-2 text-[11.5px]"
              disabled={busyClearScanned}
              onClick={() => void handleClearClick()}
              title={tr("仅清理自动扫描条目，完整保留 AI 登记资产", "Clear scanned items only; keep agent assets")}
            >
              {busyClearScanned ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Trash2 className="h-3.5 w-3.5" />
              )}
              <span>{tr("清空扫描项", "Clear scanned")}</span>
            </button>
          )}
        </div>
      </div>

      {clearedCount !== null && (
        <p className="text-[11px]" style={{ color: "var(--text-secondary)" }}>
          {tr(
            "已清空 {count} 个扫描项（AI 登记资产已完整保留）。",
            "Cleared {count} scanned items (agent-registered assets preserved).",
            { count: clearedCount },
          )}
        </p>
      )}

      {lastScanSummary?.rootOnly && (
        <p className="text-[11px] leading-snug" style={{ color: "var(--text-muted)" }}>
          {lastScanSummary.note ||
            tr(
              "为避免跨课题串台，当前仅扫描工作区根目录；如需查看子目录文件，请在上方下拉框选择对应子文件夹。",
              "To avoid cross-task pollution, only workspace root files were scanned. Pick a subdirectory above to scan deeper.",
            )}
        </p>
      )}
    </div>
  );
}
