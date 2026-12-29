import { readFile, appendFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { ethers } from 'ethers';

const __dirname = dirname(fileURLToPath(import.meta.url));
const LOG_FILE = process.env.LOG_FILE
  ? resolve(__dirname, process.env.LOG_FILE)
  : resolve(__dirname, 'bot-log.jsonl');

async function loadEnv() {
  const envPath = resolve(__dirname, '.env');
  if (!existsSync(envPath)) return;
  const text = await readFile(envPath, 'utf8');
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (!m) continue;
    const key = m[1];
    let val = m[2].trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!process.env[key]) process.env[key] = val;
  }
}

await loadEnv();

const CHAIN_ID = 42220;
const RPC_URL = process.env.CELO_RPC_URL || 'https://forno.celo.org';
export const LIVE = process.env.LIVE === '1';
export const MIN_NET_PROFIT_USD = Number(process.env.MIN_NET_PROFIT_USD || 0.015);
export const SCAN_INTERVAL_MS = Math.max(15000, Number(process.env.SCAN_INTERVAL_MS || 16000));
const FLASH_GAS_UNITS = 420000;
const TEXTILE_API = 'https://api.textilecredit.com';

const MIN_SQRT_RATIO_PLUS_ONE = 4295128740n;
const MAX_SQRT_RATIO_MINUS_ONE = 1461446703485210103287273052203988822378723970341n;

const CONTRACTS = {
  usdt: '0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e',
  reactor: '0xa9AA0a64769cBed4d3B1Ceb4Df01CdE915C235b3',
  quoterV2: '0x82825d0554fA07f7FC52Ab63c961F330fdEFa8E8',
};

// Every corridor below uses live Uniswap v3 exact QuoterV2 simulation + live Textile RFQ preview.
// Zero headline/spot-price shortcuts! Paced to stay comfortably under Textile's 30 req/min limit.
export const TEXTILE_CORRIDORS = [
  {
    pair: 'cNGN/USDT',
    token: '0xF6829D7393dAe24509eb1E52eE8e572e2E271a4f',
    decimals: 6,
    pool: '0x6519d56Eb0A69FC0338657784c783B169b8f7d32',
    fee: 100,
    token0IsUsdt: true,
    routes: [1, 2],
  },
  {
    pair: 'wARS/USDT',
    token: '0x0DC4F92879B7670e5f4e4e6e3c801D229129D90D',
    decimals: 18,
    pool: '0x5D8ef8B839be522b9E3d60a51EDB5837CD0b2391',
    fee: 100,
    token0IsUsdt: false,
    routes: [1, 2],
  },
  {
    pair: 'CELO/USDT',
    token: '0x471EcE3750Da237f93B8E339c536989b8978a438',
    decimals: 18,
    pool: '0x6cde5f5a192fbf3fd84df983aa6dc30dbd9f8fac',
    fee: 100,
    token0IsUsdt: false,
    routes: [1, 2],
  },
  {
    pair: 'USDC/USDT',
    token: '0xcebA9300f2b948710d2653dD7B07f33A8B32118C',
    decimals: 6,
    pool: '0x1a810e0b6c2dd5629afa2f0c898b9512c6f78846',
    fee: 100,
    token0IsUsdt: true,
    routes: [1], // Verified live: Textile currently quotes USDC -> USDT on Celo (not reverse).
  },
];

// All 4 real cloud hits happened on $200 slices; rotate so $200 runs most cycles plus $100 and $50 checks.
const SLICE_ROTATION_USD = [200, 100, 200, 50];
let cycleIndex = 0;
let lastRateRemaining = null;

const QUOTER_ABI = [
  'function quoteExactInputSingle((address tokenIn,address tokenOut,uint256 amountIn,uint24 fee,uint160 sqrtPriceLimitX96) params) view returns (uint256 amountOut,uint160 sqrtPriceX96After,uint32 initializedTicksCrossed,uint256 gasEstimate)',
  'function quoteExactOutputSingle((address tokenIn,address tokenOut,uint256 amount,uint24 fee,uint160 sqrtPriceLimitX96) params) view returns (uint256 amountIn,uint160 sqrtPriceX96After,uint32 initializedTicksCrossed,uint256 gasEstimate)',
];

