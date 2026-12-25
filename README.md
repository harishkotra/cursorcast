# CursorCast

Talk to your browser, an agent drives the tab, and every run records a scrubbable replay with a public link.

![CursorCast live run](screenshots/live.png)

> The viral unit is the replay URL, not the demo video: someone runs a task, copies `/r/<id>`, and posts *"my agent filed this in 41 seconds — watch it."*

Skydive and its clones take over your desktop. CursorCast takes over a **tab**: it launches a real Chromium on the server, streams the page to you over WebSocket via CDP screencast (`Page.startScreencast`, every frame acked), and drives it with an AI SDK 7 tool loop (`navigate`, `snapshot`, `click`, `type`, `key`, `scroll`, `wait`, `finish`). Every frame and every action is written to `runs/<id>.json`, so the replay at `/r/<id>` plays anywhere — no live browser, no API key.

## Quickstart

```bash
npm install
npx playwright-core install chromium   # one-time browser download
npm run build
npm start                              # app on http://localhost:8787 (dev: `npm run dev` → :5173 + :8787)
```

Open the page, pick a seeded task chip (or type your own), hit **Run**. Set your model in the settings panel first — **Test connection** makes one real call and shows the real error. Defaults to Particle (`deepseek-v4.1-flash`); one-click presets for LM Studio, Ollama, and Gemini included.

## Fork notes

- **Swap the sites:** edit `config/targets.json` (allowlist), or add one URL at a time from the *Add site* box in the UI. Anything not allowlisted is refused, and `/login`, `/signin`, `/checkout`, `/pay`, `bank`, `mail.google`, and password-field pages are hard-blocked by rule name.
- **Swap the model:** any OpenAI-compatible `/chat/completions` endpoint — base URL + key + model in the settings panel, persisted to `localStorage`, sent per-request in the `x-model-config` header. Nothing is hardcoded or committed.
- **Point it at your own site:** allowlist your domain, add a task chip in `src/App.tsx` (`SEED_TASKS`), done. Seeded tasks today: Wikipedia/Hampi, Hacker News top story, DailyBuild "Agent Office" day number, Hyderabad high via wttr.in.

## How it works

- **Transport:** one Chromium per run (1280×800, fresh context, no carried cookies), CDP screencast JPEG q60 `everyNthFrame: 2`, frames pushed live and kept (last 900) in the run record. The action ribbon is one monospace line per tool call, streamed as it happens; the cursor ring draws from real click coordinates.
- **Agent loop:** Vercel AI SDK 7 `ToolLoopAgent` (`temperature 0.2`, `isStepCount(25)` + `hasToolCall('finish')`), max 25 tool calls, hard 90s wall clock. `snapshot()` (a real accessibility/role scan with boxes + visible text) is required before `click`/`type` and after every navigation — enforced in code, not just the prompt.
- **Replay:** `runs/<id>.json` is the artifact: frames, timestamped actions, claim, steps, wall clock. The replay page has a timeline scrubber with per-action ticks and ←/→ frame stepping. Opening `/r/<id>` in a fresh incognito window plays it with zero model calls.

## Verification (real numbers from the build run, local Ollama `qwen3:8b`)

`node scripts/verify.mjs "<task>" [model] [baseUrl]` drives a real run and prints steps, wall clock, frame count, and a frame-40-vs-300 honesty check. All four seeded tasks succeeded:

| Task | Claim | Steps | Wall clock | Frames |
|---|---|---|---|---|
| Wikipedia / Hampi (`yzr8w1of`) | "Hampi was founded as a city in 1336" | 3 | 58s | 900 (capped) |
| Hacker News top story, run 1 (`7ig6cpzl`) | "The Grug Brained Developer" | 3 | 43s | 2 (page static between actions) |
| Hacker News top story, run 2, 140s later (`vn23gbhc`) | "The title of the top story is 'The Grug Brained Developer'" | 3 | 40s | 2 — front page unchanged in that window; both runs read page title "Hacker News" |
| DailyBuild Agent Office (`kxy597zg`) | **Day 54** | 5 | 78s | 74 |
| Weather Hyderabad (`t4g4l85h`) | "▲ 28°" (matches wttr.in `maxtempC`) | 3 | 31s | 3 |

- **Replay honesty:** frame 40 vs frame 300 on the Wikipedia run are different images; on the DailyBuild run the frames around the `navigate` and `type` action ticks change exactly at those ticks (snapshot/finish are non-visual, so no paint change — as expected).
- **Blocked target:** `https://mail.google.com` refused before any navigation — `blocked:mail.google`, run `qjzgkkg1`.
- **STOP latency:** 6ms server-side click→browser-closed (`killMs` in run `gsuw3br8`); 61ms click→UI pill.
- **Incognito replay:** fresh browser profile, `localStorage` empty, page opened at `/r/kxy597zg` — canvas rendered, arrow-key stepping changed frames, **zero** model/network calls to any LLM endpoint.
- **Test connection:** Particle preset with no key returns the real `401 Missing or invalid bearer credential`; Ollama preset returns 200.

Committed evidence runs: `kxy597zg` (Day 54), `t4g4l85h` (weather), `vn23gbhc` (HN). The 900-frame Wikipedia recording (`yzr8w1of`, ~143MB) is reproducible locally with the verify script but too large to commit. Screenshots: `screenshots/live.png`, `screenshots/replay.png`.

See `docs/launch-drafts.md` for the blog / X / Peerlist drafts built around the replay link concept.

## States & guardrails

`idle → launching → acting → finished | refused | stopped | error`, always with the real reason. A visible STOP button kills the browser server-side (`browser.close()` + abort). No fake progress bars, no skeleton loaders.

---

Built By [Harish Kotra](https://harishkotra.me) · [Checkout my other builds](https://dailybuild.xyz)
