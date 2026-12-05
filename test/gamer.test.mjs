import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function makeFakeSession({ vp = { w: 1000, h: 500, zoom: 1 }, pointerLocked = false, canvasRect = { x: 100, y: 50, w: 800, h: 400 } } = {}) {
  const events = [];
  let frameSeq = 0;
  let clipQueries = 0;
  const sess = {
    events,
    get clipQueries() {
      return clipQueries;
    },
    Page: {
      async getLayoutMetrics() {
        return {
          cssLayoutViewport: { clientWidth: vp.w, clientHeight: vp.h },
          cssVisualViewport: { zoom: vp.zoom ?? 1 },
        };
      },
      async captureScreenshot(opts) {
        frameSeq++;
        events.push({ kind: "screenshot", clip: opts.clip ?? null, quality: opts.quality });
        return { data: Buffer.from(`frame-${frameSeq}`).toString("base64") };
      },
    },
    Input: {
      async dispatchKeyEvent(ev) {
        events.push({ kind: "key", ...ev });
      },
      async dispatchMouseEvent(ev) {
        events.push({ kind: "mouse", ...ev });
      },
    },
    Runtime: {
      async evaluate({ expression }) {
        if (expression.includes("pointerLockElement) &&")) return { result: { value: undefined } };
        if (expression.includes("Boolean(document.pointerLockElement)")) return { result: { value: pointerLocked } };
        if (expression.includes("mousemove")) {
          events.push({ kind: "pointerLockMove", expression });
          return { result: { value: undefined } };
        }
        if (expression.includes("getBoundingClientRect") && expression.includes('"canvas"')) {
          clipQueries++;
          return { result: { value: canvasRect } };
        }
        if (expression.includes("innerText || el.textContent")) {
          return { result: { value: "HP: 80 Status: active" } };
        }
        return { result: { value: null } };
      },
    },
  };
  return sess;
}

test("package.json and weavetab.json match @weavetab/plugin-gamer v2.0.0 contract", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, "package.json"), "utf8"));
  const manifest = JSON.parse(fs.readFileSync(path.join(rootDir, "weavetab.json"), "utf8"));

  assert.equal(pkg.name, "@weavetab/plugin-gamer");
  assert.equal(pkg.version, "1.0.0");
  assert.equal(pkg.dependencies["@weavetab/gate"], "^2.0.0");
  assert.equal(pkg.dependencies["@weavetab/sdk"], "^2.6.4");
  assert.equal(pkg.engines.node, ">=20.19.0");

  assert.equal(manifest.name, "@weavetab/plugin-gamer");
  assert.equal(manifest.displayName, "Gamer");
  assert.equal(manifest.version, undefined);
  assert.equal(manifest.id, undefined);
  assert.equal(manifest.agentsMd, undefined);
  assert.ok(manifest.instructions.length >= 20 && manifest.instructions.length <= 3200);

  assert.equal(manifest.permissions.cdp.screenshot, true);
  assert.equal(manifest.permissions.cdp.input, true);
  assert.equal(manifest.permissions.cdp.evaluate, true);
  assert.equal(manifest.permissions.tools.add, true);
  assert.equal(manifest.permissions.commands.add, true);
  assert.equal(manifest.permissions.prompts.add, true);

  assert.deepEqual(
    manifest.commands.map((c) => c.name),
    ["run", "decide", "act"]
  );
  assert.deepEqual(
    manifest.tools.map((t) => t.name),
    ["gamer_play", "gamer_decide", "gamer_act"]
  );
  for (const cmd of manifest.commands) {
    assert.equal(cmd.requiresSession, true);
    assert.ok(cmd.parameters && cmd.parameters.type === "object");
  }
  for (const tool of manifest.tools) {
    assert.equal(tool.requiresSession, true);
    assert.ok(tool.inputSchema && tool.inputSchema.type === "object");
  }
});

test("@weavetab/gate native binding resolves cleanly", async () => {
  const mod = await import("@weavetab/gate");
  assert.equal(typeof mod.Gate, "function");
});

