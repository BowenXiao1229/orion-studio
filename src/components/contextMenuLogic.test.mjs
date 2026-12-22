import test from "node:test";
import assert from "node:assert/strict";
import {
  buildContextMenuPlan,
  computeContextMenuPosition,
  formatContextShortcut,
  isPointNearRects,
  isTextEditableInputType,
  resolveContentEditableState,
} from "./contextMenuLogic.ts";

test("isTextEditableInputType distinguishes text inputs from non-text form controls", () => {
  for (const t of ["", "text", "TEXT", "search", "url", "tel", "email", "password", "number", null, undefined]) {
    assert.equal(isTextEditableInputType(t), true, `Expected "${t}" to be text-editable`);
  }

  for (const t of ["checkbox", "radio", "button", "submit", "reset", "range", "color", "file", "hidden", "date"]) {
    assert.equal(isTextEditableInputType(t), false, `Expected "${t}" NOT to be text-editable`);
  }
});

test("resolveContentEditableState respects nested contenteditable overrides and inheritance", () => {
  assert.equal(resolveContentEditableState([{ contentEditableAttr: "true" }]), true);
  assert.equal(resolveContentEditableState([{ contentEditableAttr: "" }]), true);
  assert.equal(resolveContentEditableState([{ contentEditableAttr: "plaintext-only" }]), true);
  assert.equal(resolveContentEditableState([{ contentEditableAttr: "false" }]), false);
  assert.equal(
    resolveContentEditableState([
      { contentEditableAttr: null },
      { contentEditableAttr: "false" },
      { contentEditableAttr: "true" },
    ]),
    false,
  );
  assert.equal(
    resolveContentEditableState([
      { contentEditableAttr: null },
      { contentEditableAttr: "inherit" },
      { contentEditableAttr: "true" },
    ]),
    true,
  );
  assert.equal(resolveContentEditableState([{ contentEditableAttr: null }]), false);
});

test("isPointNearRects matches points inside or within padding of non-empty selection rects", () => {
  const rects = [
    { left: 100, top: 200, right: 320, bottom: 220, width: 220, height: 20 },
    { left: 100, top: 226, right: 240, bottom: 246, width: 140, height: 20 },
  ];

  // Directly on first line
  assert.equal(isPointNearRects(150, 210, rects), true);
  // In inter-line gap (bridged by default padding)
  assert.equal(isPointNearRects(150, 223, rects), true);
  // Slightly outside edge within 20px padding
  assert.equal(isPointNearRects(335, 210, rects, 20), true);
  // Far away in blank space
  assert.equal(isPointNearRects(500, 210, rects, 20), false);
  assert.equal(isPointNearRects(150, 400, rects, 20), false);
  // Zero-sized rect ignored
  assert.equal(
    isPointNearRects(10, 10, [{ left: 10, top: 10, right: 10, bottom: 10, width: 0, height: 0 }]),
    false,
  );
});

test("buildContextMenuPlan never overrides local custom menus (defaultPrevented)", () => {
  const plan = buildContextMenuPlan({
    defaultPrevented: true,
    insideOwnMenu: false,
    editable: {
      kind: "input",
      readOnly: false,
      isPassword: false,
      selectedText: "hello",
      hasContent: true,
    },
    pageSelectedText: "hello",
    pointerNearSelection: true,
  });

  assert.equal(plan.shouldOpen, false);
  assert.deepEqual(plan.items, []);
});

test("buildContextMenuPlan builds accurate actions for editable targets", () => {
  // Writable input with selection
  const withSel = buildContextMenuPlan({
    defaultPrevented: false,
    insideOwnMenu: false,
    editable: {
      kind: "textarea",
      readOnly: false,
      isPassword: false,
      selectedText: "RNA-seq",
      hasContent: true,
    },
    pageSelectedText: "",
    pointerNearSelection: false,
  });
  assert.equal(withSel.shouldOpen, true);
  assert.equal(withSel.kind, "editable");
  assert.deepEqual(withSel.items, [
    { id: "cut", enabled: true },
    { id: "copy", enabled: true },
    { id: "paste", enabled: true },
    { id: "selectAll", enabled: true, dividerBefore: true },
  ]);

  // Empty writable input -> only paste enabled
  const emptyInput = buildContextMenuPlan({
    defaultPrevented: false,
    insideOwnMenu: false,
    editable: {
      kind: "input",
      readOnly: false,
      isPassword: false,
      selectedText: "",
      hasContent: false,
    },
    pageSelectedText: "",
    pointerNearSelection: false,
  });
  assert.equal(emptyInput.shouldOpen, true);
  assert.deepEqual(emptyInput.items, [
    { id: "cut", enabled: false },
    { id: "copy", enabled: false },
    { id: "paste", enabled: true },
    { id: "selectAll", enabled: false, dividerBefore: true },
  ]);

  // Password field disables cut/copy even with selection, allows paste & selectAll
  const passwordInput = buildContextMenuPlan({
    defaultPrevented: false,
    insideOwnMenu: false,
    editable: {
      kind: "input",
      readOnly: false,
      isPassword: true,
      selectedText: "sk-secret",
      hasContent: true,
    },
    pageSelectedText: "",
    pointerNearSelection: false,
  });
  assert.equal(passwordInput.shouldOpen, true);
  assert.deepEqual(passwordInput.items, [
    { id: "cut", enabled: false },
    { id: "copy", enabled: false },
    { id: "paste", enabled: true },
    { id: "selectAll", enabled: true, dividerBefore: true },
  ]);

  // Read-only input omits cut/paste and offers copy + selectAll
  const readOnlyInput = buildContextMenuPlan({
    defaultPrevented: false,
    insideOwnMenu: false,
    editable: {
      kind: "input",
      readOnly: true,
      isPassword: false,
      selectedText: "10.1038/nature",
      hasContent: true,
    },
    pageSelectedText: "",
    pointerNearSelection: false,
  });
  assert.equal(readOnlyInput.shouldOpen, true);
  assert.deepEqual(readOnlyInput.items, [
    { id: "copy", enabled: true },
    { id: "selectAll", enabled: true, dividerBefore: true },
  ]);
});

