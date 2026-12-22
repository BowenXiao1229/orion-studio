import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { CheckSquare, ClipboardPaste, Copy, Scissors } from "lucide-react";
import { AnimatePresence, EASE_OUT_EXPO, motion, useReducedMotion } from "./Motion";
import { useI18n } from "./I18nContext";
import { useToast } from "./ToastContext";
import { cn } from "./SharedUi";
import {
  buildContextMenuPlan,
  computeContextMenuPosition,
  formatContextShortcut,
  isPointNearRects,
  isTextEditableInputType,
  resolveContentEditableState,
  type ContextMenuActionId,
  type ContextMenuItemSpec,
  type EditableTargetInfo,
  type SelectionRect,
} from "./contextMenuLogic";

interface EditableSnapshot {
  host: HTMLInputElement | HTMLTextAreaElement | HTMLElement;
  info: EditableTargetInfo;
  selectionStart: number | null;
  selectionEnd: number | null;
  selectionDirection: "forward" | "backward" | "none" | null;
  range: Range | null;
}

interface MenuSession {
  id: number;
  anchorX: number;
  anchorY: number;
  items: ContextMenuItemSpec[];
  editable: EditableSnapshot | null;
  selectedText: string;
  selectableContainer: HTMLElement | null;
}

const SCOPED_SELECTABLE_SELECTOR =
  ".orion-markdown, pre, code, blockquote, [data-selectable-block]";

function detectMacPlatform(): boolean {
  if (typeof document !== "undefined" && document.documentElement.dataset.platform) {
    return document.documentElement.dataset.platform === "macos";
  }
  if (typeof navigator === "undefined") return false;
  const uaPlatform = (
    navigator as Navigator & { userAgentData?: { platform?: string } }
  ).userAgentData?.platform;
  return /mac/i.test(uaPlatform || navigator.platform || navigator.userAgent);
}

function resolveTargetElement(target: EventTarget | null): Element | null {
  if (target instanceof Element) return target;
  if (target instanceof Node) return target.parentElement;
  return null;
}

function readInputSelection(
  el: HTMLInputElement | HTMLTextAreaElement,
): {
  start: number | null;
  end: number | null;
  direction: "forward" | "backward" | "none" | null;
  selectedText: string;
} {
  try {
    const start = el.selectionStart;
    const end = el.selectionEnd;
    const direction = el.selectionDirection ?? null;
    if (typeof start === "number" && typeof end === "number" && end > start) {
      return {
        start,
        end,
        direction,
        selectedText: el.value.slice(start, end),
      };
    }
    return { start, end, direction, selectedText: "" };
  } catch {
    // Inputs like type="number" or type="email" may throw on selectionStart/End
    const fallbackText =
      document.activeElement === el ? (window.getSelection()?.toString() ?? "") : "";
    return { start: null, end: null, direction: null, selectedText: fallbackText };
  }
}

