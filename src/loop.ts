import fs from "node:fs";
import path from "node:path";
import {
  captureFrame,
  getGate,
  getViewport,
  readSelectorText,
  type ClipSpec,
  type GateLike,
} from "./gate.js";
import { describeAction, focusTarget, InputController, type GameAction } from "./input.js";

export interface PlayRule {
  when: string;
  do: GameAction;
  min_conf?: number;
  yield?: boolean;
  cooldown_ms?: number;
}

export interface PlaybookArgs {
  rules: PlayRule[] | string;
  steps?: number;
  max_ms?: number;
  interval_ms?: number;
  min_conf?: number;
  yield_on_low_conf?: number;
  stop_if?: string;
  stop_conf?: number;
  stop_check_every?: number;
  clip?: ClipSpec;
  text_selector?: string;
  focus?: string | boolean;
  quality?: number;
  return_frame?: boolean;
  save_frame?: string;
}

export interface TransitionSpan {
  from_ms: number;
  to_ms: number;
  ticks: number;
  when: string;
  action: string;
  avg_conf: number;
}

export interface PlaybookResult {
  stopped_reason: "steps" | "max_ms" | "rule_yield" | "stop_if" | "low_confidence" | "aborted";
  ticks: number;
  elapsed_ms: number;
  hz: number;
  transitions: TransitionSpan[];
  truncated_transitions?: boolean;
  last_decision: { when: string; action: string; confidence: number } | null;
  saved_frame?: string;
  last_frame_base64?: string;
}

const VALID_ACTIONS = new Set(["hold", "tap", "click", "mouse_hold", "drag", "look", "idle", "yield"]);
const MAX_SPANS = 60;
const HEARTBEAT_MS = 2000;

