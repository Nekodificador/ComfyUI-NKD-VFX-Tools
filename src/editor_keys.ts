// Window listeners must yield to text fields and to the frontmost editor.
export function acceptsKey(e: KeyboardEvent, surface: HTMLElement) {
  const target = e.target as HTMLElement | null;
  if (e.defaultPrevented || e.isComposing || (target !== surface && target?.isContentEditable) ||
      /^(INPUT|TEXTAREA|SELECT)$/.test(target?.tagName ?? "")) return false;
  const overlays = surface.ownerDocument.querySelectorAll(".nkd-modal-overlay");
  const modal = overlays[overlays.length - 1];
  if (modal && !modal.contains(surface)) return false;
  const help = modal?.querySelector<HTMLElement>(".nkd-ui-help");
  return !help || !help.getClientRects().length || e.key === "?" || e.key === "Escape";
}

export function historyKey(e: KeyboardEvent) {
  if (e.altKey || !(e.ctrlKey || e.metaKey)) return;
  const key = e.key.toLowerCase();
  if (key === "z") return e.shiftKey ? "redo" : "undo";
  if (key === "y") return "redo";
}

// Comfy checks focus before the editor sees Ctrl+Z. Give the canvas its own
// editing context only while the modifier is held, without allowing text input.
export function holdEditorFocus(e: KeyboardEvent, canvas: HTMLElement) {
  if ((e.key !== "Control" && e.key !== "Meta") || e.repeat || canvas.isContentEditable) return;
  const win = canvas.ownerDocument.defaultView!;
  if (!canvas.hasAttribute("tabindex")) canvas.tabIndex = -1;
  canvas.contentEditable = "true";
  canvas.focus({ preventScroll: true });
  const block = (event: Event) => event.preventDefault();
  const release = () => {
    canvas.removeAttribute("contenteditable");
    canvas.removeEventListener("beforeinput", block);
    canvas.removeEventListener("blur", release);
    win.removeEventListener("keyup", up, true);
    win.removeEventListener("blur", release);
  };
  const up = (event: KeyboardEvent) => { if (!event.ctrlKey && !event.metaKey) release(); };
  canvas.addEventListener("beforeinput", block);
  canvas.addEventListener("blur", release);
  win.addEventListener("keyup", up, true);
  win.addEventListener("blur", release);
}
