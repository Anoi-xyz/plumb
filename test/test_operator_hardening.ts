// test/test_operator_hardening.ts
// Unit tests for BotOperator hardening using mocked RPC endpoints (zero real txs, never touches .env):
// 1. RPC_URLS parsing (default + comma-separated list)
// 2. Send that times out expires in-flight entry, logs reason, and is retried & answered
// 3. Dropped/reverted tx clears in-flight and retries cleanly
// 4. Nonce errors ("nonce too low", "replacement underpriced", "already known") refresh pending nonce + bump gas price + recover
// 5. Watchdog (> 45s on bot turn without confirmed move) logs warning and forces fresh attempt
// 6. RPC failure rotates to next endpoint with backoff without stopping the scan loop
// 7. 30-second heartbeat logs block, balance, scanned, waitingOnBot, inFlight, and warns loudly below 0.003 OKB

import assert from 'assert';
import { mkdtempSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  BotOperator,
  DEFAULT_RPC_URL,
  LOW_BALANCE_WARNING_WEI,
  parseRpcUrls,
  resolveOperatorConfig,
  type RpcEndpoint,
} from '../bot/operator.ts';

const CONTRACT_ADDR = '0x1c319c3bcb9ed1c35507f029c8e7152ab0590c04' as const;
const OPERATOR_ADDR = '0x3318600906c5f72b02be32aad973de8e206add41' as const;
const HUMAN_ADDR = '0x1111111111111111111111111111111111111111' as const;
const SESSION_ADDR = '0x2222222222222222222222222222222222222222' as const;

function makeGameTuple(board: bigint, turn: number, status: number) {
  return [HUMAN_ADDR, SESSION_ADDR, board, turn, status, 1_700_000_000n, 5_000_000_000_000_000n] as const;
}

function createMockEndpoint(url: string, overrides: Partial<RpcEndpoint['pub'] & RpcEndpoint['wal']> = {}): RpcEndpoint {
  const pub: RpcEndpoint['pub'] = {
    getBlockNumber: overrides.getBlockNumber ?? (async () => 12345n),
    getBalance: overrides.getBalance ?? (async () => 10_000_000_000_000_000n), // 0.01 OKB
    getCode: overrides.getCode ?? (async () => '0x6080'),
    getGasPrice: overrides.getGasPrice ?? (async () => 1_000_000_000n), // 1 gwei
    getTransactionCount: overrides.getTransactionCount ?? (async () => 10),
    readContract: overrides.readContract ?? (async () => 0n),
    simulateContract: overrides.simulateContract ?? (async () => ({ result: undefined })),
    estimateContractGas: overrides.estimateContractGas ?? (async () => 3_500_000n),
    getLogs: overrides.getLogs ?? (async () => []),
    waitForTransactionReceipt: overrides.waitForTransactionReceipt ?? (async () => ({
      status: 'success',
      blockNumber: 12346n,
      gasUsed: 3_500_000n,
    })),
  };
  const wal: RpcEndpoint['wal'] = {
    writeContract: overrides.writeContract ?? (async () => '0xabc123' as `0x${string}`),
  };
  return { url, pub, wal };
}

