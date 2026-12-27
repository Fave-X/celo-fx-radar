import { readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ethers } from 'ethers';

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, '..');

async function loadEnv() {
  const envPath = resolve(rootDir, '.env');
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

const confirm = process.argv.includes('--confirm');
const rpcUrl = process.env.CELO_RPC_URL || 'https://forno.celo.org';
const privateKey = (process.env.PRIVATE_KEY || '').trim();

if (!privateKey || !/^0x[0-9a-fA-F]{64}$/.test(privateKey)) {
  console.error('Missing or invalid PRIVATE_KEY.');
  console.error('Copy .env.example to .env and paste a brand-new burner wallet key (funded with ~$3 in CELO only).');
  process.exit(1);
}

const artifactPath = resolve(rootDir, 'artifacts', 'CeloFlashArb.json');
if (!existsSync(artifactPath)) {
  console.error('Artifact not found. Run `npm run compile` first.');
  process.exit(1);
}

const artifact = JSON.parse(await readFile(artifactPath, 'utf8'));
const provider = new ethers.JsonRpcProvider(rpcUrl, 42220);
const wallet = new ethers.Wallet(privateKey, provider);
const factory = new ethers.ContractFactory(artifact.abi, artifact.bytecode, wallet);

const [balanceWei, feeData, celoPriceRes] = await Promise.all([
  provider.getBalance(wallet.address),
  provider.getFeeData(),
  fetch('https://api.coingecko.com/api/v3/simple/price?ids=celo&vs_currencies=usd')
    .then((r) => r.json())
    .catch(() => ({ celo: { usd: 0.052 } })),
]);

const celoUsd = Number(celoPriceRes?.celo?.usd) || 0.052;
const deployTxReq = await factory.getDeployTransaction();
const estGas = await provider.estimateGas({ ...deployTxReq, from: wallet.address });
const gasPrice = feeData.gasPrice || ethers.parseUnits('200', 'gwei');
const estCostWei = estGas * gasPrice;
const estCostCelo = Number(ethers.formatEther(estCostWei));
const estCostUsd = estCostCelo * celoUsd;
const balCelo = Number(ethers.formatEther(balanceWei));

console.log(`Deployer wallet: ${wallet.address}`);
console.log(`Wallet balance:  ${balCelo.toFixed(4)} CELO (~$${(balCelo * celoUsd).toFixed(2)})`);
console.log(`Est. deploy gas: ${estGas.toString()} units`);
console.log(`Est. deploy fee: ${estCostCelo.toFixed(5)} CELO (~$${estCostUsd.toFixed(4)})`);

if (balanceWei < estCostWei) {
  console.error('Not enough CELO in this wallet to cover deployment fee.');
  process.exit(1);
}

if (!confirm) {
  console.log('\nDry-run check complete. Add `--confirm` to actually deploy:');
  console.log('  node scripts/deploy.mjs --confirm');
  process.exit(0);
}

console.log('\nDeploying CeloFlashArb to Celo Mainnet...');
const contract = await factory.deploy();
await contract.waitForDeployment();
const address = await contract.getAddress();
const txHash = contract.deploymentTransaction()?.hash || '';

const outPath = resolve(rootDir, 'deployed.json');
await writeFile(
  outPath,
  JSON.stringify(
    {
      contract: 'CeloFlashArb',
      chainId: 42220,
      address,
      owner: wallet.address,
      txHash,
      deployedAt: new Date().toISOString(),
    },
    null,
    2
  ),
  'utf8'
);

console.log(`Deployed CeloFlashArb at: ${address}`);
console.log(`Transaction hash:         ${txHash}`);
console.log(`Saved details to:         ${outPath}`);
console.log(`\nNext: put FLASH_CONTRACT="${address}" inside your .env file.`);
