# CursorCast

**Talk to your browser, an agent drives the tab, and every run records a scrubbable replay with a public link.**

![CursorCast live view, mid-run](screenshots/live.png)

> The viral unit is the replay URL, not the demo video. Someone runs a task, copies `/r/<id>`, and posts *"my agent did this in 41 seconds — watch it."* CursorCast makes that link real: best run so far found DailyBuild's "Agent Office" build (**Day 54**) in 78s (`runs/kxy597zg.json`), and the recording plays in a fresh incognito window with **zero** model calls.

Desktop agents (Skydive and its clones) take over your whole machine. CursorCast takes over **one tab**, server-side, with three differences that are the whole product:

1. **No install.** The agent drives a real headless Chromium on the server and streams the page to your browser over WebSocket, so it works identically on any OS and device.
2. **Every run is an artifact.** Page frames + every action with timestamps are written to `runs/<id>.json`. The replay is scrubbable, pausable, steppable with arrow keys, and shareable at `/r/<id>`.
3. **Visible reasoning, thin.** A monospace action ribbon shows one line per decision — `navigate(url="…") -> ok` — streamed live. No wall of chain-of-thought.

![CursorCast replay player](screenshots/replay.png)

<!-- GIF slot: record a short screencast of an HN top-story run (live view + ribbon), then play the replay — save as docs/demo.gif and link it here. -->

---

## Table of contents

