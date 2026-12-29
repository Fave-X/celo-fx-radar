import { mkdir, readFile, writeFile, appendFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, '..');
const rawLogPath = resolve(rootDir, process.argv[2] || 'tmp-run-log.jsonl');
const logsDir = resolve(rootDir, 'logs');
const summaryPath = resolve(logsDir, 'watch-summary.json');
const reportPath = resolve(logsDir, 'LATEST-REPORT.md');
const hitsPath = resolve(logsDir, 'profitable-hits.jsonl');

await mkdir(logsDir, { recursive: true });
if (!existsSync(hitsPath)) {
  await writeFile(hitsPath, '', 'utf8');
}

let summary = {
  totalRuns: 0,
  totalScans: 0,
  firstScanAt: null,
  lastScanAt: null,
  profitableScans: 0,
  bestHit: null,
  recentWindows: [],
};

if (existsSync(summaryPath)) {
  try {
    const old = JSON.parse(await readFile(summaryPath, 'utf8'));
    summary = {
      totalRuns: Number(old.totalRuns || 0),
      totalScans: Number(old.totalScans || 0),
      firstScanAt: old.firstScanAt || null,
      lastScanAt: old.lastScanAt || null,
      profitableScans: Number(old.profitableScans ?? old.profitableTextileScans ?? 0),
      bestHit: old.bestHit || old.bestTextile || null,
      recentWindows: Array.isArray(old.recentWindows)
        ? old.recentWindows.map((w) => ({
            finishedAt: w.finishedAt,
            scans: w.scans,
            profitableHits: w.profitableHits,
            bestNetUsd: w.bestNetUsd ?? w.bestTextileNetUsd ?? null,
            bestPair: w.bestPair ?? w.bestTextilePair ?? null,
          }))
        : [],
    };
  } catch {}
}

let windowScans = 0;
let windowHits = 0;
let windowBestNet = null;
let windowBestPair = null;
const newHitLines = [];

if (existsSync(rawLogPath)) {
  const lines = (await readFile(rawLogPath, 'utf8')).split(/\r?\n/).filter((l) => l.trim().length > 0);
  for (const line of lines) {
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    windowScans += 1;
    summary.totalScans += 1;
    if (row.ts && (!summary.firstScanAt || row.ts < summary.firstScanAt)) summary.firstScanAt = row.ts;
    if (row.ts && (!summary.lastScanAt || row.ts > summary.lastScanAt)) summary.lastScanAt = row.ts;

    for (const item of row.textileBest || []) {
      const net = Number(item.netProfitUsd);
      if (Number.isFinite(net)) {
        if (!summary.bestHit || net > summary.bestHit.netProfitUsd) {
          summary.bestHit = {
            netProfitUsd: net,
            grossProfitUsd: Number(item.grossProfitUsd),
            pair: item.pair,
            route: item.route,
            sliceUsd: item.sliceUsd,
            ts: row.ts,
          };
        }
        if (windowBestNet === null || net > windowBestNet) {
          windowBestNet = net;
          windowBestPair = item.pair;
        }
      }
      if (item.status === 'PROFITABLE') {
        summary.profitableScans += 1;
        windowHits += 1;
        newHitLines.push(JSON.stringify({ ts: row.ts, source: 'textile', ...item }));
      }
    }
  }
}

if (newHitLines.length > 0) {
  await appendFile(hitsPath, newHitLines.join('\n') + '\n', 'utf8');
}

if (windowScans > 0) {
  summary.totalRuns += 1;
  summary.recentWindows.unshift({
    finishedAt: new Date().toISOString(),
    scans: windowScans,
    profitableHits: windowHits,
    bestNetUsd: windowBestNet !== null ? Number(windowBestNet.toFixed(4)) : null,
    bestPair: windowBestPair,
  });
  summary.recentWindows = summary.recentWindows.slice(0, 24);
}

await writeFile(summaryPath, JSON.stringify(summary, null, 2) + '\n', 'utf8');

const fmtUsd = (v) => (v === null || v === undefined || !Number.isFinite(Number(v)) ? '—' : `$${Number(v).toFixed(4)}`);
const bestStr = summary.bestHit
  ? `${fmtUsd(summary.bestHit.netProfitUsd)} (${summary.bestHit.pair}, $${summary.bestHit.sliceUsd}, ${summary.bestHit.ts})`
  : '—';

const allHitLines = (await readFile(hitsPath, 'utf8')).split(/\r?\n/).filter((l) => l.trim().length > 0);
const latestHits = allHitLines
  .slice(-10)
  .reverse()
  .map((l) => {
    try {
      return JSON.parse(l);
    } catch {
      return null;
    }
  })
  .filter((h) => h && h.source !== 'eurm_dex');

const recentRows = summary.recentWindows.slice(0, 10).map((w) => {
  const bestText = w.bestNetUsd !== null ? `${fmtUsd(w.bestNetUsd)} (${w.bestPair || ''})` : '—';
  return `| ${w.finishedAt} | ${w.scans} | ${w.profitableHits} | ${bestText} |`;
});

let hitsSection = 'None spotted yet — prices have stayed evenly balanced so far.';
if (latestHits.length > 0) {
  const hitRows = latestHits.map(
    (h) => `| ${h.ts} | ${h.pair} | $${h.sliceUsd} | ${h.route} | ${fmtUsd(h.netProfitUsd)} |`
  );
  hitsSection = [
    '| Time (UTC) | Pair | Slice | Route | Est. Net Profit |',
    '| :--- | :--- | :--- | :--- | :--- |',
    ...hitRows,
  ].join('\n');
}

const md = `# Celo Cloud Watcher — Live Report

**Safe $0 Watch-Only Mode** — watches 4 deep Celo pairs (**cNGN/USDT**, **wARS/USDT**, **CELO/USDT**, **USDC/USDT**) using real trade-size quotes only (false EURm/USDm spot-price alarm permanently removed). Zero wallet keys are stored here and zero money is spent.

## Overall Summary

| Metric | Value |
| :--- | :--- |
| Total scans completed | ${summary.totalScans} |
| Total cloud runs | ${summary.totalRuns} |
| First check (UTC) | ${summary.firstScanAt || '—'} |
| Latest check (UTC) | ${summary.lastScanAt || '—'} |
| Real profitable windows found | ${summary.profitableScans} |
| Best net profit seen so far | ${bestStr} |

## Recent Cloud Runs

| Finished (UTC) | Scans | Profitable Hits | Best Net Profit |
| :--- | :-: | :-: | :--- |
${recentRows.length > 0 ? recentRows.join('\n') : '| — | 0 | 0 | — |'}

## Latest Real Profitable Hits

${hitsSection}
`;

await writeFile(reportPath, md, 'utf8');
console.log(`Updated cloud summary: windowScans=${windowScans}, totalScans=${summary.totalScans}, windowHits=${windowHits}`);
