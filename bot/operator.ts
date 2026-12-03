// bot/operator.ts
// TapeFour Bot Operator Service
// State-driven ranked bot operator: scans game state on-chain, computes moves,
// simulates execution, and submits playBotMove with receipt timeouts, pending nonce
// recovery, gas bumps, 45s watchdog, RPC rotation, and 30s heartbeat monitoring.
//
// Key read from BOT_OPERATOR_KEY in .env — NEVER committed or logged.
//
// Usage:
//   npx tsx bot/operator.ts [--dry-run]
//   BOT_DIFFICULTY=hard npx tsx bot/operator.ts [--dry-run]

import { readFileSync, existsSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { createPublicClient, createWalletClient, formatEther, http, parseAbi } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { selectBotMove, type Difficulty } from './minimax.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));

// ---- Constants & Defaults --------------------------------------------------
export const DEFAULT_RPC_URL = 'https://rpc.xlayer.tech';
export const SCAN_INTERVAL_MS = 3_000;
export const HEARTBEAT_INTERVAL_MS = 30_000;
export const RECEIPT_TIMEOUT_MS = 60_000;
export const SHUTDOWN_RECEIPT_TIMEOUT_MS = 10_000;
export const WATCHDOG_TIMEOUT_MS = 45_000;
export const RPC_REQUEST_TIMEOUT_MS = 15_000;
export const MAX_SCAN_DEPTH = 200n;
export const BASE_SAFETY_GAS = 4_500_000n; // ~3.5M required by TapeOut circuit eval + margin
export const LOW_BALANCE_WARNING_WEI = 3_000_000_000_000_000n; // 0.003 OKB
export const VALID_DIFFICULTIES: readonly Difficulty[] = ['easy', 'medium', 'hard'];

export const ABI = parseAbi([
  'event MovePlayed(uint256 indexed gameId, uint8 col, uint8 turn, uint256 newBoard)',
  'event GameEnded(uint256 indexed gameId, uint8 status, address winner)',
  'function gameCount() view returns (uint256)',
  'function games(uint256) view returns (address human, address sessionKey, uint256 board, uint8 turn, uint8 status, uint64 lastMoveAt, uint64 fee)',
  'function playBotMove(uint256 gameId, uint8 col) nonpayable',
  'function botOperator() view returns (address)',
]);

const BOARD_MASK = (1n << 42n) - 1n;

// ---- Helpers ---------------------------------------------------------------
export function loadDotEnv(filepath: string): Record<string, string> {
  if (!existsSync(filepath)) return {};
  return Object.fromEntries(
    readFileSync(filepath, 'utf8').split('\n')
      .flatMap(line => {
        const m = line.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*)$/);
        return m ? [[m[1], m[2].trim().replace(/^["']|["']$/g, '')]] : [];
      })
  );
}

export function parseRpcUrls(rpcUrlsRaw?: string, fallbackUrl?: string): string[] {
  const list: string[] = [];
  if (rpcUrlsRaw) {
    for (const part of rpcUrlsRaw.split(',')) {
      const trimmed = part.trim();
      if (trimmed && !list.includes(trimmed)) {
        list.push(trimmed);
      }
    }
  }
  if (fallbackUrl) {
    const trimmed = fallbackUrl.trim();
    if (trimmed && !list.includes(trimmed)) {
      list.push(trimmed);
    }
  }
  if (list.length === 0) {
    list.push(DEFAULT_RPC_URL);
  }
  return list;
}

export interface ResolvedOperatorConfig {
  contractAddress: `0x${string}`;
  operatorKey: `0x${string}`;
  rpcUrls: string[];
  difficulty: Difficulty;
}

export function resolveOperatorConfig(
  procEnv: Record<string, string | undefined> = process.env,
  dotEnvPath: string = join(__dirname, '../.env')
): ResolvedOperatorConfig {
  const dotEnv = loadDotEnv(dotEnvPath);
  const readVar = (name: string): string | undefined => {
    const fromProc = procEnv[name]?.trim();
    if (fromProc) return fromProc;
    const fromFile = dotEnv[name]?.trim();
    if (fromFile) return fromFile;
    return undefined;
  };

  const contractAddr = readVar('TAPEFOUR_ADDRESS');
  if (!contractAddr) {
    throw new Error('Missing required variable TAPEFOUR_ADDRESS (set in process.env or .env).');
  }

  const rawKey = readVar('BOT_OPERATOR_KEY');
  if (!rawKey) {
    throw new Error('Missing required variable BOT_OPERATOR_KEY (set in process.env or .env).');
  }

  const rpcUrls = parseRpcUrls(
    readVar('RPC_URLS'),
    readVar('XLAYER_RPC_URL')
  );

  const rawDiff = readVar('BOT_DIFFICULTY') ?? 'medium';
  if (!VALID_DIFFICULTIES.includes(rawDiff as Difficulty)) {
    throw new Error(`Invalid BOT_DIFFICULTY "${rawDiff}": must be one of ${VALID_DIFFICULTIES.join(', ')}.`);
  }

  const formattedKey = (rawKey.startsWith('0x') ? rawKey : `0x${rawKey}`) as `0x${string}`;
  return {
    contractAddress: contractAddr as `0x${string}`,
    operatorKey: formattedKey,
    rpcUrls,
    difficulty: rawDiff as Difficulty,
  };
}

export function redactUrl(url: string): string {
  return url.replace(/:\/\/[^/@]*@/, '://***@');
}

function getErrText(err: any): string {
  return String(err?.shortMessage || err?.details || err?.message || err || '');
}

export function isContractRevertError(err: any): boolean {
  if (err?.walk?.((e: any) => e?.name === 'ContractFunctionRevertedError')) {
    return true;
  }
  const lower = getErrText(err).toLowerCase();
  return (
    lower.includes('execution reverted') ||
    lower.includes('not bot turn') ||
    lower.includes('not active') ||
    lower.includes('not bot operator') ||
    lower.includes('col out of range') ||
    lower.includes('move invalid') ||
    lower.includes('week locked')
  );
}

export function isNonceOrReplacementError(err: any): { match: boolean; isNonceTooLow: boolean } {
  const lower = getErrText(err).toLowerCase();
  const isNonceTooLow =
    lower.includes('nonce too low') ||
    lower.includes('nonce has already been used');
  const isReplacement =
    lower.includes('replacement underpriced') ||
    lower.includes('replacement transaction underpriced') ||
    lower.includes('already known') ||
    lower.includes('known transaction') ||
    lower.includes('transaction underpriced');
  return { match: isNonceTooLow || isReplacement, isNonceTooLow };
}

export function isDroppedOrTimeoutReceiptError(err: any): boolean {
  const name = String(err?.name || '');
  const lower = getErrText(err).toLowerCase();
  return (
    name === 'WaitForTransactionReceiptTimeoutError' ||
    name === 'TransactionReceiptNotFoundError' ||
    name === 'TransactionNotFoundError' ||
    lower.includes('timed out') ||
    lower.includes('timeout') ||
    lower.includes('dropped') ||
    lower.includes('receipt could not be found') ||
    lower.includes('transaction not found')
  );
}

// ---- Client Interfaces -----------------------------------------------------
export interface PublicRpcClient {
  getBlockNumber(): Promise<bigint>;
  getBalance(args: { address: `0x${string}` }): Promise<bigint>;
  getCode(args: { address: `0x${string}` }): Promise<`0x${string}` | undefined>;
  getGasPrice(): Promise<bigint>;
  getTransactionCount(args: { address: `0x${string}`; blockTag?: 'pending' | 'latest' }): Promise<number>;
  readContract(args: any): Promise<any>;
  simulateContract(args: any): Promise<any>;
  estimateContractGas(args: any): Promise<bigint>;
  getLogs(args: any): Promise<any[]>;
  waitForTransactionReceipt(args: { hash: `0x${string}`; timeout?: number }): Promise<{
    status: string;
    blockNumber?: bigint;
    gasUsed?: bigint;
  }>;
}

export interface WalletRpcClient {
  writeContract(args: any): Promise<`0x${string}`>;
}

export interface RpcEndpoint {
  url: string;
  pub: PublicRpcClient;
  wal: WalletRpcClient;
}

export interface InFlightEntry {
  gameId: bigint;
  txHash?: `0x${string}`;
  startedAt: number;
  expiresAt: number;
  nonce?: number;
}

export interface BotOperatorOptions {
  contractAddress: `0x${string}`;
  operatorAddress: `0x${string}`;
  endpoints: RpcEndpoint[];
  difficulty?: Difficulty;
  dryRun?: boolean;
  scanIntervalMs?: number;
  heartbeatIntervalMs?: number;
  receiptTimeoutMs?: number;
  watchdogTimeoutMs?: number;
  rpcRetryBackoffMs?: number;
  maxRpcAttempts?: number;
  maxSendAttempts?: number;
  sendRetryDelayMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  log?: (msg: string) => void;
  warn?: (msg: string) => void;
}

// ---- BotOperator Service Class ---------------------------------------------
export class BotOperator {
  contractAddress: `0x${string}`;
  operatorAddress: `0x${string}`;
  endpoints: RpcEndpoint[];
  difficulty: Difficulty;
  dryRun: boolean;
  scanIntervalMs: number;
  heartbeatIntervalMs: number;
  receiptTimeoutMs: number;
  watchdogTimeoutMs: number;
  rpcRetryBackoffMs: number;
  maxRpcAttempts: number;
  maxSendAttempts: number;
  sendRetryDelayMs: number;

  now: () => number;
  sleepFn: (ms: number) => Promise<void>;
  private hasCustomSleep: boolean;
  logFn: (msg: string) => void;
  warnFn: (msg: string) => void;

  currentRpcIndex = 0;
  inFlight = new Map<bigint, InFlightEntry>();
  activeMovePromises = new Map<bigint, Promise<void>>();
  trackedGames = new Set<bigint>();
  botTurnSince = new Map<bigint, number>();
  lastWatchdogTriggerAt = new Map<bigint, number>();
  isScanning = false;
  lastHeartbeatAt = 0;
  lastEventBlock: bigint | null = null;
  stopped = false;
  shuttingDownPromise: Promise<void> | null = null;
  private wakeStopSleep: (() => void) | null = null;

  constructor(opts: BotOperatorOptions) {
    if (!opts.endpoints || opts.endpoints.length === 0) {
      throw new Error('At least one RPC endpoint is required');
    }
    this.contractAddress = opts.contractAddress;
    this.operatorAddress = opts.operatorAddress;
    this.endpoints = opts.endpoints;
    this.difficulty = opts.difficulty ?? 'medium';
    this.dryRun = opts.dryRun ?? false;
    this.scanIntervalMs = opts.scanIntervalMs ?? SCAN_INTERVAL_MS;
    this.heartbeatIntervalMs = opts.heartbeatIntervalMs ?? HEARTBEAT_INTERVAL_MS;
    this.receiptTimeoutMs = opts.receiptTimeoutMs ?? RECEIPT_TIMEOUT_MS;
    this.watchdogTimeoutMs = opts.watchdogTimeoutMs ?? WATCHDOG_TIMEOUT_MS;
    this.rpcRetryBackoffMs = opts.rpcRetryBackoffMs ?? 250;
    this.maxRpcAttempts = opts.maxRpcAttempts ?? Math.max(opts.endpoints.length * 2, 3);
    this.maxSendAttempts = opts.maxSendAttempts ?? 4;
    this.sendRetryDelayMs = opts.sendRetryDelayMs ?? 250;

    this.now = opts.now ?? (() => Date.now());
    this.hasCustomSleep = Boolean(opts.sleep);
    this.sleepFn = opts.sleep ?? ((ms: number) => new Promise(resolve => setTimeout(resolve, ms)));
    this.logFn = opts.log ?? ((msg: string) => {
      console.log(`[${new Date().toISOString()}] [operator] ${msg}`);
    });
    this.warnFn = opts.warn ?? ((msg: string) => {
      console.warn(`[${new Date().toISOString()}] [operator] ${msg}`);
    });
  }

  log(msg: string) {
    this.logFn(msg);
  }

  warn(msg: string) {
    this.warnFn(msg);
  }

  currentEndpoint(): RpcEndpoint {
    return this.endpoints[this.currentRpcIndex % this.endpoints.length];
  }

  rotateEndpoint(reason: string): RpcEndpoint {
    const prev = this.currentEndpoint();
    if (this.endpoints.length > 1) {
      this.currentRpcIndex = (this.currentRpcIndex + 1) % this.endpoints.length;
      const next = this.currentEndpoint();
      this.warn(`RPC error on ${redactUrl(prev.url)} (${reason}) -> rotating to ${redactUrl(next.url)}`);
      return next;
    }
    this.warn(`RPC error on ${redactUrl(prev.url)} (${reason}) -> retrying same endpoint`);
    return prev;
  }

  async withRpcRetry<T>(opName: string, fn: (ep: RpcEndpoint) => Promise<T>): Promise<T> {
    let lastErr: any;
    let delayMs = this.rpcRetryBackoffMs;
    const attempts = Math.max(this.maxRpcAttempts, this.endpoints.length);

    for (let attempt = 1; attempt <= attempts; attempt++) {
      const ep = this.currentEndpoint();
      try {
        return await fn(ep);
      } catch (err: any) {
        lastErr = err;
        if (isContractRevertError(err)) {
          throw err;
        }
        const msg = getErrText(err);
        if (attempt < attempts) {
          this.rotateEndpoint(`${opName}: ${msg}`);
          await this.sleepFn(delayMs);
          delayMs = Math.min(delayMs * 2, 4_000);
        } else {
          this.warn(`RPC operation ${opName} exhausted ${attempts} attempts on ${redactUrl(ep.url)}: ${msg}`);
        }
      }
    }
    throw lastErr;
  }

  expireStaleInFlight() {
    const currentNow = this.now();
    for (const [gameId, entry] of this.inFlight.entries()) {
      if (currentNow >= entry.expiresAt) {
        this.warn(
          `Game ${gameId}: clearing expired in-flight entry (txHash=${entry.txHash ?? 'none'}, elapsed=${currentNow - entry.startedAt}ms)`
        );
        this.inFlight.delete(gameId);
      }
    }
  }

  private async waitForReceiptWithTimeout(
    hash: `0x${string}`,
    gameId: bigint,
    entry: InFlightEntry
  ): Promise<{ status: string; blockNumber?: bigint; gasUsed?: bigint }> {
    const deadline = this.now() + this.receiptTimeoutMs;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const receiptLoop = async () => {
      while (true) {
        if (this.inFlight.get(gameId) !== entry) {
          throw new Error('In-flight entry superseded by fresh attempt');
        }
        const remaining = deadline - this.now();
        if (remaining <= 0) {
          throw new Error(`Receipt wait timed out after ${this.receiptTimeoutMs}ms for tx ${hash}`);
        }
        const ep = this.currentEndpoint();
        try {
          return await ep.pub.waitForTransactionReceipt({
            hash,
            timeout: remaining,
          });
        } catch (err: any) {
          if (this.inFlight.get(gameId) !== entry) {
            throw new Error('In-flight entry superseded by fresh attempt');
          }
          if (isDroppedOrTimeoutReceiptError(err)) {
            throw err;
          }
          if (this.now() >= deadline) {
            throw new Error(`Receipt wait timed out after ${this.receiptTimeoutMs}ms (${getErrText(err)})`);
          }
          this.rotateEndpoint(`waitForReceipt(${gameId}): ${getErrText(err)}`);
          await this.sleepFn(Math.min(this.rpcRetryBackoffMs, Math.max(10, deadline - this.now())));
        }
      }
    };

    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`Receipt wait timed out after ${this.receiptTimeoutMs}ms for tx ${hash}`));
      }, this.receiptTimeoutMs);
    });

    try {
      return await Promise.race([receiptLoop(), timeoutPromise]);
    } finally {
      if (timer !== null) {
        clearTimeout(timer);
      }
    }
  }

  private async readGameState(gameId: bigint): Promise<readonly [string, string, bigint, number, number, bigint, bigint]> {
    return await this.withRpcRetry(`games(${gameId})`, (ep) =>
      ep.pub.readContract({
        address: this.contractAddress,
        abi: ABI,
        functionName: 'games',
        args: [gameId],
      })
    );
  }

  private async bumpGasPrice(prevGasPrice?: bigint): Promise<bigint> {
    let networkGasPrice = 0n;
    try {
      networkGasPrice = await this.withRpcRetry('getGasPrice', (ep) => ep.pub.getGasPrice());
    } catch {}
    const base = prevGasPrice && prevGasPrice > networkGasPrice ? prevGasPrice : networkGasPrice;
    if (base <= 0n) return 1_000_000_000n;
    // +20% + 1 wei satisfies standard 10%+ replacement bump thresholds across Geth/OP/XLayer
    return (base * 120n) / 100n + 1n;
  }

  async processBotMove(gameId: bigint): Promise<void> {
    if (this.stopped) return;
    this.expireStaleInFlight();

    if (this.inFlight.has(gameId)) {
      this.log(`Game ${gameId}: already in flight, skipping`);
      return;
    }

    const runPromise = (async () => {
      const startTime = this.now();
      const entry: InFlightEntry = {
        gameId,
        startedAt: startTime,
        // Short initial expiration while preparing/sending; extended on tx submission
        expiresAt: startTime + this.receiptTimeoutMs,
      };
      this.inFlight.set(gameId, entry);

      try {
        // 1. Read fresh game state from chain
        const g = await this.readGameState(gameId);
        const [human, , board, turn, status] = g;

        if (status !== 0) {
          this.log(`Game ${gameId}: status=${status} (not active), skipping`);
          this.trackedGames.delete(gameId);
          this.botTurnSince.delete(gameId);
          this.lastWatchdogTriggerAt.delete(gameId);
          return;
        }
        if (turn !== 1) {
          this.log(`Game ${gameId}: turn=${turn} (not bot turn), skipping`);
          this.trackedGames.add(gameId);
          this.botTurnSince.delete(gameId);
          this.lastWatchdogTriggerAt.delete(gameId);
          return;
        }

        this.trackedGames.add(gameId);
        if (!this.botTurnSince.has(gameId)) {
          this.botTurnSince.set(gameId, this.now());
        }
        this.log(`Game ${gameId}: found bot turn (human=${human})`);

        // 2. Decode packed board layout
        // Contract packed representation:
        // boardA = board & BOARD_MASK (human = player 0)
        // boardB = (board >> 42) & BOARD_MASK (bot = player 1)
        const boardA = board & BOARD_MASK;
        const boardB = (board >> 42n) & BOARD_MASK;

        // 3. Compute bot move using minimax engine
        this.log(`Game ${gameId}: computing bot move from board (difficulty=${this.difficulty})`);
        const col = selectBotMove(boardA, boardB, 1 /* bot is player B */, this.difficulty);
        this.log(`Game ${gameId}: bot chose col=${col}`);

        if (this.dryRun) {
          this.log(`[DRY-RUN] Game ${gameId}: would simulate and call playBotMove(gameId=${gameId}, col=${col}). Skipping transaction.`);
          return;
        }

        if (this.stopped) {
          this.log(`Game ${gameId}: shutdown requested before send, aborting pre-send.`);
          return;
        }

        // 4. Preflight simulation with eth_call
        this.log(`Game ${gameId}: simulating playBotMove(gameId=${gameId}, col=${col}) from ${this.operatorAddress}`);
        try {
          await this.withRpcRetry(`simulateContract(game=${gameId})`, (ep) =>
            ep.pub.simulateContract({
              address: this.contractAddress,
              abi: ABI,
              functionName: 'playBotMove',
              args: [gameId, col],
              account: this.operatorAddress,
            })
          );
        } catch (simErr: any) {
          const reason = getErrText(simErr);
          this.log(`Game ${gameId}: simulation reverted/failed: ${reason}. Clearing in-flight for retry.`);
          if (reason.toLowerCase().includes('not active')) {
            this.trackedGames.delete(gameId);
            this.botTurnSince.delete(gameId);
          }
          return;
        }

        // 5. Estimate gas with safety margin
        let gasLimit: bigint = BASE_SAFETY_GAS;
        try {
          const estimated = await this.withRpcRetry(`estimateContractGas(game=${gameId})`, (ep) =>
            ep.pub.estimateContractGas({
              address: this.contractAddress,
              abi: ABI,
              functionName: 'playBotMove',
              args: [gameId, col],
              account: this.operatorAddress,
            })
          );
          const buffered = (estimated * 125n) / 100n;
          gasLimit = buffered > BASE_SAFETY_GAS ? buffered : BASE_SAFETY_GAS;
          this.log(`Game ${gameId}: estimated gas=${estimated}, using gasLimit=${gasLimit}`);
        } catch (gasErr) {
          this.log(`Game ${gameId}: estimateContractGas failed, falling back to default gasLimit=${gasLimit}`);
        }

        // 6. Send with pending nonce + nonce/replacement recovery
        let lastNonce: number | undefined;
        let lastWasNonceTooLow = false;
        let currentGasPrice: bigint | undefined;

        try {
          currentGasPrice = await this.withRpcRetry(`getGasPrice(game=${gameId})`, (ep) => ep.pub.getGasPrice());
        } catch {
          // Leave undefined if initial gas price fetch fails
        }

        for (let attempt = 1; attempt <= this.maxSendAttempts; attempt++) {
          if (this.inFlight.get(gameId) !== entry) {
            return;
          }
          if (this.stopped && !entry.txHash) {
            this.log(`Game ${gameId}: shutdown requested before transaction broadcast.`);
            return;
          }

          if (attempt > 1) {
            // Verify the move didn't already confirm while retrying
            const fresh = await this.readGameState(gameId);
            const [, , , freshTurn, freshStatus] = fresh;
            if (freshStatus !== 0 || freshTurn !== 1) {
              this.log(`Game ${gameId}: already updated on-chain (status=${freshStatus}, turn=${freshTurn}), stopping retry.`);
              if (freshStatus !== 0) this.trackedGames.delete(gameId);
              this.botTurnSince.delete(gameId);
              this.lastWatchdogTriggerAt.delete(gameId);
              return;
            }
          }

          let pendingNonce: number;
          try {
            pendingNonce = await this.withRpcRetry(`getPendingNonce(game=${gameId})`, (ep) =>
              ep.pub.getTransactionCount({
                address: this.operatorAddress,
                blockTag: 'pending',
              })
            );
          } catch (nonceErr: any) {
            throw new Error(`Failed to fetch pending nonce: ${getErrText(nonceErr)}`);
          }

          if (lastWasNonceTooLow && lastNonce !== undefined && pendingNonce <= lastNonce) {
            pendingNonce = lastNonce + 1;
          }

          entry.nonce = pendingNonce;
          entry.expiresAt = this.now() + this.receiptTimeoutMs;

          this.log(
            `Game ${gameId}: sending playBotMove attempt ${attempt}/${this.maxSendAttempts} (nonce=${pendingNonce}, gasLimit=${gasLimit}${currentGasPrice !== undefined ? `, gasPrice=${currentGasPrice}` : ''})...`
          );

          let hash: `0x${string}`;
          try {
            const ep = this.currentEndpoint();
            hash = await ep.wal.writeContract({
              address: this.contractAddress,
              abi: ABI,
              functionName: 'playBotMove',
              args: [gameId, col],
              gas: gasLimit,
              nonce: pendingNonce,
              ...(currentGasPrice !== undefined ? { gasPrice: currentGasPrice } : {}),
            });
          } catch (sendErr: any) {
            const { match: isNonceOrRepl, isNonceTooLow } = isNonceOrReplacementError(sendErr);
            const errText = getErrText(sendErr);

            if (isContractRevertError(sendErr)) {
              throw sendErr;
            }

            if (isNonceOrRepl && attempt < this.maxSendAttempts && !this.stopped) {
              lastNonce = pendingNonce;
              lastWasNonceTooLow = isNonceTooLow;
              currentGasPrice = await this.bumpGasPrice(currentGasPrice);
              this.warn(
                `Game ${gameId}: send attempt ${attempt} hit "${errText}" (nonce=${pendingNonce}); refreshing pending nonce & bumping gasPrice to ${currentGasPrice}`
              );
              await this.sleepFn(this.sendRetryDelayMs);
              continue;
            }

            if (!isNonceOrRepl && attempt < this.maxSendAttempts && !this.stopped) {
              this.rotateEndpoint(`writeContract(game=${gameId}): ${errText}`);
              await this.sleepFn(this.rpcRetryBackoffMs);
              continue;
            }

            throw sendErr;
          }

          // Live pending transaction submitted — track txHash and wait with timeout
          if (this.inFlight.get(gameId) !== entry) {
            return;
          }
          entry.txHash = hash;
          entry.expiresAt = this.now() + this.receiptTimeoutMs;
          this.log(`Game ${gameId}: submitted playBotMove tx hash=${hash}`);

          // 7. Wait for receipt with explicit timeout
          const rc = await this.waitForReceiptWithTimeout(hash, gameId, entry);
          if (rc.status === 'success') {
            this.log(`Game ${gameId}: bot move confirmed on-chain (block=${rc.blockNumber}, gasUsed=${rc.gasUsed})`);
            this.botTurnSince.delete(gameId);
            this.lastWatchdogTriggerAt.delete(gameId);
          } else {
            this.warn(`Game ${gameId}: bot move tx reverted on-chain (hash=${hash}, status=${rc.status}). Clearing in-flight for retry.`);
          }
          return;
        }
      } catch (err: any) {
        const msg = getErrText(err);
        if (msg.toLowerCase().includes('not bot turn') || msg.toLowerCase().includes('not active')) {
          this.log(`Game ${gameId}: skipped (${msg})`);
          if (msg.toLowerCase().includes('not active')) {
            this.trackedGames.delete(gameId);
          }
          this.botTurnSince.delete(gameId);
          this.lastWatchdogTriggerAt.delete(gameId);
        } else {
          this.warn(`Game ${gameId}: send/receipt failed (${msg}). Clearing in-flight for retry.`);
        }
      } finally {
        if (this.inFlight.get(gameId) === entry) {
          this.inFlight.delete(gameId);
        }
      }
    })();

    this.activeMovePromises.set(gameId, runPromise);
    try {
      await runPromise;
    } finally {
      if (this.activeMovePromises.get(gameId) === runPromise) {
        this.activeMovePromises.delete(gameId);
      }
    }
  }

  async scanState(): Promise<void> {
    if (this.stopped || this.isScanning) return;
    this.isScanning = true;

    let scannedCount = 0;
    let waitingOnBotCount = 0;
    let totalCount = 0n;

    try {
      this.expireStaleInFlight();

      totalCount = await this.withRpcRetry('gameCount', (ep) =>
        ep.pub.readContract({
          address: this.contractAddress,
          abi: ABI,
          functionName: 'gameCount',
        })
      ) as bigint;

      // Scan recent window: last 200 games, or all if total < 200
      const startId = totalCount > MAX_SCAN_DEPTH ? totalCount - MAX_SCAN_DEPTH : 0n;
      const candidates = new Set<bigint>(this.trackedGames);

      for (let id = startId; id < totalCount; id++) {
        candidates.add(id);
      }
      scannedCount = candidates.size;

      // Process candidate games sequentially to avoid nonce race conditions
      for (const gameId of candidates) {
        if (this.stopped) break;
        try {
          const g = await this.readGameState(gameId);
          const [, , , turn, status] = g;

          if (status === 0) {
            this.trackedGames.add(gameId);
            if (turn === 1) {
              waitingOnBotCount++;
              const currentNow = this.now();
              if (!this.botTurnSince.has(gameId)) {
                this.botTurnSince.set(gameId, currentNow);
              }

              const firstSeen = this.botTurnSince.get(gameId)!;
              const botWaitMs = currentNow - firstSeen;
              const lastWatchdog = this.lastWatchdogTriggerAt.get(gameId) ?? 0;

              if (
                botWaitMs >= this.watchdogTimeoutMs &&
                currentNow - lastWatchdog >= this.watchdogTimeoutMs
              ) {
                this.warn(
                  `[WATCHDOG] WARNING: Game ${gameId} has been on bot turn for ${Math.round(botWaitMs / 1000)}s without a confirmed move! Forcing fresh attempt.`
                );
                this.lastWatchdogTriggerAt.set(gameId, currentNow);
                if (this.inFlight.has(gameId)) {
                  this.inFlight.delete(gameId);
                }
              }

              if (!this.inFlight.has(gameId)) {
                await this.processBotMove(gameId);
              }
            } else {
              this.botTurnSince.delete(gameId);
              this.lastWatchdogTriggerAt.delete(gameId);
            }
          } else {
            this.trackedGames.delete(gameId);
            this.botTurnSince.delete(gameId);
            this.lastWatchdogTriggerAt.delete(gameId);
            this.inFlight.delete(gameId);
          }
        } catch (gameErr: any) {
          this.warn(`Game ${gameId}: failed to read game state: ${getErrText(gameErr)}`);
        }
      }

      // Heartbeat log every 30 seconds
      await this.maybeLogHeartbeat(scannedCount, waitingOnBotCount, totalCount);
    } catch (err: any) {
      this.warn(`scanState error: ${getErrText(err)}`);
    } finally {
      this.isScanning = false;
    }
  }

  async maybeLogHeartbeat(scannedCount: number, waitingOnBotCount: number, totalCount: bigint): Promise<void> {
    const currentNow = this.now();
    if (this.lastHeartbeatAt !== 0 && currentNow - this.lastHeartbeatAt < this.heartbeatIntervalMs) {
      return;
    }
    this.lastHeartbeatAt = currentNow;

    try {
      const blockNum = await this.withRpcRetry('getBlockNumber', (ep) => ep.pub.getBlockNumber());
      const balanceWei = await this.withRpcRetry('getBalance', (ep) =>
        ep.pub.getBalance({ address: this.operatorAddress })
      );
      const balanceOkb = formatEther(balanceWei);
      const pendingInFlight = this.inFlight.size;

      this.log(
        `[HEARTBEAT] block=${blockNum}, balance=${balanceOkb} OKB, scanned=${scannedCount}, waitingOnBot=${waitingOnBotCount}, inFlight=${pendingInFlight} (tracked=${this.trackedGames.size}, total=${totalCount})`
      );

      if (balanceWei < LOW_BALANCE_WARNING_WEI) {
        this.warn(
          `[WARNING] LOW OPERATOR BALANCE: ${balanceOkb} OKB is under 0.003 OKB! Top up ${this.operatorAddress} immediately.`
        );
      }
    } catch (hbErr: any) {
      this.warn(`Heartbeat error: ${getErrText(hbErr)}`);
    }
  }

  async pollEventsTick(): Promise<void> {
    if (this.stopped) return;
    try {
      const curBlock = await this.withRpcRetry('events.getBlockNumber', (ep) => ep.pub.getBlockNumber());
      if (this.lastEventBlock === null) {
        this.lastEventBlock = curBlock;
        return;
      }
      if (curBlock > this.lastEventBlock) {
        const fromBlock = this.lastEventBlock + 1n;
        const logs = await this.withRpcRetry('events.getLogs', (ep) =>
          ep.pub.getLogs({
            address: this.contractAddress,
            event: ABI[0] as any, // MovePlayed
            fromBlock,
            toBlock: curBlock,
          })
        );
        this.lastEventBlock = curBlock;
        for (const ev of logs) {
          const args = ev.args as { gameId?: bigint; turn?: number };
          if (args.gameId !== undefined && args.turn === 0) {
            this.log(`[EVENT] MovePlayed: gameId=${args.gameId}, turn=${args.turn} -> triggering immediate bot move check`);
            this.trackedGames.add(args.gameId);
            this.processBotMove(args.gameId).catch(e =>
              this.warn(`Event triggered bot move error (game=${args.gameId}): ${getErrText(e)}`)
            );
          }
        }
      }
    } catch (evErr: any) {
      this.warn(`Event poll warning: ${getErrText(evErr)}`);
    }
  }

  async verifyStartup(): Promise<void> {
    const code = await this.withRpcRetry('startup.getCode', (ep) =>
      ep.pub.getCode({ address: this.contractAddress })
    );
    if (!code || code === '0x') {
      throw new Error(`FATAL: No contract deployed at ${this.contractAddress}`);
    }

    const onChainOperator = await this.withRpcRetry('startup.botOperator', (ep) =>
      ep.pub.readContract({
        address: this.contractAddress,
        abi: ABI,
        functionName: 'botOperator',
      })
    ) as string;

    this.log(`Contract botOperator: ${onChainOperator}`);

    if (this.operatorAddress.toLowerCase() !== onChainOperator.toLowerCase()) {
      throw new Error(
        `FATAL: Operator key address (${this.operatorAddress}) does NOT match contract botOperator (${onChainOperator}). Refusing to run.`
      );
    }

    this.log('Authorization verified: local key address matches contract botOperator.');
  }

  private async waitScanInterval(): Promise<void> {
    if (this.hasCustomSleep) {
      await this.sleepFn(this.scanIntervalMs);
      return;
    }
    await new Promise<void>((resolve) => {
      const finish = () => {
        this.wakeStopSleep = null;
        resolve();
      };
      const timer = setTimeout(finish, this.scanIntervalMs);
      this.wakeStopSleep = () => {
        clearTimeout(timer);
        finish();
      };
    });
  }

  async shutdown(signalName = 'SIGTERM', timeoutMs = SHUTDOWN_RECEIPT_TIMEOUT_MS): Promise<void> {
    if (this.shuttingDownPromise) return this.shuttingDownPromise;

    this.shuttingDownPromise = (async () => {
      this.stopped = true;
      this.wakeStopSleep?.();
      this.log(`Received ${signalName}: stopping scan loop...`);

      if (this.activeMovePromises.size === 0 && this.inFlight.size === 0) {
        this.log('No in-flight transactions. Exiting cleanly.');
        return;
      }

      const activeSnapshot = Array.from(this.activeMovePromises.entries());
      for (const [gameId] of activeSnapshot) {
        const entry = this.inFlight.get(gameId);
        this.log(
          `Waiting up to ${Math.round(timeoutMs / 1000)}s for in-flight game ${gameId}${entry?.txHash ? ` (tx=${entry.txHash})` : ''} receipt...`
        );
      }

      const waitAll = Promise.allSettled(Array.from(this.activeMovePromises.values()));
      let timedOut = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const timeoutPromise = new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          timedOut = true;
          resolve();
        }, Math.max(0, timeoutMs));
      });

      await Promise.race([waitAll, timeoutPromise]);
      if (timer !== null) clearTimeout(timer);

      if (timedOut && this.inFlight.size > 0) {
        for (const [gameId, entry] of this.inFlight.entries()) {
          this.warn(
            `Shutdown timeout (${timeoutMs}ms) reached while waiting for game ${gameId} receipt (txHash=${entry.txHash ?? 'none'}).`
          );
        }
      } else {
        this.log('In-flight transaction receipt wait finished. Exiting cleanly.');
      }
    })();

    return this.shuttingDownPromise;
  }

  async runScanLoop(maxIterations?: number): Promise<void> {
    let iterations = 0;
    while (!this.stopped) {
      await this.waitScanInterval();
      if (this.stopped) break;
      try {
        await this.scanState();
      } catch (loopErr: any) {
        this.warn(`Scan loop caught unexpected error: ${getErrText(loopErr)}`);
      }
      iterations++;
      if (maxIterations !== undefined && iterations >= maxIterations) {
        break;
      }
    }
  }
}