function findEditableSnapshot(targetEl: Element | null): EditableSnapshot | null {
  if (!targetEl) return null;

  const textarea = targetEl.closest("textarea");
  if (textarea instanceof HTMLTextAreaElement && !textarea.disabled) {
    const sel = readInputSelection(textarea);
    return {
      host: textarea,
      info: {
        kind: "textarea",
        readOnly: textarea.readOnly,
        isPassword: false,
        selectedText: sel.selectedText,
        hasContent: textarea.value.length > 0,
      },
      selectionStart: sel.start,
      selectionEnd: sel.end,
      selectionDirection: sel.direction,
      range: null,
    };
  }

  const input = targetEl.closest("input");
  if (
    input instanceof HTMLInputElement &&
    !input.disabled &&
    isTextEditableInputType(input.type)
  ) {
    const sel = readInputSelection(input);
    return {
      host: input,
      info: {
        kind: "input",
        readOnly: input.readOnly,
        isPassword: input.type.trim().toLowerCase() === "password",
        selectedText: sel.selectedText,
        hasContent: input.value.length > 0,
      },
      selectionStart: sel.start,
      selectionEnd: sel.end,
      selectionDirection: sel.direction,
      range: null,
    };
  }

  const chain: Array<{ el: HTMLElement; contentEditableAttr: string | null }> = [];
  let cursor: Element | null = targetEl;
  while (cursor && cursor instanceof HTMLElement) {
    chain.push({ el: cursor, contentEditableAttr: cursor.getAttribute("contenteditable") });
    cursor = cursor.parentElement;
  }

  if (!resolveContentEditableState(chain)) {
    return null;
  }

  // Locate the outermost contiguous editable host so "Select All" stays inside the editor
  let editableRoot: HTMLElement | null = null;
  for (const item of chain) {
    const attr = item.contentEditableAttr;
    if (attr !== null) {
      const normalized = attr.trim().toLowerCase();
      if (normalized === "" || normalized === "true" || normalized === "plaintext-only") {
        editableRoot = item.el;
      } else if (normalized === "false") {
        break;
      }
    }
  }
  if (!editableRoot) return null;

  const selection = window.getSelection();
  let selectedText = "";
  let range: Range | null = null;
  if (selection && selection.rangeCount > 0) {
    const currentRange = selection.getRangeAt(0);
    if (editableRoot.contains(currentRange.commonAncestorContainer)) {
      range = currentRange.cloneRange();
      selectedText = selection.toString();
    }
  }

  return {
    host: editableRoot,
    info: {
      kind: "contenteditable",
      readOnly: false,
      isPassword: false,
      selectedText,
      hasContent: (editableRoot.textContent ?? "").length > 0,
    },
    selectionStart: null,
    selectionEnd: null,
    selectionDirection: null,
    range,
  };
}

function collectSelectionRects(range: Range): SelectionRect[] {
  const clientRects = Array.from(range.getClientRects()).map((r) => ({
    left: r.left,
    top: r.top,
    right: r.right,
    bottom: r.bottom,
    width: r.width,
    height: r.height,
  }));
  if (clientRects.length > 0) return clientRects;
  const box = range.getBoundingClientRect();
  return [
    {
      left: box.left,
      top: box.top,
      right: box.right,
      bottom: box.bottom,
      width: box.width,
      height: box.height,
    },
  ];
}

function findScopedSelectableContainer(targetEl: Element | null): HTMLElement | null {
  if (!targetEl) return null;
  const candidate = targetEl.closest<HTMLElement>(SCOPED_SELECTABLE_SELECTOR);
  if (!candidate) return null;
  if ((candidate.textContent ?? "").trim().length === 0) return null;
  return candidate;
}

function setNativeInputValue(
  el: HTMLInputElement | HTMLTextAreaElement,
  nextValue: string,
): void {
  const proto =
    el instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
  const descriptor = Object.getOwnPropertyDescriptor(proto, "value");
  if (descriptor?.set) {
    descriptor.set.call(el, nextValue);
  } else {
    el.value = nextValue;
  }
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

function restoreEditableSelection(snapshot: EditableSnapshot): void {
  const { host } = snapshot;
  if (!host.isConnected) return;

  if (host instanceof HTMLInputElement || host instanceof HTMLTextAreaElement) {
    host.focus({ preventScroll: true });
    if (
      typeof snapshot.selectionStart === "number" &&
      typeof snapshot.selectionEnd === "number"
    ) {
      try {
        host.setSelectionRange(
          snapshot.selectionStart,
          snapshot.selectionEnd,
          snapshot.selectionDirection ?? undefined,
        );
      } catch {
        // Ignore non-selectable input types (e.g. number)
      }
    }
    return;
  }

  host.focus({ preventScroll: true });
  if (snapshot.range) {
    const selection = window.getSelection();
    if (selection) {
      try {
        selection.removeAllRanges();
        selection.addRange(snapshot.range.cloneRange());
      } catch {
        // Ignore stale range errors if DOM changed
      }
    }
  }
}

async function copyTextWithFallback(text: string): Promise<boolean> {
  if (!text) return false;

  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to execCommand fallback
    }
  }

  try {
    if (document.execCommand("copy")) {
      return true;
    }
  } catch {
    // Fall through to temporary textarea fallback
  }

  const activeEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const temp = document.createElement("textarea");
  temp.value = text;
  temp.setAttribute("readonly", "");
  temp.style.position = "fixed";
  temp.style.top = "-9999px";
  temp.style.left = "-9999px";
  temp.style.opacity = "0";
  document.body.appendChild(temp);
  temp.focus({ preventScroll: true });
  temp.select();

  let copied = false;
  try {
    copied = document.execCommand("copy");
  } catch {
    copied = false;
  } finally {
    temp.remove();
    if (activeEl && activeEl.isConnected) {
      activeEl.focus({ preventScroll: true });
    }
  }
  return copied;
}