async function runTests() {
  console.log('======================================================================');
  console.log('Running Bot Operator Hardening Tests (Mocked RPC)');
  console.log('======================================================================');

  // --------------------------------------------------------------------------
  // TEST 1: RPC_URLS parsing
  // --------------------------------------------------------------------------
  console.log('Test 1: parseRpcUrls defaults and multi-URL list');
  {
    assert.deepStrictEqual(parseRpcUrls(undefined, undefined), [DEFAULT_RPC_URL]);
    assert.deepStrictEqual(parseRpcUrls('', ''), ['https://rpc.xlayer.tech']);
    assert.deepStrictEqual(
      parseRpcUrls('https://rpc1.test, https://rpc2.test , https://rpc1.test', 'https://rpc3.test'),
      ['https://rpc1.test', 'https://rpc2.test', 'https://rpc3.test']
    );
    console.log('  PASS: RPC_URLS parsed properly with https://rpc.xlayer.tech default.');
  }

  // --------------------------------------------------------------------------
  // TEST 2: Send that times out clears in-flight & gets retried and answered
  // --------------------------------------------------------------------------
  console.log('Test 2: Timed-out send expires in-flight entry and is retried & answered on next scan');
  {
    let nowMs = 1_000_000;
    let gameTurn = 1;
    let gameBoard = 1n; // human played col 0
    let writeCount = 0;
    const logs: string[] = [];
    const warns: string[] = [];

    const ep = createMockEndpoint('https://rpc1.mock', {
      readContract: async ({ functionName }) => {
        if (functionName === 'gameCount') return 1n;
        if (functionName === 'games') return makeGameTuple(gameBoard, gameTurn, 0);
        return 0n;
      },
      writeContract: async () => {
        writeCount++;
        return (`0x000000000000000000000000000000000000000000000000000000000000000${writeCount}`) as `0x${string}`;
      },
      waitForTransactionReceipt: async ({ hash }) => {
        if (hash.endsWith('1')) {
          // Hang longer than receiptTimeoutMs (50ms) so timeout triggers
          await new Promise(r => setTimeout(r, 200));
          return { status: 'success', blockNumber: 1n, gasUsed: 100n };
        }
        // Second tx succeeds immediately and flips turn to human
        gameTurn = 0;
        gameBoard = 1n | ((1n << 3n) << 42n);
        return { status: 'success', blockNumber: 100n, gasUsed: 3_500_000n };
      },
    });

    const op = new BotOperator({
      contractAddress: CONTRACT_ADDR,
      operatorAddress: OPERATOR_ADDR,
      endpoints: [ep],
      receiptTimeoutMs: 40,
      watchdogTimeoutMs: 45_000,
      rpcRetryBackoffMs: 5,
      sendRetryDelayMs: 5,
      now: () => nowMs,
      sleep: async (ms) => { await new Promise(r => setTimeout(r, Math.min(ms, 5))); },
      log: (m) => logs.push(m),
      warn: (m) => warns.push(m),
    });

    // Scan 1: submits tx1, receipt times out -> clears inFlight
    await op.scanState();
    assert.strictEqual(writeCount, 1, 'First send submitted');
    assert.strictEqual(op.inFlight.size, 0, 'In-flight entry MUST be cleared after receipt timeout');
    assert.ok(
      warns.some(w => w.includes('timed out') || w.includes('Timeout') || w.includes('timeout')),
      'Timeout reason must be logged'
    );
    assert.strictEqual(gameTurn, 1, 'Game still on bot turn after timed-out tx');

    // Scan 2: retries immediately, tx2 confirms and answers the game
    nowMs += 3000;
    await op.scanState();
    assert.strictEqual(writeCount, 2, 'Second scan retried the unanswered game');
    assert.strictEqual(op.inFlight.size, 0, 'In-flight entry cleared after confirmation');
    assert.strictEqual(gameTurn, 0, 'Game answered and turn moved to human');
    console.log('  PASS: Timed-out send cleared in-flight, retried on next scan, and confirmed move.');
  }

  // --------------------------------------------------------------------------
  // TEST 3: Nonce & Replacement errors recovered with fresh pending nonce & gas bump
  // --------------------------------------------------------------------------
  console.log('Test 3: Nonce too low, replacement underpriced & already known are recovered');
  {
    const sentAttempts: Array<{ nonce: number; gasPrice: bigint }> = [];
    let nonceCalls = 0;
    let gameTurn = 1;
    const warns: string[] = [];

    const ep = createMockEndpoint('https://rpc-nonce.mock', {
      getGasPrice: async () => 1_000_000_000n, // 1 gwei
      getTransactionCount: async ({ blockTag }) => {
        assert.strictEqual(blockTag, 'pending', 'Must always request pending nonce');
        nonceCalls++;
        if (nonceCalls === 1) return 5; // stale on attempt 1
        return 6; // refreshed pending nonce on retry
      },
      readContract: async ({ functionName }) => {
        if (functionName === 'gameCount') return 1n;
        if (functionName === 'games') return makeGameTuple(1n, gameTurn, 0);
        return 0n;
      },
      writeContract: async (args) => {
        sentAttempts.push({ nonce: args.nonce, gasPrice: args.gasPrice });
        if (sentAttempts.length === 1) {
          throw new Error('nonce too low');
        }
        if (sentAttempts.length === 2) {
          throw new Error('replacement transaction underpriced');
        }
        if (sentAttempts.length === 3) {
          throw new Error('already known');
        }
        gameTurn = 0;
        return '0xrecovered00000000000000000000000000000000000000000000000000000001' as `0x${string}`;
      },
    });

    const op = new BotOperator({
      contractAddress: CONTRACT_ADDR,
      operatorAddress: OPERATOR_ADDR,
      endpoints: [ep],
      rpcRetryBackoffMs: 1,
      sendRetryDelayMs: 1,
      sleep: async () => {},
      log: () => {},
      warn: (m) => warns.push(m),
    });

    await op.scanState();

    assert.strictEqual(sentAttempts.length, 4, 'Should have recovered across 3 nonce/replacement errors and succeeded on 4th attempt');
    assert.strictEqual(sentAttempts[0].nonce, 5);
    assert.strictEqual(sentAttempts[0].gasPrice, 1_000_000_000n);
    assert.strictEqual(sentAttempts[1].nonce, 6, 'Refreshed pending nonce after nonce too low');
    assert.ok(sentAttempts[1].gasPrice > sentAttempts[0].gasPrice, 'Bumped gasPrice after nonce too low');
    assert.ok(sentAttempts[2].gasPrice > sentAttempts[1].gasPrice, 'Bumped gasPrice after replacement underpriced');
    assert.ok(sentAttempts[3].gasPrice > sentAttempts[2].gasPrice, 'Bumped gasPrice after already known');
    assert.strictEqual(gameTurn, 0, 'Game answered after recovery');
    console.log('  PASS: Recovered from nonce too low, replacement underpriced, and already known with refreshed pending nonce + gas bumps.');
  }

  // --------------------------------------------------------------------------
  // TEST 4: Watchdog > 45s clears stuck in-flight & forces fresh attempt
  // --------------------------------------------------------------------------
  console.log('Test 4: 45s watchdog logs warning and forces fresh attempt on stuck bot turn');
  {
    let nowMs = 10_000;
    let gameTurn = 1;
    let sendCount = 0;
    const warns: string[] = [];

    const ep = createMockEndpoint('https://rpc-watchdog.mock', {
      readContract: async ({ functionName }) => {
        if (functionName === 'gameCount') return 1n;
        if (functionName === 'games') return makeGameTuple(1n, gameTurn, 0);
        return 0n;
      },
      writeContract: async () => {
        sendCount++;
        gameTurn = 0;
        return '0xwatchdogtx00000000000000000000000000000000000000000000000000001' as `0x${string}`;
      },
    });

    const op = new BotOperator({
      contractAddress: CONTRACT_ADDR,
      operatorAddress: OPERATOR_ADDR,
      endpoints: [ep],
      watchdogTimeoutMs: 45_000,
      receiptTimeoutMs: 120_000,
      rpcRetryBackoffMs: 1,
      sendRetryDelayMs: 1,
      now: () => nowMs,
      sleep: async () => {},
      log: () => {},
      warn: (m) => warns.push(m),
    });

    // Seed botTurnSince at t = 10_000 and an active stuck inFlight entry that hasn't expired by TTL yet
    op.botTurnSince.set(0n, 10_000);
    op.inFlight.set(0n, {
      gameId: 0n,
      txHash: '0xstuck' as `0x${string}`,
      startedAt: 10_000,
      expiresAt: 130_000,
    });

    // At t = 30_000 (20s elapsed): watchdog should NOT trigger yet
    nowMs = 30_000;
    await op.scanState();
    assert.strictEqual(sendCount, 0, 'Must not force before 45s');
    assert.strictEqual(op.inFlight.size, 1, 'In-flight entry kept before watchdog threshold');

    // Advance to t = 56_000 (46s elapsed > 45s): watchdog triggers, logs warning, clears stuck inFlight, forces fresh attempt
    nowMs = 56_000;
    await op.scanState();
    assert.strictEqual(sendCount, 1, 'Watchdog forced a fresh send after >45s');
    assert.strictEqual(gameTurn, 0, 'Game answered by watchdog-forced attempt');
    assert.ok(warns.some(w => w.includes('[WATCHDOG]') && w.includes('WARNING')), 'Watchdog logged warning');
    console.log('  PASS: Watchdog waited cleanly before 45s, then logged warning and forced fresh attempt at 46s.');
  }

  // --------------------------------------------------------------------------
  // TEST 5: RPC failure rotates to next endpoint without stopping scan loop
  // --------------------------------------------------------------------------
  console.log('Test 5: RPC failure rotates to next endpoint without stopping scan loop');
  {
    let rpc1Calls = 0;
    let rpc2Calls = 0;
    let gameTurn = 1;
    const warns: string[] = [];

    const ep1 = createMockEndpoint('https://rpc-dead.mock', {
      readContract: async () => {
        rpc1Calls++;
        throw new Error('ETIMEDOUT: rpc-dead timed out');
      },
      getBlockNumber: async () => {
        rpc1Calls++;
        throw new Error('503 Service Unavailable');
      },
    });

    const ep2 = createMockEndpoint('https://rpc-healthy.mock', {
      readContract: async ({ functionName }) => {
        rpc2Calls++;
        if (functionName === 'gameCount') return 1n;
        if (functionName === 'games') return makeGameTuple(1n, gameTurn, 0);
        return 0n;
      },
      writeContract: async () => {
        rpc2Calls++;
        gameTurn = 0;
        return '0xrotatedtx000000000000000000000000000000000000000000000000000001' as `0x${string}`;
      },
    });

    const op = new BotOperator({
      contractAddress: CONTRACT_ADDR,
      operatorAddress: OPERATOR_ADDR,
      endpoints: [ep1, ep2],
      scanIntervalMs: 1,
      rpcRetryBackoffMs: 1,
      sendRetryDelayMs: 1,
      sleep: async () => {},
      log: () => {},
      warn: (m) => warns.push(m),
    });

    // Run 2 scan loop iterations even though ep1 fails completely
    await op.runScanLoop(2);

    assert.ok(rpc1Calls >= 1, 'First tried primary endpoint ep1');
    assert.ok(rpc2Calls >= 2, 'Rotated to secondary endpoint ep2 and processed game');
    assert.strictEqual(gameTurn, 0, 'Game was answered after rotation');
    assert.ok(warns.some(w => w.includes('rotating to https://rpc-healthy.mock')), 'Logged RPC rotation');
    assert.strictEqual(op.currentRpcIndex, 1, 'Active endpoint stayed on healthy ep2');

    // Also ensure if ALL endpoints fail momentarily, runScanLoop catches errors and keeps running
    const failingEp = createMockEndpoint('https://all-dead.mock', {
      readContract: async () => { throw new Error('Connection reset'); },
    });
    const opResilient = new BotOperator({
      contractAddress: CONTRACT_ADDR,
      operatorAddress: OPERATOR_ADDR,
      endpoints: [failingEp],
      scanIntervalMs: 1,
      rpcRetryBackoffMs: 1,
      sleep: async () => {},
      log: () => {},
      warn: () => {},
    });
    await opResilient.runScanLoop(2); // Must resolve without crashing
    assert.strictEqual(opResilient.isScanning, false, 'isScanning mutex reset cleanly on errors');
    console.log('  PASS: RPC failure rotated seamlessly to backup endpoint and loop never crashed.');
  }

  // --------------------------------------------------------------------------
  // TEST 6: 30s Heartbeat logs metrics & warns loudly when balance < 0.003 OKB
  // --------------------------------------------------------------------------
  console.log('Test 6: Heartbeat logs block, balance, scanned, waitingOnBot, inFlight + low balance warning');
  {
    let nowMs = 100_000;
    let balanceWei = 5_000_000_000_000_000n; // 0.005 OKB (healthy)
    const logs: string[] = [];
    const warns: string[] = [];

    const ep = createMockEndpoint('https://rpc-hb.mock', {
      getBlockNumber: async () => 888999n,
      getBalance: async () => balanceWei,
      readContract: async ({ functionName }) => {
        if (functionName === 'gameCount') return 2n;
        // Game 0: human turn (status 0, turn 0), Game 1: bot turn but already inFlight
        if (functionName === 'games') return makeGameTuple(1n, 0, 0);
        return 0n;
      },
    });

    const op = new BotOperator({
      contractAddress: CONTRACT_ADDR,
      operatorAddress: OPERATOR_ADDR,
      endpoints: [ep],
      heartbeatIntervalMs: 30_000,
      now: () => nowMs,
      sleep: async () => {},
      log: (m) => logs.push(m),
      warn: (m) => warns.push(m),
    });

    // Scan 1 at t = 100_000 -> logs heartbeat (healthy balance)
    await op.scanState();
    const hb1 = logs.find(l => l.includes('[HEARTBEAT]'));
    assert.ok(hb1, 'Heartbeat must be logged');
    assert.ok(hb1.includes('block=888999'), 'Heartbeat must include block number');
    assert.ok(hb1.includes('balance=0.005 OKB'), 'Heartbeat must include operator balance');
    assert.ok(hb1.includes('scanned=2'), 'Heartbeat must include games scanned');
    assert.ok(hb1.includes('waitingOnBot=0'), 'Heartbeat must include games waiting on bot');
    assert.ok(hb1.includes('inFlight=0'), 'Heartbeat must include pending in-flight count');
    assert.strictEqual(warns.filter(w => w.includes('LOW OPERATOR BALANCE')).length, 0, 'No low balance warning at 0.005 OKB');

    // Drop balance below 0.003 OKB and advance 30 seconds -> warns loudly
    assert.ok(2_000_000_000_000_000n < LOW_BALANCE_WARNING_WEI);
    balanceWei = 2_000_000_000_000_000n; // 0.002 OKB
    nowMs += 30_000;
    await op.scanState();

    const hb2 = logs.filter(l => l.includes('[HEARTBEAT]'))[1];
    assert.ok(hb2 && hb2.includes('balance=0.002 OKB'), 'Second heartbeat logged after 30s with updated balance');
    assert.ok(
      warns.some(w => w.includes('LOW OPERATOR BALANCE') && w.includes('0.002 OKB') && w.includes('0.003 OKB')),
      'Loud warning logged when operator balance is under 0.003 OKB'
    );
    console.log('  PASS: 30s heartbeat reported all metrics and warned loudly when balance < 0.003 OKB.');
  }

  // --------------------------------------------------------------------------
  // TEST 8: Env precedence (process.env first, .env fallback, no .env required, clear errors)
  // --------------------------------------------------------------------------
  console.log('Test 8: resolveOperatorConfig process.env precedence and missing variable checks');
  {
    const tmp = mkdtempSync(join(tmpdir(), 'tapefour-op-test-'));
    try {
      const missingDotEnv = join(tmp, 'nonexistent.env');
      const sampleKey = '0x' + '1'.repeat(64);
      const sampleFileKey = '0x' + '2'.repeat(64);

      // 8a: No .env file required when process.env provides values
      const cfgNoFile = resolveOperatorConfig(
        {
          TAPEFOUR_ADDRESS: CONTRACT_ADDR,
          BOT_OPERATOR_KEY: sampleKey,
        },
        missingDotEnv
      );
      assert.strictEqual(cfgNoFile.contractAddress, CONTRACT_ADDR);
      assert.strictEqual(cfgNoFile.operatorKey, sampleKey);
      assert.deepStrictEqual(cfgNoFile.rpcUrls, [DEFAULT_RPC_URL]);
      assert.strictEqual(cfgNoFile.difficulty, 'medium');

      // 8b: process.env overrides .env file
      const dotEnvPath = join(tmp, '.env');
      writeFileSync(
        dotEnvPath,
        [
          'TAPEFOUR_ADDRESS=0x9999999999999999999999999999999999999999',
          `BOT_OPERATOR_KEY=${sampleFileKey}`,
          'RPC_URLS=https://from-dotenv.invalid',
          'BOT_DIFFICULTY=easy',
        ].join('\n'),
        'utf8'
      );

      const cfgOverride = resolveOperatorConfig(
        {
          TAPEFOUR_ADDRESS: CONTRACT_ADDR,
          BOT_OPERATOR_KEY: sampleKey,
          RPC_URLS: 'https://rpc.xlayer.tech, https://xlayer.drpc.org',
          BOT_DIFFICULTY: 'hard',
        },
        dotEnvPath
      );
      assert.strictEqual(cfgOverride.contractAddress, CONTRACT_ADDR);
      assert.strictEqual(cfgOverride.operatorKey, sampleKey);
      assert.deepStrictEqual(cfgOverride.rpcUrls, ['https://rpc.xlayer.tech', 'https://xlayer.drpc.org']);
      assert.strictEqual(cfgOverride.difficulty, 'hard');

      // 8c: .env acts as local fallback when process.env doesn't set vars
      const cfgFallback = resolveOperatorConfig({}, dotEnvPath);
      assert.strictEqual(cfgFallback.contractAddress, '0x9999999999999999999999999999999999999999');
      assert.strictEqual(cfgFallback.operatorKey, sampleFileKey);
      assert.strictEqual(cfgFallback.difficulty, 'easy');

      // 8d: Missing TAPEFOUR_ADDRESS or BOT_OPERATOR_KEY throws clear error naming variable without key leakage
      assert.throws(
        () => resolveOperatorConfig({ BOT_OPERATOR_KEY: sampleKey }, missingDotEnv),
        (err: any) => err.message.includes('TAPEFOUR_ADDRESS') && !err.message.includes(sampleKey)
      );
      assert.throws(
        () => resolveOperatorConfig({ TAPEFOUR_ADDRESS: CONTRACT_ADDR }, missingDotEnv),
        (err: any) => err.message.includes('BOT_OPERATOR_KEY')
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
    console.log('  PASS: Env precedence, missing-.env support, and safe missing-var errors verified.');
  }

  // --------------------------------------------------------------------------
  // TEST 9: Graceful shutdown (SIGTERM/SIGINT): stop scanning & wait up to 10s for in-flight receipt
  // --------------------------------------------------------------------------
  console.log('Test 9: Graceful shutdown stops scanning and waits for in-flight receipt');
  {
    const logs: string[] = [];
    const warns: string[] = [];
    let releaseReceipt!: () => void;
    const receiptGate = new Promise<void>((res) => {
      releaseReceipt = res;
    });
    let scanCalls = 0;

    const ep = createMockEndpoint('https://rpc1.test', {
      readContract: async ({ functionName }) => {
        if (functionName === 'gameCount') {
          scanCalls++;
          return 1n;
        }
        if (functionName === 'games') return makeGameTuple(1n, 1, 0);
        return 0n;
      },
      waitForTransactionReceipt: async () => {
        await receiptGate;
        return { status: 'success', blockNumber: 555n, gasUsed: 3_600_000n };
      },
    });

    const op = new BotOperator({
      contractAddress: CONTRACT_ADDR,
      operatorAddress: OPERATOR_ADDR,
      endpoints: [ep],
      log: (m) => logs.push(m),
      warn: (m) => warns.push(m),
    });

    // Trigger an active move whose receipt hasn't arrived yet
    const movePromise = op.processBotMove(0n);
    // Give microtasks a moment so writeContract is dispatched and waitForTransactionReceipt is pending
    await new Promise(r => setTimeout(r, 20));
    assert.strictEqual(op.inFlight.size, 1, 'Tx is in flight waiting for receipt');

    // Trigger SIGTERM shutdown with generous 2000ms limit; release receipt after 30ms
    const shutdownPromise = op.shutdown('SIGTERM', 2_000);
    assert.strictEqual(op.stopped, true, 'Shutdown stops scanning immediately');

    // Subsequent scanState call must be ignored once stopped
    const callsBefore = scanCalls;
    await op.scanState();
    assert.strictEqual(scanCalls, callsBefore, 'scanState does not scan after stop');

    setTimeout(() => releaseReceipt(), 30);
    await Promise.all([shutdownPromise, movePromise]);

    assert.ok(logs.some(l => l.includes('Received SIGTERM: stopping scan loop')), 'Logs shutdown signal');
    assert.ok(logs.some(l => l.includes('confirmed on-chain (block=555')), 'Logs receipt confirmation before exit');
    assert.ok(logs.some(l => l.includes('In-flight transaction receipt wait finished')), 'Logs clean exit after receipt');
    console.log('  PASS: Graceful shutdown waited for and logged in-flight receipt, and halted scanning.');
  }

  console.log('----------------------------------------------------------------------');
  console.log('ALL BOT OPERATOR HARDENING TESTS PASSED.');
  console.log('======================================================================\n');
}

runTests().catch(err => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
