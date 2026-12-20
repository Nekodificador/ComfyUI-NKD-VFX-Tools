/**
 * Editor images that arrive in a node's `ui` output, each under its own key.
 *
 * ComfyUI sends `ui` in the `executed` event and sends it again when the node is served from
 * cache, so a plain re-run brings the image back after a page reload.
 */
// @ts-ignore — resolved by ComfyUI at runtime, external in the build
import { api } from "../../scripts/api.js";

export type UiFile = { filename: string; subfolder?: string; type?: string };

export function uiFileUrl(f: UiFile): string {
  const q = new URLSearchParams({
    filename: f.filename, type: f.type || "temp", subfolder: f.subfolder || "",
  });
  return (api as any).apiURL(`/view?${q}`);
}

/** The first file of `output[key]`, if that key holds one. */
export function uiFile(output: any, key: string): UiFile | null {
  const f = output?.[key]?.[0];
  return f && typeof f.filename === "string" ? f : null;
}

function loadImage(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const im = new Image();
    im.crossOrigin = "anonymous";
    im.onload = () => resolve(im);
    im.onerror = () => reject(new Error(`could not load ${url}`));
    im.src = url;
  });
}

/** RGBA bytes exactly as stored (no colour management). Throws if the server does not let
 *  the page read them. */
async function uiPixels(f: UiFile): Promise<ImageData> {
  let src: ImageBitmap | HTMLImageElement;
  try {
    const blob = await (await fetch(uiFileUrl(f), { credentials: "include" })).blob();
    src = await createImageBitmap(blob, { colorSpaceConversion: "none", premultiplyAlpha: "none" });
  } catch {
    src = await loadImage(uiFileUrl(f));
  }
  const c = document.createElement("canvas");
  c.width = src.width; c.height = src.height;
  const ctx = c.getContext("2d", { willReadFrequently: true })!;
  ctx.drawImage(src, 0, 0);
  return ctx.getImageData(0, 0, c.width, c.height);
}

/** Preview passes as the packed byte buffers the websocket push decodes to: RGB each, and the
 *  wired masks one per channel of an RGBA. Null when `output` carries none. */
export async function uiPasses(output: any, names: string[], maskSlots = 0): Promise<any | null> {
  if (!uiFile(output, `nkd_${names[0]}`)) return null;
  const passes: any = {};
  const read = async (name: string) => {
    const f = uiFile(output, `nkd_${name}`);
    return f ? uiPixels(f) : null;
  };
  const [images, masks] = await Promise.all([
    Promise.all(names.map(read)),
    Promise.all(Array.from({ length: maskSlots }, (_, k) => read(`mask_${k + 1}`))),
  ]);
  images.forEach((im, i) => {
    if (!im) return;
    passes.width = im.width; passes.height = im.height;
    passes[names[i]] = packRgb(im.data);
  });
  if (masks.some(Boolean)) {
    passes.masks = packMasks(masks.map((m) => m?.data ?? null), passes.width * passes.height);
    passes.maskSlots = masks.map(Boolean);
  }
  return passes;
}

function packRgb(rgba: Uint8ClampedArray): Uint8Array {
  const out = new Uint8Array((rgba.length / 4) * 3);
  for (let i = 0, j = 0; i < rgba.length; i += 4) {
    out[j++] = rgba[i]; out[j++] = rgba[i + 1]; out[j++] = rgba[i + 2];
  }
  return out;
}

/** Grey images, one per mask slot, into one RGBA buffer with a slot per channel. */
function packMasks(slots: (Uint8ClampedArray | null)[], pixels: number): Uint8Array {
  const out = new Uint8Array(pixels * 4);
  slots.forEach((m, k) => { if (m) for (let i = 0; i < pixels; i++) out[i * 4 + k] = m[i * 4]; });
  return out;
}