test("InputController diffs held keys, handles drag/look, and releases all on cleanup", async () => {
  const { InputController, resolvePoint } = await import("../dist/input.js");
  assert.deepEqual(resolvePoint(0.5, 0.25, { width: 1000, height: 400 }), { x: 500, y: 100 });
  assert.deepEqual(resolvePoint(320, 180, { width: 1000, height: 400 }), { x: 320, y: 180 });

  const sess = makeFakeSession();
  const ctrl = new InputController();
  const vp = { width: 1000, height: 500 };

  await ctrl.exec(sess, { type: "hold", keys: ["w"] }, vp);
  await ctrl.exec(sess, { type: "hold", keys: ["w", "Space"] }, vp);
  await ctrl.exec(sess, { type: "hold", keys: ["w"] }, vp);
  await ctrl.releaseAll(sess);

  const keyEvents = sess.events.filter((e) => e.kind === "key");
  // Expected: w down -> Space down (no duplicate w) -> Space up -> w up
  assert.deepEqual(
    keyEvents.map((e) => `${e.code}:${e.type}`),
    ["KeyW:keyDown", "Space:keyDown", "Space:keyUp", "KeyW:keyUp"]
  );

  sess.events.length = 0;
  await ctrl.exec(sess, { type: "drag", x1: 0.2, y1: 0.8, x2: 0.2, y2: 0.4, steps: 2 }, vp);
  const drags = sess.events.filter((e) => e.kind === "mouse");
  assert.equal(drags[0].type, "mouseMoved");
  assert.equal(drags[1].clickCount, 1);
  assert.equal(drags[1].x, 200);
  assert.equal(drags[1].y, 400);
  assert.equal(drags[drags.length - 1].y, 200);

  const lockSess = makeFakeSession({ pointerLocked: true });
  await ctrl.exec(lockSess, { type: "look", dx: 40, dy: -20, steps: 2 }, vp);
  const lockMoves = lockSess.events.filter((e) => e.kind === "pointerLockMove");
  assert.equal(lockMoves.length, 2);
});

test("resolveClip scales normalized rects, query rects, and zoom", async () => {
  const { resolveClip } = await import("../dist/gate.js");
  const sess = makeFakeSession({ canvasRect: { x: 50, y: 40, w: 600, h: 300 } });
  const vp = { width: 1000, height: 500, zoom: 1 };

  assert.deepEqual(await resolveClip(sess, { x: 0.1, y: 0.2, w: 0.5, h: 0.4 }, vp), {
    x: 100,
    y: 100,
    width: 500,
    height: 200,
    scale: 1,
  });

  assert.deepEqual(await resolveClip(sess, "canvas", vp), {
    x: 50,
    y: 40,
    width: 600,
    height: 300,
    scale: 1,
  });

  const zoomedVp = { width: 2000, height: 966, zoom: 0.8 };
  assert.deepEqual(await resolveClip(sess, "canvas", zoomedVp), {
    x: 40,
    y: 32,
    width: 480,
    height: 240,
    scale: 1,
  });
});

test("runPlaybook compacts RLE transitions, streams transitions only, and stops on yield/stop_if", async () => {
  const { runPlaybook } = await import("../dist/loop.js");
  const sess = makeFakeSession();
  const lines = [];
  let callN = 0;

  const mockGate = {
    decide(_input, choices) {
      callN++;
      const choice = callN <= 3 ? choices[0] : choices[1];
      return {
        choice,
        confidence: 0.85,
        scores: choices.map((label) => ({ label, score: label === choice ? 0.85 : 0.15 })),
        cached: false,
        latencyMs: 5,
      };
    },
    yesNo() {
      return { answer: false, probability: 0.1, confidence: 0.9, cached: false, latencyMs: 4 };
    },
    score() {
      throw new Error("unused");
    },
  };

  const out = await runPlaybook(
    sess,
    {
      rules: [
        { when: "path open", do: { type: "hold", keys: ["w"] } },
        { when: "goal reached", do: { type: "yield" }, yield: true },
      ],
      steps: 10,
      interval_ms: 50,
      return_frame: true,
    },
    { gate: mockGate, onLine: (ln) => lines.push(ln) }
  );

  assert.equal(out.stopped_reason, "rule_yield");
  assert.equal(out.ticks, 4);
  assert.equal(out.transitions.length, 2);
  assert.equal(out.transitions[0].ticks, 3);
  assert.equal(out.transitions[0].action, "hold [w]");
  assert.equal(out.transitions[1].ticks, 1);
  assert.equal(out.transitions[1].action, "yield");
  // Only 2 transition lines streamed for 4 ticks!
  assert.equal(lines.length, 2);
  assert.ok(out.last_frame_base64 && out.last_frame_base64.length > 0);
  // Held key 'w' must be released after yield
  const keyUps = sess.events.filter((e) => e.kind === "key" && e.code === "KeyW" && e.type === "keyUp");
  assert.equal(keyUps.length, 1);
});