export function parseRules(raw: PlayRule[] | string): PlayRule[] {
  let list: unknown = raw;
  if (typeof raw === "string") {
    try {
      list = JSON.parse(raw);
    } catch (e: any) {
      throw new Error(`invalid rules JSON: ${e?.message || e}`);
    }
  }
  if (!Array.isArray(list) || list.length < 1 || list.length > 32) {
    throw new Error("rules must contain between 1 and 32 entries");
  }
  return list.map((r: any, idx: number) => {
    if (!r || typeof r.when !== "string" || !r.when.trim()) {
      throw new Error(`rules[${idx}].when must be a non-empty string`);
    }
    if (!r.do || typeof r.do !== "object" || !VALID_ACTIONS.has(r.do.type)) {
      throw new Error(`rules[${idx}].do.type is invalid`);
    }
    return {
      when: r.when.trim(),
      do: r.do as GameAction,
      min_conf: r.min_conf,
      yield: Boolean(r.yield),
      cooldown_ms: r.cooldown_ms,
    };
  });
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, n));
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function runPlaybook(
  sess: any,
  args: PlaybookArgs,
  opts: {
    gate?: GateLike;
    onLine?: (line: string) => void;
    signal?: AbortSignal;
    attachSigint?: boolean;
    defaultConfig?: {
      defaultIntervalMs?: number;
      defaultSteps?: number;
      minConfidence?: number;
      jpegQuality?: number;
    };
  } = {}
): Promise<PlaybookResult> {
  const rules = parseRules(args.rules);
  const gate = opts.gate ?? (await getGate());
  const cfg = opts.defaultConfig ?? {};

  const maxSteps = Math.round(clamp(args.steps ?? cfg.defaultSteps ?? 30, 1, 200));
  const maxMs = Math.round(clamp(args.max_ms ?? 6000, 200, 30000));
  const intervalMs = Math.round(clamp(args.interval_ms ?? cfg.defaultIntervalMs ?? 100, 50, 2000));
  const baseMinConf = clamp(args.min_conf ?? cfg.minConfidence ?? 0.45, 0, 1);
  const stopConf = clamp(args.stop_conf ?? 0.65, 0, 1);
  const stopCheckEvery = Math.round(clamp(args.stop_check_every ?? 1, 1, 20));
  const quality = Math.round(clamp(args.quality ?? cfg.jpegQuality ?? 65, 25, 95));

  const vp = await getViewport(sess);
  await focusTarget(sess, args.focus);

  const input = new InputController();
  const transitions: TransitionSpan[] = [];
  let truncated = false;
  const lastFired = new Map<number, number>();
  const choices = rules.map((r) => r.when);

  let ticks = 0;
  let lowConfStreak = 0;
  let stoppedReason: PlaybookResult["stopped_reason"] = "steps";
  let lastDecision: PlaybookResult["last_decision"] = null;
  let aborted = false;

  let prevEmittedKey = "";
  let prevEmitMs = -HEARTBEAT_MS;
  let repeatCount = 0;

  const sigintHandler = () => {
    aborted = true;
  };
  if (opts.attachSigint) process.once("SIGINT", sigintHandler);

  const t0 = Date.now();

  const recordSpan = (nowMs: number, when: string, action: string, conf: number) => {
    const last = transitions[transitions.length - 1];
    if (last && last.when === when && last.action === action) {
      const nextTicks = last.ticks + 1;
      last.avg_conf = Math.round(((last.avg_conf * last.ticks + conf) / nextTicks) * 1000) / 1000;
      last.ticks = nextTicks;
      last.to_ms = nowMs;
      repeatCount++;
    } else {
      repeatCount = 1;
      if (transitions.length < MAX_SPANS) {
        transitions.push({
          from_ms: nowMs,
          to_ms: nowMs,
          ticks: 1,
          when,
          action,
          avg_conf: Math.round(conf * 1000) / 1000,
        });
      } else {
        truncated = true;
      }
    }

    lastDecision = { when, action, confidence: Math.round(conf * 1000) / 1000 };

    if (opts.onLine) {
      const key = `${when}\0${action}`;
      const sec = (nowMs / 1000).toFixed(1);
      if (key !== prevEmittedKey) {
        opts.onLine(`[+${sec}s] "${when}" (${conf.toFixed(2)}) -> ${action}`);
        prevEmittedKey = key;
        prevEmitMs = nowMs;
      } else if (nowMs - prevEmitMs >= HEARTBEAT_MS) {
        opts.onLine(`[+${sec}s] (still x${repeatCount}) "${when}" (${conf.toFixed(2)}) -> ${action}`);
        prevEmitMs = nowMs;
      }
    }
  };

  try {
    while (ticks < maxSteps) {
      if (aborted || opts.signal?.aborted) {
        stoppedReason = "aborted";
        break;
      }
      const tickStart = Date.now();
      const elapsed = tickStart - t0;
      if (ticks > 0 && elapsed >= maxMs) {
        stoppedReason = "max_ms";
        break;
      }

      const payload: string | Buffer = args.text_selector
        ? await readSelectorText(sess, args.text_selector)
        : (await captureFrame(sess, { quality, clip: args.clip, viewport: vp })).buffer;

      ticks++;
      const nowRel = Date.now() - t0;

      if (args.stop_if && ticks % stopCheckEvery === 0) {
        const guard = gate.yesNo(payload, args.stop_if);
        if (guard.answer && guard.confidence >= stopConf) {
          recordSpan(nowRel, `stop_if: ${args.stop_if}`, "yield", guard.confidence);
          stoppedReason = "stop_if";
          break;
        }
      }

      let matchedIdx = -1;
      let conf = 0;

      if (rules.length === 1) {
        const yn = gate.yesNo(payload, rules[0].when);
        conf = yn.probability;
        if (yn.answer) matchedIdx = 0;
      } else {
        const dec = gate.decide(payload, choices);
        conf = dec.confidence;
        matchedIdx = rules.findIndex((r) => r.when === dec.choice);
      }

      const rule = matchedIdx >= 0 ? rules[matchedIdx] : undefined;
      const neededConf = rule?.min_conf ?? baseMinConf;

      if (!rule || conf < neededConf) {
        lowConfStreak++;
        await input.releaseAll(sess);
        recordSpan(nowRel, "(low_conf)", "idle", conf);
        if (args.yield_on_low_conf && lowConfStreak >= args.yield_on_low_conf) {
          stoppedReason = "low_confidence";
          break;
        }
      } else {
        lowConfStreak = 0;
        const prevFire = lastFired.get(matchedIdx) ?? -1e9;
        if (rule.cooldown_ms && Date.now() - prevFire < rule.cooldown_ms) {
          recordSpan(nowRel, rule.when, "cooldown", conf);
        } else {
          lastFired.set(matchedIdx, Date.now());
          const actLabel = describeAction(rule.do);
          if (rule.yield || rule.do.type === "yield") {
            if (rule.do.type !== "yield") {
              await input.exec(sess, rule.do, vp);
            } else {
              await input.releaseAll(sess);
            }
            recordSpan(nowRel, rule.when, actLabel, conf);
            stoppedReason = "rule_yield";
            break;
          }
          await input.exec(sess, rule.do, vp);
          recordSpan(nowRel, rule.when, actLabel, conf);
        }
      }

      const spent = Date.now() - tickStart;
      if (ticks < maxSteps && spent < intervalMs) {
        await sleep(intervalMs - spent);
      }
    }
  } finally {
    await input.releaseAll(sess).catch(() => {});
    if (opts.attachSigint) process.removeListener("SIGINT", sigintHandler);
  }

  let savedFramePath: string | undefined;
  let lastFrameBase64: string | undefined;

  if (args.return_frame || args.save_frame) {
    const snap = await captureFrame(sess, { quality, clip: args.clip, viewport: vp }).catch(() => null);
    if (snap) {
      if (args.return_frame) lastFrameBase64 = snap.base64;
      if (args.save_frame) {
        const abs = path.resolve(args.save_frame);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, snap.buffer);
        savedFramePath = abs;
      }
    }
  }

  const totalMs = Math.max(1, Date.now() - t0);
  return {
    stopped_reason: stoppedReason,
    ticks,
    elapsed_ms: totalMs,
    hz: Math.round((ticks * 1000 * 10) / totalMs) / 10,
    transitions,
    ...(truncated ? { truncated_transitions: true } : {}),
    last_decision: lastDecision,
    ...(savedFramePath ? { saved_frame: savedFramePath } : {}),
    ...(lastFrameBase64 ? { last_frame_base64: lastFrameBase64 } : {}),
  };
}
