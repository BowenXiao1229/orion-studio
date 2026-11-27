import React, { useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import {
  BookOpen,
  CalendarRange,
  FlaskConical,
  Home,
  Lightbulb,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  Radar,
  Settings,
  Sun,
} from "lucide-react";
import type { AiProviderStatus, NavTab } from "../types/orion";
import { useTheme } from "./ThemeContext";
import { OrionLogo } from "./OrionLogo";
import { AnimatedNumber, ORION_SPRING_PILL, ORION_SPRING_SNAPPY } from "./Motion";
import { cn } from "./SharedUi";

interface LayoutProps {
  activeTab: NavTab;
  onSelectTab: (tab: NavTab) => void;
  onOpenQuickIdea: () => void;
  pendingWritesCount?: number;
  userName?: string;
  aiStatus?: AiProviderStatus | null;
  activeModel?: string;
  children: React.ReactNode;
}

interface NavItemConfig {
  id: NavTab;
  label: string;
  shortLabel: string;
  icon: React.ComponentType<{ className?: string }>;
}

const PRIMARY_NAV: NavItemConfig[] = [
  { id: "dashboard", label: "总看板", shortLabel: "总看板", icon: Home },
  { id: "scholars", label: "学者追踪", shortLabel: "学者追踪", icon: Radar },
  { id: "ideas", label: "Idea 灵感", shortLabel: "Idea", icon: Lightbulb },
  { id: "timeline", label: "时间轴", shortLabel: "时间轴", icon: CalendarRange },
  { id: "zotero", label: "Zotero 伴读", shortLabel: "Zotero", icon: BookOpen },
  { id: "lab", label: "实验中心", shortLabel: "实验中心", icon: FlaskConical },
];

export function Layout({
  activeTab,
  onSelectTab,
  onOpenQuickIdea,
  pendingWritesCount = 0,
  userName,
  aiStatus,
  activeModel,
  children,
}: LayoutProps) {
  const { resolvedTheme, toggleTheme } = useTheme();
  const [expanded, setExpanded] = useState(false);

  const isFullHeightTab =
    activeTab === "zotero" || activeTab === "lab" || activeTab === "scholars";
  const subtitleText = userName?.trim() ? `${userName.trim()} 的工作台` : "科研个人工作台";
  const resolvedModel = activeModel?.trim() || aiStatus?.activeModel || "";
  const aiReady = Boolean(aiStatus?.ready);
  const aiProviderLabel =
    aiStatus?.activeProvider === "custom_api" ? "自定义 API" : "GPT / Codex";

  return (
    <div
      className="flex h-full w-full overflow-hidden"
      style={{ backgroundColor: "var(--bg-canvas)", color: "var(--text-primary)" }}
    >
      {/* Left Navigation Rail (PhD Studio 56px slim rail, expandable to 196px) */}
      <aside
        className={cn(
          "no-print relative z-20 flex h-full shrink-0 flex-col justify-between transition-[width] duration-150 select-none",
          expanded ? "w-[196px]" : "w-[56px]",
        )}
        style={{
          backgroundColor: "var(--rail-bg)",
          borderRight: "1px solid var(--border-subtle)",
        }}
      >
        {/* Top Brand + Primary Nav */}
        <div className="flex flex-col">
          {/* Monochrome Orion Brand Header */}
          <div
            className={cn(
              "flex h-14 items-center",
              expanded ? "justify-between px-3" : "justify-center px-2",
            )}
            style={{ borderBottom: "1px solid var(--border-subtle)" }}
          >
            <button
              type="button"
              data-orion-nav="true"
              onClick={() => onSelectTab("dashboard")}
              title={userName?.trim() ? `Orion Studio · ${userName.trim()}` : "Orion Studio · 科研工作台"}
              className="group flex min-w-0 items-center gap-2.5 rounded-lg p-1 text-left transition-opacity hover:opacity-95"
            >
              <motion.span
                whileHover={{ scale: 1.07, rotate: 6 }}
                whileTap={{ scale: 0.94 }}
                transition={ORION_SPRING_SNAPPY}
                className="inline-flex shrink-0"
              >
                <OrionLogo size={30} variant="tile" className="shrink-0" />
              </motion.span>
              {expanded && (
                <div className="min-w-0">
                  <div
                    className="truncate text-[13.5px] font-semibold tracking-tight"
                    style={{ color: "var(--text-primary)" }}
                  >
                    Orion Studio
                  </div>
                  <div className="truncate text-[10.5px]" style={{ color: "var(--text-muted)" }}>
                    {subtitleText}
                  </div>
                </div>
              )}
            </button>
          </div>

          {/* Primary Navigation Items */}
          <nav className="flex flex-col gap-1 px-2 py-3" aria-label="主导航">
            {PRIMARY_NAV.map((item) => {
              const Icon = item.icon;
              const active = activeTab === item.id;
              const showPendingDot = item.id === "zotero" && pendingWritesCount > 0;
              return (
                <button
                  key={item.id}
                  type="button"
                  data-orion-nav="true"
                  onClick={() => onSelectTab(item.id)}
                  title={expanded ? undefined : item.label}
                  className={cn(
                    "group relative flex h-10 items-center rounded-lg transition-colors",
                    expanded ? "gap-2.5 px-2.5" : "justify-center px-0",
                  )}
                  style={{
                    color: active ? "var(--accent)" : "var(--text-secondary)",
                  }}
                >
                  {active && (
                    <motion.span
                      layoutId="orion-sidebar-active"
                      transition={ORION_SPRING_PILL}
                      className="pointer-events-none absolute inset-0 rounded-lg"
                      style={{ backgroundColor: "var(--accent-soft)" }}
                    />
                  )}
                  {active && (
                    <motion.span
                      layoutId="orion-sidebar-bar"
                      transition={ORION_SPRING_PILL}
                      className="pointer-events-none absolute top-2 bottom-2 -left-2 w-[3px] rounded-r-full"
                      style={{ backgroundColor: "var(--accent)" }}
                    />
                  )}
                  <span className="relative z-10 flex shrink-0 items-center justify-center">
                    <Icon className="h-[18px] w-[18px]" />
                    {showPendingDot && (
                      <span
                        className="absolute -top-1 -right-1 h-2 w-2 rounded-full"
                        style={{ backgroundColor: "var(--amber)" }}
                        title={`${pendingWritesCount} 条待同步回写`}
                      />
                    )}
                  </span>
                  {expanded ? (
                    <span className="relative z-10 flex min-w-0 flex-1 items-center justify-between text-[13px] font-medium">
                      <span className="truncate">{item.label}</span>
                      {showPendingDot && (
                        <span
                          className="tabular-nums rounded-full px-1.5 py-0.5 text-[10px] font-semibold"
                          style={{
                            backgroundColor: "var(--amber-soft)",
                            color: "var(--amber)",
                          }}
                        >
                          <AnimatedNumber value={pendingWritesCount} />
                        </span>
                      )}
                    </span>
                  ) : (
                    <span
                      className="pointer-events-none absolute left-[calc(100%+10px)] z-40 hidden rounded-md px-2.5 py-1 text-[12px] font-medium whitespace-nowrap shadow-lg group-hover:block"
                      style={{
                        backgroundColor: "var(--bg-elevated)",
                        color: "var(--text-primary)",
                        border: "1px solid var(--border-strong)",
                      }}
                    >
                      {item.label}
                      {showPendingDot ? ` (${pendingWritesCount} 待回写)` : ""}
                    </span>
                  )}
                </button>
              );
            })}
          </nav>
        </div>

        {/* Bottom Pinned Controls: Quick Idea (Ctrl+I), Theme Toggle, Settings, Expand */}
        <div
          className="flex flex-col gap-1 px-2 py-3"
          style={{ borderTop: "1px solid var(--border-subtle)" }}
        >
          {/* Compact AI Engine Pill (expanded mode) */}
          {expanded && aiStatus && (
            <button
              type="button"
              onClick={() => onSelectTab("settings")}
              title={aiStatus.summary || "点击查看 AI 引擎配置"}
              className="mb-1 flex items-center gap-2 rounded-lg border px-2.5 py-1.5 text-left transition-colors hover:border-[var(--border-strong)]"
              style={{
                backgroundColor: "var(--bg-elevated)",
                borderColor: "var(--border-subtle)",
              }}
            >
              <span
                className="h-2 w-2 shrink-0 rounded-full"
                style={{ backgroundColor: aiReady ? "var(--emerald)" : "var(--amber)" }}
              />
              <div className="min-w-0 flex-1">
                <div
                  className="truncate text-[10.5px] font-medium"
                  style={{ color: "var(--text-secondary)" }}
                >
                  {aiProviderLabel}
                </div>
                <div
                  className="truncate font-mono text-[10px]"
                  style={{ color: "var(--text-muted)" }}
                >
                  {resolvedModel || (aiReady ? "已就绪" : "待配置")}
                </div>
              </div>
            </button>
          )}

          {/* Quick Idea Button */}
          <button
            type="button"
            data-orion-nav="true"
            onClick={onOpenQuickIdea}
            title={expanded ? undefined : "快速记下 Idea (Ctrl+I)"}
            className={cn(
              "group relative flex h-9 items-center rounded-lg transition-colors",
              expanded ? "gap-2.5 px-2.5" : "justify-center",
            )}
            style={{
              color: "var(--text-secondary)",
            }}
            onMouseEnter={(e) => {
              e.currentTarget.style.backgroundColor = "var(--bg-hover)";
              e.currentTarget.style.color = "var(--accent)";
            }}
            onMouseLeave={(e) => {
              e.currentTarget.style.backgroundColor = "transparent";
              e.currentTarget.style.color = "var(--text-secondary)";
            }}
          >
            <Plus className="h-[18px] w-[18px] shrink-0" />
            {expanded ? (
              <span className="flex flex-1 items-center justify-between text-[12.5px] font-medium">
                <span>快速记 Idea</span>
                <kbd
                  className="rounded border px-1 py-0.5 font-mono text-[10px]"
                  style={{
                    borderColor: "var(--border-subtle)",
                    color: "var(--text-muted)",
                  }}
                >
                  ^I
                </kbd>
              </span>
            ) : (
              <span
                className="pointer-events-none absolute left-[calc(100%+10px)] z-40 hidden rounded-md px-2.5 py-1 text-[12px] font-medium whitespace-nowrap shadow-lg group-hover:block"
                style={{
                  backgroundColor: "var(--bg-elevated)",
                  color: "var(--text-primary)",
                  border: "1px solid var(--border-strong)",
                }}
              >
                快速记下 Idea (Ctrl+I)
              </span>
            )}
          </button>

          {/* Theme Toggle */}
          <button
            type="button"
            data-orion-nav="true"
            onClick={toggleTheme}
            title={
              expanded
                ? undefined
                : resolvedTheme === "dark"
                  ? "切换至浅色模式 (ScholarFlow)"
                  : "切换至深色模式 (PhD Studio)"
            }
            className={cn(
              "group relative flex h-9 items-center rounded-lg transition-colors",
              expanded ? "gap-2.5 px-2.5" : "justify-center",
            )}
            style={{ color: "var(--text-secondary)" }}
            onMouseEnter={(e) => {
              e.currentTarget.style.backgroundColor = "var(--bg-hover)";
              e.currentTarget.style.color = "var(--text-primary)";
            }}
            onMouseLeave={(e) => {
              e.currentTarget.style.backgroundColor = "transparent";
              e.currentTarget.style.color = "var(--text-secondary)";
            }}
          >
            <span className="relative flex h-[17px] w-[17px] shrink-0 items-center justify-center">
              <AnimatePresence mode="wait" initial={false}>
                {resolvedTheme === "dark" ? (
                  <motion.span
                    key="sun"
                    initial={{ opacity: 0, rotate: -70, scale: 0.65 }}
                    animate={{ opacity: 1, rotate: 0, scale: 1 }}
                    exit={{ opacity: 0, rotate: 70, scale: 0.65 }}
                    transition={ORION_SPRING_SNAPPY}
                    className="inline-flex items-center justify-center"
                  >
                    <Sun className="h-[17px] w-[17px]" />
                  </motion.span>
                ) : (
                  <motion.span
                    key="moon"
                    initial={{ opacity: 0, rotate: 70, scale: 0.65 }}
                    animate={{ opacity: 1, rotate: 0, scale: 1 }}
                    exit={{ opacity: 0, rotate: -70, scale: 0.65 }}
                    transition={ORION_SPRING_SNAPPY}
                    className="inline-flex items-center justify-center"
                  >
                    <Moon className="h-[17px] w-[17px]" />
                  </motion.span>
                )}
              </AnimatePresence>
            </span>
            {expanded ? (
              <span className="truncate text-[12.5px] font-medium">
                {resolvedTheme === "dark" ? "切换浅色" : "切换深色"}
              </span>
            ) : (
              <span
                className="pointer-events-none absolute left-[calc(100%+10px)] z-40 hidden rounded-md px-2.5 py-1 text-[12px] font-medium whitespace-nowrap shadow-lg group-hover:block"
                style={{
                  backgroundColor: "var(--bg-elevated)",
                  color: "var(--text-primary)",
                  border: "1px solid var(--border-strong)",
                }}
              >
                {resolvedTheme === "dark" ? "切换浅色 (ScholarFlow)" : "切换深色 (PhD Studio)"}
              </span>
            )}
          </button>

          {/* Settings */}
          <button
            type="button"
            data-orion-nav="true"
            onClick={() => onSelectTab("settings")}
            title={expanded ? undefined : "设置"}
            className={cn(
              "group relative flex h-9 items-center rounded-lg transition-colors",
              expanded ? "gap-2.5 px-2.5" : "justify-center",
            )}
            style={{
              color: activeTab === "settings" ? "var(--accent)" : "var(--text-secondary)",
            }}
          >
            {activeTab === "settings" && (
              <motion.span
                layoutId="orion-sidebar-active"
                transition={ORION_SPRING_PILL}
                className="pointer-events-none absolute inset-0 rounded-lg"
                style={{ backgroundColor: "var(--accent-soft)" }}
              />
            )}
            {activeTab === "settings" && (
              <motion.span
                layoutId="orion-sidebar-bar"
                transition={ORION_SPRING_PILL}
                className="pointer-events-none absolute top-2 bottom-2 -left-2 w-[3px] rounded-r-full"
                style={{ backgroundColor: "var(--accent)" }}
              />
            )}
            <span className="relative z-10 flex shrink-0 items-center justify-center">
              <Settings className="h-[17px] w-[17px]" />
              {!expanded && aiStatus && (
                <span
                  className="absolute -top-0.5 -right-0.5 h-1.5 w-1.5 rounded-full"
                  style={{ backgroundColor: aiReady ? "var(--emerald)" : "var(--amber)" }}
                />
              )}
            </span>
            {expanded ? (
              <span className="relative z-10 truncate text-[12.5px] font-medium">设置</span>
            ) : (
              <span
                className="pointer-events-none absolute left-[calc(100%+10px)] z-40 hidden rounded-md px-2.5 py-1 text-[12px] font-medium whitespace-nowrap shadow-lg group-hover:block"
                style={{
                  backgroundColor: "var(--bg-elevated)",
                  color: "var(--text-primary)",
                  border: "1px solid var(--border-strong)",
                }}
              >
                设置{resolvedModel ? ` · ${resolvedModel}` : ""}
              </span>
            )}
          </button>

          {/* Expand / Collapse Rail */}
          <button
            type="button"
            data-orion-nav="true"
            onClick={() => setExpanded((v) => !v)}
            title={expanded ? "收起侧边栏" : "展开侧边栏"}
            className={cn(
              "flex h-8 items-center rounded-lg transition-colors",
              expanded ? "gap-2.5 px-2.5" : "justify-center",
            )}
            style={{ color: "var(--text-muted)" }}
            onMouseEnter={(e) => {
              e.currentTarget.style.backgroundColor = "var(--bg-hover)";
              e.currentTarget.style.color = "var(--text-primary)";
            }}
            onMouseLeave={(e) => {
              e.currentTarget.style.backgroundColor = "transparent";
              e.currentTarget.style.color = "var(--text-muted)";
            }}
          >
            {expanded ? (
              <>
                <PanelLeftClose className="h-[15px] w-[15px] shrink-0" />
                <span className="truncate text-[12px]">收起导航</span>
              </>
            ) : (
              <PanelLeftOpen className="h-[15px] w-[15px] shrink-0" />
            )}
          </button>
        </div>
      </aside>

      {/* Main Content Area */}
      <main
        className={cn(
          "min-w-0 flex-1",
          isFullHeightTab ? "h-full overflow-hidden" : "h-full overflow-y-auto",
        )}
      >
        {children}
      </main>
    </div>
  );
}
