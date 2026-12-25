// Drive a real run over HTTP+WS and print evidence. Usage:
//   node scripts/verify.mjs "<task>" [model] [baseUrl]
import WebSocket from 'ws';

const task = process.argv[2];
const model = process.argv[3] || 'qwen3:8b';
const baseUrl = process.argv[4] || 'http://localhost:11434/v1';
if (!task) { console.error('usage: node scripts/verify.mjs "<task>" [model] [baseUrl]'); process.exit(1); }

const t0 = Date.now();
const res = await fetch('http://localhost:8787/api/runs', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', 'x-model-config': JSON.stringify({ baseUrl, apiKey: '', model }) },
  body: JSON.stringify({ task }),
});
const { id } = await res.json();
console.log(`run ${id} model=${model} task=${task}`);

const ws = new WebSocket(`ws://localhost:8787/ws/${id}`);
let frames = 0;
const done = new Promise((resolve) => {
  ws.on('message', (raw) => {
    const m = JSON.parse(raw.toString());
    if (m.type === 'frame') frames++;
    if (m.type === 'action') console.log(`  [${m.t}ms] ${m.tool}(${JSON.stringify(m.args)}) -> ${m.ok ? 'ok' : 'FAILED'} ${String(m.note).slice(0, 110)}`);
    if (m.type === 'status') console.log(`  status=${m.state} ${m.summary || m.reason || ''} ${m.rule || ''}`);
    if (m.type === 'done') resolve(m);
  });
});
const timeout = setTimeout(() => { console.log('TIMEOUT 120s'); ws.close(); process.exit(2); }, 120000);
const final = await done;
clearTimeout(timeout);
ws.close();

const rec = await (await fetch(`http://localhost:8787/api/runs/${id}`)).json();
const wall = rec.endedAt ? Math.round((Date.parse(rec.endedAt) - Date.parse(rec.startedAt)) / 1000) : null;
console.log(JSON.stringify({
  id, state: rec.state, summary: rec.summary, success: rec.success, refusalRule: rec.refusalRule,
  steps: rec.steps, wallClockSec: wall, driverWallSec: Math.round((Date.now() - t0) / 1000),
  framesLive: frames, framesRecorded: rec.frames.length, pageTitle: rec.pageTitle, url: rec.url, killMs: rec.killMs,
}, null, 2));
if (rec.frames.length > 41) {
  const a = rec.frames[40].b64, b = rec.frames[Math.min(300, rec.frames.length - 1)].b64;
  console.log(`frame40 vs frame${Math.min(300, rec.frames.length - 1)} identical=${a === b} len40=${a.length} len300=${b.length}`);
}