export function GlobalContextMenu() {
  const { tr } = useI18n();
  const toast = useToast();
  const reducedMotion = useReducedMotion();
  const isMac = useMemo(() => detectMacPlatform(), []);

  const [session, setSession] = useState<MenuSession | null>(null);
  const [focusedIndex, setFocusedIndex] = useState<number>(-1);
  const [menuPos, setMenuPos] = useState<{
    left: number;
    top: number;
    transformOrigin: string;
  }>({ left: 0, top: 0, transformOrigin: "top left" });

  const menuRef = useRef<HTMLDivElement | null>(null);
  const seqRef = useRef(0);

  const closeMenu = useCallback(() => {
    setSession(null);
    setFocusedIndex(-1);
  }, []);

  // Bubble-phase listener on window so local React onContextMenu handlers calling
  // e.preventDefault() always execute first and are never overridden.
  useEffect(() => {
    const handleContextMenu = (e: MouseEvent) => {
      const targetEl = resolveTargetElement(e.target);
      const insideOwnMenu = Boolean(targetEl && menuRef.current?.contains(targetEl));

      if (insideOwnMenu) {
        e.preventDefault();
        return;
      }

      if (e.defaultPrevented) {
        setSession(null);
        return;
      }

      // Suppress WebView2 / browser native context menu everywhere unhandled
      e.preventDefault();

      const editable = findEditableSnapshot(targetEl);

      let pageSelectedText = "";
      let pointerNearSelection = false;
      let selectableContainer: HTMLElement | null = null;

      if (!editable) {
        const activeEl = document.activeElement;
        const activeIsExternalTextControl =
          (activeEl instanceof HTMLInputElement || activeEl instanceof HTMLTextAreaElement) &&
          (!targetEl || !activeEl.contains(targetEl));

        if (!activeIsExternalTextControl) {
          const selection = window.getSelection();
          if (selection && !selection.isCollapsed && selection.rangeCount > 0) {
            const rawText = selection.toString();
            if (rawText.trim().length > 0) {
              pageSelectedText = rawText;
              const range = selection.getRangeAt(0);
              const rects = collectSelectionRects(range);
              pointerNearSelection = isPointNearRects(e.clientX, e.clientY, rects, 20);
              if (pointerNearSelection) {
                selectableContainer = findScopedSelectableContainer(targetEl);
              }
            }
          }
        }
      }

      const plan = buildContextMenuPlan({
        defaultPrevented: false,
        insideOwnMenu: false,
        editable: editable?.info ?? null,
        pageSelectedText,
        pointerNearSelection,
        canSelectContainer: Boolean(selectableContainer),
      });

      if (!plan.shouldOpen) {
        setSession(null);
        return;
      }

      const estimatedHeight =
        plan.items.length * 32 +
        plan.items.filter((i) => i.dividerBefore).length * 9 +
        14;

      const initialPos = computeContextMenuPosition({
        anchorX: e.clientX,
        anchorY: e.clientY,
        menuWidth: 188,
        menuHeight: estimatedHeight,
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
      });

      setMenuPos(initialPos);
      setFocusedIndex(-1);
      setSession({
        id: ++seqRef.current,
        anchorX: e.clientX,
        anchorY: e.clientY,
        items: plan.items,
        editable,
        selectedText: editable ? editable.info.selectedText : pageSelectedText,
        selectableContainer,
      });
    };

    window.addEventListener("contextmenu", handleContextMenu, false);
    return () => {
      window.removeEventListener("contextmenu", handleContextMenu, false);
    };
  }, []);

  // Refine menu position after DOM measurement to guarantee zero viewport overflow
  useLayoutEffect(() => {
    if (!session || !menuRef.current) return;
    const rect = menuRef.current.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;

    const refined = computeContextMenuPosition({
      anchorX: session.anchorX,
      anchorY: session.anchorY,
      menuWidth: rect.width,
      menuHeight: rect.height,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
    });
    setMenuPos((prev) =>
      prev.left === refined.left &&
      prev.top === refined.top &&
      prev.transformOrigin === refined.transformOrigin
        ? prev
        : refined,
    );
  }, [session]);

  const executeAction = useCallback(
    async (action: ContextMenuActionId, current: MenuSession) => {
      closeMenu();

      if (action === "copy") {
        if (!current.selectedText) return;
        if (current.editable) {
          restoreEditableSelection(current.editable);
        }
        await copyTextWithFallback(current.selectedText);
        return;
      }

      if (action === "cut") {
        if (!current.editable || current.editable.info.readOnly || current.editable.info.isPassword) {
          return;
        }
        const { host, selectionStart, selectionEnd } = current.editable;
        if (!host.isConnected || !current.selectedText) return;

        await copyTextWithFallback(current.selectedText);
        restoreEditableSelection(current.editable);

        if (host instanceof HTMLInputElement || host instanceof HTMLTextAreaElement) {
          const beforeValue = host.value;
          try {
            document.execCommand("delete");
          } catch {
            // Fallback below
          }
          if (
            host.value === beforeValue &&
            typeof selectionStart === "number" &&
            typeof selectionEnd === "number" &&
            selectionEnd > selectionStart
          ) {
            const nextValue =
              beforeValue.slice(0, selectionStart) + beforeValue.slice(selectionEnd);
            setNativeInputValue(host, nextValue);
            try {
              host.setSelectionRange(selectionStart, selectionStart);
            } catch {
              // Ignore non-selectable input types
            }
          }
          return;
        }

        // contenteditable cut
        let deleted = false;
        try {
          deleted = document.execCommand("delete");
        } catch {
          deleted = false;
        }
        if (!deleted && current.editable.range) {
          const sel = window.getSelection();
          if (sel && sel.rangeCount > 0) {
            const range = sel.getRangeAt(0);
            range.deleteContents();
            range.collapse(true);
            host.dispatchEvent(new Event("input", { bubbles: true }));
          }
        }
        return;
      }

      if (action === "paste") {
        if (!current.editable || current.editable.info.readOnly) return;
        const { host, selectionStart, selectionEnd } = current.editable;
        if (!host.isConnected) return;

        let clipText: string | null = null;
        if (typeof navigator !== "undefined" && navigator.clipboard?.readText) {
          try {
            clipText = await navigator.clipboard.readText();
          } catch {
            clipText = null;
          }
        }

        restoreEditableSelection(current.editable);

        if (clipText === null) {
          let pasted = false;
          try {
            pasted = document.execCommand("paste");
          } catch {
            pasted = false;
          }
          if (!pasted) {
            toast.info(
              tr("请使用 {shortcut} 粘贴", "Use {shortcut} to paste", {
                shortcut: formatContextShortcut("paste", isMac),
              }),
            );
          }
          return;
        }

        if (clipText.length === 0) return;

        if (host instanceof HTMLInputElement || host instanceof HTMLTextAreaElement) {
          const beforeValue = host.value;
          let inserted = false;
          try {
            inserted = document.execCommand("insertText", false, clipText);
          } catch {
            inserted = false;
          }
          if (!inserted) {
            const start = typeof selectionStart === "number" ? selectionStart : beforeValue.length;
            const end = typeof selectionEnd === "number" ? selectionEnd : start;
            const nextValue =
              beforeValue.slice(0, start) + clipText + beforeValue.slice(end);
            setNativeInputValue(host, nextValue);
            const caret = start + clipText.length;
            try {
              host.setSelectionRange(caret, caret);
            } catch {
              // Ignore non-selectable input types
            }
          }
          return;
        }

        // contenteditable paste
        let inserted = false;
        try {
          inserted = document.execCommand("insertText", false, clipText);
        } catch {
          inserted = false;
        }
        if (!inserted) {
          const sel = window.getSelection();
          if (sel && sel.rangeCount > 0) {
            const range = sel.getRangeAt(0);
            range.deleteContents();
            const textNode = document.createTextNode(clipText);
            range.insertNode(textNode);
            range.setStartAfter(textNode);
            range.collapse(true);
            sel.removeAllRanges();
            sel.addRange(range);
            host.dispatchEvent(new Event("input", { bubbles: true }));
          }
        }
        return;
      }

      if (action === "selectAll") {
        if (current.editable) {
          const { host } = current.editable;
          if (!host.isConnected) return;
          if (host instanceof HTMLInputElement || host instanceof HTMLTextAreaElement) {
            host.focus({ preventScroll: true });
            host.select();
            return;
          }
          host.focus({ preventScroll: true });
          const sel = window.getSelection();
          if (sel) {
            const range = document.createRange();
            range.selectNodeContents(host);
            sel.removeAllRanges();
            sel.addRange(range);
          }
          return;
        }

        if (current.selectableContainer && current.selectableContainer.isConnected) {
          const sel = window.getSelection();
          if (sel) {
            const range = document.createRange();
            range.selectNodeContents(current.selectableContainer);
            sel.removeAllRanges();
            sel.addRange(range);
          }
        }
      }
    },
    [closeMenu, isMac, toast, tr],
  );

  // Dismiss on outside pointerdown, scroll, resize, blur, and handle keyboard navigation
  useEffect(() => {
    if (!session) return;

    const onPointerDown = (e: MouseEvent | PointerEvent) => {
      const target = e.target as Node | null;
      if (target && menuRef.current?.contains(target)) return;
      closeMenu();
    };

    const onScroll = () => closeMenu();
    const onResize = () => closeMenu();
    const onBlur = () => closeMenu();

    const onKeyDown = (e: KeyboardEvent) => {
      const enabledIndices = session.items
        .map((item, idx) => (item.enabled ? idx : -1))
        .filter((idx) => idx >= 0);

      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        closeMenu();
        return;
      }

      if (enabledIndices.length === 0) return;

      if (e.key === "ArrowDown") {
        e.preventDefault();
        const curPos = enabledIndices.indexOf(focusedIndex);
        const nextIdx =
          curPos === -1
            ? enabledIndices[0]
            : enabledIndices[(curPos + 1) % enabledIndices.length];
        setFocusedIndex(nextIdx);
        return;
      }

      if (e.key === "ArrowUp") {
        e.preventDefault();
        const curPos = enabledIndices.indexOf(focusedIndex);
        const nextIdx =
          curPos === -1
            ? enabledIndices[enabledIndices.length - 1]
            : enabledIndices[(curPos - 1 + enabledIndices.length) % enabledIndices.length];
        setFocusedIndex(nextIdx);
        return;
      }

      if (e.key === "Home") {
        e.preventDefault();
        setFocusedIndex(enabledIndices[0]);
        return;
      }

      if (e.key === "End") {
        e.preventDefault();
        setFocusedIndex(enabledIndices[enabledIndices.length - 1]);
        return;
      }

      if ((e.key === "Enter" || e.key === " ") && focusedIndex >= 0) {
        const chosen = session.items[focusedIndex];
        if (chosen && chosen.enabled) {
          e.preventDefault();
          void executeAction(chosen.id, session);
        }
      }
    };

    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("mousedown", onPointerDown, true);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onResize);
    window.addEventListener("blur", onBlur);
    window.addEventListener("keydown", onKeyDown, true);

    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("mousedown", onPointerDown, true);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onResize);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [session, focusedIndex, closeMenu, executeAction]);

  const getItemMeta = (id: ContextMenuActionId) => {
    switch (id) {
      case "cut":
        return {
          label: tr("剪切", "Cut"),
          icon: <Scissors className="h-3.5 w-3.5" />,
          shortcut: formatContextShortcut("cut", isMac),
        };
      case "copy":
        return {
          label: tr("复制", "Copy"),
          icon: <Copy className="h-3.5 w-3.5" />,
          shortcut: formatContextShortcut("copy", isMac),
        };
      case "paste":
        return {
          label: tr("粘贴", "Paste"),
          icon: <ClipboardPaste className="h-3.5 w-3.5" />,
          shortcut: formatContextShortcut("paste", isMac),
        };
      case "selectAll":
        return {
          label: tr("全选", "Select All"),
          icon: <CheckSquare className="h-3.5 w-3.5" />,
          shortcut: formatContextShortcut("selectAll", isMac),
        };
    }
  };

  if (typeof document === "undefined") return null;

  return createPortal(
    <AnimatePresence>
      {session && (
        <motion.div
          key={session.id}
          ref={menuRef}
          role="menu"
          aria-label={tr("上下文菜单", "Context menu")}
          initial={reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.96, y: -3 }}
          animate={{ opacity: 1, scale: 1, y: 0 }}
          exit={reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.97, y: -2 }}
          transition={
            reducedMotion
              ? { duration: 0.06 }
              : { duration: 0.12, ease: EASE_OUT_EXPO }
          }
          onMouseDown={(e) => e.preventDefault()}
          onContextMenu={(e) => e.preventDefault()}
          className="orion-glass-popover no-print fixed z-[9990] min-w-[184px] rounded-xl p-1.5 select-none"
          style={{
            left: `${menuPos.left}px`,
            top: `${menuPos.top}px`,
            transformOrigin: menuPos.transformOrigin,
          }}
        >
          {session.items.map((item, idx) => {
            const meta = getItemMeta(item.id);
            const isActive = focusedIndex === idx && item.enabled;
            return (
              <React.Fragment key={item.id}>
                {item.dividerBefore && (
                  <div
                    role="separator"
                    className="my-1 border-t"
                    style={{ borderColor: "var(--border-subtle)" }}
                  />
                )}
                <button
                  type="button"
                  role="menuitem"
                  data-no-ripple="true"
                  disabled={!item.enabled}
                  onMouseDown={(e) => e.preventDefault()}
                  onMouseEnter={() => setFocusedIndex(item.enabled ? idx : -1)}
                  onMouseLeave={() => setFocusedIndex(-1)}
                  onClick={() => {
                    if (!item.enabled) return;
                    void executeAction(item.id, session);
                  }}
                  className={cn(
                    "flex h-8 w-full items-center gap-2.5 rounded-lg px-2.5 text-left text-[12.5px] font-medium transition-colors",
                    item.enabled
                      ? "cursor-pointer text-[var(--text-primary)] hover:bg-[var(--glass-hover)]"
                      : "cursor-not-allowed text-[var(--text-muted)] opacity-45",
                  )}
                  style={{
                    backgroundColor: isActive ? "var(--glass-hover)" : undefined,
                  }}
                >
                  <span
                    className="flex h-4 w-4 shrink-0 items-center justify-center"
                    style={{
                      color: item.enabled ? "var(--text-secondary)" : "var(--text-muted)",
                    }}
                    aria-hidden="true"
                  >
                    {meta.icon}
                  </span>
                  <span className="min-w-0 flex-1 truncate">{meta.label}</span>
                  <span
                    className="ml-3 shrink-0 font-mono text-[10.5px] font-normal tracking-tight"
                    style={{ color: "var(--text-muted)" }}
                  >
                    {meta.shortcut}
                  </span>
                </button>
              </React.Fragment>
            );
          })}
        </motion.div>
      )}
    </AnimatePresence>,
    document.body,
  );
}
