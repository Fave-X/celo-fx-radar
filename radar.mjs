import { appendFile } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const LOG_FILE = resolve(__dirname, 'radar-log.jsonl');

const RPC_URL = 'https://forno.celo.org';
const USDT_ADDR = '0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e';
const TRADE_SIZE_USD = 200;
const FLASH_GAS_UNITS = 350000;
const EST_POOL_AND_PROTOCOL_FEE_PCT = 0.02; // 0.01% pool + 0.01% Textile fee

const POOLS = [
  {
    pair: 'cNGN/USDT',
    symbol: 'NGN',
    pool: '0x6519d56Eb0A69FC0338657784c783B169b8f7d32',
    decimals: 6,
    textilePair: 'cngn-usdt',
  },
  {
    pair: 'wARS/USDT',
    symbol: 'ARS',
    pool: '0x5D8ef8B839be522b9E3d60a51EDB5837CD0b2391',
    decimals: 18,
    textilePair: 'wars-usdt',
  },
  {
    pair: 'USDC/USDT',
    symbol: 'USD',
    pool: '0x1a810e0B6c2dd5629AFa2f0c898b9512C6F78846',
    decimals: 6,
    textilePair: null,
  },
];

const EXTRA_FX_SYMBOLS = ['BRL', 'KES', 'COP', 'XOF', 'PHP', 'EUR'];

const once = process.argv.includes('--once');
const intervalArg = process.argv.find((arg) => arg.startsWith('--interval='));
const intervalMs = intervalArg ? Math.max(5000, Number(intervalArg.split('=')[1]) || 10000) : 10000;

const token0Cache = new Map();

