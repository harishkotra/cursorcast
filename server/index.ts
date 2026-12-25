import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { ToolLoopAgent, hasToolCall, isStepCount, tool } from 'ai';
import { chromium, type Browser, type Page } from 'playwright-core';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, type WebSocket } from 'ws';
import { z } from 'zod';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// When built, this file lives in dist-server/server/ — walk up to the repo root.
const repoRoot = fs.existsSync(path.join(root, 'config/targets.json'))
  ? root
  : path.resolve(root, '../..');
const targetsPath = path.join(repoRoot, 'config/targets.json');
const runsDir = path.join(repoRoot, 'runs');
fs.mkdirSync(runsDir, { recursive: true });

const BLOCK_PATTERNS: { rule: string; test: (u: URL) => boolean }[] = [
  { rule: 'blocked:mail.google', test: (u) => u.hostname === 'mail.google.com' || u.hostname.endsWith('mail.google.com') },
  { rule: 'blocked:/login', test: (u) => /\/login|\/signin/i.test(u.pathname) },
  { rule: 'blocked:/signin', test: (u) => /\/signin/i.test(u.pathname) },
  { rule: 'blocked:/checkout', test: (u) => /\/checkout/i.test(u.pathname) },
  { rule: 'blocked:/pay', test: (u) => /\/pay\b|\/pay\//i.test(u.pathname) },
  { rule: 'blocked:bank', test: (u) => /bank/i.test(u.hostname + u.pathname) },
];

type Target = { url: string; label: string };
function loadTargets(): Target[] {
  try { return JSON.parse(fs.readFileSync(targetsPath, 'utf8')) as Target[]; } catch { return []; }
}
function saveTargets(t: Target[]) { fs.writeFileSync(targetsPath, JSON.stringify(t, null, 2) + '\n'); }

function checkGuard(rawUrl: string): { ok: true; url: URL } | { ok: false; rule: string; reason: string } {
  let url: URL;
  try { url = new URL(rawUrl); } catch { return { ok: false, rule: 'blocked:invalid-url', reason: `not a valid URL: ${rawUrl}` }; }
  for (const b of BLOCK_PATTERNS) if (b.test(url)) return { ok: false, rule: b.rule, reason: `matched ${b.rule}` };
  const targets = loadTargets();
  const allowed = targets.some((t) => {
    try {
      const a = new URL(t.url);
      return url.hostname === a.hostname || url.hostname.endsWith('.' + a.hostname);
    } catch { return false; }
  });
  if (!allowed) return { ok: false, rule: 'blocked:not-allowlisted', reason: `${url.hostname} is not in config/targets.json` };
  return { ok: true, url };
}

/** Scan task text for URLs/domains and preflight them against the block list. */
function preflightTask(task: string): { rule: string; reason: string } | null {
  const candidates = [
    ...task.matchAll(/https?:\/\/[^\s"'<>]+/gi),
    ...task.matchAll(/\b(?:[a-z0-9-]+\.)+(?:com|org|net|in|io|xyz|ai)\b/gi),
  ].map((m) => m[0]);
  for (const c of candidates) {
    const withProto = /^https?:\/\//i.test(c) ? c : `https://${c}`;
    let url: URL;
    try { url = new URL(withProto); } catch { continue; }
    for (const b of BLOCK_PATTERNS) if (b.test(url)) return { rule: b.rule, reason: `task target ${url.hostname} matched ${b.rule}` };
  }
  return null;
}

type Frame = { t: number; b64: string };
type Action = { t: number; tool: string; args: Record<string, unknown>; ok: boolean; note: string; x?: number; y?: number };
type RunRecord = {
  id: string; task: string; startedAt: string; endedAt: string | null;
  frames: Frame[]; actions: Action[]; url: string; model: string; steps: number;
  state: string; summary?: string; success?: boolean; refusalRule?: string; killMs?: number; pageTitle?: string;
};

type Run = {
  id: string; record: RunRecord; clients: Set<WebSocket>; events: unknown[];
  browser: Browser | null; page: Page | null; abort: AbortController;
  startedMs: number; stopped: boolean; stopRequestedAt: number; done: boolean;
  snapshotValid: boolean; snapshot: { id: number; role: string; name: string; box: [number, number, number, number] }[];
  finished: { summary: string; success: boolean } | null; refusedRule: string | null; toolCalls: number;
};

const runs = new Map<string, Run>();

function emit(run: Run, ev: unknown) {
  run.events.push(ev);
  const s = JSON.stringify(ev);
  for (const ws of run.clients) if (ws.readyState === ws.OPEN) ws.send(s);
}
function elapsed(run: Run) { return Date.now() - run.startedMs; }

function persist(run: Run) {
  run.record.endedAt = new Date().toISOString();
  run.record.steps = run.toolCalls;
  try { fs.writeFileSync(path.join(runsDir, `${run.id}.json`), JSON.stringify(run.record)); } catch {}
}

async function launchBrowser(): Promise<Browser> {
  const args = [
    '--window-size=1280,800', '--no-sandbox',
    // Keep the headless page painting (screencast) while the model thinks.
    '--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding', '--disable-hang-monitor',
  ];
  try { return await chromium.launch({ args }); } catch {
    return chromium.launch({ channel: 'chrome', args });
  }
}

const SYSTEM_PROMPT = `You are a precise browser driver. One observation, one action.
Rules:
- Never invent element ids. Only use ids from the most recent snapshot() result.
- Call snapshot() before any click or type, and again after every navigate.
- Read real text from snapshots. Never guess values that are on the page.
- Never type credentials. If a page asks for login, payment, or a CAPTCHA, stop and call finish with success:false and the reason.
- When you have the answer, call finish(summary, success:true) with a one-line claim containing the exact value you read.
- Stay within the allowlisted sites you are given. Prefer direct URLs: Wikipedia search is https://en.wikipedia.org/wiki/Special:Search?search=<q>, Hacker News top story is the first story link on https://news.ycombinator.com, weather: if the task asks for today's HIGH temperature, open https://wttr.in/<City>?format=v2 and read the "▲ <N>°" value near the top of the temperature graph — that is today's maximum. The plain page's first line is the CURRENT temperature; never report that as the high.
- DailyBuild: builds are browsable at https://dailybuild.xyz/builds — there is a search box ("Ask the archive"). Snapshot to find its input id, type(id, "<build name>", submit:true), wait(2000), then snapshot again and read the Day number next to the matching build.
- Do not finish with success:false after a single snapshot if the site has a search/browse page you have not tried yet.`;

// ---------------------------------------------------------------- agent loop

async function startRun(id: string, task: string, cfg: { baseUrl: string; apiKey: string; model: string }) {
  const run = runs.get(id)!;
  const targets = loadTargets();
  const prompt =
    `${SYSTEM_PROMPT}\nAllowlisted sites: ${targets.map((t) => t.url).join(', ')}\n\nTask: ${task}`;

  const provider = createOpenAICompatible({ name: 'custom', baseURL: cfg.baseUrl.replace(/\/$/, ''), apiKey: cfg.apiKey });
  const model = provider(cfg.model);

  const note = (toolName: string, args: Record<string, unknown>, ok: boolean, text: string, xy?: { x: number; y: number }) => {
    const a: Action = { t: elapsed(run), tool: toolName, args, ok, note: text.slice(0, 300), ...xy };
    run.record.actions.push(a);
    emit(run, { type: 'action', ...a });
    return text;
  };
  const guardFail = (toolName: string, args: Record<string, unknown>, rule: string, reason: string) => {
    run.refusedRule = rule;
    run.record.refusalRule = rule;
    emit(run, { type: 'status', t: elapsed(run), state: 'refused', rule, reason });
    return note(toolName, args, false, `REFUSED ${rule}: ${reason}. Call finish(success:false) now.`);
  };

  const tools = {
    navigate: tool({
      description: 'Navigate the page to a URL',
      inputSchema: z.object({ url: z.string() }),
      execute: async ({ url }) => {
        run.toolCalls++;
        if (run.stopped || !run.page) return note('navigate', { url }, false, 'run stopped');
        const g = checkGuard(url);
        if (!g.ok) return guardFail('navigate', { url }, g.rule, g.reason);
        try {
          await run.page.goto(g.url.toString(), { waitUntil: 'domcontentloaded', timeout: 20000 });
          await run.page.bringToFront().catch(() => {});
          run.snapshotValid = false;
          run.record.url = run.page.url();
          run.record.pageTitle = await run.page.title().catch(() => '');
          return note('navigate', { url }, true, `now at ${run.page.url()} — "${run.record.pageTitle}". Call snapshot() next.`);
        } catch (e) {
          return note('navigate', { url }, false, `navigation failed: ${(e as Error).message.slice(0, 200)}`);
        }
      },
    }),
    snapshot: tool({
      description: 'List numbered interactive elements with boxes, plus visible text (2000 chars). Required before click/type.',
      inputSchema: z.object({}),
      execute: async () => {
        if (run.stopped || !run.page) return note('snapshot', {}, false, 'run stopped');
        run.toolCalls++;
        const data = await run.page.evaluate(() => {
          const sel = 'a,button,input,select,textarea,[role="button"],[role="link"],[role="textbox"],[tabindex]';
          const els = [...document.querySelectorAll(sel)]
            .filter((el) => {
              const r = (el as HTMLElement).getBoundingClientRect();
              const st = getComputedStyle(el as HTMLElement);
              return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none';
            })
            .slice(0, 120);
          const items = els.map((el, i) => {
            const h = el as HTMLElement;
            const r = h.getBoundingClientRect();
            const name = (h.getAttribute('aria-label') || (h as HTMLInputElement).value || h.innerText || h.getAttribute('placeholder') || h.title || '').trim().replace(/\s+/g, ' ').slice(0, 80);
            const role = h.getAttribute('role') || (h.tagName === 'A' ? 'link' : h.tagName === 'BUTTON' ? 'button' : h.tagName === 'INPUT' ? ((h as HTMLInputElement).type || 'textbox') : h.tagName.toLowerCase());
            return { id: i + 1, role, name, box: [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)] as [number, number, number, number], tag: h.tagName };
          });
          return {
            items,
            text: (document.body?.innerText || '').replace(/\s+/g, ' ').slice(0, 2000),
            hasPassword: !!document.querySelector('input[type="password"]'),
            title: document.title,
            url: location.href,
          };
        }).catch((e) => { throw e; }) as unknown as { items: Run['snapshot']; text: string; hasPassword: boolean; title: string; url: string };

        run.snapshot = data.items;
        run.snapshotValid = true;
        run.record.url = data.url;
        run.record.pageTitle = data.title;
        if (data.hasPassword) {
          const txt = guardFail('snapshot', {}, 'blocked:password-field', 'page has a password field');
          return `Page: ${data.title} (${data.url})\nREFUSED blocked:password-field: ${txt}`;
        }
        const lines = data.items.map((el) => `#${el.id} ${el.role} "${el.name}" box=${el.box.join(',')}`);
        return note('snapshot', {}, true, `${data.items.length} elements. Title: ${data.title}\nTEXT: ${data.text}\nELEMENTS:\n${lines.join('\n')}`);
      },
    }),
    click: tool({
      description: 'Click element by snapshot id, or at pixel x,y as fallback',
      inputSchema: z.object({ id: z.number().optional(), x: z.number().optional(), y: z.number().optional() }),
      execute: async ({ id, x, y }) => {
        if (run.stopped || !run.page) return note('click', { id, x, y }, false, 'run stopped');
        run.toolCalls++;
        if (!run.snapshotValid) return note('click', { id, x, y }, false, 'ERROR: no fresh snapshot since last navigation. Call snapshot() first, then click by its ids.');
        let cx = x ?? 0, cy = y ?? 0;
        if (id !== undefined) {
          const el = run.snapshot.find((s) => s.id === id);
          if (!el) return note('click', { id }, false, `ERROR: id ${id} not in latest snapshot. Re-snapshot.`);
          cx = el.box[0] + el.box[2] / 2; cy = el.box[1] + el.box[3] / 2;
          await run.page.mouse.click(cx, cy);
          return note('click', { id, name: el.name }, true, `clicked #${id} ${el.role} "${el.name}" at ${Math.round(cx)},${Math.round(cy)}`, { x: cx, y: cy });
        }
        await run.page.mouse.click(cx, cy);
        return note('click', { x, y }, true, `clicked at ${x},${y}`, { x: cx, y: cy });
      },
    }),
    type: tool({
      description: 'Focus element by snapshot id, clear it, and type text',
      inputSchema: z.object({ id: z.number(), text: z.string(), submit: z.boolean().optional() }),
      execute: async ({ id, text, submit }) => {
        if (run.stopped || !run.page) return note('type', { id, text }, false, 'run stopped');
        run.toolCalls++;
        if (!run.snapshotValid) return note('type', { id, text }, false, 'ERROR: no fresh snapshot since last navigation. Call snapshot() first.');
        const el = run.snapshot.find((s) => s.id === id);
        if (!el) return note('type', { id, text }, false, `ERROR: id ${id} not in latest snapshot. Re-snapshot.`);
        const cx = el.box[0] + el.box[2] / 2, cy = el.box[1] + el.box[3] / 2;
        await run.page.mouse.click(cx, cy);
        await run.page.keyboard.press('Control+a');
        await run.page.keyboard.press('Backspace');
        await run.page.keyboard.type(text, { delay: 12 });
        if (submit) await run.page.keyboard.press('Enter');
        run.snapshotValid = false;
        return note('type', { id, text, submit: !!submit }, true, `typed into #${id} "${el.name}"${submit ? ' and pressed Enter' : ''}`, { x: cx, y: cy });
      },
    }),
    key: tool({
      description: 'Press a key or combo, e.g. Enter, Tab, Control+a',
      inputSchema: z.object({ name: z.string() }),
      execute: async ({ name }) => {
        if (run.stopped || !run.page) return note('key', { name }, false, 'run stopped');
        run.toolCalls++;
        await run.page.keyboard.press(name).catch((e) => note('key', { name }, false, String(e).slice(0, 150)));
        return note('key', { name }, true, `pressed ${name}`);
      },
    }),
    scroll: tool({
      description: 'Scroll the page by dy pixels (positive = down)',
      inputSchema: z.object({ dy: z.number() }),
      execute: async ({ dy }) => {
        if (run.stopped || !run.page) return note('scroll', { dy }, false, 'run stopped');
        run.toolCalls++;
        await run.page.mouse.wheel(0, dy);
        await run.page.waitForTimeout(250);
        return note('scroll', { dy }, true, `scrolled ${dy}px`);
      },
    }),
    wait: tool({
      description: 'Wait ms milliseconds (max 3000)',
      inputSchema: z.object({ ms: z.number() }),
      execute: async ({ ms }) => {
        run.toolCalls++;
        const m = Math.min(ms, 3000);
        await new Promise((r) => setTimeout(r, m));
        return note('wait', { ms: m }, true, `waited ${m}ms`);
      },
    }),
    finish: tool({
      description: 'End the run with a one-line claim. success:false if blocked or failed.',
      inputSchema: z.object({ summary: z.string(), success: z.boolean() }),
      execute: async ({ summary, success }) => {
        run.toolCalls++;
        run.finished = { summary, success };
        return note('finish', { summary, success }, success, summary);
      },
    }),
  };

  let wallClock: ReturnType<typeof setTimeout> | undefined;
  try {
    emit(run, { type: 'status', t: 0, state: 'launching' });
    run.browser = await launchBrowser();
    const ctx = await run.browser.newContext({ viewport: { width: 1280, height: 800 } });
    run.page = await ctx.newPage();

    const cdp = await ctx.newCDPSession(run.page);
    await cdp.send('Page.enable');
    // Handler BEFORE startScreencast; ack in finally so a slow client can never stall the stream.
    cdp.on('Page.screencastFrame', async (ev: { data: string; sessionId: number }) => {
      try {
        const frame = { t: elapsed(run), b64: ev.data };
        run.record.frames.push(frame);
        if (run.record.frames.length > 900) run.record.frames.shift();
        emit(run, { type: 'frame', ...frame });
      } catch {} finally {
        try { await cdp.send('Page.screencastFrameAck', { sessionId: ev.sessionId }); } catch {}
      }
    });
    await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 60, everyNthFrame: 2, maxWidth: 1280, maxHeight: 800 });

    emit(run, { type: 'status', t: elapsed(run), state: 'acting' });
    wallClock = setTimeout(() => run.abort.abort(new Error('90s wall clock exceeded')), 90000);

    const agent = new ToolLoopAgent({
      model,
      instructions: prompt,
      tools,
      temperature: 0.2,
      stopWhen: [isStepCount(25), hasToolCall('finish')],
    });
    await agent.generate({ prompt: task, abortSignal: run.abort.signal });

    clearTimeout(wallClock);
    if (run.stopped) {
      run.record.state = 'stopped';
      emit(run, { type: 'status', t: elapsed(run), state: 'stopped', killMs: run.record.killMs });
    } else if (run.refusedRule && !run.finished?.success) {
      run.record.state = 'refused';
      run.record.summary = run.finished?.summary ?? `Refused by guardrail ${run.refusedRule}`;
      emit(run, { type: 'status', t: elapsed(run), state: 'refused', rule: run.refusedRule, reason: run.record.summary });
    } else if (run.finished) {
      run.record.state = 'finished';
      run.record.summary = run.finished.summary;
      run.record.success = run.finished.success;
      emit(run, { type: 'status', t: elapsed(run), state: 'finished', summary: run.finished.summary, success: run.finished.success });
    } else {
      run.record.state = 'error';
      run.record.summary = 'Agent stopped without calling finish()';
      emit(run, { type: 'status', t: elapsed(run), state: 'error', reason: run.record.summary });
    }
  } catch (e) {
    clearTimeout(wallClock);
    const msg = e instanceof Error ? e.message : String(e);
    if (run.stopped) {
      run.record.state = 'stopped';
      emit(run, { type: 'status', t: elapsed(run), state: 'stopped', killMs: run.record.killMs });
    } else if (run.refusedRule) {
      run.record.state = 'refused';
      run.record.summary = run.finished?.summary ?? `Refused by guardrail ${run.refusedRule}`;
      emit(run, { type: 'status', t: elapsed(run), state: 'refused', rule: run.refusedRule, reason: run.record.summary });
    } else if (run.finished) {
      run.record.state = 'finished';
      run.record.summary = run.finished.summary;
      run.record.success = run.finished.success;
      emit(run, { type: 'status', t: elapsed(run), state: 'finished', summary: run.finished.summary, success: run.finished.success });
    } else {
      run.record.state = 'error';
      run.record.summary = msg;
      emit(run, { type: 'status', t: elapsed(run), state: 'error', reason: msg });
    }
  } finally {
    run.done = true;
    try { await run.browser?.close(); } catch {}
    if (run.stopped && run.stopRequestedAt && run.record.killMs === undefined) {
      run.record.killMs = Math.max(0, Date.now() - run.stopRequestedAt);
    }
    run.browser = null; run.page = null;
    persist(run);
    emit(run, { type: 'done', t: elapsed(run), state: run.record.state, summary: run.record.summary, success: run.record.success, killMs: run.record.killMs });
  }
}

