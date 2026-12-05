import fs from "node:fs";
import path from "node:path";
import { defineCommand, definePlugin, definePrompt, defineTool, z, type PluginContext } from "@weavetab/sdk";
import { captureFrame, getGate, getViewport, readSelectorText, type ClipSpec } from "./gate.js";
import { focusTarget, InputController, type GameAction } from "./input.js";
import { parseRules, runPlaybook } from "./loop.js";

export function sessOf(ctx: any) {
  return ctx?.tab?.session || ctx?.session || ctx;
}

export function parseListArg(val: unknown): string[] | undefined {
  if (val === undefined) return undefined;
  if (Array.isArray(val)) return val.map((x) => String(x).trim()).filter(Boolean);
  if (typeof val === "string") {
    let trimmed = val.trim();
    if (!trimmed) return undefined;
    if (trimmed.startsWith("[")) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) return parsed.map((x) => String(x).trim()).filter(Boolean);
      } catch {
        // Recover from Windows cmd/PowerShell stripping inner double quotes inside `[a, b, c]`
        trimmed = trimmed.slice(1, trimmed.endsWith("]") ? -1 : undefined);
      }
    }
    return trimmed
      .split(",")
      .map((s) => s.trim().replace(/^["']|["']$/g, "").trim())
      .filter(Boolean);
  }
  return undefined;
}

const ClipSchema = z
  .union([
    z.string(),
    z.object({ x: z.number(), y: z.number(), w: z.number(), h: z.number() }),
  ])
  .optional()
  .describe("CSS selector (e.g. 'canvas') or {x,y,w,h} crop rect (pixels or 0..1 normalized).");

const RuleSchema = z.object({
  when: z.string(),
  do: z.record(z.any()),
  min_conf: z.number().optional(),
  yield: z.boolean().optional(),
  cooldown_ms: z.number().optional(),
});

const PlayShape = {
  rules: z
    .union([z.array(RuleSchema), z.string()])
    .optional()
    .describe("Playbook rules array, '@file' path, JSON string, or DSL ('<when> => hold:w ; <when2> => yield')."),
  rules_file: z.string().optional().describe("Path to a JSON playbook file containing a rules array."),
  steps: z.number().optional().describe("Max decision ticks (1-200, default 30)."),
  max_ms: z.number().optional().describe("Max burst duration in ms (200-30000, default 6000)."),
  interval_ms: z.number().optional().describe("Loop interval in ms (50-2000, default 100)."),
  min_conf: z.number().optional().describe("Minimum Gate confidence (0-1, default 0.45)."),
  yield_on_low_conf: z.number().optional().describe("Stop after N consecutive low-confidence ticks."),
  stop_if: z.string().optional().describe("Visual label (vision) or declarative statement (text_selector) that stops the burst."),
  stop_conf: z.number().optional().describe("Confidence threshold for stop_if (default 0.65)."),
  stop_check_every: z.number().optional().describe("Evaluate text stop_if every N ticks (default 1)."),
  clip: ClipSchema,
  text_selector: z.string().optional().describe("Optional DOM selector to evaluate via Gate text NLI instead of vision."),
  focus: z.union([z.string(), z.boolean()]).optional().describe("Selector to focus before burst, or false to skip."),
  quality: z.number().optional().describe("JPEG quality (25-95, default 65)."),
};

const DecideShape = {
  choices: z.union([z.array(z.string()), z.string()]).optional().describe("2-64 candidate labels."),
  ask: z.string().optional().describe("Declarative claim (text_selector) or visual phrase (vision) for Gate yesNo."),
  levels: z.union([z.array(z.string()), z.string()]).optional().describe("2-64 ordered rubric levels."),
  clip: ClipSchema,
  text_selector: z.string().optional().describe("Optional DOM selector for text NLI instead of vision."),
  quality: z.number().optional().describe("JPEG quality (25-95, default 65)."),
};

const ActShape = {
  type: z.enum(["hold", "tap", "click", "mouse_hold", "drag", "look", "idle", "yield"]).describe("Input action kind."),
  keys: z.union([z.array(z.string()), z.string()]).optional().describe("Keys for tap/hold."),
  button: z.enum(["left", "right", "middle"]).optional(),
  x: z.number().optional(),
  y: z.number().optional(),
  x1: z.number().optional(),
  y1: z.number().optional(),
  x2: z.number().optional(),
  y2: z.number().optional(),
  dx: z.number().optional(),
  dy: z.number().optional(),
  steps: z.number().optional(),
  hold_ms: z.number().optional(),
  focus: z.union([z.string(), z.boolean()]).optional(),
};

function buildAction(a: any): GameAction {
  const keys = parseListArg(a.keys) ?? [];
  switch (a.type) {
    case "hold":
      if (!keys.length) throw new Error("hold action requires non-empty keys");
      return { type: "hold", keys };
    case "tap":
      if (!keys.length) throw new Error("tap action requires non-empty keys");
      return { type: "tap", keys, hold_ms: a.hold_ms };
    case "click":
      return { type: "click", button: a.button, x: a.x, y: a.y, hold_ms: a.hold_ms };
    case "mouse_hold":
      return { type: "mouse_hold", button: a.button, x: a.x, y: a.y };
    case "drag":
      if (a.x1 == null || a.y1 == null || a.x2 == null || a.y2 == null) {
        throw new Error("drag requires x1, y1, x2, y2");
      }
      return { type: "drag", x1: a.x1, y1: a.y1, x2: a.x2, y2: a.y2, button: a.button, steps: a.steps };
    case "look":
      if (a.dx == null || a.dy == null) throw new Error("look requires dx and dy");
      return { type: "look", dx: a.dx, dy: a.dy, steps: a.steps };
    case "idle":
      return { type: "idle" };
    case "yield":
      return { type: "yield" };
    default:
      throw new Error(`unsupported action type: ${a.type}`);
  }
}

async function runDecide(sess: any, args: any, defaultQuality?: number) {
  const gate = await getGate();
  let frame: { buffer: Buffer; base64: string } | null = null;
  let payload: string | Buffer;

  if (args.text_selector) {
    payload = await readSelectorText(sess, args.text_selector);
  } else {
    frame = await captureFrame(sess, { quality: args.quality ?? defaultQuality, clip: args.clip as ClipSpec | undefined });
    payload = frame.buffer;
  }

  let result: any;
  const choices = parseListArg(args.choices);
  const levels = parseListArg(args.levels);

  if (args.ask) {
    result = { mode: "yes_no", ...gate.yesNo(payload, args.ask) };
  } else if (levels?.length) {
    result = { mode: "score", ...gate.score(payload, levels) };
  } else if (choices?.length) {
    result = { mode: "decide", ...gate.decide(payload, choices) };
  } else {
    throw new Error("provide one of: choices, ask, or levels");
  }

  return { result, frame };
}

async function runSingleAction(sess: any, args: any) {
  const vp = await getViewport(sess);
  await focusTarget(sess, args.focus);
  const act = buildAction(args);
  const input = new InputController();
  try {
    await input.exec(sess, act, vp);
    if (act.type === "hold" || act.type === "mouse_hold") {
      await new Promise((r) => setTimeout(r, Math.min(5000, Math.max(20, args.hold_ms ?? 300))));
    }
  } finally {
    await input.releaseAll(sess).catch(() => {});
  }
  return { ok: true, action: act.type, viewport: { width: vp.width, height: vp.height } };
}

const runCommand = defineCommand({
  name: "run",
  description: "Run a bounded real-time Gate v2.0 vision/NLI playbook loop and stream transition-only progress lines to stdout.",
  usage: "weavetab plugin use gamer run --rules \"clear path => hold:w ; menu visible => yield\" [--clip canvas] [--steps 30] [--stop_if \"pause menu\"]",
  requiresSession: true,
  schema: {
    ...PlayShape,
    save_frame: z.string().optional().describe("Optional path to save the final JPEG frame."),
  },
  handler: async (args: any, ctx: any) => {
    const res = await runPlaybook(
      sessOf(ctx),
      { ...args, rules: parseRules(args.rules, args.rules_file), return_frame: false },
      {
        attachSigint: true,
        defaultConfig: ctx?.config,
        onLine: (line) => process.stdout.write(line + "\n"),
      }
    );
    return res;
  },
});

const decideCommand = defineCommand({
  name: "decide",
  description: "Capture a single frame (or selector text) and evaluate Gate v2.0 decide, yes/no, or ordered score.",
  usage: "weavetab plugin use gamer decide --choices \"label1,label2\" | --ask \"declarative claim\" | --levels \"low,high\" [--clip canvas]",
  requiresSession: true,
  schema: {
    ...DecideShape,
    save_frame: z.string().optional().describe("Optional path to write the captured JPEG frame."),
  },
  handler: async (args: any, ctx: any) => {
    const { result, frame } = await runDecide(sessOf(ctx), args, ctx?.config?.jpegQuality);
    if (args.save_frame && frame) {
      const abs = path.resolve(args.save_frame);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, frame.buffer);
      result.saved_frame = abs;
    }
    return result;
  },
});