const FLASH_ABI = [
  'function executeTextileFlashArb(address pool,bool zeroForOne,uint256 borrowAmount,uint160 sqrtPriceLimitX96,address borrowToken,address repayToken,uint256 minProfit,bytes reactorCalldata)',
];

const provider = new ethers.JsonRpcProvider(RPC_URL, CHAIN_ID);
const quoter = new ethers.Contract(CONTRACTS.quoterV2, QUOTER_ABI, provider);

let wallet = null;
let flashContract = null;
if (LIVE) {
  const pk = (process.env.PRIVATE_KEY || '').trim();
  const fc = (process.env.FLASH_CONTRACT || '').trim();
  if (!/^0x[0-9a-fA-F]{64}$/.test(pk) || !ethers.isAddress(fc)) {
    console.error('LIVE=1 requires valid PRIVATE_KEY and FLASH_CONTRACT in .env. Refusing to start.');
    process.exit(1);
  }
  wallet = new ethers.Wallet(pk, provider);
  flashContract = new ethers.Contract(fc, FLASH_ABI, wallet);
}

const once = process.argv.includes('--once');
const runMinutesArg = process.argv.find((a) => a.startsWith('--minutes='));
const RUN_MINUTES = Number(runMinutesArg ? runMinutesArg.split('=')[1] : (process.env.RUN_MINUTES || 0));
let lastCeloUsd = 0.052;
let lastCeloUsdAt = 0;

async function getCeloUsd() {
  if (Date.now() - lastCeloUsdAt < 60000) return lastCeloUsd;
  try {
    const r = await fetch('https://api.coingecko.com/api/v3/simple/price?ids=celo&vs_currencies=usd', {
      signal: AbortSignal.timeout(6000),
    });
    const d = await r.json();
    const p = Number(d?.celo?.usd);
    if (Number.isFinite(p) && p > 0) {
      lastCeloUsd = p;
      lastCeloUsdAt = Date.now();
    }
  } catch {}
  return lastCeloUsd;
}

async function textilePreview(sellToken, buyToken, sellAmountRaw) {
  await sleep(250); // gentle pacing to avoid HTTP 429 bursts (limit is 30 req/min per IP)
  const res = await fetch(`${TEXTILE_API}/v2/rfq/preview`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      chainId: CHAIN_ID,
      sellToken,
      buyToken,
      sellAmount: sellAmountRaw.toString(),
    }),
    signal: AbortSignal.timeout(8000),
  });
  const rem = res.headers.get('x-ratelimit-remaining');
  if (rem !== null && Number.isFinite(Number(rem))) lastRateRemaining = Number(rem);
  if (!res.ok) return null;
  const json = await res.json();
  return json?.data || json;
}

async function signTakerControl() {
  const nonce = '0x' + randomBytes(32).toString('hex');
  const issuedAt = Date.now();
  const signature = await wallet.signTypedData(
    { name: 'Textile Taker Control', version: '1', chainId: CHAIN_ID },
    {
      TakerControl: [
        { name: 'taker', type: 'address' },
        { name: 'chainId', type: 'uint256' },
        { name: 'nonce', type: 'bytes32' },
        { name: 'issuedAt', type: 'uint256' },
      ],
    },
    { taker: wallet.address, chainId: CHAIN_ID, nonce, issuedAt }
  );
  return { nonce, issuedAt, signature };
}

