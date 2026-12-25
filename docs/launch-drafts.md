# Launch drafts — CursorCast

All three drafts are built around the one link that matters: a replay URL (`/r/<id>`)
that plays the run with no browser and no API key. Fill in the live `<replay-link>`,
step count, and wall clock from your best `runs/*.json` before posting.

## Blog (short post)

**Title: CursorCast — the demo is a link, not a video**

Skydive proved people want to talk to their computer. But a desktop agent's demo is a
screen recording you have to trust. I built the browser-native version: CursorCast
drives a real Chromium tab on a server, streams it to you, and records every frame
plus every action into a single JSON file.

The run page is the product. Hit Run, watch the agent work in the live view with a
one-line-per-decision action ribbon, and when it finishes you get a replay link —
scrubbable timeline, per-action ticks, arrow-key stepping — that anyone can open
without an API key. My agent found the "Agent Office" build on DailyBuild and read
its day number in 78s (5 steps). Watch it here: <replay-link>

Guardrails are code, not vibes: an allowlist in `config/targets.json`, hard refusals
for login/checkout/bank/mail and password fields (named by rule), a 90-second wall
clock, and a STOP button that kills the browser in 6ms. Open source, TypeScript
only, bring any OpenAI-compatible model. Fork notes in the README: swap the sites,
swap the model, point it at your own site.

## X (thread starter / single post)

I built CursorCast: talk to your browser, an agent drives the tab, and every run
becomes a shareable replay link. No install, no desktop takeover — just Chromium on a
server + a scrubbable recording. Watch my agent read today's HN top story live:
<replay-link>

Visited Wikipedia and read Hampi's founding year (1336) in 58s — replay: <replay-link>

It refuses login/checkout/mail pages by rule name, needs a real snapshot before every
click, and the replay plays with zero API key. Repo: <repo-link>

## Peerlist

**CursorCast — browser agent with shareable replay links**

Built a browser-native agent (Vite/React + Hono + Playwright + AI SDK 7) that drives
a real Chromium tab via CDP screencast and records every run to `runs/<id>.json`.
The recording is the artifact: `/r/<id>` gives anyone a scrubbable replay with
per-action ticks — no live browser, no API key.

Highlights: snapshot-before-click enforced in code, allowlist + hard block rules
(login, checkout, bank, mail.google, password fields), 90s wall clock, measured STOP
latency, bring-your-own OpenAI-compatible model (Particle/LM Studio/Ollama/Gemini
presets). Seeded tasks: Wikipedia, Hacker News, DailyBuild, weather.

Replay example: <replay-link>
