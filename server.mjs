import http from 'node:http';
import { runCycle, LIVE, SCAN_INTERVAL_MS, MIN_NET_PROFIT_USD } from './bot.mjs';

const PORT = Number(process.env.PORT || 10000);
const LOOP_MS = Math.max(15000, SCAN_INTERVAL_MS);
const MAX_HITS_KEPT = 200;

const state = {
  startedAt: new Date().toISOString(),
  totalScans: 0,
  totalProfitableHits: 0,
  lastError: null,
  lastResult: null,
  bestOverall: null,
  perPairBest: {},
  recentHits: [],
};

const startedMs = Date.now();
const esc = (s) =>
  String(s ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');

const fmtUsd = (n) => (n === null || n === undefined || !Number.isFinite(Number(n)) ? '—' : `$${Number(n).toFixed(4)}`);

function recordScan(result) {
  state.totalScans += 1;
  state.lastError = null;
  state.lastResult = result;

  for (const row of result.bestPerCorridor || []) {
    const prev = state.perPairBest[row.pair];
    if (!prev || row.netProfitUsd > prev.netProfitUsd) {
      state.perPairBest[row.pair] = { ...row, ts: result.ts };
    }
    if (!state.bestOverall || row.netProfitUsd > state.bestOverall.netProfitUsd) {
      state.bestOverall = { ...row, ts: result.ts };
    }
  }

  for (const hit of result.profitableOpps || []) {
    state.totalProfitableHits += 1;
    state.recentHits.unshift({ ...hit, ts: result.ts });
  }
  if (state.recentHits.length > MAX_HITS_KEPT) {
    state.recentHits = state.recentHits.slice(0, MAX_HITS_KEPT);
  }
}

async function scanLoop() {
  while (true) {
    try {
      const result = await runCycle({ writeLog: false, printTable: false });
      recordScan(result);
    } catch (err) {
      state.lastError = err?.message || String(err);
      console.error(`[WATCH ERR] ${state.lastError}`);
    }
    await new Promise((r) => setTimeout(r, LOOP_MS));
  }
}

function renderHtml() {
  const uptimeSec = Math.floor((Date.now() - startedMs) / 1000);
  const hrs = Math.floor(uptimeSec / 3600);
  const mins = Math.floor((uptimeSec % 3600) / 60);
  const last = state.lastResult;
  const rows = last?.bestPerCorridor || [];

  const corridorRows = rows.length
    ? rows
        .map((r) => {
          const isHit = r.status === 'PROFITABLE';
          return `<tr>
            <td><strong>${esc(r.pair)}</strong></td>
            <td>$${esc(r.sliceUsd)}</td>
            <td>${esc(r.route)}</td>
            <td>${esc(fmtUsd(r.grossProfitUsd))}</td>
            <td class="${isHit ? 'pos' : 'neg'}">${esc(fmtUsd(r.netProfitUsd))}</td>
            <td><span class="pill ${isHit ? 'pill-hit' : 'pill-wait'}">${esc(r.status)}</span></td>
          </tr>`;
        })
        .join('')
    : `<tr><td colspan="6" class="muted">Running first live check — page refreshes automatically in 15 seconds.</td></tr>`;

  const hitRows = state.recentHits.length
    ? state.recentHits
        .slice(0, 20)
        .map(
          (h) => `<tr>
            <td>${esc(h.ts)}</td>
            <td><strong>${esc(h.pair)}</strong></td>
            <td>$${esc(h.sliceUsd)}</td>
            <td>${esc(h.route)}</td>
            <td class="pos">${esc(fmtUsd(h.netProfitUsd))}</td>
          </tr>`
        )
        .join('')
    : `<tr><td colspan="5" class="muted">None spotted yet since server started — checking every ${Math.round(LOOP_MS / 1000)} seconds.</td></tr>`;

  const feeText = last ? `$${Number(last.gasCostUsd).toFixed(5)}` : '—';
  const bestText = state.bestOverall ? `${fmtUsd(state.bestOverall.netProfitUsd)}` : '—';
  const bestSub = state.bestOverall ? `${state.bestOverall.pair} ($${state.bestOverall.sliceUsd})` : 'waiting for scan';
  const modeLabel = LIVE ? 'LIVE TRADING MODE' : 'Safe $0 Watch-Only Mode';

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <meta http-equiv="refresh" content="15" />
  <title>Celo 24/7 Cloud Watcher</title>
  <style>
    :root { color-scheme: dark; }
    * { box-sizing: border-box; }
    body { margin: 0; font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif; background: #0b1020; color: #e8ecf4; line-height: 1.5; }
    .wrap { max-width: 960px; margin: 0 auto; padding: 24px 16px 40px; }
    .badge { display: inline-block; padding: 4px 12px; border-radius: 999px; font-size: 13px; font-weight: 600; background: ${LIVE ? '#5c1f24' : '#133a2c'}; color: ${LIVE ? '#ff9fa6' : '#6ef2b8'}; }
    h1 { margin: 12px 0 6px; font-size: 26px; letter-spacing: -0.02em; }
    .sub { color: #9aa7bd; margin: 0 0 22px; font-size: 14px; }
    .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(175px, 1fr)); gap: 12px; margin-bottom: 24px; }
    .card { background: #131b31; border: 1px solid #222e4d; border-radius: 12px; padding: 14px 16px; }
    .label { font-size: 12px; color: #9aa7bd; text-transform: uppercase; letter-spacing: 0.04em; }
    .val { font-size: 24px; font-weight: 700; margin-top: 4px; font-variant-numeric: tabular-nums; }
    .hint { font-size: 12px; color: #8493ad; margin-top: 2px; }
    .panel { background: #131b31; border: 1px solid #222e4d; border-radius: 12px; padding: 16px; margin-bottom: 18px; overflow-x: auto; }
    h2 { margin: 0 0 12px; font-size: 17px; }
    table { width: 100%; border-collapse: collapse; font-size: 14px; }
    th, td { text-align: left; padding: 9px 10px; border-bottom: 1px solid #1e2944; white-space: nowrap; }
    th { color: #9aa7bd; font-size: 12px; text-transform: uppercase; letter-spacing: 0.04em; }
    .pos { color: #6ef2b8; font-weight: 600; font-variant-numeric: tabular-nums; }
    .neg { color: #cbd5e1; font-variant-numeric: tabular-nums; }
    .muted { color: #8493ad; }
    .pill { display: inline-block; padding: 2px 9px; border-radius: 999px; font-size: 12px; font-weight: 600; }
    .pill-hit { background: #133a2c; color: #6ef2b8; }
    .pill-wait { background: #1f2a44; color: #a7b4cc; }
    .footer { font-size: 13px; color: #8493ad; display: flex; gap: 16px; flex-wrap: wrap; align-items: center; }
    a { color: #7cc4ff; text-decoration: none; }
    a:hover { text-decoration: underline; }
    .err { background: #3b1d24; border: 1px solid #6b2b39; color: #ffb3ba; padding: 10px 14px; border-radius: 10px; margin-bottom: 16px; font-size: 13px; }
  </style>
</head>
<body>
  <div class="wrap">
    <span class="badge">${esc(modeLabel)}</span>
    <h1>Celo 24/7 Cloud Watcher</h1>
    <p class="sub">Watches 4 deep Celo pairs with real trade-size quotes only — zero fake spot-price alarms. Auto-refreshes every 15s. Uptime: ${hrs}h ${mins}m.</p>
    ${state.lastError ? `<div class="err">Latest check hiccup (retrying automatically): ${esc(state.lastError)}</div>` : ''}
    <div class="grid">
      <div class="card">
        <div class="label">Total Live Checks</div>
        <div class="val">${state.totalScans.toLocaleString()}</div>
        <div class="hint">every ${Math.round(LOOP_MS / 1000)}s</div>
      </div>
      <div class="card">
        <div class="label">Real Profitable Windows</div>
        <div class="val pos">${state.totalProfitableHits.toLocaleString()}</div>
        <div class="hint">target net &ge; $${MIN_NET_PROFIT_USD.toFixed(3)}</div>
      </div>
      <div class="card">
        <div class="label">Best Net Profit Seen</div>
        <div class="val">${esc(bestText)}</div>
        <div class="hint">${esc(bestSub)}</div>
      </div>
      <div class="card">
        <div class="label">Fee per Try</div>
        <div class="val">${esc(feeText)}</div>
        <div class="hint">${last ? `CELO $${last.celoUsd.toFixed(4)} | ${last.gasGwei} gwei` : 'loading...'}</div>
      </div>
    </div>

    <div class="panel">
      <h2>Latest Quotes — 4 Deep Celo Corridors</h2>
      <table>
        <thead><tr><th>Pair</th><th>Slice</th><th>Route</th><th>Gross</th><th>Net</th><th>Status</th></tr></thead>
        <tbody>${corridorRows}</tbody>
      </table>
    </div>

    <div class="panel">
      <h2>Recent Real Profitable Windows (Latest 20)</h2>
      <table>
        <thead><tr><th>Time (UTC)</th><th>Pair</th><th>Slice</th><th>Route</th><th>Est. Net</th></tr></thead>
        <tbody>${hitRows}</tbody>
      </table>
    </div>

    <div class="footer">
      <span>Last scan: ${esc(last?.ts || 'starting...')}</span>
      <a href="/api/stats">View JSON Stats (/api/stats)</a>
      <a href="/health">Health Check (/health)</a>
    </div>
  </div>
</body>
</html>`;
}

const server = http.createServer((req, res) => {
  const urlPath = (req.url || '/').split('?')[0];
  const uptimeSec = Math.floor((Date.now() - startedMs) / 1000);

  if (urlPath === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify({
        ok: true,
        mode: LIVE ? 'LIVE' : 'WATCH_ONLY',
        uptimeSec,
        totalScans: state.totalScans,
        totalProfitableHits: state.totalProfitableHits,
        lastScanAt: state.lastResult?.ts || null,
      })
    );
    return;
  }

  if (urlPath === '/api/stats') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify(
        {
          startedAt: state.startedAt,
          uptimeSec,
          mode: LIVE ? 'LIVE' : 'WATCH_ONLY',
          scanIntervalMs: LOOP_MS,
          minNetProfitUsd: MIN_NET_PROFIT_USD,
          totalScans: state.totalScans,
          totalProfitableHits: state.totalProfitableHits,
          bestOverall: state.bestOverall,
          perPairBest: state.perPairBest,
          lastError: state.lastError,
          lastResult: state.lastResult,
          recentHits: state.recentHits,
        },
        null,
        2
      )
    );
    return;
  }

  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(renderHtml());
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Celo 24/7 Cloud Watcher listening on http://0.0.0.0:${PORT} (${LIVE ? 'LIVE' : 'WATCH_ONLY'})`);
  scanLoop();
});
