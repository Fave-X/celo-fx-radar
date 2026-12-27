# Celo Instant Borrow-and-Repay Bot (`$0` Trading Cash, Safety-Locked)

This folder holds your complete **Celo Instant Borrow-and-Repay Bot** — built in **watch-only mode by default (`LIVE=0`)** so you never risk a single cent until you confirm real live profit windows.

## What's inside

- **`contracts/CeloFlashArb.sol`** — Your small, safety-locked smart contract. It only allows **your wallet** to call it, only sends borrowed tokens to Textile's official settlement contract, checks that **repayment + minimum profit** are sitting in the contract before finishing, and cancels the entire trade automatically if profit disappears.
- **`scripts/compile.mjs`** — Compiles `CeloFlashArb.sol` cleanly into `artifacts/CeloFlashArb.json`.
- **`scripts/deploy.mjs`** — Shows exact live deployment cost first (dry run), and only deploys when you pass `--confirm`.
- **`bot.mjs`** — Checks **real executable quotes** across:
  - **Hunting Ground A:** Textile ↔ Uniswap v3 (`cNGN/USDT` and `wARS/USDT` in both directions across \$50, \$100, and \$200 sizes)
  - **Hunting Ground B:** Celo `EURm/USDm` across Uniswap v3, SushiSwap v2, and Ubeswap v2 (honestly subtracting real pool fees so you never chase fake gaps)
- **`.env.example`** — Safe template for your wallet key & deployed contract address (never committed to GitHub!).

## Step 1 — Free Watch-Only Check (Zero Risk)

```powershell
npm run radar      # runs 1 live check and exits
npm run watch      # keeps scanning every 3s and logs to bot-log.jsonl
```

## Step 2 — Deploy Your Helper Contract (Uses ~\$0.01–\$0.02 of Your \$3 in `CELO`)

1. Create a **brand-new burner wallet** (MetaMask or Rabby) and send **\$3 worth of `CELO`** (on the **Celo** network) — never use your main savings wallet!
2. Copy `.env.example` to `.env`, and paste your new burner wallet's private key into `PRIVATE_KEY=""`.
3. Preview the exact deployment cost (spends \$0):
   ```powershell
   npm run deploy
   ```
4. When you're happy with the fee, deploy live:
   ```powershell
   node scripts/deploy.mjs --confirm
   ```
5. Copy the printed contract address into `FLASH_CONTRACT=""` inside `.env`.

## Step 3 — Turn On Live Mode (Free Pre-Trade Check Protects Your \$3!)

Set `LIVE="1"` in `.env` and run `npm run watch`. Before sending *any* real transaction, `bot.mjs` runs a **free practice check** directly on Celo (`staticCall`). If the trade would lose money or revert, it stops immediately at **\$0.00 cost**.

## Step 4 — Run 24/7 Free at Fast Data-Center Speed (\$0/month)

Create a free **Oracle Cloud Always Free** server (pick **Frankfurt** or **Ashburn** region for ~5–15ms network speed — matching paid \$20/mo VPS bots for free!), install Node.js 20+, upload this folder (never push `.env` to a public repo!), and run `node bot.mjs` with `pm2` or `systemd`.
