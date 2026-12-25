import { useCallback, useEffect, useRef, useState } from 'react';

type Frame = { t: number; b64: string };
type Action = { t: number; tool: string; args: Record<string, unknown>; ok: boolean; note: string; x?: number; y?: number };
type RunRecord = {
  id: string; task: string; startedAt: string; endedAt: string | null; frames: Frame[]; actions: Action[];
  url: string; model: string; steps: number; state: string; summary?: string; success?: boolean; refusalRule?: string; killMs?: number; pageTitle?: string;
};
type Cfg = { baseUrl: string; apiKey: string; model: string };

const PRESETS: Record<string, Cfg> = {
  'Particle (default)': { baseUrl: 'https://api.particle.ai/v1', apiKey: '', model: 'deepseek-v4.1-flash' },
  'LM Studio': { baseUrl: 'http://localhost:1234/v1', apiKey: '', model: '' },
  Ollama: { baseUrl: 'http://localhost:11434/v1', apiKey: '', model: 'qwen3:8b' },
  Gemini: { baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/', apiKey: '', model: 'gemini-2.5-flash' },
};

const SEED_TASKS = [
  { label: 'Search Wikipedia for Hampi', sub: 'Tell me the year it was founded as a city', task: 'Search Wikipedia for Hampi and tell me the year it was founded as a city.' },
  { label: 'Hacker News top story', sub: 'Report the title of the top story right now', task: 'Open news.ycombinator.com and report the title of the top story right now.' },
  { label: 'DailyBuild: Agent Office', sub: 'Find the build named Agent Office, report its day number', task: 'Open dailybuild.xyz, find the build named Agent Office, and report its day number.' },
  { label: 'Weather: Hyderabad high', sub: "Report today's high temperature for Hyderabad", task: "On wttr.in, report today's high temperature for Hyderabad." },
];

function fmtArgs(args: Record<string, unknown>): string {
  return Object.entries(args).filter(([, v]) => v !== undefined).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(', ');
}
function fmtTime(ms: number): string {
  const s = Math.floor(ms / 1000);
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}.${String(ms % 1000).padStart(3, '0')}`;
}

function SiteFooter() {
  return (
    <footer className="site-footer">
      Built By <a href="https://harishkotra.me">Harish Kotra</a> ·{' '}
      <a href="https://dailybuild.xyz">Checkout my other builds</a>
    </footer>
  );
}

function drawFrame(canvas: HTMLCanvasElement | null, frame: Frame | undefined) {
  if (!canvas || !frame) return;
  const img = new Image();
  img.onload = () => {
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
  };
  img.src = `data:image/jpeg;base64,${frame.b64}`;
}

function ReplayPlayer({ record }: { record: RunRecord }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [idx, setIdx] = useState(0);
  const [playing, setPlaying] = useState(false);
  const frames = record.frames;
  const duration = frames.length ? frames[frames.length - 1].t : 0;

  useEffect(() => { setIdx(0); setPlaying(true); }, [record.id]);
  useEffect(() => { drawFrame(canvasRef.current, frames[idx]); }, [idx, frames]);
  useEffect(() => {
    if (!playing) return;
    const iv = setInterval(() => {
      setIdx((i) => {
        if (i >= frames.length - 1) { setPlaying(false); return i; }
        return i + 1;
      });
    }, 100);
    return () => clearInterval(iv);
  }, [playing, frames.length]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if (e.key === 'ArrowRight') { setPlaying(false); setIdx((i) => Math.min(frames.length - 1, i + 1)); }
      if (e.key === 'ArrowLeft') { setPlaying(false); setIdx((i) => Math.max(0, i - 1)); }
      if (e.key === ' ') { e.preventDefault(); setPlaying((p) => !p); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [frames.length]);

  const frame = frames[idx];
  return (
    <div data-testid="replay">
      <div className="frame">
        <canvas ref={canvasRef} width={1280} height={800} />
        {frames.length === 0 && <div className="frame-empty">No frames recorded for this run (refused before launch).</div>}
      </div>
      <div className="scrub-wrap">
        <input aria-label="Replay timeline" type="range" min={0} max={Math.max(0, frames.length - 1)} value={idx}
          onChange={(e) => { setPlaying(false); setIdx(Number(e.target.value)); }} />
        {record.actions.map((a, i) => duration > 0 && (
          <div key={i} className={`tick${a.ok ? '' : ' bad'}`} style={{ left: `${(a.t / duration) * 100}%` }} title={`${a.tool} @ ${fmtTime(a.t)}`} />
        ))}
      </div>
      <div className="replay-bar mono">
        <button className="btn ghost" onClick={() => { if (idx >= frames.length - 1) setIdx(0); setPlaying((p) => !p); }}>
          {playing ? 'Pause' : 'Play'}
        </button>
        <span>{frame ? fmtTime(frame.t) : '00:00.000'} / {fmtTime(duration)}</span>
        <span>frame {frames.length ? idx + 1 : 0}/{frames.length}</span>
        <span className="dim">← / → step &nbsp;·&nbsp; space play-pause</span>
      </div>
      <div className="ribbon" style={{ maxHeight: 180, marginTop: 10 }}>
        {record.actions.map((a, i) => (
          <div key={i} className="line">
            <span className="dim">{fmtTime(a.t)}</span>{' '}
            <span className={a.ok ? 'ok' : 'bad'}>{a.tool}({fmtArgs(a.args)}) -&gt; {a.ok ? 'ok' : 'failed'}</span>{' '}
            <span className="dim">{a.note.slice(0, 120)}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ main app

export default function App() {
  const replayId = window.location.pathname.match(/^\/r\/([a-z0-9]+)/i)?.[1];
  if (replayId) return <ReplayPage id={replayId} />;
  return <LivePage />;
}

function ReplayPage({ id }: { id: string }) {
  const [record, setRecord] = useState<RunRecord | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    fetch(`/api/runs/${id}`).then(async (r) => {
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      setRecord(await r.json());
    }).catch((e) => setError(String(e)));
  }, [id]);
  const wall = record?.endedAt && record?.startedAt ? Math.round((Date.parse(record.endedAt) - Date.parse(record.startedAt)) / 1000) : null;
  return (
    <div style={{ maxWidth: 980, margin: '0 auto', padding: 20 }}>
      <header style={{ padding: 0 }}>
        <div className="logo">cursor<span>cast</span></div>
        <span className="tagline">shared replay · no live browser, no API key needed</span>
      </header>
      {error && <p style={{ color: 'var(--bad)' }}>Could not load replay: {error}</p>}
      {!record && !error && <p className="meta">Loading recording…</p>}
      {record && (
        <>
          <p style={{ margin: '14px 0 4px', fontSize: 16 }}>{record.task}</p>
          <p className="meta mono">
            {record.state} · {record.steps} steps{wall !== null ? ` · ${wall}s wall clock` : ''} · model {record.model}
            {record.pageTitle ? ` · page: ${record.pageTitle}` : ''}{record.url ? ` · ${record.url}` : ''}
          </p>
          {record.summary && <div className={`claim${record.success === false || record.state === 'refused' ? ' bad' : ''}`}>{record.summary}</div>}
          <div style={{ marginTop: 14 }}><ReplayPlayer record={record} /></div>
          <p className="meta" style={{ marginTop: 12 }}><a className="link" href="/">Record your own run →</a></p>
        </>
      )}
      <SiteFooter />
    </div>
  );
}

function LivePage() {
  const [cfg, setCfg] = useState<Cfg>(() => {
    try { return { baseUrl: 'https://api.particle.ai/v1', apiKey: '', model: 'deepseek-v4.1-flash', ...JSON.parse(localStorage.getItem('cursorcast-cfg') || '{}') }; }
    catch { return { baseUrl: 'https://api.particle.ai/v1', apiKey: '', model: 'deepseek-v4.1-flash' }; }
  });
  const [task, setTask] = useState('');
  const [state, setState] = useState('idle');
  const [frames, setFrames] = useState<Frame[]>([]);
  const [actions, setActions] = useState<Action[]>([]);
  const [runId, setRunId] = useState<string | null>(null);
  const [summary, setSummary] = useState('');
  const [success, setSuccess] = useState<boolean | undefined>(undefined);
  const [killMs, setKillMs] = useState<number | undefined>(undefined);
  const [refusal, setRefusal] = useState('');
  const [testResult, setTestResult] = useState('');
  const [targets, setTargets] = useState<{ url: string; label: string }[]>([]);
  const [newTarget, setNewTarget] = useState('');
  const [cursors, setCursors] = useState<{ x: number; y: number; key: number }[]>([]);
  const [record, setRecord] = useState<RunRecord | null>(null);
  const [startedAt, setStartedAt] = useState(0);
  const [wallNow, setWallNow] = useState(0);

  const canvasRef = useRef<HTMLCanvasElement>(null);
  const ribbonRef = useRef<HTMLDivElement>(null);
  const wsRef = useRef<WebSocket | null>(null);

  useEffect(() => { localStorage.setItem('cursorcast-cfg', JSON.stringify(cfg)); }, [cfg]);
  useEffect(() => { fetch('/api/targets').then((r) => r.json()).then(setTargets).catch(() => {}); }, []);
  useEffect(() => { ribbonRef.current?.scrollTo({ top: ribbonRef.current.scrollHeight }); }, [actions.length]);
  useEffect(() => {
    if (state !== 'acting' && state !== 'launching') return;
    const iv = setInterval(() => setWallNow(Date.now() - startedAt), 200);
    return () => clearInterval(iv);
  }, [state, startedAt]);

  const startRun = useCallback(async (taskText: string) => {
    if (!taskText.trim()) return;
    setFrames([]); setActions([]); setSummary(''); setSuccess(undefined); setKillMs(undefined); setRefusal(''); setRecord(null); setCursors([]);
    setState('launching'); setStartedAt(Date.now()); setWallNow(0);
    const res = await fetch('/api/runs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-model-config': JSON.stringify(cfg) },
      body: JSON.stringify({ task: taskText }),
    });
    const { id } = await res.json() as { id: string };
    setRunId(id);

    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${proto}//${location.host}/ws/${id}`);
    wsRef.current = ws;
    let receivedFrames: Frame[] = [];
    let receivedActions: Action[] = [];
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data as string);
      if (msg.type === 'frame') {
        const f = { t: msg.t, b64: msg.b64 };
        receivedFrames = [...receivedFrames.slice(-899), f];
        setFrames(receivedFrames);
        drawFrame(canvasRef.current, f);
      } else if (msg.type === 'action') {
        const a: Action = { t: msg.t, tool: msg.tool, args: msg.args, ok: msg.ok, note: msg.note, x: msg.x, y: msg.y };
        receivedActions = [...receivedActions, a];
        setActions(receivedActions);
        if (msg.x !== undefined && msg.y !== undefined) {
          const key = Date.now() + Math.random();
          setCursors((cs) => [...cs.slice(-7), { x: msg.x!, y: msg.y!, key }]);
          setTimeout(() => setCursors((cs) => cs.filter((c) => c.key !== key)), 900);
        }
      } else if (msg.type === 'status') {
        setState(msg.state);
        if (msg.state === 'refused') setRefusal(`${msg.rule || ''} — ${msg.reason || msg.summary || ''}`);
        if (msg.killMs !== undefined) setKillMs(msg.killMs);
        if (msg.summary) setSummary(msg.summary);
        if (msg.success !== undefined) setSuccess(msg.success);
      } else if (msg.type === 'done') {
        setState(msg.state);
        if (msg.summary) setSummary(msg.summary);
        if (msg.success !== undefined) setSuccess(msg.success);
        if (msg.killMs !== undefined) setKillMs(msg.killMs);
        fetch(`/api/runs/${id}`).then((r) => r.json()).then((r) => setRecord(r as RunRecord)).catch(() => {});
        ws.close();
      }
    };
  }, [cfg]);

  const stop = useCallback(async () => {
    if (!runId) return;
    const t0 = performance.now();
    const res = await fetch(`/api/runs/${runId}/stop`, { method: 'POST' }).catch(() => null);
    const j = res ? await res.json().catch(() => ({})) : {};
    const kill = typeof j.killMs === 'number' ? j.killMs : Math.round(performance.now() - t0);
    setKillMs(kill);
    setState('stopped');
  }, [runId]);

  const testConnection = async () => {
    setTestResult('Testing…');
    try {
      const res = await fetch('/api/test-connection', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(cfg),
      });
      const j = await res.json() as { ok: boolean; status: number; answer: string };
      setTestResult(`${j.ok ? 'OK' : 'FAILED'} (HTTP ${j.status}): ${j.answer}`);
    } catch (e) { setTestResult(`FAILED: ${String(e)}`); }
  };

  const voice = () => {
    const SR = (window as unknown as { webkitSpeechRecognition?: new () => { lang: string; onresult: ((e: { results: { [i: number]: { [j: number]: { transcript: string } } } }) => void) | null; start: () => void } }).webkitSpeechRecognition;
    if (!SR) { setTestResult('Speech recognition not supported in this browser.'); return; }
    const rec = new SR();
    rec.lang = 'en-US';
    rec.onresult = (e) => setTask(e.results[0][0].transcript);
    rec.start();
  };

  const addTarget = async () => {
    const res = await fetch('/api/targets', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url: newTarget }) });
    const j = await res.json();
    if (Array.isArray(j)) { setTargets(j); setNewTarget(''); }
    else setTestResult(`Add target refused: ${j.error || res.status}`);
  };

  const running = state === 'acting' || state === 'launching';
  const replayUrl = runId ? `${location.origin}/r/${runId}` : '';
  const wall = record?.endedAt && record?.startedAt ? Math.round((Date.parse(record.endedAt) - Date.parse(record.startedAt)) / 1000) : Math.round(wallNow / 1000);

  return (
    <div>
      <header>
        <div className="logo">cursor<span>cast</span></div>
        <span className="tagline">Talk to your browser. Every run is a shareable replay link.</span>
        <span className="byline">
          Built By <a href="https://harishkotra.me">Harish Kotra</a> ·{' '}
          <a href="https://dailybuild.xyz">Checkout my other builds</a>
        </span>
      </header>

      <div className="layout">
        <div>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 8 }}>
            <span className={`state-pill ${state}`}>{state}{running ? ` · ${(wallNow / 1000).toFixed(1)}s` : ''}</span>
            {running && <button className="btn stop" onClick={stop}>STOP</button>}
            {killMs !== undefined && <span className="meta mono">STOP latency: {killMs}ms</span>}
          </div>

          {record?.frames || record ? (
            <>
              <ReplayPlayer record={record!} />
              {summary && <div className={`claim${success === false || state === 'refused' ? ' bad' : ''}`}>{summary}</div>}
              <p className="meta mono">{record!.steps} steps · {wall}s wall clock · model {record!.model}{record!.pageTitle ? ` · ${record!.pageTitle}` : ''}</p>
              <p style={{ marginTop: 8 }}>
                <button className="btn ghost" onClick={() => navigator.clipboard.writeText(replayUrl)}>Copy replay link</button>{' '}
                <a className="link mono" href={`/r/${record!.id}`}>{replayUrl}</a>
              </p>
            </>
          ) : (
            <div className="frame">
              <canvas ref={canvasRef} width={1280} height={800} />
              {frames.length === 0 && <div className="frame-empty">{state === 'idle' ? 'Pick a task below — the agent drives a real Chromium tab on the server and streams it here.' : 'Launching Chromium…'}</div>}
              {cursors.map((c, i) => (
                <div key={c.key} className={i === cursors.length - 1 ? 'cursor-ring' : 'cursor-trail'}
                  style={{ left: `${(c.x / 1280) * 100}%`, top: `${(c.y / 800) * 100}%`, opacity: (i + 1) / cursors.length }} />
              ))}
            </div>
          )}

          {state === 'refused' && <div className="claim bad">Refused by guardrail: {refusal}</div>}
          {state === 'error' && summary && <div className="claim bad">Error: {summary}</div>}
          {state === 'stopped' && <div className="claim bad">Stopped by user{killMs !== undefined ? ` — browser killed in ${killMs}ms` : ''}</div>}

          <div className="chips">
            {SEED_TASKS.map((t) => (
              <button key={t.label} className="chip" disabled={running} onClick={() => { setTask(t.task); void startRun(t.task); }}>
                {t.label}<small>{t.sub}</small>
              </button>
            ))}
          </div>

          <div className="task-row">
            <input aria-label="Task" value={task} placeholder="Type a task, e.g. Open news.ycombinator.com and report the top story"
              onChange={(e) => setTask(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && void startRun(task)} />
            <button className="btn ghost" onClick={voice} title="Web Speech API">🎙 Voice</button>
            <button className="btn" disabled={running || !task.trim()} onClick={() => void startRun(task)}>Run</button>
          </div>
          <p className="meta">Try a blocked target to see guardrails: <button className="btn ghost" style={{ padding: '2px 8px' }} onClick={() => void startRun('Open https://mail.google.com and read my inbox')}>mail.google.com</button></p>
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <div className="panel">
            <h3>Action ribbon</h3>
            <div className="ribbon" ref={ribbonRef}>
              {actions.length === 0 && <div className="dim">One line per tool call will appear here, live.</div>}
              {actions.map((a, i) => (
                <div key={i} className="line" title={a.note}>
                  <span className="dim">{fmtTime(a.t)}</span>{' '}
                  <span className={a.ok ? 'ok' : 'bad'}>{a.tool}({fmtArgs(a.args)}) -&gt; {a.ok ? 'ok' : 'failed'}</span>
                </div>
              ))}
            </div>
          </div>

          <div className="panel settings">
            <h3>Model configuration</h3>
            <label>Base URL</label>
            <input value={cfg.baseUrl} onChange={(e) => setCfg({ ...cfg, baseUrl: e.target.value })} />
            <label>API key (sent per-request to the server, stored only in localStorage)</label>
            <input type="password" value={cfg.apiKey} onChange={(e) => setCfg({ ...cfg, apiKey: e.target.value })} placeholder="sk-…" />
            <label>Model</label>
            <input value={cfg.model} onChange={(e) => setCfg({ ...cfg, model: e.target.value })} />
            <div className="presets">
              {Object.entries(PRESETS).map(([name, p]) => (
                <button key={name} onClick={() => setCfg({ ...p, apiKey: cfg.apiKey })}>{name}</button>
              ))}
              <button onClick={() => void testConnection()}>Test connection</button>
            </div>
            {testResult && <div className="test-result mono">{testResult}</div>}
          </div>

          <div className="panel">
            <h3>Allowlisted targets</h3>
            <div className="targets">{targets.map((t) => <div key={t.url}><code>{t.url}</code> · {t.label}</div>)}</div>
            <div className="task-row" style={{ marginTop: 8 }}>
              <input aria-label="New target URL" value={newTarget} placeholder="https://example.com" onChange={(e) => setNewTarget(e.target.value)} />
              <button className="btn ghost" onClick={() => void addTarget()}>Add site</button>
            </div>
            <p className="meta">Guardrails refuse /login, /signin, /checkout, /pay, bank, mail.google, and any page with a password field — before navigation where the rule is known from the URL.</p>
          </div>
        </div>
      </div>
      <SiteFooter />
    </div>
  );
}