test("buildContextMenuPlan opens selection menu on selected text and stays silent on blank areas", () => {
  // Non-editable selected text, clicked on selection
  const onSel = buildContextMenuPlan({
    defaultPrevented: false,
    insideOwnMenu: false,
    editable: null,
    pageSelectedText: "Single-cell transcriptomics",
    pointerNearSelection: true,
  });
  assert.equal(onSel.shouldOpen, true);
  assert.equal(onSel.kind, "selection");
  assert.deepEqual(onSel.items, [{ id: "copy", enabled: true }]);

  // Inside scoped readable container -> also offers selectAll
  const onScopedSel = buildContextMenuPlan({
    defaultPrevented: false,
    insideOwnMenu: false,
    editable: null,
    pageSelectedText: "Marker genes",
    pointerNearSelection: true,
    canSelectContainer: true,
  });
  assert.equal(onScopedSel.shouldOpen, true);
  assert.deepEqual(onScopedSel.items, [
    { id: "copy", enabled: true },
    { id: "selectAll", enabled: true, dividerBefore: true },
  ]);

  // Right-click on blank area far from selection -> silent
  const farAway = buildContextMenuPlan({
    defaultPrevented: false,
    insideOwnMenu: false,
    editable: null,
    pageSelectedText: "Stale selection",
    pointerNearSelection: false,
  });
  assert.equal(farAway.shouldOpen, false);

  // Right-click on blank area with no selection -> silent
  const blank = buildContextMenuPlan({
    defaultPrevented: false,
    insideOwnMenu: false,
    editable: null,
    pageSelectedText: "   ",
    pointerNearSelection: true,
  });
  assert.equal(blank.shouldOpen, false);
});

test("computeContextMenuPosition flips and clamps inside viewport boundaries", () => {
  // Normal space
  assert.deepEqual(
    computeContextMenuPosition({
      anchorX: 120,
      anchorY: 140,
      menuWidth: 180,
      menuHeight: 150,
      viewportWidth: 1280,
      viewportHeight: 800,
    }),
    { left: 120, top: 140, transformOrigin: "top left" },
  );

  // Near bottom-right corner -> flips up and left
  assert.deepEqual(
    computeContextMenuPosition({
      anchorX: 1240,
      anchorY: 760,
      menuWidth: 180,
      menuHeight: 150,
      viewportWidth: 1280,
      viewportHeight: 800,
    }),
    { left: 1060, top: 610, transformOrigin: "bottom right" },
  );

  // Tiny viewport clamps safely to margin
  const clamped = computeContextMenuPosition({
    anchorX: 50,
    anchorY: 50,
    menuWidth: 220,
    menuHeight: 180,
    viewportWidth: 200,
    viewportHeight: 160,
    margin: 8,
  });
  assert.equal(clamped.left, 8);
  assert.equal(clamped.top, 8);
});

test("formatContextShortcut adapts modifier glyphs for Windows/Linux and macOS", () => {
  assert.equal(formatContextShortcut("cut", false), "Ctrl+X");
  assert.equal(formatContextShortcut("copy", false), "Ctrl+C");
  assert.equal(formatContextShortcut("paste", false), "Ctrl+V");
  assert.equal(formatContextShortcut("selectAll", false), "Ctrl+A");

  assert.equal(formatContextShortcut("cut", true), "⌘X");
  assert.equal(formatContextShortcut("copy", true), "⌘C");
  assert.equal(formatContextShortcut("paste", true), "⌘V");
  assert.equal(formatContextShortcut("selectAll", true), "⌘A");
});