async function textileRequestQuote(sellToken, buyToken, sellAmountRaw) {
  const sendReq = async (extra = {}) => {
    const res = await fetch(`${TEXTILE_API}/v2/rfq/request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chainId: CHAIN_ID,
        sellToken,
        buyToken,
        sellAmount: sellAmountRaw.toString(),
        taker: await flashContract.getAddress(),
        ...extra,
      }),
      signal: AbortSignal.timeout(20000),
    });
    const body = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, body };
  };

  let r = await sendReq();
  if (r.status === 401 && r.body?.error?.details?.reason === 'proof_of_control_required') {
    r = await sendReq({ takerProof: await signTakerControl() });
  }
  if (!r.ok) {
    throw new Error(`Textile quote HTTP ${r.status}: ${JSON.stringify(r.body).slice(0, 140)}`);
  }
  return r.body?.data || r.body;
}

async function checkTextileCorridor(corridor, sliceUsd, gasCostUsd) {
  const candidates = [];
  const baseSymbol = corridor.pair.split('/')[0];
  const usdtInRaw = BigInt(sliceUsd) * 1_000_000n;

  // Route 1: Borrow `token` from Uniswap -> sell `token` on Textile for USDT -> repay Uniswap in USDT.
  if (corridor.routes.includes(1)) {
    try {
      const qOut = await quoter.quoteExactInputSingle.staticCall({
        tokenIn: CONTRACTS.usdt,
        tokenOut: corridor.token,
        amountIn: usdtInRaw,
        fee: corridor.fee,
        sqrtPriceLimitX96: 0n,
      });
      const borrowTokenRaw = qOut[0];
      const gasEstUni = Number(qOut[3]);
      if (borrowTokenRaw > 0n && gasEstUni < 800000) {
        const qExact = await quoter.quoteExactOutputSingle.staticCall({
          tokenIn: CONTRACTS.usdt,
          tokenOut: corridor.token,
          amount: borrowTokenRaw,
          fee: corridor.fee,
          sqrtPriceLimitX96: 0n,
        });
        const owedUsdtRaw = qExact[0];
        const preview = await textilePreview(corridor.token, CONTRACTS.usdt, borrowTokenRaw);
        if (preview?.status === 'preview' && preview?.buyAmount) {
          const textileOutUsdtRaw = BigInt(preview.buyAmount);
          const grossProfitUsd = Number(textileOutUsdtRaw - owedUsdtRaw) / 1e6;
          const netProfitUsd = grossProfitUsd - gasCostUsd;
          candidates.push({
            pair: corridor.pair,
            route: `Borrow ${baseSymbol} -> Sell Textile`,
            sliceUsd,
            borrowToken: corridor.token,
            repayToken: CONTRACTS.usdt,
            repayDecimals: 6,
            borrowAmountRaw: borrowTokenRaw,
            owedRaw: owedUsdtRaw,
            textileOutRaw: textileOutUsdtRaw,
            zeroForOne: corridor.token0IsUsdt,
            pool: corridor.pool,
            grossProfitUsd,
            netProfitUsd,
            status: netProfitUsd >= MIN_NET_PROFIT_USD ? 'PROFITABLE' : 'WAIT',
          });
        }
      }
    } catch {}
  }

  // Route 2: Borrow USDT from Uniswap -> buy `token` on Textile -> repay Uniswap in `token`.
  if (corridor.routes.includes(2)) {
    try {
      const preview = await textilePreview(CONTRACTS.usdt, corridor.token, usdtInRaw);
      if (preview?.status === 'preview' && preview?.buyAmount) {
        const textileOutTokenRaw = BigInt(preview.buyAmount);
        const qExact = await quoter.quoteExactOutputSingle.staticCall({
          tokenIn: corridor.token,
          tokenOut: CONTRACTS.usdt,
          amount: usdtInRaw,
          fee: corridor.fee,
          sqrtPriceLimitX96: 0n,
        });
        const owedTokenRaw = qExact[0];
        const gasEstUni = Number(qExact[3]);
        if (gasEstUni < 800000 && owedTokenRaw > 0n) {
          const tokenScale = 10 ** corridor.decimals;
          const approxTokenUsd = sliceUsd / (Number(owedTokenRaw) / tokenScale);
          const profitToken = Number(textileOutTokenRaw - owedTokenRaw) / tokenScale;
          const grossProfitUsd = profitToken * approxTokenUsd;
          const netProfitUsd = grossProfitUsd - gasCostUsd;
          candidates.push({
            pair: corridor.pair,
            route: `Borrow USDT -> Buy ${baseSymbol} on Textile`,
            sliceUsd,
            borrowToken: CONTRACTS.usdt,
            repayToken: corridor.token,
            repayDecimals: corridor.decimals,
            borrowAmountRaw: usdtInRaw,
            owedRaw: owedTokenRaw,
            textileOutRaw: textileOutTokenRaw,
            zeroForOne: !corridor.token0IsUsdt,
            pool: corridor.pool,
            grossProfitUsd,
            netProfitUsd,
            status: netProfitUsd >= MIN_NET_PROFIT_USD ? 'PROFITABLE' : 'WAIT',
          });
        }
      }
    } catch {}
  }

  return candidates.sort((a, b) => b.netProfitUsd - a.netProfitUsd);
}

async function tryExecuteLive(opp, gasCostUsd) {
  if (!LIVE || !flashContract) return;
  console.log(`[LIVE] Requesting firm Textile quote for ${opp.pair} (${opp.route}, $${opp.sliceUsd})...`);
  const q = await textileRequestQuote(opp.borrowToken, opp.repayToken, opp.borrowAmountRaw);
  const toAddr = q?.transactions?.swap?.to;
  const calldata = q?.transactions?.swap?.data;
  if (!toAddr || !calldata || toAddr.toLowerCase() !== CONTRACTS.reactor.toLowerCase()) {
    throw new Error('Textile returned invalid target contract — aborting safely.');
  }

  const minProfitRaw = opp.repayDecimals === 6
    ? BigInt(Math.max(1000, Math.floor((gasCostUsd + MIN_NET_PROFIT_USD) * 1e6)))
    : BigInt(Math.max(1, Math.floor(Number(opp.owedRaw) * 0.0001)));

  const sqrtLimit = opp.zeroForOne ? MIN_SQRT_RATIO_PLUS_ONE : MAX_SQRT_RATIO_MINUS_ONE;

  try {
    await flashContract.executeTextileFlashArb.staticCall(
      opp.pool,
      opp.zeroForOne,
      opp.borrowAmountRaw,
      sqrtLimit,
      opp.borrowToken,
      opp.repayToken,
      minProfitRaw,
      calldata
    );
  } catch (simErr) {
    console.log(`[SAFE ABORT — $0 GAS] Pre-trade check rejected trade: ${simErr.shortMessage || simErr.message}`);
    return;
  }

  console.log('[LIVE] Pre-trade check PASSED! Sending atomic borrow-and-repay trade...');
  const tx = await flashContract.executeTextileFlashArb(
    opp.pool,
    opp.zeroForOne,
    opp.borrowAmountRaw,
    sqrtLimit,
    opp.borrowToken,
    opp.repayToken,
    minProfitRaw,
    calldata,
    { gasLimit: 600000n }
  );
  console.log(`[LIVE] Sent tx: ${tx.hash}`);
  const receipt = await tx.wait();
  console.log(`[LIVE] Confirmed in block ${receipt.blockNumber} (status=${receipt.status})`);

  if (q.rfqId && q.claimToken) {
    await fetch(`${TEXTILE_API}/v2/rfq/${q.rfqId}/submit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-rfq-claim': q.claimToken },
      body: JSON.stringify({ txHash: tx.hash }),
    }).catch(() => {});
  }
}