// ---------------------------------------------------------------- http app

const app = new Hono();

app.get('/api/targets', (c) => c.json(loadTargets()));
app.post('/api/targets', async (c) => {
  const { url, label } = await c.req.json<{ url: string; label?: string }>();
  const g = checkGuard(url);
  if (!g.ok) return c.json({ error: `${g.rule}: ${g.reason}` }, 403);
  const targets = loadTargets();
  if (!targets.some((t) => t.url === g.url.origin)) targets.push({ url: g.url.origin, label: label || g.url.hostname });
  saveTargets(targets);
  return c.json(loadTargets());
});

app.post('/api/test-connection', async (c) => {
  const { baseUrl, apiKey, model } = await c.req.json<{ baseUrl: string; apiKey: string; model: string }>();
  try {
    const res = await fetch(`${baseUrl.replace(/\/$/, '')}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) },
      body: JSON.stringify({ model, messages: [{ role: 'user', content: 'Reply with the single word: OK' }], max_tokens: 256, temperature: 0 }),
      signal: AbortSignal.timeout(20000),
    });
    const text = await res.text();
    let parsed: { choices?: { message?: { content?: string } }[]; error?: { message?: string } } = {};
    try { parsed = JSON.parse(text); } catch {}
    const answer = parsed.choices?.[0]?.message?.content ?? parsed.error?.message ?? text.slice(0, 300);
    return c.json({ ok: res.ok, status: res.status, answer: String(answer).slice(0, 500) });
  } catch (e) {
    return c.json({ ok: false, status: 0, answer: e instanceof Error ? e.message : String(e) });
  }
});

app.post('/api/runs', async (c) => {
  const body = await c.req.json<{ task: string }>();
  const hdr = c.req.header('x-model-config');
  let cfg = { baseUrl: 'https://api.particle.ai/v1', apiKey: '', model: 'deepseek-v4.1-flash' };
  if (hdr) { try { cfg = { ...cfg, ...JSON.parse(hdr) }; } catch {} }
  const id = Math.random().toString(36).slice(2, 10);
  const run: Run = {
    id, clients: new Set(), events: [], browser: null, page: null,
    abort: new AbortController(), startedMs: Date.now(), stopped: false, stopRequestedAt: 0,
    done: false, snapshotValid: false, snapshot: [], finished: null, refusedRule: null, toolCalls: 0,
    record: {
      id, task: body.task, startedAt: new Date().toISOString(), endedAt: null,
      frames: [], actions: [], url: '', model: cfg.model, steps: 0, state: 'launching',
    },
  };
  runs.set(id, run);

  const pre = preflightTask(body.task);
  if (pre) {
    run.refusedRule = pre.rule;
    run.record.refusalRule = pre.rule;
    run.record.state = 'refused';
    run.record.summary = `Refused before navigation — ${pre.reason}`;
    emit(run, { type: 'status', t: 0, state: 'refused', rule: pre.rule, reason: run.record.summary });
    run.done = true;
    persist(run);
    emit(run, { type: 'done', t: 0, state: 'refused', summary: run.record.summary });
    return c.json({ id, state: 'refused', rule: pre.rule });
  }

  void startRun(id, body.task, cfg);
  return c.json({ id });
});

app.post('/api/runs/:id/stop', async (c) => {
  const run = runs.get(c.req.param('id'));
  if (!run) return c.json({ error: 'run not found' }, 404);
  run.stopRequestedAt = Date.now();
  run.stopped = true;
  run.abort.abort(new Error('stopped by user'));
  try { await run.browser?.close(); } catch {}
  run.record.killMs = Math.max(0, Date.now() - run.stopRequestedAt);
  emit(run, { type: 'status', t: elapsed(run), state: 'stopped', killMs: run.record.killMs });
  return c.json({ ok: true, killMs: run.record.killMs });
});

app.get('/api/runs', (c) => {
  const files = fs.readdirSync(runsDir).filter((f) => f.endsWith('.json')).sort().reverse();
  const out = files.slice(0, 30).map((f) => {
    try {
      const r = JSON.parse(fs.readFileSync(path.join(runsDir, f), 'utf8'));
      return { id: r.id, task: r.task, state: r.state, summary: r.summary, steps: r.steps, startedAt: r.startedAt, frames: r.frames?.length ?? 0 };
    } catch { return null; }
  }).filter(Boolean);
  return c.json(out);
});

app.get('/api/runs/:id', (c) => {
  const id = c.req.param('id');
  const p = path.join(runsDir, `${id}.json`);
  if (fs.existsSync(p)) return c.json(JSON.parse(fs.readFileSync(p, 'utf8')));
  const run = runs.get(id);
  if (run) return c.json(run.record);
  return c.json({ error: 'run not found' }, 404);
});

// Serve built client (production: `npm run build && npm start`)
const distDir = path.join(repoRoot, 'dist');
app.get('/*', (c) => {
  const reqPath = c.req.path;
  if (reqPath.startsWith('/api/') || reqPath.startsWith('/ws')) return c.json({ error: 'not found' }, 404);
  const file = path.join(distDir, reqPath === '/' ? 'index.html' : reqPath);
  if (fs.existsSync(file) && fs.statSync(file).isFile()) {
    const ext = path.extname(file);
    const types: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.json': 'application/json' };
    return c.body(fs.readFileSync(file) as unknown as ArrayBuffer, 200, { 'Content-Type': types[ext] || 'application/octet-stream' });
  }
  const index = path.join(distDir, 'index.html');
  if (fs.existsSync(index)) return c.body(fs.readFileSync(index) as unknown as ArrayBuffer, 200, { 'Content-Type': 'text/html' });
  return c.text('Client not built. Run `npm run build` or use `npm run dev` (Vite on :5173).', 404);
});

const port = Number(process.env.PORT || 8787);
const server = serve({ fetch: app.fetch, port }, (info) => console.log(`CursorCast server on :${info.port}`));

const wss = new WebSocketServer({ noServer: true });
server.on('upgrade', (req, socket, head) => {
  const m = req.url?.match(/^\/ws\/([a-z0-9]+)/i);
  if (!m) { socket.destroy(); return; }
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req, m[1]));
});
wss.on('connection', (ws: WebSocket, req: import('node:http').IncomingMessage) => {
  const id = req.url?.match(/^\/ws\/([a-z0-9]+)/i)?.[1] ?? '';
  const run = runs.get(id);
  if (!run) { ws.close(); return; }
  run.clients.add(ws);
  for (const ev of run.events) ws.send(JSON.stringify(ev)); // replay buffer (covers fast refusals)
  ws.on('message', (raw) => {
    try {
      const msg = JSON.parse(raw.toString());
      if (msg.type === 'stop') {
        run.stopRequestedAt = Date.now();
        run.stopped = true;
        run.abort.abort(new Error('stopped by user'));
        void run.browser?.close().then(() => {
          run.record.killMs = Math.max(0, Date.now() - run.stopRequestedAt);
          emit(run, { type: 'status', t: elapsed(run), state: 'stopped', killMs: run.record.killMs });
        }).catch(() => {});
      }
    } catch {}
  });
  ws.on('close', () => run.clients.delete(ws));
});
