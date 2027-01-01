import { historyKey } from "./editor_keys";
export { holdEditorFocus as holdPaintFocus } from "./editor_keys";

// Shared by NKD paint tools. The active editor owns focus and handles only supported actions.
export function paintKey(e: KeyboardEvent, owner?: HTMLElement) {
  const target = e.target as HTMLElement | null;
  if (e.defaultPrevented || e.isComposing || (target !== owner && target?.isContentEditable) ||
      /^(INPUT|TEXTAREA|SELECT)$/.test(target?.tagName ?? "")) return;
  const key = e.key.toLowerCase();
  // Spanish keyboards send Ctrl+Alt (AltGr) for brackets.
  if ((key === "[" || key === "]") && !e.metaKey && (!e.ctrlKey || e.altKey)) {
    return key === "[" ? "smaller" : "larger";
  }
  if (e.altKey) return;
  if (e.ctrlKey || e.metaKey) return historyKey(e);
  if (key === "b") return "brush";
  if (key === "e") return "eraser";
  if (key === "k") return "clone";
  if (key === "j") return "heal";
}

export function nextBrushSize(size: number, action: "smaller" | "larger", min = 1, max = 400) {
  return action === "smaller" ? Math.max(min, Math.min(size - 1, Math.round(size * 0.9)))
                              : Math.min(max, Math.max(size + 1, Math.round(size * 1.1)));
}
