import { useCallback, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { AnimatePresence, motion } from "motion/react";
import {
  ChevronLeft,
  ChevronRight,
  FolderOpen,
  RotateCcw,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { convertAssetUrl, isTauriRuntime } from "../../lib/tauri";
import { labExportOpenPath, type LabNoteImage } from "../../lib/labApi";
import { useI18n } from "../I18nContext";

interface ImageLightboxProps {
  open: boolean;
  images: LabNoteImage[];
  initialIndex?: number;
  onClose: () => void;
}

const MIN_ZOOM = 0.5;
const MAX_ZOOM = 4;
const ZOOM_STEP = 0.35;

function basenameFromPath(filePath: string): string {
  const parts = filePath.split(/[\\/]/);
  return parts[parts.length - 1] || filePath;
}

export function ImageLightbox({
  open,
  images,
  initialIndex = 0,
  onClose,
}: ImageLightboxProps) {
  const { tr } = useI18n();
  const [index, setIndex] = useState(0);
  const [zoom, setZoom] = useState(1);

  useEffect(() => {
    if (!open) return;
    const clamped = Math.max(0, Math.min(initialIndex, Math.max(images.length - 1, 0)));
    setIndex(clamped);
    setZoom(1);
  }, [open, initialIndex, images.length]);

  const hasMultiple = images.length > 1;
  const current = images[index] ?? null;

  const goPrev = useCallback(() => {
    if (images.length <= 1) return;
    setIndex((i) => (i - 1 + images.length) % images.length);
    setZoom(1);
  }, [images.length]);

  const goNext = useCallback(() => {
    if (images.length <= 1) return;
    setIndex((i) => (i + 1) % images.length);
    setZoom(1);
  }, [images.length]);

  const zoomIn = useCallback(() => {
    setZoom((z) => Math.min(MAX_ZOOM, Math.round((z + ZOOM_STEP) * 100) / 100));
  }, []);

  const zoomOut = useCallback(() => {
    setZoom((z) => Math.max(MIN_ZOOM, Math.round((z - ZOOM_STEP) * 100) / 100));
  }, []);

  const resetZoom = useCallback(() => {
    setZoom(1);
  }, []);

  useEffect(() => {
    if (!open) return;
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        goPrev();
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        goNext();
      } else if (e.key === "+" || e.key === "=") {
        e.preventDefault();
        zoomIn();
      } else if (e.key === "-" || e.key === "_") {
        e.preventDefault();
        zoomOut();
      } else if (e.key === "0") {
        e.preventDefault();
        resetZoom();
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose, goPrev, goNext, zoomIn, zoomOut, resetZoom]);

  if (typeof document === "undefined") return null;

  return createPortal(
    <AnimatePresence>
      {open && current && (
        <motion.div
          key="orion-lab-lightbox"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.16 }}
          onClick={onClose}
          className="fixed inset-0 z-[100] flex flex-col bg-black/88 backdrop-blur-md select-none"
          role="dialog"
          aria-modal="true"
          aria-label={tr("图片预览", "Image Preview")}
        >
          {/* Top toolbar */}
          <div
            onClick={(e) => e.stopPropagation()}
            className="flex shrink-0 items-center justify-between gap-3 border-b border-white/10 bg-black/40 px-4 py-2.5 text-white"
          >
            <div className="flex min-w-0 items-center gap-2.5">
              <span className="rounded-md bg-white/10 px-2 py-0.5 font-mono text-xs tabular-nums text-white/90">
                {index + 1} / {images.length}
              </span>
              <span className="truncate text-xs text-white/80">
                {current.caption?.trim() || basenameFromPath(current.path)}
              </span>
            </div>

            <div className="flex shrink-0 items-center gap-1">
              <button
                type="button"
                onClick={zoomOut}
                disabled={zoom <= MIN_ZOOM}
                title={tr("缩小 (-)", "Zoom out (-)")}
                aria-label={tr("缩小", "Zoom out")}
                className="rounded-lg p-1.5 text-white/80 transition-colors hover:bg-white/15 hover:text-white disabled:opacity-35"
              >
                <ZoomOut className="h-4 w-4" />
              </button>
              <button
                type="button"
                onClick={resetZoom}
                title={tr("重置缩放 (0)", "Reset zoom (0)")}
                className="min-w-[52px] rounded-lg px-2 py-1 font-mono text-xs tabular-nums text-white/85 transition-colors hover:bg-white/15 hover:text-white"
              >
                {Math.round(zoom * 100)}%
              </button>
              <button
                type="button"
                onClick={zoomIn}
                disabled={zoom >= MAX_ZOOM}
                title={tr("放大 (+)", "Zoom in (+)")}
                aria-label={tr("放大", "Zoom in")}
                className="rounded-lg p-1.5 text-white/80 transition-colors hover:bg-white/15 hover:text-white disabled:opacity-35"
              >
                <ZoomIn className="h-4 w-4" />
              </button>
              {zoom !== 1 && (
                <button
                  type="button"
                  onClick={resetZoom}
                  title={tr("恢复原始比例", "Reset scale")}
                  aria-label={tr("恢复原始比例", "Reset scale")}
                  className="rounded-lg p-1.5 text-white/80 transition-colors hover:bg-white/15 hover:text-white"
                >
                  <RotateCcw className="h-3.5 w-3.5" />
                </button>
              )}
              {isTauriRuntime() && current.path && (
                <>
                  <div className="mx-1 h-4 w-px bg-white/15" />
                  <button
                    type="button"
                    onClick={() => void labExportOpenPath(current.path, true).catch(() => {})}
                    title={tr("在文件夹中显示原图", "Reveal image in folder")}
                    className="inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs text-white/85 transition-colors hover:bg-white/15 hover:text-white"
                  >
                    <FolderOpen className="h-3.5 w-3.5" />
                    <span className="hidden sm:inline">{tr("定位原图", "Reveal")}</span>
                  </button>
                </>
              )}
              <div className="mx-1 h-4 w-px bg-white/15" />
              <button
                type="button"
                onClick={onClose}
                title={tr("关闭 (Esc)", "Close (Esc)")}
                aria-label={tr("关闭", "Close")}
                className="rounded-lg p-1.5 text-white/80 transition-colors hover:bg-white/20 hover:text-white"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          </div>

          {/* Main viewport */}
          <div
            className="relative flex min-h-0 flex-1 items-center justify-center overflow-auto p-6"
            onWheel={(e) => {
              if (e.ctrlKey || e.metaKey || Math.abs(e.deltaY) > 0) {
                e.preventDefault();
                if (e.deltaY < 0) zoomIn();
                else zoomOut();
              }
            }}
          >
            {hasMultiple && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  goPrev();
                }}
                title={tr("上一张 (←)", "Previous (←)")}
                aria-label={tr("上一张", "Previous")}
                className="fixed top-1/2 left-4 z-10 -translate-y-1/2 rounded-full border border-white/15 bg-black/55 p-2.5 text-white/90 shadow-lg backdrop-blur-sm transition-all hover:scale-105 hover:bg-black/80"
              >
                <ChevronLeft className="h-5 w-5" />
              </button>
            )}

            <motion.img
              key={current.id || current.path}
              src={convertAssetUrl(current.path)}
              alt={current.caption?.trim() || basenameFromPath(current.path)}
              initial={{ opacity: 0, scale: 0.96 }}
              animate={{ opacity: 1, scale: 1 }}
              transition={{ duration: 0.16 }}
              onClick={(e) => e.stopPropagation()}
              onDoubleClick={(e) => {
                e.stopPropagation();
                setZoom((z) => (z === 1 ? 2 : 1));
              }}
              style={{
                transform: `scale(${zoom})`,
                transformOrigin: "center center",
              }}
              draggable={false}
              className="max-h-[78vh] max-w-[88vw] rounded-lg object-contain shadow-2xl transition-transform duration-150 ease-out cursor-zoom-in"
            />

            {hasMultiple && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  goNext();
                }}
                title={tr("下一张 (→)", "Next (→)")}
                aria-label={tr("下一张", "Next")}
                className="fixed top-1/2 right-4 z-10 -translate-y-1/2 rounded-full border border-white/15 bg-black/55 p-2.5 text-white/90 shadow-lg backdrop-blur-sm transition-all hover:scale-105 hover:bg-black/80"
              >
                <ChevronRight className="h-5 w-5" />
              </button>
            )}
          </div>

          {/* Bottom caption & thumbnail strip */}
          <div
            onClick={(e) => e.stopPropagation()}
            className="flex shrink-0 flex-col items-center gap-2 border-t border-white/10 bg-black/45 px-4 py-2.5 text-center"
          >
            {current.caption?.trim() && (
              <p className="max-w-2xl text-xs text-white/90">{current.caption.trim()}</p>
            )}
            {hasMultiple && (
              <div className="flex max-w-full items-center gap-1.5 overflow-x-auto py-0.5">
                {images.map((img, i) => {
                  const active = i === index;
                  return (
                    <button
                      key={img.id || `${img.path}-${i}`}
                      type="button"
                      onClick={() => {
                        setIndex(i);
                        setZoom(1);
                      }}
                      className={`h-11 w-14 shrink-0 overflow-hidden rounded-md border-2 transition-all ${
                        active
                          ? "border-sky-400 opacity-100 ring-2 ring-sky-400/40"
                          : "border-white/15 opacity-55 hover:opacity-90"
                      }`}
                    >
                      <img
                        src={convertAssetUrl(img.path)}
                        alt={img.caption?.trim() || `#${i + 1}`}
                        className="h-full w-full object-cover"
                      />
                    </button>
                  );
                })}
              </div>
            )}
            <div className="text-[10px] text-white/45">
              {tr(
                "滚轮 / + - 缩放 · 双击切换 200% · ← → 切换 · Esc 关闭",
                "Scroll / + - to zoom · Double-click 200% · ← → navigate · Esc to close",
              )}
            </div>
          </div>
        </motion.div>
      )}
    </AnimatePresence>,
    document.body,
  );
}