test("runPlaybook releases held keys on stop_if and supports single-rule + text_selector", async () => {
  const { runPlaybook } = await import("../dist/loop.js");
  const sess = makeFakeSession();
  let tick = 0;

  const mockGate = {
    decide() {
      throw new Error("unused for single-rule");
    },
    yesNo(input, q) {
      assert.equal(typeof input, "string");
      assert.ok(input.includes("HP: 80"));
      if (q.includes("menu")) {
        return { answer: tick >= 2, probability: tick >= 2 ? 0.91 : 0.1, confidence: 0.91, cached: false, latencyMs: 3 };
      }
      tick++;
      return { answer: true, probability: 0.82, confidence: 0.82, cached: false, latencyMs: 3 };
    },
    score() {
      throw new Error("unused");
    },
  };

  const out = await runPlaybook(
    sess,
    {
      rules: [{ when: "player healthy", do: { type: "hold", keys: ["w"] } }],
      text_selector: "#hud",
      stop_if: "pause menu open",
      steps: 10,
      interval_ms: 50,
    },
    { gate: mockGate }
  );

  assert.equal(out.stopped_reason, "stop_if");
  assert.equal(out.ticks, 3);
  const wEvents = sess.events.filter((e) => e.kind === "key" && e.code === "KeyW");
  assert.deepEqual(
    wEvents.map((e) => e.type),
    ["keyDown", "keyUp"]
  );
});

test("runPlaybook enforces cooldown_ms, yield_on_low_conf, and releases keys on error", async () => {
  const { runPlaybook } = await import("../dist/loop.js");
  const sess = makeFakeSession();
  let calls = 0;

  const lowGate = {
    decide() {
      throw new Error("unused");
    },
    yesNo() {
      calls++;
      return { answer: true, probability: 0.2, confidence: 0.8, cached: false, latencyMs: 2 };
    },
    score() {
      throw new Error("unused");
    },
  };

  const lowOut = await runPlaybook(
    sess,
    {
      rules: [{ when: "active state", do: { type: "tap", keys: ["e"] } }],
      min_conf: 0.5,
      yield_on_low_conf: 2,
      interval_ms: 50,
    },
    { gate: lowGate }
  );
  assert.equal(lowOut.stopped_reason, "low_confidence");
  assert.equal(lowOut.ticks, 2);
  assert.equal(calls, 2);

  // Cooldown test
  const sess2 = makeFakeSession();
  const tapGate = {
    decide(_in, choices) {
      return { choice: choices[0], confidence: 0.9, scores: [], cached: false, latencyMs: 1 };
    },
    yesNo() {
      return { answer: false, probability: 0.1, confidence: 0.9, cached: false, latencyMs: 1 };
    },
    score() {
      throw new Error("unused");
    },
  };
  const coolOut = await runPlaybook(
    sess2,
    {
      rules: [
        { when: "action ready", do: { type: "tap", keys: ["e"], hold_ms: 10 }, cooldown_ms: 5000 },
        { when: "other state", do: { type: "idle" } },
      ],
      steps: 3,
      interval_ms: 50,
    },
    { gate: tapGate }
  );
  assert.equal(coolOut.stopped_reason, "steps");
  const taps = sess2.events.filter((e) => e.kind === "key" && e.code === "KeyE" && e.type === "keyDown");
  assert.equal(taps.length, 1);

  // Error mid-loop releases held keys
  const sess3 = makeFakeSession();
  let failCall = 0;
  const errGate = {
    decide(_in, choices) {
      failCall++;
      if (failCall === 2) throw new Error("boom");
      return { choice: choices[0], confidence: 0.9, scores: [], cached: false, latencyMs: 1 };
    },
    yesNo() {
      return { answer: false, probability: 0.1, confidence: 0.9, cached: false, latencyMs: 1 };
    },
    score() {
      throw new Error("unused");
    },
  };
  await assert.rejects(
    runPlaybook(
      sess3,
      {
        rules: [
          { when: "move", do: { type: "hold", keys: ["w"] } },
          { when: "stop", do: { type: "idle" } },
        ],
        steps: 3,
        interval_ms: 50,
      },
      { gate: errGate }
    ),
    /boom/
  );
  assert.deepEqual(
    sess3.events.filter((e) => e.kind === "key" && e.code === "KeyW").map((e) => e.type),
    ["keyDown", "keyUp"]
  );
});

