// test/test_ranked_session.ts
// Comprehensive unit tests for Ranked Mode:
// 1. Funded session key sends moves directly via eth_sendRawTransaction without wallet prompt.
// 2. Unfunded or depleted session key explains situation and offers choices (Add gas / Sign with wallet).
// 3. Reloading / reconnecting with an active game restores board, turn, timers, and unlocks board on player turn.
// 4. Entering Ranked mode without an active game locks board until started.
// 5. Clicking New Game during an active game warns before starting a new one.
// 6. Session key is cleaned up after win, loss, draw, or refund, with gas sweep capability.

import assert from 'assert';
import { generatePrivateKey, privateKeyToAccount } from '../web/signer.js';
import {
  SELECTORS,
  encodeGames,
  encodePlayMove,
  encodeStartRanked,
  encodeClaimBotTimeout,
} from '../web/abi.js';

// ---- DOM & Environment Mock ------------------------------------------------
class MockElement {
  tagName: string;
  className = '';
  classList: Set<string> = new Set();
  textContent = '';
  innerHTML = '';
  style: any;
  children: MockElement[] = [];
  listeners: Record<string, Function[]> = {};
  attributes: Record<string, string> = {};
  dataset: Record<string, string> = {};
  disabled = false;
  value = '';
  href = '';
  title = '';

  constructor(tagName: string) {
    this.tagName = tagName.toUpperCase();
    const self = this;
    const styleObj: any = {
      setProperty(k: string, v: string) { styleObj[k] = v; }
    };
    this.style = styleObj;
    this.classList = {
      add(cls: string) { self.className = `${self.className} ${cls}`.trim(); },
      remove(cls: string) {
        self.className = self.className.split(' ').filter(c => c !== cls).join(' ');
      },
      contains(cls: string) {
        return self.className.split(' ').includes(cls);
      },
      toggle(cls: string, force?: boolean) {
        const has = this.contains(cls);
        const shouldAdd = force !== undefined ? force : !has;
        if (shouldAdd) this.add(cls); else this.remove(cls);
        return shouldAdd;
      },
    } as any;
  }

  appendChild(child: MockElement) {
    this.children.push(child);
    return child;
  }
  addEventListener(evt: string, cb: Function) {
    this.listeners[evt] = this.listeners[evt] || [];
    this.listeners[evt].push(cb);
  }
  click() {
    if (this.disabled) return;
    for (const cb of this.listeners['click'] || []) cb({ currentTarget: this, target: this, preventDefault() {} });
  }
  dispatchEvent(evt: any) {
    for (const cb of this.listeners[evt.type] || []) cb(evt);
  }
  setAttribute(k: string, v: string) { this.attributes[k] = v; }
  getAttribute(k: string) { return this.attributes[k] ?? null; }
  setProperty(k: string, v: string) { this.style[k] = v; }
  querySelector(sel: string): MockElement | null {
    if (sel.includes('data-col="')) {
      const col = sel.match(/data-col="(\d+)"/)?.[1];
      const match = this.children.find(c => c.dataset['col'] === col);
      return match || new MockElement('button');
    }
    return new MockElement('div');
  }
  querySelectorAll(sel: string): MockElement[] {
    return this.children;
  }
}

class MockStorage {
  store: Record<string, string> = {};
  getItem(k: string) { return this.store[k] ?? null; }
  setItem(k: string, v: string) { this.store[k] = String(v); }
  removeItem(k: string) { delete this.store[k]; }
  clear() { this.store = {}; }
}

const mockElementsMap: Record<string, MockElement> = {};
function getOrCreateMockElement(id: string, tag = 'div'): MockElement {
  if (!mockElementsMap[id]) {
    const el = new MockElement(tag);
    mockElementsMap[id] = el;
  }
  return mockElementsMap[id];
}

function setupMockEnvironment() {
  const localStorageMock = new MockStorage();
  const sessionStorageMock = new MockStorage();

  const elementIds = [
    'boardFrame', 'columnPickers', 'statusMessage', 'turnDot', 'badgeSource',
    'statMovesCount', 'diffGroup', 'modeTag', 'selectMode', 'selectDifficulty',
    'selectEngine', 'btnNewGame', 'btnConnectWallet', 'walletMenu', 'btnCopyAddress',
    'copyAddressText', 'linkViewExplorer', 'btnSwitchWallet', 'btnDisconnectWallet',
    'walletModal', 'btnCloseWalletModal', 'walletList', 'noWalletsMessage',
    'disconnectWarningModal', 'btnCloseDisconnectWarning', 'btnCancelDisconnect',
    'btnConfirmDisconnect', 'disconnectGameId', 'networkWarningBar', 'networkWarningMsg',
    'btnSwitchNetwork', 'operatorBadge', 'rankedPanel', 'rankedFeeDisplay',
    'rankedStatusMsg', 'rankedTxPanel', 'rankedTxLink', 'rankedTxStatus',
    'rankedGameInfo', 'rankedGameId', 'rankedStatPill', 'statGameId', 'botTimeoutBar',
    'botTimeoutMsg', 'btnClaimBotRefund', 'btnRefreshGame', 'btnStartRankedTrigger', 'btnInspectMove', 'modalBackdrop',
    'btnCloseModal', 'btnModalCloseAction', 'modalSource', 'modalInputHex',
    'modalInputBreakdown', 'modalOutputHex', 'modalOutputBreakdown',
    'rankedStartModal', 'btnCloseRankedModal', 'btnCancelRanked', 'btnConfirmRanked',
    'modalFeeAmt', 'modalGasAllowanceAmt', 'modalTotalAmt', 'boardLockOverlay',
    'btnLockStartRanked', 'sessionKeyAddrDisplay', 'sessionKeyBalanceDisplay',
    'btnSweepGas', 'insufficientGasModal', 'btnCloseGasModal', 'btnAddGasToKey',
    'btnSignMoveWithWallet', 'gasCostNeeded', 'gasCurrentBal', 'activeGameWarningModal',
    'btnCloseActiveGameWarning', 'btnResumeActiveGame', 'btnPayNewRankedAnyway',
    'activeWarningGameId', 'resumePickerModal', 'btnCloseResumePicker', 'resumeGamesList',
    'navNoticeModal', 'btnCloseNavNotice', 'btnStayInGame', 'btnConfirmLeave',
    'navNoticeGameId', 'rankedOption', 'onchainOption', 'rankedWeekLabel', 'rankedWinsWeekLabel'
  ];

  for (const id of elementIds) {
    getOrCreateMockElement(id);
  }

  // Populate columnPickers with 7 buttons
  const colPickers = getOrCreateMockElement('columnPickers');
  colPickers.children = [];
  for (let c = 0; c < 7; c++) {
    const btn = new MockElement('button');
    btn.dataset['col'] = c.toString();
    colPickers.appendChild(btn);
  }

  const winListeners: Record<string, Function[]> = {};
  const docListeners: Record<string, Function[]> = {};

  (globalThis as any).window = {
    TAPEFOUR_CONFIG: {
      rankedEnabled: true,
      chainId: 196,
      rpcUrl: 'https://rpc.xlayer.tech',
      contractAddress: '0x1c319c3bcb9ed1c35507f029c8e7152ab0590c04',
      rankedFee: '0.005',
      rankedFeeWei: '5000000000000000',
      defaultSessionGasAllowance: '0.005',
      defaultSessionGasAllowanceWei: '5000000000000000',
      poolSharePct: 60,
      treasurySharePct: 40,
      botTimeoutSec: 600,
      estimatedMoveGas: 3450000,
    },
    location: { hash: '#ranked', search: '', pathname: '/game.html' },
    addEventListener: (evt: string, cb: Function) => {
      winListeners[evt] = winListeners[evt] || [];
      winListeners[evt].push(cb);
    },
    removeEventListener: (evt: string, cb: Function) => {
      if (winListeners[evt]) winListeners[evt] = winListeners[evt].filter(f => f !== cb);
    },
    dispatchEvent: (evt: any) => {
      for (const cb of winListeners[evt.type] || []) cb(evt);
    },
    localStorage: localStorageMock,
    sessionStorage: sessionStorageMock,
  };

  (globalThis as any).document = {
    visibilityState: 'visible',
    getElementById: (id: string) => getOrCreateMockElement(id),
    querySelector: (sel: string) => {
      if (sel === '.back-link') return new MockElement('a');
      if (sel === '.wallet-control-container') return new MockElement('div');
      return new MockElement('div');
    },
    querySelectorAll: () => [],
    createElement: (tag: string) => new MockElement(tag),
    addEventListener: (evt: string, cb: Function) => {
      docListeners[evt] = docListeners[evt] || [];
      docListeners[evt].push(cb);
    },
    removeEventListener: (evt: string, cb: Function) => {
      if (docListeners[evt]) docListeners[evt] = docListeners[evt].filter(f => f !== cb);
    },
    dispatchEvent: (evt: any) => {
      for (const cb of docListeners[evt.type] || []) cb(evt);
    },
  };

  (globalThis as any).localStorage = localStorageMock;
  (globalThis as any).sessionStorage = sessionStorageMock;

  (globalThis as any).fetch = async () => ({
    json: async () => ({ result: '0x0' })
  });
}

