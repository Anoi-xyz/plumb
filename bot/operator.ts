// bot/operator.ts
// TapeFour Bot Operator Service
// State-driven ranked bot operator: scans game state on-chain, computes moves,
// simulates execution, and submits playBotMove with nonce tracking and gas margins.
//
// Key read from BOT_OPERATOR_KEY in .env — NEVER committed or logged.
//
// Usage:
//   npx tsx bot/operator.ts [--dry-run]
//   BOT_DIFFICULTY=hard npx tsx bot/operator.ts [--dry-run]

import { readFileSync, existsSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { createPublicClient, createWalletClient, http, parseAbi } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { selectBotMove, type Difficulty } from './minimax.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));

const DRY_RUN = process.argv.includes('--dry-run');

// ---- Config ----------------------------------------------------------------
function loadDotEnv(filepath: string): Record<string, string> {
  if (!existsSync(filepath)) return {};
  return Object.fromEntries(
    readFileSync(filepath, 'utf8').split('\n')
      .flatMap(line => {
        const m = line.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*)$/);
        return m ? [[m[1], m[2].trim().replace(/^["']|["']$/g, '')]] : [];
      })
  );
}
const env = loadDotEnv(join(__dirname, '../.env'));

const RPC_URL         = process.env.XLAYER_RPC_URL   ?? env.XLAYER_RPC_URL   ?? 'https://rpc.xlayer.tech';
const OPERATOR_KEY    = process.env.BOT_OPERATOR_KEY ?? env.BOT_OPERATOR_KEY;
let CONTRACT_ADDR     = process.env.TAPEFOUR_ADDRESS ?? env.TAPEFOUR_ADDRESS;

if (!CONTRACT_ADDR && existsSync(join(__dirname, '../deployments.json'))) {
  try {
    const d = JSON.parse(readFileSync(join(__dirname, '../deployments.json'), 'utf8'));
    if (d.tapeFour) CONTRACT_ADDR = d.tapeFour;
  } catch {}
}

const DIFFICULTY      = (process.env.BOT_DIFFICULTY  ?? env.BOT_DIFFICULTY  ?? 'medium') as Difficulty;

// Scan parameters
const SCAN_INTERVAL_MS = 3000;
const HEARTBEAT_INTERVAL_MS = 30000;
const MAX_SCAN_DEPTH = 200n;
const BASE_SAFETY_GAS = 4500000n; // ~3.5M required by TapeOut circuit eval + margin

if (!OPERATOR_KEY) {
  console.error('[operator] ERROR: BOT_OPERATOR_KEY not set in .env');
  process.exit(1);
}
if (!CONTRACT_ADDR) {
  console.error('[operator] ERROR: TAPEFOUR_ADDRESS not set in .env');
  process.exit(1);
}

// ---- Chain setup -----------------------------------------------------------
const formattedKey = (OPERATOR_KEY.startsWith('0x') ? OPERATOR_KEY : `0x${OPERATOR_KEY}`) as `0x${string}`;
const account = privateKeyToAccount(formattedKey);
const chain = {
  id: 196,
  name: 'X Layer',
  nativeCurrency: { name: 'OKB', symbol: 'OKB', decimals: 18 },
  rpcUrls: { default: { http: [RPC_URL] } },
};
const pub = createPublicClient({ chain: chain as any, transport: http(RPC_URL) });
const wal = createWalletClient({ account, chain: chain as any, transport: http(RPC_URL) });

// ---- ABI -------------------------------------------------------------------
const ABI = parseAbi([
  'event MovePlayed(uint256 indexed gameId, uint8 col, uint8 turn, uint256 newBoard)',
  'event GameEnded(uint256 indexed gameId, uint8 status, address winner)',
  'function gameCount() view returns (uint256)',
  'function games(uint256) view returns (address human, address sessionKey, uint256 board, uint8 turn, uint8 status, uint64 lastMoveAt, uint64 fee)',
  'function playBotMove(uint256 gameId, uint8 col) nonpayable',
  'function botOperator() view returns (address)',
]);

const BOARD_MASK = (1n << 42n) - 1n;

function log(msg: string) {
  console.log(`[${new Date().toISOString()}] [operator] ${msg}`);
}

// ---- State tracking --------------------------------------------------------
// Set of gameIds currently being processed or waiting for receipt
const inFlight = new Set<bigint>();
// Games known to be active that we track persistently across scans
const trackedGames = new Set<bigint>();

// Mutex to serialize state scans and prevent race conditions
let isScanning = false;
let lastHeartbeatAt = 0;

// ---- Process a bot move for a game -----------------------------------------
export async function processBotMove(gameId: bigint): Promise<void> {
  if (inFlight.has(gameId)) {
    log(`Game ${gameId}: already in flight, skipping`);
    return;
  }
  inFlight.add(gameId);

  try {
    // 1. Read fresh game state from chain
    const g = await pub.readContract({
      address: CONTRACT_ADDR as `0x${string}`,
      abi: ABI,
      functionName: 'games',
      args: [gameId],
    }) as readonly [string, string, bigint, number, number, bigint, bigint];

    const [human, , board, turn, status] = g;

    if (status !== 0) {
      log(`Game ${gameId}: status=${status} (not active), skipping`);
      trackedGames.delete(gameId);
      return;
    }
    if (turn !== 1) {
      log(`Game ${gameId}: turn=${turn} (not bot turn), skipping`);
      // Keep in trackedGames so we notice when human moves
      trackedGames.add(gameId);
      return;
    }

    trackedGames.add(gameId);
    log(`Game ${gameId}: found bot turn (human=${human})`);

    // 2. Decode packed board layout
    // Contract packed representation:
    // boardA = board & BOARD_MASK (human = player 0)
    // boardB = (board >> 42) & BOARD_MASK (bot = player 1)
    const boardA = board & BOARD_MASK;
    const boardB = (board >> 42n) & BOARD_MASK;

    // 3. Compute bot move using minimax engine
    log(`Game ${gameId}: computing bot move from board (difficulty=${DIFFICULTY})`);
    const col = selectBotMove(boardA, boardB, 1 /* bot is player B */, DIFFICULTY);
    log(`Game ${gameId}: bot chose col=${col}`);

    if (DRY_RUN) {
      log(`[DRY-RUN] Game ${gameId}: would simulate and call playBotMove(gameId=${gameId}, col=${col}). Skipping transaction.`);
      return;
    }

    // 4. Preflight simulation with eth_call
    log(`Game ${gameId}: simulating playBotMove(gameId=${gameId}, col=${col}) from ${account.address}`);
    try {
      await pub.simulateContract({
        address: CONTRACT_ADDR as `0x${string}`,
        abi: ABI,
        functionName: 'playBotMove',
        args: [gameId, col],
        account: account.address,
      });
    } catch (simErr: any) {
      const reason = simErr?.shortMessage || simErr?.message || String(simErr);
      log(`Game ${gameId}: simulation reverted: ${reason}. Skipping.`);
      return;
    }

    // 5. Estimate gas with safety margin
    let gasLimit: bigint = BASE_SAFETY_GAS;
    try {
      const estimated = await pub.estimateContractGas({
        address: CONTRACT_ADDR as `0x${string}`,
        abi: ABI,
        functionName: 'playBotMove',
        args: [gameId, col],
        account: account.address,
      });
      // Add 25% safety buffer above RPC estimate
      const buffered = (estimated * 125n) / 100n;
      gasLimit = buffered > BASE_SAFETY_GAS ? buffered : BASE_SAFETY_GAS;
      log(`Game ${gameId}: estimated gas=${estimated}, using gasLimit=${gasLimit}`);
    } catch (gasErr) {
      log(`Game ${gameId}: estimateContractGas failed, falling back to default gasLimit=${gasLimit}`);
    }

    // 6. Submit transaction with fresh nonce
    let nonce: number | undefined;
    try {
      nonce = await pub.getTransactionCount({
        address: account.address,
        blockTag: 'pending',
      });
    } catch (nonceErr) {
      log(`Game ${gameId}: warning: failed to get pending nonce (${nonceErr}), letting viem manage nonce`);
    }

    log(`Game ${gameId}: sending playBotMove tx (nonce=${nonce ?? 'auto'}, gasLimit=${gasLimit})...`);
    const hash = await wal.writeContract({
      address: CONTRACT_ADDR as `0x${string}`,
      abi: ABI,
      functionName: 'playBotMove',
      args: [gameId, col],
      gas: gasLimit,
      ...(nonce !== undefined ? { nonce } : {}),
    });

    log(`Game ${gameId}: submitted playBotMove tx hash=${hash}`);

    // 7. Wait for receipt before releasing inFlight
    const rc = await pub.waitForTransactionReceipt({ hash });
    if (rc.status === 'success') {
      log(`Game ${gameId}: bot move confirmed on-chain (block=${rc.blockNumber}, gasUsed=${rc.gasUsed})`);
    } else {
      log(`Game ${gameId}: bot move tx reverted on-chain (status=${rc.status})`);
    }
  } catch (err: any) {
    const msg = err?.shortMessage || err?.message || String(err);
    if (msg.includes('not bot turn') || msg.includes('not active')) {
      log(`Game ${gameId}: skipped (${msg})`);
      trackedGames.delete(gameId);
    } else {
      log(`Game ${gameId}: ERROR: ${msg}`);
    }
  } finally {
    inFlight.delete(gameId);
  }
}

// ---- State-driven scanner --------------------------------------------------
export async function scanState(): Promise<void> {
  if (isScanning) return;
  isScanning = true;

  try {
    const totalCount = await pub.readContract({
      address: CONTRACT_ADDR as `0x${string}`,
      abi: ABI,
      functionName: 'gameCount',
    }) as bigint;

    // Scan recent window: last 200 games, or all if total < 200
    const startId = totalCount > MAX_SCAN_DEPTH ? totalCount - MAX_SCAN_DEPTH : 0n;
    const candidates = new Set<bigint>(trackedGames);

    for (let id = startId; id < totalCount; id++) {
      candidates.add(id);
    }

    // Process candidate games sequentially to avoid nonce race conditions
    for (const gameId of candidates) {
      if (inFlight.has(gameId)) continue;

      try {
        const g = await pub.readContract({
          address: CONTRACT_ADDR as `0x${string}`,
          abi: ABI,
          functionName: 'games',
          args: [gameId],
        }) as readonly [string, string, bigint, number, number, bigint, bigint];

        const [, , , turn, status] = g;

        if (status === 0) {
          trackedGames.add(gameId);
          if (turn === 1) {
            await processBotMove(gameId);
          }
        } else {
          trackedGames.delete(gameId);
        }
      } catch (gameErr: any) {
        log(`Game ${gameId}: failed to read game state: ${gameErr?.message || gameErr}`);
      }
    }

    // Heartbeat log every 30 seconds
    const now = Date.now();
    if (now - lastHeartbeatAt >= HEARTBEAT_INTERVAL_MS) {
      lastHeartbeatAt = now;
      const blockNum = await pub.getBlockNumber();
      log(`[HEARTBEAT] block=${blockNum}, scanned=${candidates.size} games (tracked=${trackedGames.size}, total=${totalCount})`);
    }
  } catch (err: any) {
    log(`scanState error: ${err?.message || err}`);
  } finally {
    isScanning = false;
  }
}

// ---- Main service entry point ----------------------------------------------
async function main(): Promise<void> {
  log(`Starting state-driven bot operator service [mode: ${DRY_RUN ? 'DRY-RUN (read-only, no txs)' : 'LIVE'}]`);
  log(`Operator address from key: ${account.address}`);
  log(`Contract address: ${CONTRACT_ADDR}`);
  log(`RPC URL: ${RPC_URL.replace(/:\/\/.*@/, '://')}`);
  log(`Difficulty: ${DIFFICULTY}`);

  // Startup verification
  const code = await pub.getCode({ address: CONTRACT_ADDR as `0x${string}` });
  if (!code || code === '0x') {
    log(`FATAL: No contract deployed at ${CONTRACT_ADDR}`);
    process.exit(1);
  }

  const onChainOperator = await pub.readContract({
    address: CONTRACT_ADDR as `0x${string}`,
    abi: ABI,
    functionName: 'botOperator',
  }) as string;

  log(`Contract botOperator: ${onChainOperator}`);

  if (account.address.toLowerCase() !== onChainOperator.toLowerCase()) {
    log(`FATAL: Operator key address (${account.address}) does NOT match contract botOperator (${onChainOperator}). Refusing to run.`);
    process.exit(1);
  }

  log(`Authorization verified: local key address matches contract botOperator.`);

  // Initial state scan immediately
  log('Performing initial game state scan...');
  await scanState();

  // If in dry-run mode and not running as a persistent daemon, exit cleanly after scanning
  if (DRY_RUN && process.argv.includes('--once')) {
    log('[DRY-RUN] Completed single-pass scan. Exiting.');
    process.exit(0);
  }

  // Optional: Event watcher as speed-up
  let lastEventBlock = await pub.getBlockNumber();
  setInterval(async () => {
    try {
      const curBlock = await pub.getBlockNumber();
      if (curBlock > lastEventBlock) {
        const logs = await pub.getLogs({
          address: CONTRACT_ADDR as `0x${string}`,
          event: ABI[0] as any, // MovePlayed
          fromBlock: lastEventBlock + 1n,
          toBlock: curBlock,
        });
        lastEventBlock = curBlock;
        for (const ev of logs) {
          const args = ev.args as { gameId?: bigint; turn?: number };
          if (args.gameId !== undefined && args.turn === 0) {
            log(`[EVENT] MovePlayed: gameId=${args.gameId}, turn=${args.turn} -> triggering immediate bot move check`);
            trackedGames.add(args.gameId);
            processBotMove(args.gameId).catch(e => log(`Event triggered bot move error: ${e}`));
          }
        }
      }
    } catch {}
  }, 1500);

  // Periodic polling every 3 seconds
  log(`State-driven polling active (interval: ${SCAN_INTERVAL_MS}ms)...`);
  while (true) {
    await new Promise(r => setTimeout(r, SCAN_INTERVAL_MS));
    await scanState();
  }
}

// Run if called directly
const isDirectCall = process.argv[1] && (
  process.argv[1].endsWith('operator.ts') || process.argv[1].endsWith('operator.js')
);

if (isDirectCall) {
  main().catch(err => {
    log(`Fatal: ${err}`);
    process.exit(1);
  });
}