const actCommand = defineCommand({
  name: "act",
  description: "Dispatch an immediate CDP keyboard, mouse, drag, or camera-look action on the active tab or Electron window.",
  usage: "weavetab plugin use gamer act --type tap|hold|click|mouse_hold|drag|look --keys \"w\"",
  requiresSession: true,
  schema: ActShape,
  handler: async (args: any, ctx: any) => runSingleAction(sessOf(ctx), args),
});

export const gamerPlugin = definePlugin({
  name: "@weavetab/plugin-gamer",
  version: "1.0.0",
  description:
    "Local-vision real-time controller powered by Weavetab Gate v2.0 — CLI-first bounded burst playbooks, MCP parity, and universal CDP inputs.",
  instructions:
    "Two-tier Planner-Actor control via Gate v2.0 local ONNX (~8-12 Hz CPU, zero tokens):\n" +
    "1. Prefer CLI `weavetab plugin use gamer run --rules \"when1 => hold:w ; when2 => yield\"` (or `--rules_file playbook.json`) for live stdout streaming without context bloat. Use MCP `gamer_play` when you want the final JPEG frame inline.\n" +
    "2. Keep vision `when`/`stop_if` labels short & visual (e.g. 'red warning box', 'white pause menu'); use declarative statements for `text_selector` NLI (`ask`/`stop_if`).\n" +
    "3. Calibrate labels with `gamer_decide` / `decide`; dispatch manual inputs (`hold`, `tap`, `click`, `drag`, `look`) with `gamer_act` / `act`.",
  defaultConfig: {
    defaultIntervalMs: 100,
    defaultSteps: 30,
    minConfidence: 0.45,
    jpegQuality: 65,
  },
  permissions: {
    cdp: {
      evaluate: true,
      screenshot: true,
      input: true,
      reason:
        "Captures fast viewport/selector screenshots, reads optional HUD text or canvas focus/pointer-lock state, and dispatches keyboard/mouse/drag/camera inputs.",
    },
    tools: {
      add: true,
      reason: "Registers gamer_play, gamer_decide, and gamer_act MCP tools.",
    },
    commands: {
      add: true,
      reason: "Registers run, decide, and act CLI commands with live transition streaming.",
    },
    prompts: {
      add: true,
      reason: "Registers the /gamer_playbook prompt utility.",
    },
    config: {
      read: true,
      write: true,
      reason: "Reads default burst interval, step budget, confidence threshold, and JPEG quality.",
    },
  },
  commands: [runCommand, decideCommand, actCommand],

  async onLoad(ctx: PluginContext): Promise<void> {
    const defaultCfg = ctx.config;

    ctx.mcp.registerTool(
      defineTool({
        name: "gamer_play",
        description:
          "Runs a bounded ~8-12 Hz local Gate v2.0 vision/NLI playbook loop and returns compacted transitions plus an optional final JPEG frame for re-planning.",
        requiresSession: true,
        schema: {
          ...PlayShape,
          return_frame: z.boolean().optional().describe("Attach final JPEG frame inline (default true)."),
        },
        handler: async (args: any, rawCtx: any) => {
          const returnFrame = args.return_frame !== false;
          const res = await runPlaybook(
            sessOf(rawCtx),
            { ...args, rules: parseRules(args.rules, args.rules_file), return_frame: returnFrame },
            { defaultConfig: rawCtx?.config ?? defaultCfg }
          );
          const { last_frame_base64, ...summary } = res;
          const content: Array<{ type: string; text?: string; data?: string; mimeType?: string }> = [
            { type: "text", text: JSON.stringify(summary, null, 2) },
          ];
          if (returnFrame && last_frame_base64) {
            content.push({ type: "image", data: last_frame_base64, mimeType: "image/jpeg" });
          }
          return { content };
        },
      })
    );

    ctx.mcp.registerTool(
      defineTool({
        name: "gamer_decide",
        description:
          "Evaluates a single live frame (or selector text) using Gate v2.0 decide, yesNo, or score without burning LLM vision tokens.",
        requiresSession: true,
        schema: {
          ...DecideShape,
          return_frame: z.boolean().optional().describe("Attach captured JPEG frame inline (default false)."),
        },
        handler: async (args: any, rawCtx: any) => {
          const { result, frame } = await runDecide(sessOf(rawCtx), args, rawCtx?.config?.jpegQuality ?? defaultCfg?.jpegQuality);
          const content: Array<{ type: string; text?: string; data?: string; mimeType?: string }> = [
            { type: "text", text: JSON.stringify(result, null, 2) },
          ];
          if (args.return_frame && frame) {
            content.push({ type: "image", data: frame.base64, mimeType: "image/jpeg" });
          }
          return { content };
        },
      })
    );

    ctx.mcp.registerTool(
      defineTool({
        name: "gamer_act",
        description: "Dispatches an immediate keyboard, mouse click/hold, drag, or pointer-lock look input via CDP.",
        requiresSession: true,
        schema: ActShape,
        handler: async (args: any, rawCtx: any) => {
          const out = await runSingleAction(sessOf(rawCtx), args);
          return { content: [{ type: "text", text: JSON.stringify(out, null, 2) }] };
        },
      })
    );

    ctx.mcp.registerPrompt(
      definePrompt({
        name: "gamer_playbook",
        description:
          "Inspect viewport dimensions and active canvas bounds, then guide writing a Playbook rule set for CLI `run` or MCP `gamer_play`.",
        arguments: {
          goal: z.string().optional().describe("Short description of the interactive task or mission"),
        },
        handler: async (args: { goal?: string }, rawCtx: any) => {
          const sess = sessOf(rawCtx);
          const vp = await getViewport(sess);
          return [
            `Goal: ${args.goal || "interactive control"}`,
            `Viewport: ${vp.width}x${vp.height}`,
            `1. Calibrate short visual labels with gamer_decide (or \`weavetab plugin use gamer decide --clip canvas --choices "a,b"\`).`,
            `2. Run live bursts via CLI \`weavetab plugin use gamer run --rules "a => hold:w ; b => yield" --clip canvas\` or MCP \`gamer_play\`.`,
            `3. Supported do.type values: hold, tap, click, mouse_hold, drag, look, idle, yield.`,
          ].join("\n");
        },
      })
    );

    ctx.logger?.info("@weavetab/plugin-gamer v1.0.0 loaded");
  },
});

export default gamerPlugin;
export const plugin = gamerPlugin;
