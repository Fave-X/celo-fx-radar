import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import solc from 'solc';

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, '..');
const sourcePath = resolve(rootDir, 'contracts', 'CeloFlashArb.sol');
const outDir = resolve(rootDir, 'artifacts');
const outPath = resolve(outDir, 'CeloFlashArb.json');

const source = await readFile(sourcePath, 'utf8');

const input = {
  language: 'Solidity',
  sources: {
    'CeloFlashArb.sol': { content: source },
  },
  settings: {
    optimizer: { enabled: true, runs: 200 },
    evmVersion: 'paris',
    outputSelection: {
      '*': {
        '*': ['abi', 'evm.bytecode.object'],
      },
    },
  },
};

const output = JSON.parse(solc.compile(JSON.stringify(input)));

const errors = (output.errors || []).filter((e) => e.severity === 'error');
const warnings = (output.errors || []).filter((e) => e.severity === 'warning');

for (const w of warnings) {
  console.warn(`[solc warning] ${w.formattedMessage}`);
}

if (errors.length > 0) {
  for (const e of errors) {
    console.error(`[solc error] ${e.formattedMessage}`);
  }
  process.exit(1);
}

const contract = output.contracts['CeloFlashArb.sol']['CeloFlashArb'];
const bytecodeHex = '0x' + contract.evm.bytecode.object;
const contractSizeBytes = contract.evm.bytecode.object.length / 2;

await mkdir(outDir, { recursive: true });
await writeFile(
  outPath,
  JSON.stringify(
    {
      contractName: 'CeloFlashArb',
      compiledAt: new Date().toISOString(),
      solcVersion: solc.version(),
      evmVersion: 'paris',
      contractSizeBytes,
      abi: contract.abi,
      bytecode: bytecodeHex,
    },
    null,
    2
  ),
  'utf8'
);

console.log(`Compiled CeloFlashArb.sol cleanly (${contractSizeBytes} bytes, evmVersion=paris).`);
console.log(`Saved artifact -> ${outPath}`);
