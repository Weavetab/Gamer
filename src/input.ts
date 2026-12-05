import type { Viewport } from "./gate.js";

export type MouseButton = "left" | "right" | "middle";

export type GameAction =
  | { type: "hold"; keys: string[] }
  | { type: "tap"; keys: string[]; hold_ms?: number }
  | { type: "click"; button?: MouseButton; x?: number; y?: number; hold_ms?: number }
  | { type: "mouse_hold"; button?: MouseButton; x?: number; y?: number }
  | { type: "drag"; x1: number; y1: number; x2: number; y2: number; button?: MouseButton; steps?: number }
  | { type: "look"; dx: number; dy: number; steps?: number }
  | { type: "idle" }
  | { type: "yield" };

interface KeySpec {
  key: string;
  code: string;
  keyCode: number;
  text?: string;
}

const NAMED_KEYS: Record<string, KeySpec> = {
  space: { key: " ", code: "Space", keyCode: 32, text: " " },
  " ": { key: " ", code: "Space", keyCode: 32, text: " " },
  enter: { key: "Enter", code: "Enter", keyCode: 13 },
  return: { key: "Enter", code: "Enter", keyCode: 13 },
  escape: { key: "Escape", code: "Escape", keyCode: 27 },
  esc: { key: "Escape", code: "Escape", keyCode: 27 },
  tab: { key: "Tab", code: "Tab", keyCode: 9 },
  backspace: { key: "Backspace", code: "Backspace", keyCode: 8 },
  shift: { key: "Shift", code: "ShiftLeft", keyCode: 16 },
  control: { key: "Control", code: "ControlLeft", keyCode: 17 },
  ctrl: { key: "Control", code: "ControlLeft", keyCode: 17 },
  alt: { key: "Alt", code: "AltLeft", keyCode: 18 },
  arrowleft: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
  left: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
  arrowup: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
  up: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
  arrowright: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
  right: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
  arrowdown: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
  down: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function resolveKey(raw: string): KeySpec {
  const s = String(raw || "").trim();
  const named = NAMED_KEYS[s.toLowerCase()];
  if (named) return named;

  if (/^[a-z]$/i.test(s)) {
    const up = s.toUpperCase();
    return { key: s, code: `Key${up}`, keyCode: up.charCodeAt(0), text: s };
  }
  if (/^[0-9]$/.test(s)) {
    return { key: s, code: `Digit${s}`, keyCode: s.charCodeAt(0), text: s };
  }
  const fMatch = /^f([1-9]|1[0-2])$/i.exec(s);
  if (fMatch) {
    const n = parseInt(fMatch[1], 10);
    return { key: `F${n}`, code: `F${n}`, keyCode: 111 + n };
  }
  return { key: s, code: s, keyCode: s.length === 1 ? s.charCodeAt(0) : 0 };
}

export function resolvePoint(x: number | undefined, y: number | undefined, vp: Viewport): { x: number; y: number } {
  const rx = x === undefined ? vp.width * 0.5 : x >= 0 && x <= 1 ? x * vp.width : x;
  const ry = y === undefined ? vp.height * 0.5 : y >= 0 && y <= 1 ? y * vp.height : y;
  return {
    x: Math.round(Math.max(0, Math.min(Math.max(0, vp.width - 1), rx))),
    y: Math.round(Math.max(0, Math.min(Math.max(0, vp.height - 1), ry))),
  };
}

export async function focusTarget(sess: any, focus?: string | boolean): Promise<void> {
  if (focus === false || !sess?.Runtime?.evaluate) return;
  const sel = typeof focus === "string" && focus.trim() ? focus.trim() : null;
  await sess.Runtime.evaluate({
    expression: `((sel) => {
      let el = null;
      if (sel) {
        el = document.querySelector(sel);
      } else if (!document.activeElement || document.activeElement === document.body) {
        let best = 0;
        for (const c of document.querySelectorAll('canvas')) {
          const r = c.getBoundingClientRect();
          if (r.width * r.height > best) { best = r.width * r.height; el = c; }
        }
      }
      if (el) {
        if (!el.hasAttribute('tabindex')) el.setAttribute('tabindex', '-1');
        if (typeof el.focus === 'function') el.focus();
      }
    })(${JSON.stringify(sel)})`,
    returnByValue: true,
  }).catch(() => {});
}

export function describeAction(a: GameAction): string {
  switch (a.type) {
    case "hold":
      return `hold [${a.keys.join(",")}]`;
    case "tap":
      return `tap [${a.keys.join(",")}]`;
    case "click":
      return `click ${a.button || "left"}${a.x != null ? `(${a.x},${a.y ?? 0.5})` : ""}`;
    case "mouse_hold":
      return `mouse_hold ${a.button || "left"}`;
    case "drag":
      return `drag (${a.x1},${a.y1})->(${a.x2},${a.y2})`;
    case "look":
      return `look (${a.dx},${a.dy})`;
    case "idle":
      return "idle";
    case "yield":
      return "yield";
  }
}

async function sendKey(sess: any, type: "keyDown" | "keyUp", spec: KeySpec): Promise<void> {
  await sess.Input.dispatchKeyEvent({
    type: type === "keyDown" && !spec.text ? "rawKeyDown" : type,
    key: spec.key,
    code: spec.code,
    windowsVirtualKeyCode: spec.keyCode,
    nativeVirtualKeyCode: spec.keyCode,
    ...(type === "keyDown" && spec.text ? { text: spec.text } : {}),
  });
}

async function sendMouse(
  sess: any,
  type: "mouseMoved" | "mousePressed" | "mouseReleased",
  x: number,
  y: number,
  button: MouseButton | "none" = "none",
  clickCount = 0
): Promise<void> {
  await sess.Input.dispatchMouseEvent({ type, x, y, button, clickCount });
}

export class InputController {
  private heldKeys = new Map<string, KeySpec>();
  private heldMouse: { button: MouseButton; x: number; y: number } | null = null;
  private cursor: { x: number; y: number } | null = null;

  get activeKeys(): string[] {
    return [...this.heldKeys.keys()];
  }

  async syncHoldKeys(sess: any, targetKeys: string[]): Promise<void> {
    const next = new Map<string, KeySpec>();
    for (const raw of targetKeys) {
      const spec = resolveKey(raw);
      next.set(spec.code, spec);
    }

    for (const [code, spec] of [...this.heldKeys.entries()]) {
      if (!next.has(code)) {
        await sendKey(sess, "keyUp", spec).catch(() => {});
        this.heldKeys.delete(code);
      }
    }
    for (const [code, spec] of next.entries()) {
      if (!this.heldKeys.has(code)) {
        await sendKey(sess, "keyDown", spec);
        this.heldKeys.set(code, spec);
      }
    }
  }

  async syncMouseHold(sess: any, target: { button: MouseButton; x: number; y: number } | null): Promise<void> {
    if (
      this.heldMouse &&
      (!target ||
        this.heldMouse.button !== target.button ||
        Math.hypot(this.heldMouse.x - target.x, this.heldMouse.y - target.y) > 4)
    ) {
      const prev = this.heldMouse;
      this.heldMouse = null;
      await sendMouse(sess, "mouseReleased", prev.x, prev.y, prev.button, 1).catch(() => {});
    }
    if (target && !this.heldMouse) {
      await sendMouse(sess, "mouseMoved", target.x, target.y, "none", 0);
      await sendMouse(sess, "mousePressed", target.x, target.y, target.button, 1);
      this.heldMouse = target;
      this.cursor = { x: target.x, y: target.y };
    }
  }

  async releaseAll(sess: any): Promise<void> {
    await this.syncMouseHold(sess, null);
    await this.syncHoldKeys(sess, []);
  }

  async exec(sess: any, action: GameAction, vp: Viewport): Promise<void> {
    if (!sess?.Input) {
      throw new Error("active CDP session does not expose Input domain");
    }

    if (action.type === "idle" || action.type === "yield") {
      await this.releaseAll(sess);
      return;
    }

    if (action.type === "hold") {
      await this.syncMouseHold(sess, null);
      await this.syncHoldKeys(sess, action.keys);
      return;
    }

    if (action.type === "mouse_hold") {
      await this.syncHoldKeys(sess, []);
      const pt = resolvePoint(action.x, action.y, vp);
      await this.syncMouseHold(sess, { button: action.button || "left", x: pt.x, y: pt.y });
      return;
    }

    await this.releaseAll(sess);

    if (action.type === "tap") {
      const specs = action.keys.map(resolveKey);
      for (const spec of specs) await sendKey(sess, "keyDown", spec);
      await sleep(Math.min(2000, Math.max(10, action.hold_ms ?? 50)));
      for (let i = specs.length - 1; i >= 0; i--) await sendKey(sess, "keyUp", specs[i]).catch(() => {});
      return;
    }

    if (action.type === "click") {
      const btn = action.button || "left";
      const pt = resolvePoint(action.x, action.y, vp);
      await sendMouse(sess, "mouseMoved", pt.x, pt.y, "none", 0);
      await sendMouse(sess, "mousePressed", pt.x, pt.y, btn, 1);
      await sleep(Math.min(2000, Math.max(10, action.hold_ms ?? 35)));
      await sendMouse(sess, "mouseReleased", pt.x, pt.y, btn, 1);
      this.cursor = pt;
      return;
    }

    if (action.type === "drag") {
      const btn = action.button || "left";
      const p1 = resolvePoint(action.x1, action.y1, vp);
      const p2 = resolvePoint(action.x2, action.y2, vp);
      const steps = Math.min(20, Math.max(2, Math.round(action.steps ?? 6)));
      await sendMouse(sess, "mouseMoved", p1.x, p1.y, "none", 0);
      await sendMouse(sess, "mousePressed", p1.x, p1.y, btn, 1);
      for (let i = 1; i <= steps; i++) {
        const ix = Math.round(p1.x + ((p2.x - p1.x) * i) / steps);
        const iy = Math.round(p1.y + ((p2.y - p1.y) * i) / steps);
        await sendMouse(sess, "mouseMoved", ix, iy, btn, 0);
        await sleep(10);
      }
      await sendMouse(sess, "mouseReleased", p2.x, p2.y, btn, 1);
      this.cursor = p2;
      return;
    }

    if (action.type === "look") {
      const steps = Math.min(16, Math.max(1, Math.round(action.steps ?? 4)));
      const sx = action.dx / steps;
      const sy = action.dy / steps;

      const locked = sess.Runtime?.evaluate
        ? await sess.Runtime.evaluate({
            expression: "Boolean(document.pointerLockElement)",
            returnByValue: true,
          })
            .then((r: any) => Boolean(r?.result?.value))
            .catch(() => false)
        : false;

      if (locked) {
        for (let i = 0; i < steps; i++) {
          await sess.Runtime.evaluate({
            expression: `(document.pointerLockElement || document).dispatchEvent(new MouseEvent('mousemove', { bubbles: true, cancelable: true, movementX: ${sx}, movementY: ${sy} }))`,
            returnByValue: false,
          }).catch(() => {});
          await sleep(8);
        }
        return;
      }

      let cur = this.cursor ?? resolvePoint(0.5, 0.5, vp);
      for (let i = 0; i < steps; i++) {
        cur = {
          x: Math.round(Math.max(0, Math.min(Math.max(0, vp.width - 1), cur.x + sx))),
          y: Math.round(Math.max(0, Math.min(Math.max(0, vp.height - 1), cur.y + sy))),
        };
        await sendMouse(sess, "mouseMoved", cur.x, cur.y, "none", 0);
        await sleep(8);
      }
      this.cursor = cur;
    }
  }
}