async function runRankedSessionTests() {
  console.log('='.repeat(70));
  console.log('Running Ranked Mode Session Key & Game Persistence Test Suite');
  console.log('='.repeat(70));

  setupMockEnvironment();

  const { ConnectFourApp } = await import('../web/app.js');

  // --------------------------------------------------------------------------
  // TEST 1: Funded session key signs and sends move with eth_sendRawTransaction
  //         ZERO wallet prompt!
  // --------------------------------------------------------------------------
  console.log('Test 1: Funded session key submits move via eth_sendRawTransaction (zero wallet prompt)');
  {
    const app = new ConnectFourApp();
    const userWallet = '0x1111111111111111111111111111111111111111';
    app.walletAddress = userWallet;
    app.rankedGameId = 100n;
    app.isRankedGame = true;
    app.turn = 0; // human turn

    // Setup session account with 0.005 OKB balance
    const privKey = generatePrivateKey();
    const sessionAccount = privateKeyToAccount(privKey);
    app.sessionPrivateKey = privKey;
    app.sessionAccount = sessionAccount;
    app.sessionKeyAddr = sessionAccount.address;

    let walletPrompted = false;
    let rawTxReceived: string | null = null;
    let rpcCalls: string[] = [];

    app.wallet.sendTransaction = async () => {
      walletPrompted = true;
      return '0xwallettxhash';
    };

    (globalThis as any).fetch = async (url: string, opts: any) => {
      const body = JSON.parse(opts.body);
      rpcCalls.push(body.method);

      if (body.method === 'eth_gasPrice') {
        return { json: async () => ({ result: '0x3b9aca00' }) }; // 1 gwei
      }
      if (body.method === 'eth_getBalance') {
        // Funded: 0.005 OKB (5e15 wei)
        return { json: async () => ({ result: '0x11c37937e08000' }) };
      }
      if (body.method === 'eth_call') {
        return { json: async () => ({ result: '0x' }) }; // simulation success
      }
      if (body.method === 'eth_getTransactionCount') {
        return { json: async () => ({ result: '0x0' }) }; // nonce 0
      }
      if (body.method === 'eth_sendRawTransaction') {
        rawTxReceived = body.params[0];
        return { json: async () => ({ result: '0xrawtxhash123' }) };
      }
      if (body.method === 'eth_getTransactionReceipt') {
        return { json: async () => ({ result: { status: '0x1' } }) };
      }
      return { json: async () => ({ result: '0x0' }) };
    };

    const moveOk = await app.submitRankedMove(3);

    assert.strictEqual(moveOk, true, 'Funded move should confirm successfully');
    assert.strictEqual(walletPrompted, false, 'CRITICAL: Wallet was prompted! Move must be signed silently by session key.');
    assert.ok(rawTxReceived, 'Raw signed transaction was sent via eth_sendRawTransaction');
    assert.ok((rawTxReceived as string).startsWith('0x'), 'Raw transaction is hex encoded');
    console.log('  PASS: Move signed by session key in-browser and submitted directly with zero wallet prompt.');
  }

  // --------------------------------------------------------------------------
  // TEST 2: Unfunded/depleted session key explains situation & provides choices
  // --------------------------------------------------------------------------
  console.log('Test 2: Insufficient gas in session key halts, explains, and provides choices');
  {
    const app = new ConnectFourApp();
    const userWallet = '0x1111111111111111111111111111111111111111';
    app.walletAddress = userWallet;
    app.rankedGameId = 100n;
    app.isRankedGame = true;
    app.turn = 0;

    const privKey = generatePrivateKey();
    const sessionAccount = privateKeyToAccount(privKey);
    app.sessionPrivateKey = privKey;
    app.sessionAccount = sessionAccount;
    app.sessionKeyAddr = sessionAccount.address;

    let walletPrompted = false;
    app.wallet.sendTransaction = async () => {
      walletPrompted = true;
      return '0xwallettxhash';
    };

    (globalThis as any).fetch = async (url: string, opts: any) => {
      const body = JSON.parse(opts.body);
      if (body.method === 'eth_gasPrice') return { json: async () => ({ result: '0x3b9aca00' }) };
      if (body.method === 'eth_getBalance') return { json: async () => ({ result: '0x0' }) }; // 0 balance!
      return { json: async () => ({ result: '0x0' }) };
    };

    const modal = getOrCreateMockElement('insufficientGasModal');
    modal.className = '';

    const moveOk = await app.submitRankedMove(3);

    assert.strictEqual(moveOk, false, 'Unfunded move should not proceed silently');
    assert.strictEqual(walletPrompted, false, 'Must not silently fall back to wallet prompt!');
    assert.ok(modal.className.includes('active'), 'Insufficient gas modal must be shown to the user');
    console.log('  PASS: Insufficient gas correctly caught; displayed choice modal without silent wallet popup.');

    // Test Choice B: User chooses "Sign this move with my wallet"
    let walletMoveSubmitted = false;
    app.simulateAndSendTx = async () => {
      walletMoveSubmitted = true;
      return '0xwallettxhash999';
    };
    (globalThis as any).fetch = async (url: string, opts: any) => {
      return { json: async () => ({ result: { status: '0x1' } }) };
    };

    app.pendingMoveCol = 3;
    await app.handleSignMoveWithWallet();
    assert.strictEqual(walletMoveSubmitted, true, 'User choice to sign with wallet dispatches via wallet');
    console.log('  PASS: Choice "Sign this move with my wallet" dispatches wallet transaction.');
  }

  // --------------------------------------------------------------------------
  // TEST 3: Reloading / reconnecting restores board, turn, and timers from chain
  // --------------------------------------------------------------------------
  console.log('Test 3: Reloading / reconnecting restores active game from chain');
  {
    const app = new ConnectFourApp();
    const userWallet = '0x2222222222222222222222222222222222222222';
    const chainId = 196;
    const contract = '0x1c319c3bcb9ed1c35507f029c8e7152ab0590c04';
    const testGameId = 77n;

    // Simulate Human stone at (col 3, row 0) -> cell 3
    const boardVal = 1n << 3n;
    // Format 7 slots of 32 bytes for games(uint256):
    // slot 0: human (userWallet)
    // slot 1: sessionKey
    // slot 2: board (boardVal)
    // slot 3: turn (0 = human)
    // slot 4: status (0 = Active)
    // slot 5: lastMoveAt
    // slot 6: escrowedFee
    const pHuman = userWallet.toLowerCase().replace('0x', '').padStart(64, '0');
    const pSession = '3333333333333333333333333333333333333333'.padStart(64, '0');
    const pBoard = boardVal.toString(16).padStart(64, '0');
    const pTurn = (0).toString(16).padStart(64, '0'); // human turn
    const pStatus = (0).toString(16).padStart(64, '0'); // active
    const pLastMove = Math.floor(Date.now() / 1000).toString(16).padStart(64, '0');
    const pFee = (5000000000000000n).toString(16).padStart(64, '0');
    const mockGamesHex = '0x' + pHuman + pSession + pBoard + pTurn + pStatus + pLastMove + pFee;

    (globalThis as any).fetch = async (url: string, opts: any) => {
      const body = JSON.parse(opts.body);
      if (body.method === 'eth_call') {
        const data = body.params[0].data;
        if (data.startsWith(SELECTORS.games)) {
          return { json: async () => ({ result: mockGamesHex }) };
        }
      }
      if (body.method === 'eth_getBalance') {
        return { json: async () => ({ result: '0x11c37937e08000' }) };
      }
      return { json: async () => ({ result: '0x0' }) };
    };

    // Fast-path: saved active game in localStorage
    localStorage.setItem(`tapefour_active_game_${chainId}_${contract}_${userWallet.toLowerCase()}`, '77');
    const privKey = generatePrivateKey();
    localStorage.setItem(`tapefour_sk_${chainId}_${contract}_${userWallet.toLowerCase()}_77`, privKey);

    app.walletAddress = userWallet;
    app.gameMode = 'ranked';

    await app.checkAndResumeActiveGame();

    assert.strictEqual(app.rankedGameId, 77n, 'Game ID restored as #77');
    assert.strictEqual(app.isRankedGame, true, 'isRankedGame set to true');
    assert.strictEqual(app.turn, 0, 'Turn correctly restored to 0 (human)');
    assert.strictEqual(app.boardA, boardVal, 'Board A state correctly restored');
    assert.strictEqual(app.sessionPrivateKey, privKey, 'Session key restored from storage');

    const overlay = getOrCreateMockElement('boardLockOverlay');
    assert.strictEqual(overlay.style.display, 'none', 'Board overlay unlocked on resume');
    console.log('  PASS: Active game restored from on-chain storage with board, turn, and session key.');
  }

  // --------------------------------------------------------------------------
  // TEST 4: Ranked mode without active game locks the board
  // --------------------------------------------------------------------------
  console.log('Test 4: Ranked mode without an active game locks board and prevents moves');
  {
    const app = new ConnectFourApp();
    app.isRankedGame = false;
    app.rankedGameId = null;
    app.gameMode = 'ranked';

    const overlay = getOrCreateMockElement('boardLockOverlay');
    app.updatePickersAvailability();

    assert.strictEqual(overlay.style.display, 'flex', 'Board lock overlay must be visible when unpaid/inactive');

    let moveExecuted = false;
    app.executeMove = async () => { moveExecuted = true; };

    // Attempt to click col 0 on locked board
    app.handleColumnClick(0);
    assert.strictEqual(moveExecuted, false, 'Moves must be prevented when board is locked in ranked mode');
    console.log('  PASS: Board locked and move attempts blocked when no active game.');
  }

  // --------------------------------------------------------------------------
  // TEST 5: Clicking New Game during active game warns before starting new one
  // --------------------------------------------------------------------------
  console.log('Test 5: Clicking New Game during active ranked game displays warning modal');
  {
    const app = new ConnectFourApp();
    app.isRankedGame = true;
    app.rankedGameId = 88n;
    app.isGameOver = false;

    const warnModal = getOrCreateMockElement('activeGameWarningModal');
    warnModal.className = '';

    app.handleNewGame();

    assert.ok(warnModal.className.includes('active'), 'Active game warning modal must be opened');
    assert.strictEqual(app.rankedGameId, 88n, 'Active game was not discarded');
    console.log('  PASS: Warning modal opened; active game protected against accidental overwrite.');
  }

  // --------------------------------------------------------------------------
  // TEST 6: Session key cleanup on game end & gas sweep
  // --------------------------------------------------------------------------
  console.log('Test 6: Session key purged from storage on game end & gas sweep functions');
  {
    const app = new ConnectFourApp();
    const userWallet = '0x3333333333333333333333333333333333333333';
    const chainId = 196;
    const contract = '0x1c319c3bcb9ed1c35507f029c8e7152ab0590c04';
    const testGameId = 99n;

    const privKey = generatePrivateKey();
    const sessionAccount = privateKeyToAccount(privKey);

    app.walletAddress = userWallet;
    app.rankedGameId = testGameId;
    app.isRankedGame = true;
    app.sessionPrivateKey = privKey;
    app.sessionAccount = sessionAccount;
    app.sessionKeyAddr = sessionAccount.address;

    const storageKey = `tapefour_sk_${chainId}_${contract}_${userWallet.toLowerCase()}_99`;
    localStorage.setItem(storageKey, privKey);

    // End game via win
    app.isGameOver = true;
    (globalThis as any).fetch = async (url: string, opts: any) => {
      const body = JSON.parse(opts.body);
      if (body.method === 'eth_getBalance') return { json: async () => ({ result: '0x11c37937e08000' }) }; // remaining balance
      if (body.method === 'eth_gasPrice') return { json: async () => ({ result: '0x3b9aca00' }) };
      if (body.method === 'eth_getTransactionCount') return { json: async () => ({ result: '0x0' }) };
      if (body.method === 'eth_sendRawTransaction') return { json: async () => ({ result: '0xsweeptx' }) };
      if (body.method === 'eth_getTransactionReceipt') return { json: async () => ({ result: { status: '0x1' } }) };
      return { json: async () => ({ result: '0x0' }) };
    };

    await app.updateSessionKeyBalance();
    const sweepBtn = getOrCreateMockElement('btnSweepGas');
    assert.strictEqual(sweepBtn.style.display, 'block', 'Sweep remaining gas button offered on game end');

    // Sweep remaining gas
    await app.sweepSessionGas();
    assert.strictEqual(localStorage.getItem(storageKey), null, 'Session key purged after game end & sweep');
    console.log('  PASS: Session key purged from storage and gas sweep executed.');
  }

  // --------------------------------------------------------------------------
  // TEST 7: Bot Moves After 2 Polls (Board & Verification Card Update Without Refresh)
  // --------------------------------------------------------------------------
  console.log('Test 7: Bot moves after 2 polls (board updates without refresh)');
  {
    const originalSetTimeout = globalThis.setTimeout;
    const recordedDelays: number[] = [];
    globalThis.setTimeout = ((fn: Function, delay: number) => {
      recordedDelays.push(delay);
      return originalSetTimeout(fn, 1);
    }) as any;

    try {
      const app = new ConnectFourApp();
      const userWallet = '0x4444444444444444444444444444444444444444';
      const testGameId = 101n;

      app.walletAddress = userWallet;
      app.rankedGameId = testGameId;
      app.isRankedGame = true;
      app.gameMode = 'ranked';

      // Human played move in col 1 (0-indexed) at row 0 -> cell 1
      const humanCol = 1;
      const initialBoardA = 1n << BigInt(humanCol); // 2n
      const initialBoardB = 0n;
      app.boardA = initialBoardA;
      app.boardB = initialBoardB;
      app.turn = 1; // bot's turn
      app.isGameOver = false;
      app.moveCount = 1;
      app.statMovesCount.textContent = '1';
      app.updateVerificationCard(humanCol, 'You', 'on-chain');
      assert.strictEqual(app.verifyLastMove.textContent, 'Col 2 · You');

      // Lock pickers because it is bot's turn
      app.updatePickersAvailability();
      const colBtn = app.columnPickers.querySelector('[data-col="1"]');
      assert.strictEqual(colBtn?.disabled, true, 'Board must be locked while waiting for bot');

      // Bot will answer in col 3 (0-indexed) on poll 2
      const botCol = 3;
      const nextBoardB = 1n << BigInt(botCol); // 8n
      const packedBefore = initialBoardA;
      const packedAfter = (nextBoardB << 42n) | initialBoardA;

      const pHuman = userWallet.toLowerCase().replace('0x', '').padStart(64, '0');
      const pSession = '4444444444444444444444444444444444444444'.padStart(64, '0');
      const pTurnBefore = (1).toString(16).padStart(64, '0'); // bot's turn (1)
      const pTurnAfter = (0).toString(16).padStart(64, '0'); // turned back to human (0)
      const pStatus = (0).toString(16).padStart(64, '0'); // active
      const pLastMove = Math.floor(Date.now() / 1000).toString(16).padStart(64, '0');
      const pFee = (5000000000000000n).toString(16).padStart(64, '0');

      const mockHexPoll1 = '0x' + pHuman + pSession + packedBefore.toString(16).padStart(64, '0') + pTurnBefore + pStatus + pLastMove + pFee;
      const mockHexPoll2 = '0x' + pHuman + pSession + packedAfter.toString(16).padStart(64, '0') + pTurnAfter + pStatus + pLastMove + pFee;

      let pollCount = 0;
      (globalThis as any).fetch = async (url: string, opts: any) => {
        const body = JSON.parse(opts.body);
        if (body.method === 'eth_call') {
          pollCount++;
          if (pollCount === 1) {
            return { json: async () => ({ result: mockHexPoll1 }) };
          } else {
            return { json: async () => ({ result: mockHexPoll2 }) };
          }
        }
        return { json: async () => ({ result: '0x0' }) };
      };

      await app.watchForBotMove();

      // Assertions
      assert.strictEqual(pollCount, 2, 'Must have polled exactly twice before bot move resolved');
      assert.ok(recordedDelays.includes(3000), 'Must poll every 3 seconds (3000ms)');
      assert.strictEqual(app.boardB, nextBoardB, 'Board B state updated with bot disc');
      assert.strictEqual(app.moveCount, 2, 'Move count incremented to 2');
      assert.strictEqual(app.statMovesCount.textContent, '2', 'DOM move count updated to 2');
      assert.strictEqual(app.turn, 0, 'Turn indicator updated to human (0)');
      assert.ok(app.turnDot.className.includes('dot-a'), 'Turn dot updated for human');
      assert.strictEqual(app.rankedStatusMsg.textContent, 'Bot moved — your turn!', 'Status line updated');
      assert.strictEqual(app.verifyLastMove.textContent, 'Col 4 · Bot', 'Verification card Last Move shows Col 4 · Bot');
      assert.strictEqual(app.verifyVerdict.textContent, 'Valid Move', 'Verification card Verdict is Valid Move');
      assert.strictEqual(app.circuitVerdictBadge.textContent, 'Valid', 'Circuit badge is Valid');
      assert.strictEqual(app.verifySourceDisplay.textContent, 'On-chain (TapeOut circuit)', 'Verification source is on-chain');

      // Check board unlocked
      app.updatePickersAvailability();
      const colBtnAfter = app.columnPickers.querySelector('[data-col="1"]');
      assert.strictEqual(colBtnAfter?.disabled, false, 'Board pickers unlocked for human after bot moves');
      console.log('  PASS: Bot move detected after 2 polls; board, turn, status line, Verification card (Col 4 · Bot), and pickers updated without refresh.');
    } finally {
      globalThis.setTimeout = originalSetTimeout;
    }
  }

  // --------------------------------------------------------------------------
  // TEST 8: RPC Timeout in the Middle (Polling Continues) & 30s Visible Fallback
  // --------------------------------------------------------------------------
  console.log('Test 8: RPC timeout in the middle (polling continues) & 30s visible fallback');
  {
    const originalSetTimeout = globalThis.setTimeout;
    const recordedDelays: number[] = [];
    globalThis.setTimeout = ((fn: Function, delay: number) => {
      recordedDelays.push(delay);
      return originalSetTimeout(fn, 1);
    }) as any;

    try {
      const app = new ConnectFourApp();
      const userWallet = '0x5555555555555555555555555555555555555555';
      const testGameId = 102n;

      app.walletAddress = userWallet;
      app.rankedGameId = testGameId;
      app.isRankedGame = true;
      app.gameMode = 'ranked';
      app.turn = 1;
      app.boardA = 2n; // col 1
      app.boardB = 0n;
      app.isGameOver = false;

      const botCol = 2; // bot answers at col 2
      const nextBoardB = 1n << BigInt(botCol); // 4n
      const packedAfter = (nextBoardB << 42n) | 2n;

      const pHuman = userWallet.toLowerCase().replace('0x', '').padStart(64, '0');
      const pSession = '5555555555555555555555555555555555555555'.padStart(64, '0');
      const pTurnAfter = (0).toString(16).padStart(64, '0');
      const pStatus = (0).toString(16).padStart(64, '0');
      const pLastMove = Math.floor(Date.now() / 1000).toString(16).padStart(64, '0');
      const pFee = (5000000000000000n).toString(16).padStart(64, '0');
      const mockHexResolved = '0x' + pHuman + pSession + packedAfter.toString(16).padStart(64, '0') + pTurnAfter + pStatus + pLastMove + pFee;

      let rpcAttempt = 0;
      (globalThis as any).fetch = async (url: string, opts: any) => {
        const body = JSON.parse(opts.body);
        if (body.method === 'eth_call') {
          rpcAttempt++;
          if (rpcAttempt === 1) {
            // First attempt: simulate RPC network timeout error
            return { json: async () => ({ error: { message: 'Gateway timeout / network failure' } }) };
          } else {
            // Second attempt: succeeds with bot move
            return { json: async () => ({ result: mockHexResolved }) };
          }
        }
        return { json: async () => ({ result: '0x0' }) };
      };

      await app.watchForBotMove();

      assert.strictEqual(rpcAttempt, 2, 'Poller retried after timeout and completed on second call');
      assert.strictEqual(app.boardB, nextBoardB, 'Board B updated after retry');
      assert.strictEqual(app.verifyLastMove.textContent, 'Col 3 · Bot', 'Verification card shows Col 3 · Bot after retry');
      assert.strictEqual(app.turn, 0, 'Human turn restored');

      // Test visible fallback after 30s of failures:
      const app2 = new ConnectFourApp();
      app2.walletAddress = userWallet;
      app2.rankedGameId = 1022n;
      app2.isRankedGame = true;
      app2.gameMode = 'ranked';
      app2.turn = 1;

      let attempts = 0;
      const realDateNow = Date.now;
      let fakeTime = 1000000;
      Date.now = () => fakeTime;

      (globalThis as any).fetch = async (url: string, opts: any) => {
        const body = JSON.parse(opts.body);
        if (body.method === 'eth_call') {
          attempts++;
          if (attempts === 1) {
            fakeTime += 1000;
            return { json: async () => ({ error: { message: 'RPC error' } }) };
          } else if (attempts === 2) {
            fakeTime += 31000; // 31 seconds after first failure!
            return { json: async () => ({ error: { message: 'RPC error' } }) };
          } else {
            app2.exitRankedMode(); // exit
            return { json: async () => ({ error: { message: 'RPC down' } }) };
          }
        }
        return { json: async () => ({ result: '0x0' }) };
      };

      try {
        await app2.watchForBotMove();
      } finally {
        Date.now = realDateNow;
      }

      const refreshBtn = getOrCreateMockElement('btnRefreshGame');
      assert.strictEqual(refreshBtn.style.display, 'inline-block', 'Visible fallback Refresh game button displayed after 30s of failures');
      console.log('  PASS: RPC timeout handled with retry without silent stop; 30s failure fallback displayed Refresh game button.');
    } finally {
      globalThis.setTimeout = originalSetTimeout;
    }
  }

  // --------------------------------------------------------------------------
  // TEST 9: Tab-Visible Re-Check (visibilitychange triggers immediate poll)
  // --------------------------------------------------------------------------
  console.log('Test 9: Tab-visible re-check (visibilitychange triggers immediate poll)');
  {
    const originalSetTimeout = globalThis.setTimeout;
    let timerCallback: Function | null = null;
    let scheduledDelay = 0;

    globalThis.setTimeout = ((fn: Function, delay: number) => {
      timerCallback = fn;
      scheduledDelay = delay;
      // Do NOT auto-execute; wait for wake-up!
      return 12345;
    }) as any;

    try {
      const app = new ConnectFourApp();
      const userWallet = '0x7777777777777777777777777777777777777777';
      const testGameId = 103n;

      app.walletAddress = userWallet;
      app.rankedGameId = testGameId;
      app.isRankedGame = true;
      app.gameMode = 'ranked';
      app.turn = 1;
      app.boardA = 2n;
      app.boardB = 0n;
      app.isGameOver = false;

      const botCol = 4;
      const nextBoardB = 1n << BigInt(botCol); // 16n
      const packedAfter = (nextBoardB << 42n) | 2n;

      const pHuman = userWallet.toLowerCase().replace('0x', '').padStart(64, '0');
      const pSession = '7777777777777777777777777777777777777777'.padStart(64, '0');
      const pTurnAfter = (0).toString(16).padStart(64, '0');
      const pStatus = (0).toString(16).padStart(64, '0');
      const pLastMove = Math.floor(Date.now() / 1000).toString(16).padStart(64, '0');
      const pFee = (5000000000000000n).toString(16).padStart(64, '0');
      const mockHexResolved = '0x' + pHuman + pSession + packedAfter.toString(16).padStart(64, '0') + pTurnAfter + pStatus + pLastMove + pFee;

      let polled = false;
      (globalThis as any).fetch = async (url: string, opts: any) => {
        const body = JSON.parse(opts.body);
        if (body.method === 'eth_call') {
          polled = true;
          return { json: async () => ({ result: mockHexResolved }) };
        }
        return { json: async () => ({ result: '0x0' }) };
      };

      // Start watcher in background (it will enter the 3000ms setTimeout sleep)
      const watchPromise = app.watchForBotMove();

      assert.strictEqual(scheduledDelay, 3000, 'Scheduled 3s sleep');
      assert.strictEqual(polled, false, 'Has not polled yet while sleeping');

      // Dispatch visibilitychange (user returns to tab)
      (document as any).dispatchEvent({ type: 'visibilitychange' });

      // Await watcher completion (woken up immediately)
      await watchPromise;

      assert.strictEqual(polled, true, 'Visibility change woke poller and triggered immediate chain re-check');
      assert.strictEqual(app.boardB, nextBoardB, 'Board B updated on immediate wake-up');
      assert.strictEqual(app.verifyLastMove.textContent, 'Col 5 · Bot', 'Verification card shows Col 5 · Bot');
      console.log('  PASS: Tab-visible (visibilitychange) immediately woke poller and completed move without waiting for timer.');
    } finally {
      globalThis.setTimeout = originalSetTimeout;
    }
  }

  // --------------------------------------------------------------------------
  // TEST 10: Restored Game on Bot Turn
  // --------------------------------------------------------------------------
  console.log("Test 10: Restored game on bot's turn (resumes, polls, and unlocks)");
  {
    const originalSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = ((fn: Function, delay: number) => {
      return originalSetTimeout(fn, 1);
    }) as any;

    try {
      const app = new ConnectFourApp();
      const userWallet = '0x8888888888888888888888888888888888888888';
      const testGameId = 104n;

      // Active game restored: turn is 1 (bot's turn), human had played col 1 (0-indexed)
      const bA = 1n << 1n; // col 1, row 0
      const bB = 0n;
      const packedInitial = bA;

      const botCol = 3; // bot will move to col 3
      const nextBoardB = 1n << BigInt(botCol); // 8n
      const packedAfter = (nextBoardB << 42n) | bA;

      const pHuman = userWallet.toLowerCase().replace('0x', '').padStart(64, '0');
      const pSession = '8888888888888888888888888888888888888888'.padStart(64, '0');
      const pTurnInitial = (1).toString(16).padStart(64, '0'); // turn 1
      const pTurnAfter = (0).toString(16).padStart(64, '0'); // turn 0
      const pStatus = (0).toString(16).padStart(64, '0');
      const pLastMove = Math.floor(Date.now() / 1000).toString(16).padStart(64, '0');
      const pFee = (5000000000000000n).toString(16).padStart(64, '0');

      const hexInitial = '0x' + pHuman + pSession + packedInitial.toString(16).padStart(64, '0') + pTurnInitial + pStatus + pLastMove + pFee;
      const hexAfter = '0x' + pHuman + pSession + packedAfter.toString(16).padStart(64, '0') + pTurnAfter + pStatus + pLastMove + pFee;

      let rpcCount = 0;
      (globalThis as any).fetch = async (url: string, opts: any) => {
        const body = JSON.parse(opts.body);
        if (body.method === 'eth_getLogs') {
          // Log for the human move at col 1
          const colHex = (1).toString(16).padStart(64, '0');
          const turnHex = (0).toString(16).padStart(64, '0');
          return {
            json: async () => ({
              result: [{
                data: '0x' + colHex + turnHex + packedInitial.toString(16).padStart(64, '0'),
                topics: [
                  '0xef44c7767b01ae6d92db35c26252f9ad168ecaa898fd6093c36dbd54f98e0b64',
                  '0x' + (104n).toString(16).padStart(64, '0')
                ]
              }]
            })
          };
        }
        if (body.method === 'eth_call') {
          rpcCount++;
          const data = body.params[0]?.data || '';
          if (data.startsWith(SELECTORS.games)) {
            return { json: async () => ({ result: hexAfter }) };
          }
          return { json: async () => ({ result: '0x0' }) };
        }
        return { json: async () => ({ result: '0x0' }) };
      };

      app.walletAddress = userWallet;
      // resumeGame triggers deriveLastMoveOnResume and watchForBotMove
      await app.resumeGame(104n, hexInitial);

      // Wait for background poller to process the on-chain move
      for (let i = 0; i < 20; i++) {
        if (app.turn === 0 && app.boardB === nextBoardB) break;
        await new Promise(r => originalSetTimeout(r, 10));
      }

      // Verify restoration and bot move detection
      assert.strictEqual(app.turn, 0, 'Turn transitioned to human after bot move');
      assert.strictEqual(app.boardB, nextBoardB, 'Board B updated with bot disc');
      assert.strictEqual(app.verifyLastMove.textContent, 'Col 4 · Bot', 'Verification card displays Col 4 · Bot');
      console.log("  PASS: Restored game on bot turn resumed polling, caught bot move, and unlocked board.");
    } finally {
      globalThis.setTimeout = originalSetTimeout;
    }
  }

  // --------------------------------------------------------------------------
  // TEST 11: No Duplicate Pollers (Single Poller Guarantee)
  // --------------------------------------------------------------------------
  console.log('Test 11: No duplicate pollers (single poller guarantee across reconnects & events)');
  {
    const originalSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = ((fn: Function, delay: number) => {
      return originalSetTimeout(fn, 1);
    }) as any;

    try {
      const app = new ConnectFourApp();
      const userWallet = '0x9999999999999999999999999999999999999999';
      const testGameId = 105n;

      app.walletAddress = userWallet;
      app.rankedGameId = testGameId;
      app.isRankedGame = true;
      app.gameMode = 'ranked';
      app.turn = 1;
      app.boardA = 2n;
      app.boardB = 0n;

      let rpcCalls = 0;
      (globalThis as any).fetch = async (url: string, opts: any) => {
        const body = JSON.parse(opts.body);
        if (body.method === 'eth_call') {
          rpcCalls++;
          // Never resolve move yet; stay in turn 1
          const pHuman = userWallet.toLowerCase().replace('0x', '').padStart(64, '0');
          const pSession = '9999999999999999999999999999999999999999'.padStart(64, '0');
          const pTurn = (1).toString(16).padStart(64, '0');
          const pStatus = (0).toString(16).padStart(64, '0');
          const pLastMove = Math.floor(Date.now() / 1000).toString(16).padStart(64, '0');
          const pFee = (5000000000000000n).toString(16).padStart(64, '0');
          return { json: async () => ({ result: '0x' + pHuman + pSession + (2n).toString(16).padStart(64, '0') + pTurn + pStatus + pLastMove + pFee }) };
        }
        return { json: async () => ({ result: '0x0' }) };
      };

      // Start initial poller in background
      app.watchForBotMove();
      assert.strictEqual(app.isPollingBotMove, true, 'Poller active');
      const token1 = app.botPollerToken;

      // Trigger watchForBotMove multiple times while active (e.g. visibilitychange, online, reconnect)
      app.watchForBotMove();
      app.watchForBotMove();
      app.handleVisibilityChange();
      app.handleNetworkOnline();

      // Ensure botPollerToken was not needlessly incremented / no new loop spawned
      assert.strictEqual(app.botPollerToken, token1, 'Poller token unchanged; duplicate pollers prevented');

      // Stop poller cleanly
      app.exitRankedMode();
      assert.strictEqual(app.isPollingBotMove, false, 'Poller stopped on exitRankedMode');
      console.log('  PASS: Single poller guaranteed; repeated events woke existing poller without spawning duplicates.');
    } finally {
      globalThis.setTimeout = originalSetTimeout;
    }
  }

  // --------------------------------------------------------------------------
  // TEST 12: Verification Card "Last Move" Derivation & Restoration from Chain
  // --------------------------------------------------------------------------
  console.log('Test 12: Verification Card Last Move (Col & Player) & Chain Restoration');
  {
    const app = new ConnectFourApp();
    const userWallet = '0x6666666666666666666666666666666666666666';

    app.walletAddress = userWallet;
    app.rankedGameId = 103n;
    app.isRankedGame = true;
    app.gameMode = 'ranked';

    // 1. Direct move execution (Human move at col 1 -> 0-indexed)
    app.updateVerificationCard(1, 'You', 'on-chain');
    assert.strictEqual(app.verifyLastMove.textContent, 'Col 2 · You', 'Human move at col 1 formats as Col 2 · You');

    // 2. Direct move execution (Bot move at col 3 -> 0-indexed)
    app.updateVerificationCard(3, 'Bot', 'on-chain');
    assert.strictEqual(app.verifyLastMove.textContent, 'Col 4 · Bot', 'Bot move at col 3 formats as Col 4 · Bot');

    // 3. Restore game from chain: Game where last move was made by bot (turn = 0)
    // Board has human at col 1, bot at col 3
    const bA = 1n << 1n; // col 1, row 0
    const bB = 1n << 3n; // col 3, row 0
    const packed = (bB << 42n) | bA;

    const pHuman = userWallet.toLowerCase().replace('0x', '').padStart(64, '0');
    const pSession = '6666666666666666666666666666666666666666'.padStart(64, '0');
    const pBoard = packed.toString(16).padStart(64, '0');
    const pTurn = (0).toString(16).padStart(64, '0'); // turn 0 (human), so last move was Bot
    const pStatus = (0).toString(16).padStart(64, '0');
    const pLastMove = Math.floor(Date.now() / 1000).toString(16).padStart(64, '0');
    const pFee = (5000000000000000n).toString(16).padStart(64, '0');
    const hex = '0x' + pHuman + pSession + pBoard + pTurn + pStatus + pLastMove + pFee;

    (globalThis as any).fetch = async (url: string, opts: any) => {
      const body = JSON.parse(opts.body);
      if (body.method === 'eth_getLogs') {
        // Return MovePlayed log for bot's move at col 3
        const colHex = (3).toString(16).padStart(64, '0');
        const turnHex = (1).toString(16).padStart(64, '0'); // bot's turn was 1
        const boardHex = packed.toString(16).padStart(64, '0');
        return {
          json: async () => ({
            result: [{
              data: '0x' + colHex + turnHex + boardHex,
              topics: [
                '0xef44c7767b01ae6d92db35c26252f9ad168ecaa898fd6093c36dbd54f98e0b64',
                '0x' + (103n).toString(16).padStart(64, '0')
              ]
            }]
          })
        };
      }
      return { json: async () => ({ result: '0x0' }) };
    };

    await app.resumeGame(103n, hex);
    assert.strictEqual(app.verifyLastMove.textContent, 'Col 4 · Bot', 'Resumed game correctly derives Col 4 · Bot');

    // 4. Clean/empty game restored (0 moves)
    const emptyBoard = 0n;
    const pEmptyBoard = emptyBoard.toString(16).padStart(64, '0');
    const emptyHex = '0x' + pHuman + pSession + pEmptyBoard + pTurn + pStatus + pLastMove + pFee;
    await app.resumeGame(104n, emptyHex);
    assert.strictEqual(app.verifyLastMove.textContent, '—', 'Empty restored game shows — for Last Move');
    console.log('  PASS: Verification card derived and displayed correct Col and Player for human moves, bot moves, and chain restorations.');
  }

  // --------------------------------------------------------------------------
  // TEST 13: Game-over Summary (Win, Loss, Draw, Refund) & Clearing Old Errors
  // --------------------------------------------------------------------------
  console.log('Test 13: Game-over clears old error/tx messages & shows accurate fee settlement summary');
  {
    const originalSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = ((fn: Function, delay: number) => originalSetTimeout(fn, 1)) as any;

    try {
      const app = new ConnectFourApp();
      const userWallet = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
      const privKey = generatePrivateKey();
      const sessionAccount = privateKeyToAccount(privKey);
      const expectedWeek = app.getWeekNumber();

      // 13a. Win scenario with leftover failed simulation/tx messages in UI
      app.walletAddress = userWallet;
      app.rankedGameId = 201n;
      app.isRankedGame = true;
      app.gameMode = 'ranked';
      app.turn = 1;
      app.boardA = 0b1111n; // 4 in a row bottom
      app.boardB = 0n;
      app.isGameOver = false;
      app.sessionPrivateKey = privKey;
      app.sessionAccount = sessionAccount;
      app.sessionKeyAddr = sessionAccount.address;

      // Inject old error/tx/timeout state from earlier failed action
      app.rankedStatusMsg.textContent = 'Move error: RPC eth_call: some earlier simulation error';
      app.rankedTxPanel.style.display = 'flex';
      app.rankedTxStatus.textContent = 'simulation error';
      app.rankedTxLink.textContent = '0xdeadbeef...';
      app.botTimeoutBar.style.display = 'flex';
      app.botTimeoutMsg.textContent = 'Earlier timeout warning';
      app.btnClaimBotRefund.style.display = 'inline-block';
      app.btnRefreshGame.style.display = 'inline-block';

      const pHuman = userWallet.toLowerCase().replace('0x', '').padStart(64, '0');
      const pSession = sessionAccount.address.toLowerCase().replace('0x', '').padStart(64, '0');
      const pBoard = (0b1111n).toString(16).padStart(64, '0');
      const pTurn = (0).toString(16).padStart(64, '0');
      const pStatusWin = (1).toString(16).padStart(64, '0'); // HumanWon = 1
      const pStatusLoss = (2).toString(16).padStart(64, '0'); // BotWon = 2
      const pStatusDraw = (3).toString(16).padStart(64, '0'); // Draw = 3
      const pLastMove = Math.floor(Date.now() / 1000).toString(16).padStart(64, '0');
      const pFee = (5000000000000000n).toString(16).padStart(64, '0'); // 0.005 OKB

      const winHex = '0x' + pHuman + pSession + pBoard + pTurn + pStatusWin + pLastMove + pFee;

      (globalThis as any).fetch = async (url: string, opts: any) => {
        const body = JSON.parse(opts.body);
        if (body.method === 'eth_call') return { json: async () => ({ result: winHex }) };
        if (body.method === 'eth_getBalance') return { json: async () => ({ result: '0x11c37937e08000' }) };
        return { json: async () => ({ result: '0x0' }) };
      };

      await app.watchForBotMove();

      // Verify old messages are gone
      assert.strictEqual(app.rankedTxPanel.style.display, 'none', 'Old tx panel must be hidden after game over');
      assert.strictEqual(app.rankedTxStatus.textContent, '', 'Old tx status must be cleared');
      assert.strictEqual(app.botTimeoutBar.style.display, 'none', 'Timeout bar must be hidden');
      assert.strictEqual(app.btnClaimBotRefund.style.display, 'none', 'Refund button must be hidden');
      assert.strictEqual(app.btnRefreshGame.style.display, 'none', 'Refresh button must be hidden');

      // Verify exact settlement numbers for default 0.005 OKB (40% treasury, 60% pool)
      const expectedWinSummary = `You won. Entry fee settled: 0.002 OKB to the treasury, 0.003 OKB to the Week ${expectedWeek} prize pool.`;
      assert.strictEqual(app.rankedStatusMsg.textContent, expectedWinSummary, 'Win summary must match exact settlement numbers');

      // 13b. Loss scenario with custom fee (0.01 OKB) & split (70% pool / 30% treasury) from config/game
      const appLoss = new ConnectFourApp();
      appLoss.walletAddress = userWallet;
      appLoss.rankedGameId = 202n;
      appLoss.isRankedGame = true;
      appLoss.gameMode = 'ranked';
      appLoss.turn = 1;
      appLoss.isGameOver = false;
      appLoss.sessionPrivateKey = privKey;
      appLoss.sessionAccount = sessionAccount;
      appLoss.sessionKeyAddr = sessionAccount.address;

      appLoss.rankedStatusMsg.textContent = 'Earlier simulated failure';
      appLoss.rankedTxPanel.style.display = 'flex';
      appLoss.rankedTxStatus.textContent = 'failed';

      const prevPoolPct = (window as any).TAPEFOUR_CONFIG.poolSharePct;
      const prevTreasuryPct = (window as any).TAPEFOUR_CONFIG.treasurySharePct;
      (window as any).TAPEFOUR_CONFIG.poolSharePct = 70;
      (window as any).TAPEFOUR_CONFIG.treasurySharePct = 30;
      const customFeeWei = 10_000_000_000_000_000n; // 0.01 OKB
      const pCustomFee = customFeeWei.toString(16).padStart(64, '0');
      const lossHex = '0x' + pHuman + pSession + pBoard + pTurn + pStatusLoss + pLastMove + pCustomFee;

      try {
        (globalThis as any).fetch = async (url: string, opts: any) => {
          const body = JSON.parse(opts.body);
          if (body.method === 'eth_call') return { json: async () => ({ result: lossHex }) };
          if (body.method === 'eth_getBalance') return { json: async () => ({ result: '0x11c37937e08000' }) };
          return { json: async () => ({ result: '0x0' }) };
        };

        await appLoss.watchForBotMove();

        assert.strictEqual(appLoss.rankedTxPanel.style.display, 'none', 'Old tx panel cleared after loss');
        assert.strictEqual(appLoss.rankedTxStatus.textContent, '', 'Old tx status cleared after loss');
        const expectedLossSummary = `Bot won. Entry fee settled: 0.003 OKB to the treasury, 0.007 OKB to the Week ${expectedWeek} prize pool.`;
        assert.strictEqual(appLoss.rankedStatusMsg.textContent, expectedLossSummary, 'Loss summary must dynamically compute fee split from config and game');
      } finally {
        (window as any).TAPEFOUR_CONFIG.poolSharePct = prevPoolPct;
        (window as any).TAPEFOUR_CONFIG.treasurySharePct = prevTreasuryPct;
      }

      // 13c. Draw scenario -> "Entry fee refunded"
      const appDraw = new ConnectFourApp();
      appDraw.walletAddress = userWallet;
      appDraw.rankedGameId = 203n;
      appDraw.isRankedGame = true;
      appDraw.gameMode = 'ranked';
      appDraw.turn = 1;
      appDraw.isGameOver = false;
      const drawHex = '0x' + pHuman + pSession + pBoard + pTurn + pStatusDraw + pLastMove + pFee;
      (globalThis as any).fetch = async (url: string, opts: any) => {
        const body = JSON.parse(opts.body);
        if (body.method === 'eth_call') return { json: async () => ({ result: drawHex }) };
        return { json: async () => ({ result: '0x0' }) };
      };
      await appDraw.watchForBotMove();
      assert.ok(appDraw.rankedStatusMsg.textContent.includes('Entry fee refunded'), 'Draw must report Entry fee refunded');

      console.log('  PASS: Win, loss, and draw cleared old errors/tx status and showed accurate dynamic summaries.');
    } finally {
      globalThis.setTimeout = originalSetTimeout;
    }
  }

  // --------------------------------------------------------------------------
  // TEST 14: No RPC / Wallet Calls Happen After Game Ends & Board Stays Locked
  // --------------------------------------------------------------------------
  console.log('Test 14: Zero preflight simulations or sends happen after game ends');
  {
    const app = new ConnectFourApp();
    const userWallet = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    const privKey = generatePrivateKey();
    const sessionAccount = privateKeyToAccount(privKey);

    app.walletAddress = userWallet;
    app.rankedGameId = 301n;
    app.isRankedGame = true;
    app.gameMode = 'ranked';
    app.sessionPrivateKey = privKey;
    app.sessionAccount = sessionAccount;
    app.sessionKeyAddr = sessionAccount.address;

    let walletSendCalled = false;
    app.wallet.sendTransaction = async () => {
      walletSendCalled = true;
      return '0xunexpected';
    };

    const callsAfterGameEnd: string[] = [];
    (globalThis as any).fetch = async (url: string, opts: any) => {
      const body = JSON.parse(opts.body);
      callsAfterGameEnd.push(body.method);
      return { json: async () => ({ result: '0x0' }) };
    };

    // Let initial constructor background checks settle before tracking post-game-end calls
    await app.checkOperatorHealth();

    // Finalize game as ended (Bot won)
    await app.finalizeRankedGameOver(2, { fromChain: true, skipBalanceCheck: true });
    callsAfterGameEnd.length = 0; // reset counter right after game-end transition

    // Verify all 7 column pickers are disabled (board locked)
    for (let c = 0; c < 7; c++) {
      const btn = app.columnPickers.querySelector(`[data-col="${c}"]`);
      assert.strictEqual(btn?.disabled, true, `Column picker ${c} must remain disabled after game end`);
    }

    // Attempt every post-game-end action that must NOT trigger calls for the finished game
    app.handleColumnClick(2);
    await app.executeMove(2);
    const submitOk = await app.submitRankedMove(2);
    app.pendingMoveCol = 2;
    await app.handleAddGasToKey();
    app.pendingMoveCol = 2;
    await app.handleSignMoveWithWallet();
    await app.handleClaimBotRefund();
    await app.watchForBotMove();
    app.handleVisibilityChange();
    app.handleNetworkOnline();
    await app.handleManualRefresh();

    assert.strictEqual(submitOk, false, 'submitRankedMove must return false after game end');
    assert.strictEqual(walletSendCalled, false, 'Wallet sendTransaction must never be called after game end');
    assert.strictEqual(callsAfterGameEnd.length, 0, `Expected 0 RPC calls after game end, got: ${callsAfterGameEnd.join(', ')}`);
    console.log('  PASS: Board stayed locked and 0 RPC/wallet calls ran after game end.');
  }

  // --------------------------------------------------------------------------
  // TEST 15: OutOfFunds Raw Error Is Translated Into Plain Message
  // --------------------------------------------------------------------------
  console.log('Test 15: Raw RPC OutOfFunds error is translated into plain user message');
  {
    const originalConsoleError = console.error;
    const loggedConsoleErrors: any[] = [];
    console.error = (...args: any[]) => { loggedConsoleErrors.push(args); };

    try {
      const app = new ConnectFourApp();
      const userWallet = '0xcccccccccccccccccccccccccccccccccccccccc';
      const privKey = generatePrivateKey();
      const sessionAccount = privateKeyToAccount(privKey);

      app.walletAddress = userWallet;
      app.rankedGameId = 401n;
      app.isRankedGame = true;
      app.gameMode = 'ranked';
      app.turn = 0;
      app.isGameOver = false;
      app.sessionPrivateKey = privKey;
      app.sessionAccount = sessionAccount;
      app.sessionKeyAddr = sessionAccount.address;

      (globalThis as any).fetch = async (url: string, opts: any) => {
        const body = JSON.parse(opts.body);
        if (body.method === 'eth_gasPrice') return { json: async () => ({ result: '0x3b9aca00' }) };
        // Return large enough balance check so eth_call gets exercised and fails with raw OutOfFunds
        if (body.method === 'eth_getBalance') return { json: async () => ({ result: '0x11c37937e08000' }) };
        if (body.method === 'eth_call') {
          return {
            json: async () => ({
              jsonrpc: '2.0',
              id: 1,
              error: { message: 'EVM error: OutOfFunds' },
            }),
          };
        }
        return { json: async () => ({ result: '0x0' }) };
      };

      const ok = await app.submitRankedMove(3);
      assert.strictEqual(ok, false, 'Move must fail cleanly on OutOfFunds');
      assert.strictEqual(
        app.rankedStatusMsg.textContent,
        'Your game key has no gas. Add gas, or sign this move with your wallet.',
        'Must show exact plain-English game key gas prompt'
      );
      assert.ok(
        !app.rankedStatusMsg.textContent.includes('RPC eth_call') &&
        !app.rankedStatusMsg.textContent.includes('OutOfFunds'),
        'Must never leak raw RPC/EVM error string to UI'
      );
      assert.ok(loggedConsoleErrors.length > 0, 'Raw error must still be logged to console');
      console.log('  PASS: Raw "RPC eth_call: EVM error: OutOfFunds" translated cleanly in UI and logged to console.');
    } finally {
      console.error = originalConsoleError;
    }
  }

  // --------------------------------------------------------------------------
  // TEST 16: Sweep Remaining Gas Button Hidden During Active Game, Shown After End
  // --------------------------------------------------------------------------
  console.log('Test 16: Sweep Remaining Gas button hidden while game is active and shown after game ends');
  {
    const originalSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = ((fn: Function, delay: number) => originalSetTimeout(fn, 1)) as any;

    try {
      const app = new ConnectFourApp();
      const userWallet = '0xdddddddddddddddddddddddddddddddddddddddd';
      const privKey = generatePrivateKey();
      const sessionAccount = privateKeyToAccount(privKey);
      const sweepBtn = getOrCreateMockElement('btnSweepGas');

      // Suppose sweepBtn was left visible from an earlier game
      sweepBtn.style.display = 'block';

      app.walletAddress = userWallet;
      app.rankedGameId = 501n;
      app.isRankedGame = true;
      app.gameMode = 'ranked';
      app.isGameOver = false;
      app.sessionPrivateKey = privKey;
      app.sessionAccount = sessionAccount;
      app.sessionKeyAddr = sessionAccount.address;

      (globalThis as any).fetch = async (url: string, opts: any) => {
        const body = JSON.parse(opts.body);
        if (body.method === 'eth_getBalance') return { json: async () => ({ result: '0x11c37937e08000' }) }; // 0.005 OKB
        return { json: async () => ({ result: '0x0' }) };
      };

      // During active game, updating balance MUST keep Sweep button hidden
      await app.updateSessionKeyBalance();
      assert.strictEqual(sweepBtn.style.display, 'none', 'Sweep button MUST be hidden while game is active');

      // Also hidden on startNewGame(true)
      sweepBtn.style.display = 'block';
      app.startNewGame(true);
      assert.strictEqual(sweepBtn.style.display, 'none', 'Sweep button MUST be hidden on new game start');

      // Now simulate game ending on-chain (HumanWon = 1)
      const pHuman = userWallet.toLowerCase().replace('0x', '').padStart(64, '0');
      const pSession = sessionAccount.address.toLowerCase().replace('0x', '').padStart(64, '0');
      const pBoard = (0b1111n).toString(16).padStart(64, '0');
      const pTurn = (0).toString(16).padStart(64, '0');
      const pStatusWin = (1).toString(16).padStart(64, '0');
      const pLastMove = Math.floor(Date.now() / 1000).toString(16).padStart(64, '0');
      const pFee = (5000000000000000n).toString(16).padStart(64, '0');
      const winHex = '0x' + pHuman + pSession + pBoard + pTurn + pStatusWin + pLastMove + pFee;

      (globalThis as any).fetch = async (url: string, opts: any) => {
        const body = JSON.parse(opts.body);
        if (body.method === 'eth_call') return { json: async () => ({ result: winHex }) };
        if (body.method === 'eth_getBalance') return { json: async () => ({ result: '0x11c37937e08000' }) };
        return { json: async () => ({ result: '0x0' }) };
      };

      await app.watchForBotMove();
      assert.strictEqual(sweepBtn.style.display, 'block', 'Sweep button MUST be shown after game ends with balance');
      console.log('  PASS: Sweep button stayed hidden while active and appeared once game ended.');
    } finally {
      globalThis.setTimeout = originalSetTimeout;
    }
  }

  console.log('='.repeat(70));
  console.log('ALL RANKED SESSION KEY AND PERSISTENCE TESTS PASSED.');
  console.log('='.repeat(70));
}

runRankedSessionTests().catch(err => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
