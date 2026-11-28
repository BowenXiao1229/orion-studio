import { useEffect, useMemo, useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import { convertAssetUrl } from "../../lib/tauri";
import { useI18n } from "../I18nContext";
import { getInitials } from "./useOrionTheme";

export const SCHOLAR_AVATAR_GRADIENTS = [
  "from-blue-500/25 to-indigo-500/25 text-blue-400 border-blue-500/35",
  "from-emerald-500/25 to-teal-500/25 text-emerald-400 border-emerald-500/35",
  "from-amber-500/25 to-orange-500/25 text-amber-400 border-amber-500/35",
  "from-violet-500/25 to-purple-500/25 text-violet-400 border-violet-500/35",
  "from-cyan-500/25 to-sky-500/25 text-cyan-400 border-cyan-500/35",
  "from-rose-500/25 to-pink-500/25 text-rose-400 border-rose-500/35",
];

const SIZE_MAP = {
  xs: "h-4 w-4 text-[9px]",
  sm: "h-8 w-8 text-[11px]",
  md: "h-10 w-10 text-xs",
  lg: "h-14 w-14 text-sm",
} as const;

export interface ScholarAvatarProps {
  name: string;
  avatarUrl?: string | null;
  size?: keyof typeof SIZE_MAP;
  rankIndex?: number;
  loading?: boolean;
  cacheBust?: number | string;
  className?: string;
}

function hashName(name: string): number {
  let h = 0;
  for (let i = 0; i < name.length; i += 1) {
    h = (h * 31 + name.charCodeAt(i)) | 0;
  }
  return Math.abs(h);
}

function resolveAvatarSrc(raw?: string | null, cacheBust?: number | string): string | null {
  const trimmed = (raw || "").trim();
  if (!trimmed) return null;

  const isWebOrSpecial = /^(https?:|data:|blob:|asset:)/i.test(trimmed);
  let url = isWebOrSpecial ? trimmed : convertAssetUrl(trimmed);

  if (cacheBust !== undefined && cacheBust !== "" && !/^(data:|blob:)/i.test(url)) {
    const sep = url.includes("?") ? "&" : "?";
    url = `${url}${sep}v=${encodeURIComponent(String(cacheBust))}`;
  }
  return url;
}

export function ScholarAvatar({
  name,
  avatarUrl,
  size = "md",
  rankIndex,
  loading = false,
  cacheBust,
  className = "",
}: ScholarAvatarProps) {
  const { tr } = useI18n();
  const src = useMemo(() => resolveAvatarSrc(avatarUrl, cacheBust), [avatarUrl, cacheBust]);
  const [imgError, setImgError] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const imgRef = useRef<HTMLImageElement | null>(null);

  useEffect(() => {
    setImgError(false);
    setLoaded(false);

    if (!src) return;

    const imgEl = imgRef.current;
    if (imgEl && imgEl.complete) {
      if (imgEl.naturalWidth > 0) {
        setLoaded(true);
        return;
      }
      setImgError(true);
      return;
    }

    const timer = window.setTimeout(() => {
      setLoaded((isLoaded) => {
        if (!isLoaded) {
          setImgError(true);
        }
        return isLoaded;
      });
    }, 10_000);

    return () => window.clearTimeout(timer);
  }, [src]);

  const gradientIdx =
    typeof rankIndex === "number" && rankIndex >= 0
      ? rankIndex % SCHOLAR_AVATAR_GRADIENTS.length
      : hashName(name || "?") % SCHOLAR_AVATAR_GRADIENTS.length;
  const gradientClass = SCHOLAR_AVATAR_GRADIENTS[gradientIdx];
  const sizeClass = SIZE_MAP[size];
  const showImage = Boolean(src) && !imgError;
  const hideInitials = loading || (showImage && loaded);

  return (
    <span
      className={`relative inline-flex shrink-0 items-center justify-center overflow-hidden rounded-full border bg-gradient-to-br font-bold select-none ${gradientClass} ${sizeClass} ${className}`}
    >
      <span
        aria-hidden={hideInitials}
        className={`transition-opacity duration-150 ${hideInitials ? "opacity-0" : "opacity-100"}`}
      >
        {getInitials(name || "?")}
      </span>

      {showImage && (
        <img
          ref={imgRef}
          src={src!}
          alt={name}
          loading="lazy"
          decoding="async"
          referrerPolicy="no-referrer"
          onLoad={() => {
            setImgError(false);
            setLoaded(true);
          }}
          onError={() => {
            setImgError(true);
            setLoaded(false);
          }}
          className={`absolute inset-0 h-full w-full object-cover object-top transition-opacity duration-200 ${
            loaded && !loading ? "opacity-100" : "opacity-0"
          }`}
        />
      )}

      {loading && (
        <span
          role="status"
          aria-label={tr("正在匹配头像", "Matching avatar")}
          className="absolute inset-0 flex items-center justify-center bg-[var(--bg-elevated)]/85 text-[var(--accent)]"
        >
          <Loader2
            className={
              size === "xs"
                ? "h-2.5 w-2.5 animate-spin"
                : size === "lg"
                  ? "h-5 w-5 animate-spin"
                  : "h-4 w-4 animate-spin"
            }
          />
        </span>
      )}
    </span>
  );
}