test("parseListArg and parseRules handle Windows quote stripping, DSL shorthand, and files", async () => {
  const os = await import("node:os");
  const { parseListArg } = await import("../dist/index.js");
  const { parseRules } = await import("../dist/loop.js");

  assert.deepEqual(parseListArg("[red warning box, green square field, pause menu]"), [
    "red warning box",
    "green square field",
    "pause menu",
  ]);
  assert.deepEqual(parseListArg('["a","b"]'), ["a", "b"]);

  const dsl = parseRules(
    "path open => hold:w+Space ; hit => tap:e:80 ; menu => click:right:0.5,0.5 ; move => drag:0.2,0.5->0.8,0.5 ; turn => look:90,-20 ; wait => idle ; done => yield"
  );
  assert.equal(dsl.length, 7);
  assert.deepEqual(dsl[0].do, { type: "hold", keys: ["w", "Space"] });
  assert.deepEqual(dsl[1].do, { type: "tap", keys: ["e"], hold_ms: 80 });
  assert.deepEqual(dsl[2].do, { type: "click", button: "right", x: 0.5, y: 0.5 });
  assert.deepEqual(dsl[3].do, { type: "drag", x1: 0.2, y1: 0.5, x2: 0.8, y2: 0.5 });
  assert.deepEqual(dsl[4].do, { type: "look", dx: 90, dy: -20 });
  assert.deepEqual(dsl[5].do, { type: "idle" });
  assert.equal(dsl[6].yield, true);

  const tmpFile = path.join(os.tmpdir(), `gamer-test-${Date.now()}.json`);
  fs.writeFileSync(tmpFile, JSON.stringify([{ when: "ready", do: { type: "idle" } }]));
  try {
    assert.equal(parseRules(`@${tmpFile}`)[0].when, "ready");
    assert.equal(parseRules(undefined, tmpFile)[0].when, "ready");
  } finally {
    fs.unlinkSync(tmpFile);
  }
});

test("vision mode folds stop_if into decide() once and caches selector clip per burst", async () => {
  const { runPlaybook } = await import("../dist/loop.js");
  const sess = makeFakeSession();
  let decideCalls = 0;

  const mockGate = {
    decide(_input, choices) {
      decideCalls++;
      assert.ok(choices.includes("white pause menu"));
      const choice = decideCalls === 2 ? "white pause menu" : "green field";
      return {
        choice,
        confidence: 0.95,
        scores: choices.map((label) => ({ label, score: label === choice ? 0.95 : 0.05 })),
        cached: false,
        latencyMs: 4,
      };
    },
    yesNo() {
      throw new Error("yesNo must not be called in vision stop_if mode");
    },
    score() {
      throw new Error("unused");
    },
  };

  const out = await runPlaybook(
    sess,
    {
      rules: [{ when: "green field", do: { type: "hold", keys: ["w"] } }],
      clip: "canvas",
      stop_if: "white pause menu",
      steps: 5,
      interval_ms: 50,
    },
    { gate: mockGate }
  );

  assert.equal(out.stopped_reason, "stop_if");
  assert.equal(out.ticks, 2);
  assert.equal(sess.clipQueries, 1);
});
