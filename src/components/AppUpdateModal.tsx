import {
  AlertTriangle,
  Check,
  Download,
  ExternalLink,
  FolderOpen,
  Loader2,
  Minus,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  X,
} from "lucide-react";
import type { GithubUpdateInfo, UpdateProgressEvent } from "../types/orion";
import { useI18n } from "./I18nContext";
import { OrionLogo } from "./OrionLogo";
import { SpringModal, useReducedMotion } from "./Motion";
import { cn } from "./SharedUi";

export interface AppUpdateModalProps {
  open: boolean;
  progress: UpdateProgressEvent | null;
  updateInfo: GithubUpdateInfo | null;
  appVersion: string;
  onMinimize: () => void;
  onCancel: () => void;
  onRetry: () => void;
  onFallbackBrowserDownload: () => void;
  onRevealLocalFile: (path: string) => void;
  onClose: () => void;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(1)} MB`;
  return `${(mb / 1024).toFixed(2)} GB`;
}

function formatSpeed(bytesPerSec: number): string {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return "";
  if (bytesPerSec < 1024) return `${Math.round(bytesPerSec)} B/s`;
  const kb = bytesPerSec / 1024;
  if (kb < 1024) return `${kb.toFixed(0)} KB/s`;
  return `${(kb / 1024).toFixed(1)} MB/s`;
}

export function AppUpdateModal({
  open,
  progress,
  updateInfo,
  appVersion,
  onMinimize,
  onCancel,
  onRetry,
  onFallbackBrowserDownload,
  onRevealLocalFile,
  onClose,
}: AppUpdateModalProps) {
  const { tr } = useI18n();
  const reducedMotion = useReducedMotion();

  const phase = progress?.phase ?? "downloading";
  const currentVer = progress?.currentVersion || updateInfo?.currentVersion || appVersion;
  const targetVer = progress?.targetVersion || updateInfo?.latestVersion || "";
  const assetName = progress?.assetName || updateInfo?.assetName || "";
  const downloadedBytes = progress?.downloadedBytes ?? 0;
  const totalBytes = progress?.totalBytes || updateInfo?.assetSize || 0;
  const speedBytesPerSec = progress?.speedBytesPerSec ?? 0;
  const localPath = progress?.localPath ?? null;

  const isLocked = phase === "verifying" || phase === "installing" || phase === "restarting";
  const isDownloading = phase === "downloading";
  const isError = phase === "error";
  const isManual = phase === "manual_required";
  const isActive = isDownloading || isLocked;

  const isWindows =
    typeof navigator !== "undefined" && /win/i.test(navigator.platform || navigator.userAgent);

  const clampedPercent = Math.max(0, Math.min(100, progress?.percent ?? 0));
  const roundedPercent = Math.round(clampedPercent);
  const indeterminate = isDownloading && downloadedBytes <= 0;
  const hasPartialResume = isError && !localPath && downloadedBytes > 0;
  const downloadHint =
    isDownloading &&
    progress?.message &&
    progress.message !== "正在下载更新安装包…" &&
    downloadedBytes > 0
      ? progress.message
      : null;

  const titleText =
    phase === "downloading"
      ? tr("正在下载更新…", "Downloading Update…")
      : phase === "verifying"
        ? tr("正在校验安装包…", "Verifying Installer…")
        : phase === "installing"
          ? tr("正在安装更新并重启…", "Installing Update & Restarting…")
          : phase === "restarting"
            ? tr("正在重启 Orion Studio…", "Restarting Orion Studio…")
            : phase === "manual_required"
              ? tr("安装包已就绪", "Installer Ready")
              : tr("更新未能完成", "Update Could Not Complete");

  const statusText = (() => {
    if (phase === "downloading") {
      if (totalBytes > 0) {
        const sizeText = `${formatBytes(downloadedBytes)} / ${formatBytes(totalBytes)}`;
        const spd = formatSpeed(speedBytesPerSec);
        return spd ? `${sizeText} · ${spd}` : sizeText;
      }
      if (downloadedBytes > 0) {
        const spd = formatSpeed(speedBytesPerSec);
        return spd ? `${formatBytes(downloadedBytes)} · ${spd}` : formatBytes(downloadedBytes);
      }
      return progress?.message || tr("正在连接 GitHub Release 下载源…", "Connecting to GitHub Release…");
    }
    if (phase === "verifying") {
      return tr("正在检查文件大小与数字签名/校验和…", "Checking file size and integrity…");
    }
    if (phase === "installing") {
      return isWindows
        ? tr(
            "如系统弹出用户账户控制 (UAC) 授权提示，请点击「是」以完成安装",
            "If Windows prompts for UAC permission, click Yes to finish updating",
          )
        : tr("正在应用更新并准备重启应用…", "Applying update and preparing relaunch…");
    }
    if (phase === "restarting") {
      return tr("新版本已就绪，即将自动重新打开 Orion Studio", "Update installed — relaunching Orion Studio");
    }
    if (phase === "manual_required") {
      return tr("已完成校验，请按下方提示完成安装", "Verified and ready for final installation");
    }
    if (hasPartialResume) {
      return totalBytes > 0
        ? tr(
            "已下载 {done} / {total} · 点击重试可断点续传",
            "Downloaded {done} / {total} · retry to resume",
            {
              done: formatBytes(downloadedBytes),
              total: formatBytes(totalBytes),
            },
          )
        : tr("已下载 {done} · 点击重试可断点续传", "Downloaded {done} · retry to resume", {
            done: formatBytes(downloadedBytes),
          });
    }
    if (localPath) {
      return tr("安装包已下载完成，但未能自动启动安装程序", "Installer downloaded, but automatic launch failed");
    }
    return tr("下载或安装过程中出现问题", "An error occurred during update");
  })();

  const stepState = (stepIdx: 0 | 1 | 2): "done" | "active" | "error" | "pending" => {
    if (isError) {
      if (stepIdx === 0) return downloadedBytes > 0 && localPath ? "done" : "error";
      if (stepIdx === 1) return localPath ? "error" : "pending";
      return "pending";
    }
    if (phase === "downloading") {
      return stepIdx === 0 ? "active" : "pending";
    }
    if (phase === "verifying" || phase === "installing") {
      if (stepIdx === 0) return "done";
      if (stepIdx === 1) return "active";
      return "pending";
    }
    if (phase === "restarting" || phase === "manual_required") {
      if (stepIdx < 2) return "done";
      return "active";
    }
    return "pending";
  };

  const steps: Array<{ idx: 0 | 1 | 2; label: string }> = [
    { idx: 0, label: tr("下载", "Download") },
    { idx: 1, label: tr("校验与安装", "Verify & Install") },
    { idx: 2, label: tr("重启", "Restart") },
  ];

  const barColor = isError
    ? "var(--danger)"
    : phase === "restarting" || phase === "manual_required"
      ? "var(--emerald)"
      : "var(--accent)";

  return (
    <SpringModal
      open={open}
      onClose={isLocked || isDownloading ? undefined : onClose}
      closeOnBackdrop={!isLocked && !isDownloading}
      closeOnEscape={!isLocked && !isDownloading}
      panelClassName="orion-glass-surface w-full max-w-[432px] overflow-hidden rounded-2xl p-5"
    >
      {/* Header */}
      <div className="flex items-start gap-3">
        <div className="relative shrink-0 pt-0.5">
          {isActive && !reducedMotion && (
            <span
              className="orion-pulse-ring pointer-events-none absolute -inset-1 rounded-xl"
              style={{
                border: `1.5px solid ${phase === "restarting" ? "var(--emerald)" : "var(--accent)"}`,
              }}
            />
          )}
          <OrionLogo size={38} variant="tile" className="relative z-10 shrink-0" />
        </div>

        <div className="min-w-0 flex-1">
          <div className="flex items-center justify-between gap-2">
            <h2
              className="truncate text-[14.5px] font-semibold tracking-tight"
              style={{ color: "var(--text-primary)" }}
            >
              {titleText}
            </h2>

            {isDownloading && (
              <button
                type="button"
                onClick={onMinimize}
                title={tr("后台下载", "Minimize to title bar")}
                aria-label={tr("后台下载", "Minimize to title bar")}
                className="orion-btn-ghost -mr-1.5 -mt-1 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg"
              >
                <Minus className="h-3.5 w-3.5" />
              </button>
            )}

            {(isError || isManual) && (
              <button
                type="button"
                onClick={onClose}
                title={tr("关闭", "Close")}
                aria-label={tr("关闭", "Close")}
                className="orion-btn-ghost -mr-1.5 -mt-1 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>

          <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[11px]">
            <span
              className="rounded-md px-1.5 py-0.5 font-mono"
              style={{
                backgroundColor: "var(--glass-inset-bg)",
                color: "var(--text-secondary)",
                border: "1px solid var(--glass-inset-border)",
              }}
            >
              v{currentVer} → v{targetVer}
            </span>
            {assetName && (
              <span
                className="max-w-[200px] truncate rounded-md px-1.5 py-0.5 font-mono text-[10.5px]"
                style={{
                  backgroundColor: "var(--glass-inset-bg)",
                  color: "var(--text-muted)",
                  border: "1px solid var(--glass-inset-border)",
                }}
                title={assetName}
              >
                {assetName}
              </span>
            )}
          </div>
        </div>
      </div>

      {/* 3-Step Compact Rail */}
      <div
        className="mt-4 grid grid-cols-3 gap-1.5 rounded-xl border p-1.5"
        style={{
          backgroundColor: "var(--glass-inset-bg)",
          borderColor: "var(--glass-inset-border)",
        }}
      >
        {steps.map((step) => {
          const st = stepState(step.idx);
          const color =
            st === "done"
              ? "var(--emerald)"
              : st === "active"
                ? "var(--accent)"
                : st === "error"
                  ? "var(--danger)"
                  : "var(--text-muted)";
          return (
            <div
              key={step.idx}
              className={cn(
                "flex items-center justify-center gap-1.5 rounded-lg px-2 py-1 text-[11px] font-medium transition-colors",
                st === "active" && "bg-[var(--bg-elevated)]",
              )}
              style={{ color }}
            >
              {st === "done" ? (
                <Check className="h-3 w-3 shrink-0" />
              ) : st === "active" ? (
                <Loader2 className="h-3 w-3 shrink-0 animate-spin" />
              ) : st === "error" ? (
                <AlertTriangle className="h-3 w-3 shrink-0" />
              ) : (
                <span
                  className="h-1.5 w-1.5 shrink-0 rounded-full opacity-55"
                  style={{ backgroundColor: "currentColor" }}
                />
              )}
              <span className="truncate">{step.label}</span>
            </div>
          );
        })}
      </div>

      {/* Progress Bar & Telemetry */}
      <div className="mt-4">
        <div
          className="h-2 w-full overflow-hidden rounded-full border"
          style={{
            backgroundColor: "var(--glass-inset-bg)",
            borderColor: "var(--glass-inset-border)",
          }}
        >
          {indeterminate ? (
            <div
              className="orion-progress-indeterminate h-full rounded-full"
              style={{ backgroundColor: barColor }}
            />
          ) : (
            <div
              className={cn(
                "h-full rounded-full transition-[width] duration-150 ease-out",
                isActive && !reducedMotion && "orion-progress-shimmer",
              )}
              style={{
                width: `${Math.max(isError ? 100 : 3, clampedPercent)}%`,
                backgroundColor: barColor,
              }}
            />
          )}
        </div>

        <div className="mt-2 flex items-center justify-between gap-2 text-[11.5px]">
          <span
            className="min-w-0 flex-1 truncate"
            style={{ color: isError ? "var(--danger)" : "var(--text-secondary)" }}
            title={statusText}
          >
            {statusText}
          </span>
          <span
            className="tabular-nums shrink-0 font-mono text-[11.5px] font-semibold"
            style={{ color: isError ? "var(--danger)" : "var(--text-primary)" }}
          >
            {isError ? (
              tr("失败", "Failed")
            ) : indeterminate ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" style={{ color: "var(--accent)" }} />
            ) : (
              `${roundedPercent}%`
            )}
          </span>
        </div>

        {downloadHint && (
          <div
            className="mt-1.5 truncate text-[11px]"
            style={{ color: "var(--text-muted)" }}
            title={downloadHint}
          >
            {downloadHint}
          </div>
        )}
      </div>

      {/* Contextual Error / Manual Guidance Box */}
      {isError && (
        <div
          className="mt-3.5 flex items-start gap-2 rounded-xl border px-3 py-2.5 text-[11.5px] leading-relaxed select-text"
          style={{
            backgroundColor: "var(--danger-soft)",
            borderColor: "var(--danger-border)",
            color: "var(--text-primary)",
          }}
        >
          <AlertTriangle
            className="mt-0.5 h-3.5 w-3.5 shrink-0"
            style={{ color: "var(--danger)" }}
          />
          <span className="min-w-0 flex-1 break-words">
            {progress?.message ||
              tr(
                "更新下载失败，请检查网络连接或系统代理后重试，也可改用浏览器下载。",
                "Update download failed. Verify your network or proxy settings and retry, or download via browser.",
              )}
          </span>
        </div>
      )}

      {isManual && (
        <div
          className="mt-3.5 flex items-start gap-2 rounded-xl border px-3 py-2.5 text-[11.5px] leading-relaxed select-text"
          style={{
            backgroundColor: "var(--accent-soft)",
            borderColor: "var(--accent-border)",
            color: "var(--text-primary)",
          }}
        >
          <ShieldCheck
            className="mt-0.5 h-3.5 w-3.5 shrink-0"
            style={{ color: "var(--accent)" }}
          />
          <span className="min-w-0 flex-1 break-words">
            {progress?.message ||
              tr(
                "安装包已下载并通过校验，请打开磁盘镜像或文件夹完成安装。",
                "Installer downloaded and verified. Open the image or folder to finish updating.",
              )}
          </span>
        </div>
      )}

      {/* Footer Actions */}
      <div className="mt-4 flex flex-wrap items-center justify-end gap-2">
        {isDownloading && (
          <>
            <button
              type="button"
              onClick={() => {
                onCancel();
                onFallbackBrowserDownload();
              }}
              className="orion-btn-ghost mr-auto px-2 py-1.5 text-[11.5px]"
              title={tr("取消应用内下载并改用浏览器下载", "Cancel in-app download and open in browser")}
            >
              <ExternalLink className="h-3.5 w-3.5" />
              {tr("浏览器下载", "Browser")}
            </button>
            <button
              type="button"
              onClick={onCancel}
              className="orion-btn-ghost px-3 py-1.5 text-[12px]"
            >
              {tr("取消", "Cancel")}
            </button>
            <button
              type="button"
              onClick={onMinimize}
              className="orion-btn-secondary px-3 py-1.5 text-[12px]"
            >
              <Download className="h-3.5 w-3.5" />
              {tr("后台下载", "Background")}
            </button>
          </>
        )}

        {isLocked && (
          <div
            className="flex w-full items-center justify-center gap-2 py-1 text-[11.5px]"
            style={{ color: "var(--text-muted)" }}
          >
            <RotateCcw className="h-3.5 w-3.5 animate-spin" />
            <span>
              {tr(
                "请稍候，更新完成后将自动重启 Orion Studio",
                "Please wait — Orion Studio will restart automatically",
              )}
            </span>
          </div>
        )}

        {isError && (
          <>
            <button
              type="button"
              onClick={onClose}
              className="orion-btn-ghost px-2.5 py-1.5 text-[12px]"
            >
              {tr("关闭", "Close")}
            </button>
            {localPath ? (
              <button
                type="button"
                onClick={() => onRevealLocalFile(localPath)}
                className="orion-btn-secondary px-3 py-1.5 text-[12px]"
              >
                <FolderOpen className="h-3.5 w-3.5" />
                {tr("显示安装包", "Show Installer")}
              </button>
            ) : (
              <button
                type="button"
                onClick={onFallbackBrowserDownload}
                className="orion-btn-secondary px-3 py-1.5 text-[12px]"
              >
                <ExternalLink className="h-3.5 w-3.5" />
                {tr("浏览器下载", "Browser Download")}
              </button>
            )}
            <button
              type="button"
              onClick={onRetry}
              className="orion-btn-primary px-3.5 py-1.5 text-[12px]"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              {hasPartialResume
                ? tr("继续下载", "Resume Download")
                : tr("重试更新", "Retry Update")}
            </button>
          </>
        )}

        {isManual && (
          <>
            {localPath && (
              <button
                type="button"
                onClick={() => onRevealLocalFile(localPath)}
                className="orion-btn-secondary px-3 py-1.5 text-[12px]"
              >
                <FolderOpen className="h-3.5 w-3.5" />
                {tr("在文件管理器中显示", "Show in Folder")}
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              className="orion-btn-primary px-3.5 py-1.5 text-[12px]"
            >
              {tr("完成", "Done")}
            </button>
          </>
        )}
      </div>
    </SpringModal>
  );
}

export default AppUpdateModal;
