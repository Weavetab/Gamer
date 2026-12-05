# @weavetab/plugin-gamer

Official Weavetab local-vision real-time controller plugin powered by **Weavetab Gate v2.0** (`@weavetab/gate`).

Splits real-time interactive control into two tiers:
- **AI Agent (LLM Planner)**: Sets mission goals, defines custom `when -> do` Playbooks, reads compact transition timelines and optional final screenshots, and re-plans between bursts.
- **Gate v2.0 (Local Actor, ~8–12 Hz CPU)**: Captures fast CDP JPEG frames (full viewport, pixel/normalized rect, or selector crop) or HUD text, scores choices/guards locally on CPU with zero LLM tokens, and dispatches keyboard, mouse, drag, or pointer-lock camera inputs across browser tabs and Electron apps.

> **Local Execution & Model Notice:** Installing `@weavetab/plugin-gamer` installs **`@weavetab/gate`** (native Rust + ONNX Runtime binding) and runs decision inference **locally on your computer's CPU**. On first use per modality, `@weavetab/gate` lazily downloads and caches quantized INT8 ONNX weights (`~24.7 MB` vision, `~61.3 MB` text; `~86 MB` combined, Apache-2.0 / MIT derived weights) to `~/.cache/weavetab-gate/` (or `%LOCALAPPDATA%\weavetab-gate`, overridable via `WEAVETAB_GATE_CACHE`). All screenshots, text, and decisions stay local on your machine. Uses Chrome DevTools Protocol (`cdp.screenshot`, `cdp.input`, `cdp.evaluate`) — use only on sites, games, or apps you own or have permission to automate.

## Install

```bash
npm install @weavetab/plugin-gamer
```

Requires Node.js `>=20.19.0` and `@weavetab/sdk ^2.6.4`.

## CLI Commands (Recommended for Live Streaming)

`weavetab plugin use gamer run` prints one compact line only when the active state or action changes (plus a 2 s heartbeat when unchanged), avoiding context bloat. Both compact shell-safe DSL shorthand and `--rules_file` / JSON work out of the box:

```bash
weavetab plugin use gamer run \
  --rules "clear green field => hold:w ; red warning box => tap:Space" \
  --clip canvas \
  --steps 40 \
  --stop_if "white pause menu"

# or load from JSON file:
weavetab plugin use gamer run --rules_file playbook.json --clip canvas --save_frame last.jpg
```

Single-frame calibration & direct input:

```bash
weavetab plugin use gamer decide --choices "ready to act,waiting,menu open" --clip canvas
weavetab plugin use gamer act --type drag --x1 0.35 --y1 0.72 --x2 0.35 --y2 0.52
```

## MCP Tools

| Tool | Purpose |
|---|---|
| `gamer_play` | Run a bounded real-time Playbook burst; returns RLE transitions + optional inline JPEG frame (`return_frame: true`). |
| `gamer_decide` | Evaluate one frame or `text_selector` with Gate `decide`, `yesNo`, or `score`. |
| `gamer_act` | Execute an immediate input (`hold`, `tap`, `click`, `mouse_hold`, `drag`, `look`, `idle`, `yield`). |

Prompt utility: `/gamer_playbook` inspects viewport and canvas geometry and scaffolds Playbook rules.

## Playbook Action Vocabulary

- `hold`: `{ "type": "hold", "keys": ["w", "Shift"] }` — diffed continuous holds across matching ticks, automatically released on exit or interruption.
- `tap`: `{ "type": "tap", "keys": ["Space"], "hold_ms": 50 }`
- `click`: `{ "type": "click", "button": "left", "x": 0.5, "y": 0.5, "hold_ms": 35 }` (`0..1` normalized or pixel coords)
- `mouse_hold`: `{ "type": "mouse_hold", "button": "left", "x": 0.5, "y": 0.5 }`
- `drag`: `{ "type": "drag", "x1": 0.2, "y1": 0.8, "x2": 0.2, "y2": 0.5, "steps": 6 }`
- `look`: `{ "type": "look", "dx": 120, "dy": 0, "steps": 4 }` (dispatches `movementX`/`movementY` under Pointer Lock or CDP `mouseMoved`)
- `idle` / `yield`: releases active holds; `yield` ends the burst immediately to hand control back to the LLM.

## Development

```bash
npm install
npm run typecheck
npm run build
npm test
npm run preflight
```

## License

Apache-2.0, see [LICENSE](LICENSE).
