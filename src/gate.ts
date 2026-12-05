import type { Decision, GateConfig, Score, YesNo } from "@weavetab/gate";

export interface GateLike {
  decide(input: string | Buffer, choices: string[]): Decision;
  yesNo(input: string | Buffer, question: string): YesNo;
  score(input: string | Buffer, levels: string[]): Score;
}

export interface Viewport {
  width: number;
  height: number;
  zoom: number;
}

export interface ClipRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export type ClipSpec = string | ClipRect;

export interface CdpClip {
  x: number;
  y: number;
  width: number;
  height: number;
  scale: number;
}

let gatePromise: Promise<GateLike> | null = null;

/** Lazily loads @weavetab/gate so schema inspection and unit tests avoid eager .node loading. */
export async function getGate(cfg?: GateConfig): Promise<GateLike> {
  if (!gatePromise) {
    gatePromise = import("@weavetab/gate")
      .then((mod) => new mod.Gate(cfg ?? null))
      .catch((err) => {
        gatePromise = null;
        throw new Error(`failed to initialize @weavetab/gate: ${err?.message || err}`);
      });
  }
  return gatePromise;
}

export async function getViewport(sess: any): Promise<Viewport> {
  const layout = await sess?.Page?.getLayoutMetrics?.().catch(() => null);
  const zoom = Number(layout?.cssVisualViewport?.zoom) || 1;
  const vp = layout?.cssLayoutViewport || layout?.layoutViewport || layout?.visualViewport;
  if (vp?.clientWidth > 0 && vp?.clientHeight > 0) {
    return { width: Math.round(vp.clientWidth), height: Math.round(vp.clientHeight), zoom };
  }
  if (sess?.Runtime?.evaluate) {
    const out = await sess.Runtime.evaluate({
      expression: "({w: window.innerWidth || 1280, h: window.innerHeight || 720, z: window.devicePixelRatio || 1})",
      returnByValue: true,
    }).catch(() => null);
    const val = out?.result?.value;
    if (val?.w > 0 && val?.h > 0) {
      return { width: Math.round(val.w), height: Math.round(val.h), zoom: Number(val.z) || 1 };
    }
  }
  return { width: 1280, height: 720, zoom: 1 };
}

function clampRect(x: number, y: number, w: number, h: number, vp: Viewport, useZoom: boolean): CdpClip {
  const z = useZoom ? vp.zoom || 1 : 1;
  const maxW = Math.max(16, Math.round(vp.width * z));
  const maxH = Math.max(16, Math.round(vp.height * z));
  const cx = Math.max(0, Math.min(maxW - 8, Math.round(x * z)));
  const cy = Math.max(0, Math.min(maxH - 8, Math.round(y * z)));
  const cw = Math.max(8, Math.min(maxW - cx, Math.round(w * z)));
  const ch = Math.max(8, Math.min(maxH - cy, Math.round(h * z)));
  return { x: cx, y: cy, width: cw, height: ch, scale: 1 };
}

export async function resolveClip(
  sess: any,
  clip: ClipSpec | undefined,
  vp: Viewport
): Promise<CdpClip | undefined> {
  if (!clip) return undefined;

  if (typeof clip === "string") {
    if (!sess?.Runtime?.evaluate) return undefined;
    const expr = `((sel) => {
      let el = null;
      if (sel === 'canvas') {
        let best = 0;
        for (const c of document.querySelectorAll('canvas')) {
          const r = c.getBoundingClientRect();
          const area = r.width * r.height;
          if (r.width >= 8 && r.height >= 8 && area > best) { best = area; el = c; }
        }
      } else {
        el = document.querySelector(sel);
      }
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return (r.width >= 8 && r.height >= 8)
        ? { x: r.left + (window.scrollX || 0), y: r.top + (window.scrollY || 0), w: r.width, h: r.height }
        : null;
    })(${JSON.stringify(clip)})`;
    const out = await sess.Runtime.evaluate({ expression: expr, returnByValue: true }).catch(() => null);
    const r = out?.result?.value;
    return r ? clampRect(r.x, r.y, r.w, r.h, vp, true) : undefined;
  }

  const normalized = clip.x >= 0 && clip.y >= 0 && clip.x <= 1 && clip.y <= 1 && clip.w <= 1 && clip.h <= 1;
  const x = normalized ? clip.x * vp.width : clip.x;
  const y = normalized ? clip.y * vp.height : clip.y;
  const w = normalized ? clip.w * vp.width : clip.w;
  const h = normalized ? clip.h * vp.height : clip.h;
  return clampRect(x, y, w, h, vp, true);
}

export async function captureFrame(
  sess: any,
  opts: { quality?: number; clip?: ClipSpec; resolvedClip?: CdpClip; viewport?: Viewport } = {}
): Promise<{ buffer: Buffer; base64: string }> {
  if (!sess?.Page?.captureScreenshot) {
    throw new Error("active CDP session does not expose Page.captureScreenshot");
  }
  const quality = Math.min(95, Math.max(25, Math.round(opts.quality ?? 65)));
  let cdpClip = opts.resolvedClip;
  if (!cdpClip && opts.clip) {
    const vp = opts.viewport ?? (await getViewport(sess));
    cdpClip = await resolveClip(sess, opts.clip, vp);
  }
  const res = await sess.Page.captureScreenshot({
    format: "jpeg",
    quality,
    optimizeForSpeed: true,
    ...(cdpClip ? { clip: cdpClip } : {}),
  });
  const base64 = String(res?.data || "");
  if (!base64) throw new Error("Page.captureScreenshot returned empty image data");
  return { buffer: Buffer.from(base64, "base64"), base64 };
}

export async function readSelectorText(sess: any, selector: string): Promise<string> {
  if (!sess?.Runtime?.evaluate) {
    throw new Error("text_selector requires CDP Runtime.evaluate");
  }
  const out = await sess.Runtime.evaluate({
    expression: `((sel) => {
      const el = document.querySelector(sel);
      return el ? String(el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 2000) : null;
    })(${JSON.stringify(selector)})`,
    returnByValue: true,
  });
  if (out?.exceptionDetails) {
    throw new Error(out.exceptionDetails.exception?.description || out.exceptionDetails.text || "text_selector eval failed");
  }
  const txt = out?.result?.value;
  if (typeof txt !== "string" || !txt.length) {
    throw new Error(`text_selector "${selector}" matched no non-empty element`);
  }
  return txt;
}