// ---- Main service entry point (CLI only) -----------------------------------
async function main(): Promise<void> {
  const DRY_RUN = process.argv.includes('--dry-run');
  let config: ResolvedOperatorConfig;
  try {
    config = resolveOperatorConfig(process.env, join(__dirname, '../.env'));
  } catch (cfgErr: any) {
    console.error(`[operator] ERROR: ${getErrText(cfgErr)}`);
    process.exit(1);
    return;
  }

  const { contractAddress: contractAddr, operatorKey: formattedKey, rpcUrls, difficulty } = config;
  const account = privateKeyToAccount(formattedKey);

  const endpoints: RpcEndpoint[] = rpcUrls.map((url) => {
    const chain = {
      id: 196,
      name: 'X Layer',
      nativeCurrency: { name: 'OKB', symbol: 'OKB', decimals: 18 },
      rpcUrls: { default: { http: [url] } },
    };
    const transport = http(url, { timeout: RPC_REQUEST_TIMEOUT_MS, retryCount: 0 });
    return {
      url,
      pub: createPublicClient({ chain: chain as any, transport }) as unknown as PublicRpcClient,
      wal: createWalletClient({ account, chain: chain as any, transport }) as unknown as WalletRpcClient,
    };
  });

  const operator = new BotOperator({
    contractAddress: contractAddr,
    operatorAddress: account.address,
    endpoints,
    difficulty,
    dryRun: DRY_RUN,
  });

  let eventTimer: ReturnType<typeof setInterval> | null = null;
  const handleSignal = (signal: string) => {
    if (eventTimer !== null) {
      clearInterval(eventTimer);
      eventTimer = null;
    }
    operator
      .shutdown(signal, SHUTDOWN_RECEIPT_TIMEOUT_MS)
      .catch((err) => operator.warn(`Shutdown error: ${getErrText(err)}`))
      .finally(() => {
        process.exit(0);
      });
  };
  process.on('SIGTERM', () => handleSignal('SIGTERM'));
  process.on('SIGINT', () => handleSignal('SIGINT'));

  // Guard against any uncaught errors crashing the long-running CLI process
  process.on('unhandledRejection', (reason: any) => {
    operator.warn(`Unhandled rejection caught (keeping process alive): ${getErrText(reason)}`);
  });
  process.on('uncaughtException', (err: any) => {
    operator.warn(`Uncaught exception caught (keeping process alive): ${getErrText(err)}`);
  });

  operator.log(`Starting state-driven bot operator service [mode: ${DRY_RUN ? 'DRY-RUN (read-only, no txs)' : 'LIVE'}]`);
  operator.log(`Operator address from key: ${account.address}`);
  operator.log(`Contract address: ${contractAddr}`);
  operator.log(`RPC URLs (${rpcUrls.length}): ${rpcUrls.map(redactUrl).join(', ')}`);
  operator.log(`Difficulty: ${difficulty}`);

  // Startup verification (fatal only on explicit contract/auth mismatch; RPC retries happen inside verifyStartup)
  await operator.verifyStartup();

  operator.log('Performing initial game state scan...');
  await operator.scanState();

  if (DRY_RUN && process.argv.includes('--once')) {
    operator.log('[DRY-RUN] Completed single-pass scan. Exiting.');
    process.exit(0);
  }

  // Optional: Event watcher as speed-up
  try {
    operator.lastEventBlock = await operator.withRpcRetry('startup.getBlockNumber', (ep) => ep.pub.getBlockNumber());
  } catch {}
  eventTimer = setInterval(() => {
    if (operator.stopped) return;
    operator.pollEventsTick().catch(e => operator.warn(`Event timer error: ${getErrText(e)}`));
  }, 1500);

  // Periodic polling every 3 seconds
  operator.log(`State-driven polling active (interval: ${SCAN_INTERVAL_MS}ms)...`);
  await operator.runScanLoop();
  if (operator.shuttingDownPromise) {
    await operator.shuttingDownPromise;
  }
}

const isDirectCall = process.argv[1] && (
  process.argv[1].endsWith('operator.ts') || process.argv[1].endsWith('operator.js')
);

if (isDirectCall) {
  main().catch(err => {
    console.error(`[${new Date().toISOString()}] [operator] Fatal: ${getErrText(err)}`);
    process.exit(1);
  });
}