async function rpcCall(method, params) {
  const res = await fetch(RPC_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  if (!res.ok) throw new Error(`RPC HTTP ${res.status}`);
  const data = await res.json();
  if (data.error) throw new Error(data.error.message || 'RPC error');
  return data.result;
}

async function fetchJsonSafe(url, fallback = null) {
  try {
    const res = await fetch(url, { headers: { 'User-Agent': 'CeloFxRadar/1.0' } });
    if (!res.ok) return fallback;
    return await res.json();
  } catch {
    return fallback;
  }
}

async function getPoolPriceUsdtPerToken(p) {
  let token0 = token0Cache.get(p.pool);
  if (!token0) {
    const t0Hex = await rpcCall('eth_call', [{ to: p.pool, data: '0x0dfe1681' }, 'latest']);
    token0 = '0x' + t0Hex.slice(26).toLowerCase();
    token0Cache.set(p.pool, token0);
  }

  const slot0Hex = await rpcCall('eth_call', [{ to: p.pool, data: '0x3850c7bd' }, 'latest']);
  const sqrtPriceX96 = BigInt('0x' + slot0Hex.slice(2, 66));
  // Multiply ratio carefully using float math after scaling sqrtPriceX96 / 2^96.
  const sqrtFloat = Number(sqrtPriceX96) / 2 ** 96;
  const rawRatio = sqrtFloat * sqrtFloat;

  if (token0 === USDT_ADDR.toLowerCase()) {
    // rawRatio = rawToken / rawUsdt -> tokensPerUsdt = rawRatio * 10^(6 - dec)
    const tokensPerUsdt = rawRatio * 10 ** (6 - p.decimals);
    return tokensPerUsdt > 0 ? 1 / tokensPerUsdt : 0;
  }
  // rawRatio = rawUsdt / rawToken -> usdtPerToken = rawRatio * 10^(dec - 6)
  return rawRatio * 10 ** (p.decimals - 6);
}

async function runScan() {
  const [gasPriceHex, celoPriceData, fxData, ...poolAndTextile] = await Promise.all([
    rpcCall('eth_gasPrice', []),
    fetchJsonSafe('https://api.coingecko.com/api/v3/simple/price?ids=celo&vs_currencies=usd', null),
    fetchJsonSafe('https://open.er-api.com/v6/latest/USD', null),
    ...POOLS.map(async (p) => {
      const [uniPrice, textile] = await Promise.all([
        getPoolPriceUsdtPerToken(p).catch(() => null),
        p.textilePair
          ? fetchJsonSafe(`https://api.textilecredit.com/price?chainId=42220&pair=${p.textilePair}`, null)
          : Promise.resolve(null),
      ]);
      return { ...p, uniPrice, textilePrice: textile?.price ? Number(textile.price) : null };
    }),
  ]);

  const gasPriceWei = Number(BigInt(gasPriceHex));
  const gasPriceGwei = gasPriceWei / 1e9;
  const celoUsd = Number(celoPriceData?.celo?.usd) || 0.052;
  const gasCostUsd = (gasPriceWei / 1e18) * FLASH_GAS_UNITS * celoUsd;
  const txsPerDollar = gasCostUsd > 0 ? Math.floor(1 / gasCostUsd) : 0;
  const rates = fxData?.rates || {};

  const rows = poolAndTextile.map((item) => {
    const worldRatePerUsd = item.symbol === 'USD' ? 1 : Number(rates[item.symbol]) || null;
    const worldUsdPerToken = worldRatePerUsd ? 1 / worldRatePerUsd : null;

    let grossGapPct = null;
    let feeUsd = (TRADE_SIZE_USD * EST_POOL_AND_PROTOCOL_FEE_PCT) / 100;
    let netProfitUsd = null;
    let status = 'INFO';
    let direction = '—';

    if (item.uniPrice && item.textilePrice) {
      const diffPct = ((item.uniPrice - item.textilePrice) / item.textilePrice) * 100;
      grossGapPct = Math.abs(diffPct);
      direction = diffPct >= 0 ? 'Buy Textile -> Sell Uniswap' : 'Buy Uniswap -> Sell Textile';
      const grossProfitUsd = (TRADE_SIZE_USD * grossGapPct) / 100;
      netProfitUsd = grossProfitUsd - feeUsd - gasCostUsd;
      status = netProfitUsd > 0 ? 'PROFITABLE' : 'WAIT';
    }

    const onChainVsWorldPct =
      item.uniPrice && worldUsdPerToken
        ? ((item.uniPrice - worldUsdPerToken) / worldUsdPerToken) * 100
        : null;

    return {
      pair: item.pair,
      uniPrice: item.uniPrice ? Number(item.uniPrice.toFixed(6)) : null,
      textilePrice: item.textilePrice ? Number(item.textilePrice.toFixed(6)) : null,
      grossGapPct: grossGapPct !== null ? Number(grossGapPct.toFixed(4)) : null,
      feeAndGasUsd: Number((feeUsd + gasCostUsd).toFixed(4)),
      netProfitOn200Usd: netProfitUsd !== null ? Number(netProfitUsd.toFixed(4)) : null,
      direction,
      status,
      worldUsdPerToken: worldUsdPerToken ? Number(worldUsdPerToken.toFixed(6)) : null,
      onChainVsWorldPct: onChainVsWorldPct !== null ? Number(onChainVsWorldPct.toFixed(3)) : null,
    };
  });

  const ts = new Date().toISOString();
  console.log(`\n=== Celo Local-Currency Profit Radar (Watch-Only, $0 Risk) | ${ts} ===`);
  console.log(
    `Live fee rate: ${gasPriceGwei.toFixed(2)} gwei | CELO price: $${celoUsd.toFixed(4)} | ` +
    `Est. 1 borrow-and-repay trade cost: $${gasCostUsd.toFixed(5)} ($1 buys ~${txsPerDollar} tries)`
  );

  console.table(
    rows.map((r) => ({
      Pair: r.pair,
      Uniswap: r.uniPrice ?? 'n/a',
      Textile: r.textilePrice ?? '—',
      'Gap %': r.grossGapPct !== null ? `${r.grossGapPct.toFixed(3)}%` : '—',
      'Fee+Gas': `$${r.feeAndGasUsd.toFixed(4)}`,
      'Net on $200': r.netProfitOn200Usd !== null ? `$${r.netProfitOn200Usd.toFixed(4)}` : '—',
      'vs World FX': r.onChainVsWorldPct !== null ? `${r.onChainVsWorldPct >= 0 ? '+' : ''}${r.onChainVsWorldPct.toFixed(2)}%` : '—',
      Status: r.status,
    }))
  );

  if (rates && Object.keys(rates).length > 0) {
    const mentoRef = EXTRA_FX_SYMBOLS
      .filter((sym) => rates[sym])
      .map((sym) => `${sym}: ${Number(rates[sym]).toFixed(2)}/$`)
      .join(' | ');
    console.log(`Other Celo/Mento world reference rates to monitor next -> ${mentoRef}`);
  }

  const record = {
    timestamp: ts,
    gasPriceGwei: Number(gasPriceGwei.toFixed(3)),
    celoUsd: Number(celoUsd.toFixed(5)),
    gasCostUsd: Number(gasCostUsd.toFixed(6)),
    tradeSizeUsd: TRADE_SIZE_USD,
    rows,
  };

  if (!once) {
    await appendFile(LOG_FILE, JSON.stringify(record) + '\n', 'utf8');
  }
}

await runScan();
if (!once) {
  console.log(`\nLogging every ${intervalMs / 1000}s to ${LOG_FILE} (press Ctrl+C to stop).`);
  setInterval(() => {
    runScan().catch((err) => console.error(`Scan error: ${err.message}`));
  }, intervalMs);
}