export async function runCycle({ writeLog = !once, printTable = true } = {}) {
  const [feeData, celoUsd] = await Promise.all([provider.getFeeData(), getCeloUsd()]);
  const gasPrice = feeData.gasPrice || ethers.parseUnits('200', 'gwei');
  const gasGwei = Number(ethers.formatUnits(gasPrice, 'gwei'));
  const gasCostUsd = Number(ethers.formatEther(gasPrice * BigInt(FLASH_GAS_UNITS))) * celoUsd;

  const sliceUsd = SLICE_ROTATION_USD[cycleIndex % SLICE_ROTATION_USD.length];
  cycleIndex += 1;

  // Run sequentially (7 Textile previews total) so we stay safely under Textile's 30 req/min limit.
  const corridorResults = [];
  for (const corridor of TEXTILE_CORRIDORS) {
    corridorResults.push(await checkTextileCorridor(corridor, sliceUsd, gasCostUsd));
  }

  const bestPerCorridor = corridorResults
    .map((arr) => arr[0])
    .filter(Boolean)
    .map((o) => ({
      ...o,
      grossProfitUsd: Number(o.grossProfitUsd.toFixed(4)),
      netProfitUsd: Number(o.netProfitUsd.toFixed(4)),
    }));
  const profitableOpps = corridorResults
    .flat()
    .filter((o) => o.status === 'PROFITABLE')
    .sort((a, b) => b.netProfitUsd - a.netProfitUsd);
  const ts = new Date().toISOString();

  if (printTable) {
    console.log(`\n=== Celo Instant Borrow-and-Repay Bot (${LIVE ? 'LIVE MODE' : 'WATCH-ONLY $0 MODE'}) | ${ts} ===`);
    console.log(
      `CELO: $${celoUsd.toFixed(4)} | Gas: ${gasGwei.toFixed(2)} gwei | ` +
      `Est. 1 borrow-and-repay fee: $${gasCostUsd.toFixed(5)} ($1 buys ~${Math.floor(1 / gasCostUsd)} tries)`
    );
    console.log('\nAll 4 Deep Celo Corridors — Textile <-> Uniswap v3 (Exact Executable Quotes):');
    console.table(
      bestPerCorridor.map((o) => ({
        Pair: o.pair,
        Slice: `$${o.sliceUsd}`,
        Route: o.route,
        'Gross $': `$${o.grossProfitUsd.toFixed(4)}`,
        'Net $': `$${o.netProfitUsd.toFixed(4)}`,
        Status: o.status,
      }))
    );
  }

  for (const opp of profitableOpps) {
    if (LIVE) {
      try {
        await tryExecuteLive(opp, gasCostUsd);
      } catch (err) {
        console.error(`[LIVE ERR] ${opp.pair}: ${err.message}`);
      }
    }
  }

  const compactBest = bestPerCorridor.map((o) => ({
    pair: o.pair,
    route: o.route,
    sliceUsd: o.sliceUsd,
    grossProfitUsd: o.grossProfitUsd,
    netProfitUsd: o.netProfitUsd,
    status: o.status,
  }));

  if (writeLog) {
    await appendFile(
      LOG_FILE,
      JSON.stringify({
        ts,
        gasCostUsd: Number(gasCostUsd.toFixed(6)),
        textileBest: compactBest,
      }) + '\n',
      'utf8'
    );
  }

  return {
    ts,
    celoUsd: Number(celoUsd.toFixed(5)),
    gasGwei: Number(gasGwei.toFixed(2)),
    gasCostUsd: Number(gasCostUsd.toFixed(6)),
    sliceUsd,
    rateLimitRemaining: lastRateRemaining,
    bestPerCorridor: compactBest,
    profitableOpps: profitableOpps.map((o) => ({
      pair: o.pair,
      route: o.route,
      sliceUsd: o.sliceUsd,
      grossProfitUsd: Number(o.grossProfitUsd.toFixed(4)),
      netProfitUsd: Number(o.netProfitUsd.toFixed(4)),
      status: o.status,
    })),
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  if (once) {
    await runCycle();
  } else if (RUN_MINUTES > 0) {
    const startedAt = Date.now();
    const stopAt = startedAt + RUN_MINUTES * 60 * 1000;
    let cycles = 0;
    console.log(`Cloud watch window started: ${RUN_MINUTES} min, every ${SCAN_INTERVAL_MS / 1000}s (logging to ${LOG_FILE}).`);
    while (Date.now() < stopAt) {
      try {
        await runCycle();
        cycles += 1;
      } catch (err) {
        console.error(`Scan error: ${err.message}`);
      }
      const remaining = stopAt - Date.now();
      if (remaining <= 0) break;
      await sleep(Math.min(SCAN_INTERVAL_MS, remaining));
    }
    console.log(`Cloud watch window finished cleanly: ${cycles} scans completed.`);
    process.exit(0);
  } else {
    await runCycle();
    console.log(`\nWatching every ${SCAN_INTERVAL_MS / 1000}s (logging to ${LOG_FILE}). Press Ctrl+C to stop.`);
    while (true) {
      await sleep(SCAN_INTERVAL_MS);
      try {
        await runCycle();
      } catch (err) {
        console.error(`Scan error: ${err.message}`);
      }
    }
  }
}
