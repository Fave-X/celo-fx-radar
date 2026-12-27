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
  profitableTextileScans: 0,
  profitableEurmScans: 0,
  bestTextile: null,
  bestEurm: null,
  recentWindows: [],
};

if (existsSync(summaryPath)) {
  try {
    summary = { ...summary, ...JSON.parse(await readFile(summaryPath, 'utf8')) };
  } catch {}
}

let windowScans = 0;
let windowHits = 0;
let windowBestTextileNet = null;
let windowBestTextilePair = null;
let windowBestEurmGap = null;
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
        if (!summary.bestTextile || net > summary.bestTextile.netProfitUsd) {
          summary.bestTextile = {
            netProfitUsd: net,
            grossProfitUsd: Number(item.grossProfitUsd),
            pair: item.pair,
            route: item.route,
            sliceUsd: item.sliceUsd,
            ts: row.ts,
          };
        }
        if (windowBestTextileNet === null || net > windowBestTextileNet) {
          windowBestTextileNet = net;
          windowBestTextilePair = item.pair;
        }
      }
      if (item.status === 'PROFITABLE') {
        summary.profitableTextileScans += 1;
        windowHits += 1;
        newHitLines.push(JSON.stringify({ ts: row.ts, source: 'textile', ...item }));
      }
    }

    if (row.eurmCheck) {
      const net200 = Number(row.eurmCheck.netProfitOn200Usd);
      const gapPct = Number(row.eurmCheck.grossGapPct);
      if (Number.isFinite(net200)) {
        if (!summary.bestEurm || net200 > summary.bestEurm.netProfitOn200Usd) {
          summary.bestEurm = {
            netProfitOn200Usd: net200,
            grossGapPct: gapPct,
            buyVenue: row.eurmCheck.buyVenue,
            sellVenue: row.eurmCheck.sellVenue,
            ts: row.ts,
          };
        }
      }
      if (Number.isFinite(gapPct)) {
        if (windowBestEurmGap === null || gapPct > windowBestEurmGap) {
          windowBestEurmGap = gapPct;
        }
      }
      if (row.eurmCheck.status === 'PROFITABLE') {
        summary.profitableEurmScans += 1;
        windowHits += 1;
        newHitLines.push(JSON.stringify({ ts: row.ts, source: 'eurm_dex', ...row.eurmCheck }));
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
    bestTextileNetUsd: windowBestTextileNet !== null ? Number(windowBestTextileNet.toFixed(4)) : null,
    bestTextilePair: windowBestTextilePair,
    bestEurmGapPct: windowBestEurmGap !== null ? Number(windowBestEurmGap.toFixed(3)) : null,
  });
  summary.recentWindows = summary.recentWindows.slice(0, 24);
}

await writeFile(summaryPath, JSON.stringify(summary, null, 2) + '\n', 'utf8');

const fmtUsd = (v) => (v === null || v === undefined || !Number.isFinite(Number(v)) ? '—' : `$${Number(v).toFixed(4)}`);
const bestTextStr = summary.bestTextile
  ? `${fmtUsd(summary.bestTextile.netProfitUsd)} (${summary.bestTextile.pair}, ${summary.bestTextile.ts})`
  : '—';
const bestEurmStr = summary.bestEurm
  ? `${summary.bestEurm.grossGapPct.toFixed(3)}% gap / ${fmtUsd(summary.bestEurm.netProfitOn200Usd)} on $200 (${summary.bestEurm.ts})`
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
  .filter(Boolean);

const recentRows = summary.recentWindows.slice(0, 10).map((w) => {
  const bestText = w.bestTextileNetUsd !== null ? `${fmtUsd(w.bestTextileNetUsd)} (${w.bestTextilePair || ''})` : '—';
  const bestGap = w.bestEurmGapPct !== null ? `${Number(w.bestEurmGapPct).toFixed(3)}%` : '—';
  return `| ${w.finishedAt} | ${w.scans} | ${w.profitableHits} | ${bestText} | ${bestGap} |`;
});

let hitsSection = 'None spotted yet — prices have stayed evenly balanced so far.';
if (latestHits.length > 0) {
  const hitRows = latestHits.map((h) => {
    if (h.source === 'textile') {
      return `| ${h.ts} | Textile | ${h.pair} | ${h.route} | ${fmtUsd(h.netProfitUsd)} |`;
    }
    return `| ${h.ts} | EURm DEX | EURm/USDm | Buy ${h.buyVenue} / Sell ${h.sellVenue} (${Number(h.grossGapPct).toFixed(3)}%) | ${fmtUsd(h.netProfitOn200Usd)} |`;
  });
  hitsSection = [
    '| Time (UTC) | Source | Pair | Route | Est. Net Profit |',
    '| :--- | :--- | :--- | :--- | :--- |',
    ...hitRows,
  ].join('\n');
}

const md = `# Celo Cloud Watcher — Live Report

**Safe $0 Watch-Only Mode** — runs automatically every 15 minutes on GitHub's free computers. No wallet keys are stored here and zero money is spent.

## Overall Summary

| Metric | Value |
| :--- | :--- |
| Total scans completed | ${summary.totalScans} |
| Total cloud runs | ${summary.totalRuns} |
| First check (UTC) | ${summary.firstScanAt || '—'} |
| Latest check (UTC) | ${summary.lastScanAt || '—'} |
| Profitable Textile windows found | ${summary.profitableTextileScans} |
| Profitable EURm windows found | ${summary.profitableEurmScans} |
| Best Textile net profit seen so far | ${bestTextStr} |
| Best EURm gap seen so far | ${bestEurmStr} |

## Recent Cloud Runs

| Finished (UTC) | Scans | Profitable Hits | Best Textile Net | Best EURm Gap |
| :--- | :-: | :-: | :--- | :--- |
${recentRows.length > 0 ? recentRows.join('\n') : '| — | 0 | 0 | — | — |'}

## Latest Profitable Hits

${hitsSection}
`;

await writeFile(reportPath, md, 'utf8');
console.log(`Updated cloud summary: windowScans=${windowScans}, totalScans=${summary.totalScans}, windowHits=${windowHits}`);
