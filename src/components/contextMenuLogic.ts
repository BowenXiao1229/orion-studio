export type ContextMenuActionId = "cut" | "copy" | "paste" | "selectAll";

export type ContextMenuKind = "editable" | "selection";

export interface ContextMenuItemSpec {
  id: ContextMenuActionId;
  enabled: boolean;
  dividerBefore?: boolean;
}

export interface EditableTargetInfo {
  kind: "input" | "textarea" | "contenteditable";
  readOnly: boolean;
  isPassword: boolean;
  selectedText: string;
  hasContent: boolean;
}

export interface SelectionRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

export interface ContextMenuTriggerInput {
  defaultPrevented: boolean;
  insideOwnMenu: boolean;
  editable: EditableTargetInfo | null;
  pageSelectedText: string;
  pointerNearSelection: boolean;
  canSelectContainer?: boolean;
}

export interface ContextMenuPlan {
  shouldOpen: boolean;
  kind?: ContextMenuKind;
  items: ContextMenuItemSpec[];
}

export interface ContextMenuPositionInput {
  anchorX: number;
  anchorY: number;
  menuWidth: number;
  menuHeight: number;
  viewportWidth: number;
  viewportHeight: number;
  margin?: number;
}

export interface ContextMenuPosition {
  left: number;
  top: number;
  transformOrigin: string;
}

const TEXT_EDITABLE_INPUT_TYPES: ReadonlySet<string> = new Set([
  "",
  "text",
  "search",
  "url",
  "tel",
  "email",
  "password",
  "number",
]);

export function isTextEditableInputType(type?: string | null): boolean {
  const normalized = (type ?? "text").trim().toLowerCase();
  return TEXT_EDITABLE_INPUT_TYPES.has(normalized);
}

export function resolveContentEditableState(
  ancestorChain: ReadonlyArray<{ contentEditableAttr: string | null }>,
): boolean {
  for (const node of ancestorChain) {
    if (node.contentEditableAttr === null) continue;
    const normalized = node.contentEditableAttr.trim().toLowerCase();
    if (normalized === "false") return false;
    if (normalized === "" || normalized === "true" || normalized === "plaintext-only") {
      return true;
    }
    if (normalized === "inherit") {
      continue;
    }
    return false;
  }
  return false;
}

export function isPointNearRects(
  x: number,
  y: number,
  rects: readonly SelectionRect[],
  padding = 20,
): boolean {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
  const safePad = Math.max(0, padding);
  for (const rect of rects) {
    if (rect.width <= 0 && rect.height <= 0) continue;
    if (
      x >= rect.left - safePad &&
      x <= rect.right + safePad &&
      y >= rect.top - safePad &&
      y <= rect.bottom + safePad
    ) {
      return true;
    }
  }
  return false;
}

export function buildContextMenuPlan(input: ContextMenuTriggerInput): ContextMenuPlan {
  if (input.defaultPrevented || input.insideOwnMenu) {
    return { shouldOpen: false, items: [] };
  }

  if (input.editable) {
    const { readOnly, isPassword, selectedText, hasContent } = input.editable;
    const hasSelection = selectedText.length > 0;

    if (readOnly) {
      const items: ContextMenuItemSpec[] = [
        { id: "copy", enabled: !isPassword && hasSelection },
        { id: "selectAll", enabled: hasContent, dividerBefore: true },
      ];
      return { shouldOpen: true, kind: "editable", items };
    }

    const items: ContextMenuItemSpec[] = [
      { id: "cut", enabled: !isPassword && hasSelection },
      { id: "copy", enabled: !isPassword && hasSelection },
      { id: "paste", enabled: true },
      { id: "selectAll", enabled: hasContent, dividerBefore: true },
    ];
    return { shouldOpen: true, kind: "editable", items };
  }

  const hasPageSelection = input.pageSelectedText.trim().length > 0;
  if (hasPageSelection && input.pointerNearSelection) {
    const items: ContextMenuItemSpec[] = [{ id: "copy", enabled: true }];
    if (input.canSelectContainer) {
      items.push({ id: "selectAll", enabled: true, dividerBefore: true });
    }
    return { shouldOpen: true, kind: "selection", items };
  }

  return { shouldOpen: false, items: [] };
}

export function computeContextMenuPosition({
  anchorX,
  anchorY,
  menuWidth,
  menuHeight,
  viewportWidth,
  viewportHeight,
  margin = 8,
}: ContextMenuPositionInput): ContextMenuPosition {
  const safeWidth = Math.max(0, menuWidth);
  const safeHeight = Math.max(0, menuHeight);
  const safeViewportW = Math.max(margin * 2, viewportWidth);
  const safeViewportH = Math.max(margin * 2, viewportHeight);

  const flipX = anchorX + safeWidth + margin > safeViewportW;
  const flipY = anchorY + safeHeight + margin > safeViewportH;

  const rawLeft = flipX ? anchorX - safeWidth : anchorX;
  const rawTop = flipY ? anchorY - safeHeight : anchorY;

  const maxLeft = Math.max(margin, safeViewportW - safeWidth - margin);
  const maxTop = Math.max(margin, safeViewportH - safeHeight - margin);

  const left = Math.round(Math.min(maxLeft, Math.max(margin, rawLeft)));
  const top = Math.round(Math.min(maxTop, Math.max(margin, rawTop)));

  const originY = flipY ? "bottom" : "top";
  const originX = flipX ? "right" : "left";

  return {
    left,
    top,
    transformOrigin: `${originY} ${originX}`,
  };
}

export function formatContextShortcut(action: ContextMenuActionId, isMac: boolean): string {
  const mod = isMac ? "⌘" : "Ctrl+";
  switch (action) {
    case "cut":
      return `${mod}X`;
    case "copy":
      return `${mod}C`;
    case "paste":
      return `${mod}V`;
    case "selectAll":
      return `${mod}A`;
  }
}