- [Features](#features)
- [Tech stack](#tech-stack)
- [Architecture](#architecture)
- [How a run works](#how-a-run-works)
- [Key code, snippet by snippet](#key-code-snippet-by-snippet)
- [Guardrails](#guardrails)
- [Configuration](#configuration)
- [Quickstart](#quickstart)
- [API reference](#api-reference)
- [Project structure](#project-structure)
- [Verification (real numbers)](#verification-real-numbers)
- [Fork & contribute](#fork--contribute)
- [Ideas: features you could add](#ideas-features-you-could-add)
- [Limitations & non-goals](#limitations--non-goals)

## Features

- **Live browser streaming** — CDP `Page.startScreencast` (JPEG, quality 60, `everyNthFrame: 2`) pushed to a `<canvas>` in the client, every frame acknowledged so the stream never stalls. Last 900 frames kept per run (~100ms apart).
- **Real cursor overlay** — a 14px ring (+ fading trail) drawn from the actual pixel coordinates of `click`/`type` actions, not a fake animation.
- **AI SDK 7 tool loop** — `ToolLoopAgent` with 8 tools (`navigate`, `snapshot`, `click`, `type`, `key`, `scroll`, `wait`, `finish`), temperature 0.2, max 25 tool calls, hard 90-second wall clock.
- **Snapshot-before-act, enforced in code** — `click`/`type` called without a fresh `snapshot()` (invalidated on every navigation) return an error string to the model instead of acting blind.
- **Replay player** — timeline scrubber with per-action ticks (green = ok, red = failed), monospace timestamp, frame counter, play/pause, and `←`/`→` single-frame stepping.
- **Shareable links** — `/r/<id>` serves the recording from `runs/<id>.json`. No session, no API key, no live browser needed to watch.
- **Bring your own model** — any OpenAI-compatible `/chat/completions` endpoint, configured per request via the `x-model-config` header, persisted in `localStorage`. Presets: Particle (default), LM Studio, Ollama, Gemini, plus custom base URL. One-click **Test connection** makes one real call and shows the real error.
- **Voice tasks** — "Record a voice task" uses the Web Speech API where supported and degrades cleanly where it isn't.
- **STOP that works** — a visible STOP button aborts the agent and calls `browser.close()` server-side; measured 6ms click→browser-gone.

## Tech stack

| Layer | Choice | Why |
|---|---|---|
| Language | TypeScript everywhere (Node 20+) | One language for client, server, agent loop |
| Client | Vite 6 + React 19 | Fast dev server; production build served by the API server |
| Server | Hono 4 + `@hono/node-server` on `:8787` | Tiny, fast HTTP; one `fetch` handler |
| Browser | `playwright-core` + Chromium | CDP sessions, screencast, input injection; no bundled-driver bloat |
| Agent | Vercel AI SDK 7 (`ai`) — `ToolLoopAgent`, `tool`, `isStepCount`, `hasToolCall` | Current agent/tool-calling API; stop conditions are composable |
| Model access | `@ai-sdk/openai-compatible` (`createOpenAICompatible`) | Any `/chat/completions` endpoint, no vendor SDK, nothing hardcoded |
| Schemas | `zod` | Tool argument schemas the model must satisfy |
| Transport | `ws` (WebSocket) | Frames, actions, status pushed live; events buffered and replayed to late joiners |
| Storage | JSON files on disk (`runs/<id>.json`) | The run record *is* the replay; no database to operate |

## Architecture

```mermaid
flowchart LR
    subgraph Client["Browser (Vite/React)"]
        UI[Task input, chips, settings]
        Canvas[Live canvas + cursor ring]
        Ribbon[Action ribbon]
        Player[Replay player /r/&lt;id&gt;]
    end
    subgraph Server["Node server (Hono, :8787)"]
        API["REST: /api/runs, /api/targets,\n/api/test-connection"]
        WSS["WebSocket hub per run\n(events buffered + replayed)"]
        Guard[Guardrails\nallowlist + block rules]
        Agent["ToolLoopAgent (AI SDK 7)\n8 tools, temp 0.2, 90s cap"]
        Recorder[Run recorder\nframes + actions → runs/&lt;id&gt;.json]
    end
    subgraph Browser["Playwright Chromium (per run)"]
        Page[Page 1280×800]
        CDP["CDP session\nPage.startScreencast"]
    end
    LLM["OpenAI-compatible\n/chat/completions\n(any provider)"]

    UI -- "POST /api/runs\n+ x-model-config header" --> API
    API --> Guard --> Agent
    Agent -- tool calls --> Page
    Agent -- "model calls" --> LLM
    Page -->|jpeg frames| CDP -->|ack every frame| CDP
    CDP -- "{type:frame}" --> Recorder --> WSS
    Agent -- "{type:action/status}" --> Recorder
    WSS --> Canvas & Ribbon
    Recorder --> Player
    UI -. "STOP" .-> API -. "browser.close()" .-> Page
```

**One process owns the browser.** The server launches Chromium per run, runs the agent loop against it, records everything, then closes the browser. Client disconnects never kill a run early — events are buffered in memory per run and replayed to any WebSocket that connects with the run id (this is also what makes the fast "refused before launch" path reliable).

## How a run works

1. You pick a task chip (or type a task, or dictate one). The client POSTs `/api/runs` with the task and an `x-model-config` header `{baseUrl, apiKey, model}` — the server never hardcodes model config.
2. **Preflight:** the task text is scanned for URLs/domains. If a target matches a hard block rule (e.g. `mail.google`), the run is refused *before any browser launches*, with the rule named. See Guardrails.
3. The server launches Chromium (fresh context — **no cookies carried between runs**), opens a CDP session, and starts the screencast. Frames stream to the client as `{type:"frame", t, b64}`, and every frame is acked with `Page.screencastFrameAck` or Chromium stops sending.
4. The `ToolLoopAgent` runs: `navigate` → `snapshot` (the agent's eyes: numbered interactive elements with boxes + visible text, 2000 chars) → `click`/`type` by snapshot id → … → `finish(summary, success)`. Every tool execution immediately emits an `action` event into the ribbon.
5. On finish/refusal/stop/error, the browser closes and the run record is written: `{id, task, startedAt, endedAt, frames, actions, url, model, steps, …}` to `runs/<id>.json`.
6. The live frame becomes the **replay player**. **Copy replay link** gives you `/r/<id>`; opening it anywhere loads exactly that JSON and plays it — no model, no browser automation, no key.

## Key code, snippet by snippet

### 1. Streaming the page: CDP screencast with mandatory acks (`server/index.ts`)

Chromium will not send the next frame until you ack the current one — this is the single most important detail in the whole transport. Register the handler *before* `startScreencast`, and ack in a `finally` so a slow client can never stall the stream:

```ts
const cdp = await ctx.newCDPSession(run.page);
await cdp.send('Page.enable');
cdp.on('Page.screencastFrame', async (ev: { data: string; sessionId: number }) => {
  try {
    const frame = { t: elapsed(run), b64: ev.data };
    run.record.frames.push(frame);
    if (run.record.frames.length > 900) run.record.frames.shift(); // keep last 900
    emit(run, { type: 'frame', ...frame });                       // → WebSocket clients
  } catch {} finally {
    await cdp.send('Page.screencastFrameAck', { sessionId: ev.sessionId }); // or the stream stalls
  }
});
await cdp.send('Page.startScreencast',
  { format: 'jpeg', quality: 60, everyNthFrame: 2, maxWidth: 1280, maxHeight: 800 });
```

Two supporting details learned the hard way: launch Chromium with `--disable-backgrounding-occluded-windows --disable-renderer-backgrounding` (headless pages otherwise stop painting while the model "thinks" between actions), and `page.bringToFront()` after each navigation.

### 2. The agent's eyes: `snapshot()` (`server/index.ts`)

A real scan of the live DOM — interactive elements with roles, accessible names, and bounding boxes, plus visible text — computed in the page, exactly what the model then clicks by id:

```ts
const data = await run.page.evaluate(() => {
  const sel = 'a,button,input,select,textarea,[role="button"],[role="link"],[role="textbox"],[tabindex]';
  const els = [...document.querySelectorAll(sel)]
    .filter((el) => { const r = (el as HTMLElement).getBoundingClientRect();
      return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden'; })
    .slice(0, 120);
  const items = els.map((el, i) => ({
    id: i + 1,
    role: el.getAttribute('role') || (el.tagName === 'A' ? 'link' : …),
    name: (el.getAttribute('aria-label') || el.value || el.innerText || …).trim(),
    box: [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)],
  }));
  return { items, text: document.body.innerText.slice(0, 2000),
           hasPassword: !!document.querySelector('input[type="password"]'), title, url };
});
```

If `hasPassword` is true the run is refused on the spot (`blocked:password-field`) — the guardrail lives in returning code, not in a prompt the model might ignore.

### 3. The agent loop: AI SDK 7 `ToolLoopAgent`

```ts
const provider = createOpenAICompatible({
  name: 'custom', baseURL: cfg.baseUrl, apiKey: cfg.apiKey,   // per-request, never hardcoded
});
const agent = new ToolLoopAgent({
  model: provider(cfg.model),
  instructions: `You are a precise browser driver. One observation, one action.
    Never invent element ids. Never type credentials…`,
  tools: { navigate, snapshot, click, type, key, scroll, wait, finish },
  temperature: 0.2,
  stopWhen: [isStepCount(25), hasToolCall('finish')],        // readable, composable stop conditions
});
await agent.generate({ prompt: task, abortSignal: run.abort.signal }); // STOP / 90s wall clock
```

Each tool is a `tool({ inputSchema: z.object(…), execute })`. The `execute` functions emit the ribbon lines as a side effect (`{type:"action", t, tool, args, ok, note, x?, y?}`), so the UI shows real argument values *while* the run happens — nothing is batched after the fact.

### 4. Guardrails in code (`server/index.ts`)

```ts
const BLOCK_PATTERNS = [
  { rule: 'blocked:mail.google', test: (u) => u.hostname.endsWith('mail.google.com') },
  { rule: 'blocked:/login',      test: (u) => /\/login|\/signin/i.test(u.pathname) },
  { rule: 'blocked:/checkout',   test: (u) => /\/checkout/i.test(u.pathname) },
  { rule: 'blocked:/pay',        test: (u) => /\/pay\b|\/pay\//i.test(u.pathname) },
  { rule: 'blocked:bank',        test: (u) => /bank/i.test(u.hostname + u.pathname) },
  // …anything not matching config/targets.json → blocked:not-allowlisted
];
```

Block rules are checked **before** the allowlist, in three places: task preflight (before launch), every `navigate`, and `snapshot` (password fields). Every refusal names the matched rule in the run record, the ribbon, and the UI.

### 5. Rendering frames + honest replay scrubbing (`src/App.tsx`)

Live frames are drawn straight from the WebSocket; the replay draws from the recorded `frames` array. The scrubber is one range input over frame indices, with an absolutely-positioned tick per action at `action.t / duration`:

```tsx
{record.actions.map((a, i) => (
  <div key={i} className={`tick${a.ok ? '' : ' bad'}`}
       style={{ left: `${(a.t / duration) * 100}%` }} title={`${a.tool} @ ${fmtTime(a.t)}`} />
))}
```

Arrow keys step one frame; space toggles play. Because frames carry the timestamp they were captured at, scrubbing is honest by construction: frame *N* is literally the image that was on screen at that moment, and action ticks sit on the frame where the action visibly happened.

## Guardrails

| Rule | Effect |
|---|---|
| `blocked:mail.google`, `blocked:/login`, `blocked:/signin`, `blocked:/checkout`, `blocked:/pay`, `blocked:bank` | Refused before navigation, rule named |
| `blocked:not-allowlisted` | Host not in `config/targets.json` → refused |
| `blocked:password-field` | Page contains `input[type=password]` → run refused |
| `blocked:invalid-url` | Unparseable URL → refused |
| Fresh browser context per run | No cookies carried between runs |
| 90s wall clock · max 25 tool calls | Hard caps in the loop (`AbortController` + `isStepCount(25)`) |
| STOP button | Aborts the agent and `browser.close()`s mid-run (6ms measured) |

## Configuration

Settings panel (persisted to `localStorage`, sent per-request in the `x-model-config` header):

| Preset | Base URL | Default model |
|---|---|---|
| Particle (default) | `https://api.particle.ai/v1` | `deepseek-v4.1-flash` |
| LM Studio | `http://localhost:1234/v1` | *(your loaded model)* |
| Ollama | `http://localhost:11434/v1` | `qwen3:8b` |
| Gemini | `https://generativelanguage.googleapis.com/v1beta/openai/` | `gemini-2.5-flash` |

…or any custom OpenAI-compatible base URL. **Test connection** performs one real `POST {baseUrl}/chat/completions` and shows the real HTTP status + error string — e.g. the Particle preset with no key honestly returns `401 Missing or invalid bearer credential`.

## Quickstart

```bash
npm install
npx playwright-core install chromium   # one-time Chromium download (~150MB)
npm run build
npm start                              # http://localhost:8787
```

Dev mode (Vite on :5173 with `/api` + `/ws` proxied to the server on :8787):

```bash
npm run dev
```

Seeded tasks you can run immediately: Wikipedia/Hampi founding year, Hacker News top story, DailyBuild "Agent Office" day number, Hyderabad high via wttr.in. Pick a model preset, hit **Test connection**, then **Run**.

Other scripts: `npm run typecheck` (server + client), `node scripts/verify.mjs "<task>" [model] [baseUrl]` (drives a real run and prints steps/wall-clock/frame-honesty), `node scripts/shoot.mjs [runId]` (headless screenshots of live + replay views).

## API reference

| Endpoint | Description |
|---|---|
| `POST /api/runs` | Start a run. Body `{task}`; header `x-model-config: {baseUrl, apiKey, model}`. Returns `{id}` (or immediate `{state:"refused", rule}` from preflight) |
| `GET /api/runs` | Recent run summaries (id, task, state, summary, steps, frames) |
| `GET /api/runs/:id` | Full run record — the replay artifact |
| `POST /api/runs/:id/stop` | Abort + close browser; returns `{killMs}` |
| `GET /api/targets` / `POST /api/targets` | Read / add-one allowlisted site (guardrail-checked) |
| `POST /api/test-connection` | One real chat-completions call; returns `{ok, status, answer}` |
| `WS /ws/:id` | Live stream: `frame`, `action`, `status`, `done` events (buffered, replayed to late joiners). Send `{type:"stop"}` to kill |

Run states: `idle → launching → acting → finished | refused | stopped | error`, always with the real reason.

## Project structure

```
config/targets.json     Allowlist of sites the agent may visit
server/index.ts         Hono API + WebSocket hub + Chromium/CDP transport
                        + guardrails + AI SDK 7 agent loop + run recorder
src/App.tsx             Live view, action ribbon, settings, replay player, /r/<id> page
src/styles.css          Dark single-accent theme (#0B0D10 / #14181D / #7CE7C0 / #FF6B6B)
src/main.tsx            React entry
scripts/verify.mjs      Headless real-run driver + honesty checks
scripts/shoot.mjs       Screenshot capture (live mid-action, replay scrubbed)
runs/<id>.json          Run recordings — the replay artifacts (3 evidence runs committed)
screenshots/            live.png, replay.png (README evidence)
docs/launch-drafts.md   Blog / X / Peerlist drafts
```

## Verification (real numbers)

Measured during the build with a local Ollama `qwen3:8b` (no hosted key was available; the Particle preset was verified to return its real 401):

| Check | Result |
|---|---|
| Wikipedia — Hampi founding year | **1336**, 3 steps, 58s, 900 frames recorded |
| Hacker News top story ×2 (140s apart) | Both runs: title "Hacker News", top story "The Grug Brained Developer" (page unchanged in that window), 3 steps, 43s/40s |
| DailyBuild — Agent Office | **Day 54**, 5 steps, 78s, 74 frames |
| Weather — Hyderabad high | **28°** (matches wttr.in `maxtempC`), 3 steps, 31s |
| Blocked target | `mail.google.com` refused pre-navigation: `blocked:mail.google` |
| STOP latency | **6ms** server-side click→browser-closed; 61ms click→UI |
| Replay honesty | Frame 40 ≠ frame 300 (Wikipedia run); navigate/type ticks align with visible paint changes |
| Incognito replay | Fresh profile, empty `localStorage`, `/r/<id>` plays, arrow-stepping works, **0** LLM network calls |

## Fork & contribute

Forking is three swaps:

1. **Swap the sites** — edit `config/targets.json` (or use the *Add site* box in the UI, one URL at a time). Anything not allowlisted is refused by name.
2. **Swap the model** — any OpenAI-compatible endpoint in the settings panel. The shipped verification used local Ollama (`qwen3:8b`) via the preset; Particle/LM Studio/Gemini are one click away.
3. **Point it at your own site** — add your host to the allowlist, add a task chip in `SEED_TASKS` (`src/App.tsx`), and optionally extend the system prompt's site hints in `server/index.ts`.

Contributing:

1. Fork, branch from `master`, keep changes TypeScript-only and dependency-light (the stack above is deliberate).
2. `npm run dev` for the two-process dev loop (Vite :5173 + Hono :8787); `npm run typecheck` must pass.
3. Verify behavior with a real run, not just types: `node scripts/verify.mjs "<task>" qwen3:8b` prints steps, wall clock, and frame counts. For UI changes, `node scripts/shoot.mjs` regenerates the screenshots.
4. Guardrail changes need a refusal test: add the pattern, then run a task that hits it and confirm the rule name appears in the record.
5. Open a PR describing the change and the real run output (steps/wall-clock/frames) it produced. No fake progress bars, no skeleton loaders pretending to work — if a state isn't real, don't render it.

Good first contributions: a seeded task for a new site, a new preset, or an accessibility-tree-powered `snapshot()` (see below).

## Ideas: features you could add

- **Replay diffing** — open two runs of the same task side by side (e.g. HN top story Monday vs Tuesday) with frame-aligned scrubbing and a claim-diff banner. The twice-run verification above is begging for this UI.
- **Run scheduling / watchers** — cron a task ("HN top story at 9am"), store the claim, and alert when it changes. Reuses the exact same recorder.
- **OG unfurl cards for `/r/<id>`** — server-render a preview image + claim into `<meta og:*>` so replay links look right when pasted into X/Slack/LinkedIn.
- **Frame thinning for storage** — the 900-frame Wikipedia recording is ~143MB. Dedup near-identical frames (perceptual hash) or re-encode to WebM on finish; keep the scrubber honest by storing real timestamps per kept frame.
- **Token/cost accounting** — surface `usage` from each `ToolLoopAgent` step into the run record and ribbon ("step 4 · 1.2k tokens").
- **CDP Accessibility tree snapshots** — complement the DOM scan with `Accessibility.getFullAXTree` for better names/roles on canvas-heavy pages.
- **New tools** — `select(id, value)`, `hover(id)`, `upload` (deliberately excluded so far), `pdf()` export of the final page, `domText(query)` for targeted extraction beyond the 2000-char window.
- **Multi-model fallback** — retry a failed step on a second preset (e.g. fall back from a local 8B to a hosted model) while keeping the 90s budget.
- **Replay annotations** — let viewers pin comments to timestamps/action ticks; pure client-side over the existing JSON.
- **Docker deployment** — one container with Chromium + the server serving `dist/`, so `/r/<id>` is a real public URL (this is *the* growth loop — deploy this one thing).
- **Run search/filter API** — `GET /api/runs?state=finished&q=wiki` over the JSON files; no database needed at this scale.

## Limitations & non-goals

No desktop/OS control, no login flows, no payments, no CAPTCHA solving, no multi-tab, no file downloads, no auth, no database. One run at a time per server process. Voice input is best-effort (Web Speech API). Static HTML pages produce few screencast frames between actions — that's honest CDP behavior, not missing data: frames exist where the page actually paints.

## License

No license file is present yet. If you fork for public use, add one (MIT is the obvious fit) and credit upstream.
