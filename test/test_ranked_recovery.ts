import assert from 'node:assert/strict';
import {
  saveLastWalletAddress,
  saveLastWalletChoice,
  saveSessionKey,
  loadRememberedActiveGame,
} from '../web/ranked_utils.js';
import { SELECTORS } from '../web/abi.js';

// ---------------- Minimal DOM + EIP-6963 Environment Mock ----------------

class MockClassList {
  private set = new Set<string>();
  constructor(initial: string[] = []) {
    for (const c of initial) this.set.add(c);
  }
  add(...tokens: string[]) {
    for (const t of tokens) this.set.add(t);
  }
  remove(...tokens: string[]) {
    for (const t of tokens) this.set.delete(t);
  }
  contains(token: string) {
    return this.set.has(token);
  }
  toggle(token: string, force?: boolean) {
    if (force === true) {
      this.set.add(token);
      return true;
    }
    if (force === false) {
      this.set.delete(token);
      return false;
    }
    if (this.set.has(token)) {
      this.set.delete(token);
      return false;
    }
    this.set.add(token);
    return true;
  }
  toArray() {
    return Array.from(this.set);
  }
}

class MockElement {
  id = '';
  tagName = 'DIV';
  textContent = '';
  _innerHTML = '';
  value = '';
  href = '';
  type = '';
  disabled = false;
  style: any = {
    setProperty(k: string, v: string) {
      this[k] = v;
    },
    removeProperty(k: string) {
      delete this[k];
    },
  };
  dataset: Record<string, string> = {};
  classList = new MockClassList();
  children: MockElement[] = [];
  listeners = new Map<string, Array<(e: any) => any>>();

  constructor(tag = 'div') {
    this.tagName = tag.toUpperCase();
  }

  get className() {
    return this.classList.toArray().join(' ');
  }

  set className(val: string) {
    this.classList = new MockClassList(val ? val.split(/\s+/).filter(Boolean) : []);
  }

  get innerHTML() {
    return this._innerHTML;
  }

  set innerHTML(val: string) {
    this._innerHTML = val;
    if (val === '') {
      this.children = [];
    }
  }

  appendChild(child: MockElement) {
    this.children.push(child);
    return child;
  }

  addEventListener(type: string, fn: (e: any) => any) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type)!.push(fn);
  }

  removeEventListener(type: string, fn: (e: any) => any) {
    const arr = this.listeners.get(type);
    if (!arr) return;
    const idx = arr.indexOf(fn);
    if (idx !== -1) arr.splice(idx, 1);
  }

  async click() {
    const arr = this.listeners.get('click') || [];
    for (const fn of arr) {
      await fn({ target: this, currentTarget: this, preventDefault() {} });
    }
  }

  querySelectorAll(selector: string): MockElement[] {
    const results: MockElement[] = [];
    const visit = (node: MockElement) => {
      for (const ch of node.children) {
        if (matchesSelector(ch, selector)) results.push(ch);
        visit(ch);
      }
    };
    visit(this);
    return results;
  }

  querySelector(selector: string): MockElement | null {
    return this.querySelectorAll(selector)[0] || null;
  }
}

function matchesSelector(el: MockElement, selector: string): boolean {
  if (selector.startsWith('.')) {
    return el.classList.contains(selector.slice(1));
  }
  const colMatch = selector.match(/^\[data-col="(\d+)"\]$/);
  if (colMatch) {
    return el.dataset.col === colMatch[1];
  }
  if (selector.startsWith('#')) {
    return el.id === selector.slice(1);
  }
  return el.tagName.toLowerCase() === selector.toLowerCase();
}

class MockStorage {
  private map = new Map<string, string>();
  getItem(k: string) {
    return this.map.has(k) ? this.map.get(k)! : null;
  }
  setItem(k: string, v: string) {
    this.map.set(k, String(v));
  }
  removeItem(k: string) {
    this.map.delete(k);
  }
  clear() {
    this.map.clear();
  }
}

class MockEventTarget {
  private listeners = new Map<string, Array<(e: any) => any>>();
  addEventListener(type: string, fn: (e: any) => any) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type)!.push(fn);
  }
  removeEventListener(type: string, fn: (e: any) => any) {
    const arr = this.listeners.get(type);
    if (!arr) return;
    const idx = arr.indexOf(fn);
    if (idx !== -1) arr.splice(idx, 1);
  }
  dispatchEvent(ev: any) {
    const arr = this.listeners.get(ev.type) || [];
    for (const fn of arr) fn(ev);
    return true;
  }
}

function encodeGameTuple({
  human,
  sessionKey = '0x0000000000000000000000000000000000000000',
  boardA = 0n,
  boardB = 0n,
  turn = 0,
  status = 0,
  lastMoveAt = 0n,
  escrowedFee = 5000000000000000n,
}: {
  human: string;
  sessionKey?: string;
  boardA?: bigint;
  boardB?: bigint;
  turn?: number;
  status?: number;
  lastMoveAt?: bigint;
  escrowedFee?: bigint;
}): string {
  const padAddr = (a: string) => a.toLowerCase().replace(/^0x/, '').padStart(64, '0');
  const padU256 = (v: bigint | number) => BigInt(v).toString(16).padStart(64, '0');
  const packedBoard = (boardA & ((1n << 42n) - 1n)) | ((boardB & ((1n << 42n) - 1n)) << 42n);
  return (
    '0x' +
    padAddr(human) +
    padAddr(sessionKey) +
    padU256(packedBoard) +
    padU256(turn) +
    padU256(status) +
    padU256(lastMoveAt) +
    padU256(escrowedFee)
  );
}

const CONTRACT_ADDR = '0x1c319c3bcb9ed1c35507f029c8e7152ab0590c04';
const OWNER_ADDR = '0x1111111111111111111111111111111111111111';
const OTHER_ADDR = '0x2222222222222222222222222222222222222222';
const SESSION_KEY_PRIV = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';

function setupEnv({ search = '', hash = '#ranked', pathname = '/game' }: { search?: string; hash?: string; pathname?: string } = {}) {
  const elements = new Map<string, MockElement>();
  const getEl = (id: string) => {
    if (!elements.has(id)) {
      const el = new MockElement('div');
      el.id = id;
      elements.set(id, el);
    }
    return elements.get(id)!;
  };

  // Pre-seed columnPickers with 7 .col-picker buttons and boardFrame with 42 cells
  const pickersEl = getEl('columnPickers');
  for (let c = 0; c < 7; c++) {
    const btn = new MockElement('button');
    btn.className = 'col-picker';
    btn.dataset.col = String(c);
    pickersEl.appendChild(btn);
  }
  const boardEl = getEl('boardFrame');
  for (let i = 0; i < 42; i++) {
    const cell = new MockElement('div');
    cell.className = 'cell';
    boardEl.appendChild(cell);
  }
  getEl('selectMode').value = 'ranked';
  getEl('selectEngine').value = 'zk';
  getEl('selectDifficulty').value = 'normal';

  const walletContainer = new MockElement('div');
  walletContainer.className = 'wallet-control-container';

  const docTarget = new MockEventTarget();
  const winTarget = new MockEventTarget();
  const storage = new MockStorage();

  const documentMock: any = {
    visibilityState: 'visible',
    addEventListener: docTarget.addEventListener.bind(docTarget),
    removeEventListener: docTarget.removeEventListener.bind(docTarget),
    getElementById: (id: string) => getEl(id),
    createElement: (tag: string) => new MockElement(tag),
    querySelector: (sel: string) => (sel === '.wallet-control-container' ? walletContainer : null),
    querySelectorAll: () => [],
  };

  const replaceStateCalls: Array<{ url: string }> = [];
  const locationObj: any = {
    search,
    hash,
    pathname,
  };
  const historyMock: any = {
    replaceState(_state: any, _title: string, url: string) {
      replaceStateCalls.push({ url });
      const [pathAndSearch, nextHash] = String(url).split('#');
      const [nextPath, nextSearch] = pathAndSearch.split('?');
      if (nextPath !== undefined) locationObj.pathname = nextPath;
      locationObj.search = nextSearch ? `?${nextSearch}` : '';
      locationObj.hash = nextHash ? `#${nextHash}` : '';
    },
  };

  const windowMock: any = {
    location: locationObj,
    history: historyMock,
    addEventListener: winTarget.addEventListener.bind(winTarget),
    removeEventListener: winTarget.removeEventListener.bind(winTarget),
    dispatchEvent: winTarget.dispatchEvent.bind(winTarget),
    localStorage: storage,
    navigator: { clipboard: { writeText: async () => {} } },
    TAPEFOUR_CONFIG: {
      chainId: 196,
      chainName: 'X Layer Mainnet',
      rpcUrl: 'https://rpc.mock.xlayer',
      contractAddress: CONTRACT_ADDR,
      explorerBase: 'https://www.oklink.com/xlayer/tx/',
      rankedFeeOkb: '0.005',
      treasuryFeeOkb: '0.002',
      prizePoolFeeOkb: '0.003',
      botTimeoutSec: 600,
      moveTimeoutSec: 86400,
      currentWeek: 1,
    },
  };

  class MockCustomEvent {
    type: string;
    detail: any;
    constructor(type: string, init: any = {}) {
      this.type = type;
      this.detail = init.detail;
    }
  }

  (globalThis as any).window = windowMock;
  (globalThis as any).history = historyMock;
  (globalThis as any).document = documentMock;
  (globalThis as any).localStorage = storage;
  (globalThis as any).CustomEvent = MockCustomEvent;
  (globalThis as any).Event = class {
    type: string;
    constructor(type: string) {
      this.type = type;
    }
  };
  Object.defineProperty(globalThis, 'navigator', {
    value: { onLine: true, clipboard: { writeText: async () => {} } },
    configurable: true,
    writable: true,
  });

  return { elements, getEl, storage, windowMock, documentMock, replaceStateCalls };
}

function makeRpcHandler(gamesMap: Map<bigint, any>, totalGames: bigint) {
  const rpcCalls: Array<{ method: string; params: any[] }> = [];
  const receipts = new Map<string, any>();

  const decodeGameIdFromCalldata = (data: string) => BigInt('0x' + data.slice(10, 74));

  (globalThis as any).fetch = async (_url: string, init: any) => {
    const body = JSON.parse(init.body);
    rpcCalls.push({ method: body.method, params: body.params || [] });

    const respond = (result: any) => ({
      ok: true,
      async json() {
        return { jsonrpc: '2.0', id: body.id, result };
      },
    });

    if (body.method === 'eth_call') {
      const data: string = body.params[0].data || '';
      if (data.startsWith(SELECTORS.gameCount)) {
        return respond('0x' + totalGames.toString(16).padStart(64, '0'));
      }
      if (data.startsWith(SELECTORS.games)) {
        const gid = decodeGameIdFromCalldata(data);
        const game = gamesMap.get(gid);
        if (!game) {
          return respond(encodeGameTuple({ human: '0x0000000000000000000000000000000000000000' }));
        }
        return respond(encodeGameTuple(game));
      }
      if (data.startsWith(SELECTORS.currentWeek)) {
        return respond('0x' + (1n).toString(16).padStart(64, '0'));
      }
      if (data.startsWith(SELECTORS.botOperator)) {
        return respond('0x0000000000000000000000003333333333333333333333333333333333333333');
      }
      if (data.startsWith(SELECTORS.rankedFee)) {
        return respond('0x' + (5000000000000000n).toString(16).padStart(64, '0'));
      }
      if (data.startsWith(SELECTORS.claimBotTimeout) || data.startsWith(SELECTORS.claimForfeit)) {
        return respond('0x');
      }
      return respond('0x');
    }

    if (body.method === 'eth_estimateGas') {
      return respond('0x186a0'); // 100,000
    }

    if (body.method === 'eth_getBalance') {
      return respond('0x' + (5000000000000000n).toString(16));
    }

    if (body.method === 'eth_getLogs') {
      return respond([]);
    }

    if (body.method === 'eth_getTransactionReceipt') {
      const hash = body.params[0];
      return respond(
        receipts.get(hash) || {
          transactionHash: hash,
          status: '0x1',
          logs: [],
        },
      );
    }

    return respond('0x');
  };

  return { rpcCalls, receipts };
}

function makeMockProvider(accounts: string[]) {
  const calls: Array<{ method: string; params: any }> = [];
  const sentTxs: any[] = [];
  return {
    calls,
    sentTxs,
    on() {},
    removeListener() {},
    async request({ method, params }: { method: string; params?: any }) {
      calls.push({ method, params });
      if (method === 'eth_requestAccounts' || method === 'eth_accounts') {
        return accounts;
      }
      if (method === 'eth_chainId') {
        return '0xc4'; // 196
      }
      if (method === 'eth_sendTransaction') {
        sentTxs.push(params?.[0]);
        return '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
      }
      return null;
    },
  };
}

// Import classes AFTER setupEnv? app.js only runs `new ConnectFourApp()` at bottom if `document.getElementById('boardFrame')` exists AND check side-effects,
// Wait: static imports evaluate top-level once. Keep modules imported dynamically inside tests or ensure setupEnv runs before first import!
const { ConnectFourApp } = await (async () => {
  setupEnv({ hash: '#casual' });
  return await import('../web/app.js');
})();
const { RecoverController } = await import('../web/recover.js');

// =========================================================================
// TEST 1: Reload with remembered active game and no wallet connected
// =========================================================================
{
  const env = setupEnv({ hash: '#ranked' });
  saveLastWalletAddress(196, CONTRACT_ADDR, OWNER_ADDR);
  saveLastWalletChoice(196, CONTRACT_ADDR, 'com.okex.wallet', 'OKX Wallet');
  saveSessionKey(196, CONTRACT_ADDR, OWNER_ADDR, 42n, SESSION_KEY_PRIV);

  const games = new Map<bigint, any>([
    [42n, { human: OWNER_ADDR, boardA: 1n << 35n, boardB: 1n << 36n, turn: 0, status: 0, lastMoveAt: 1700000000n }],
  ]);
  makeRpcHandler(games, 43n);

  const okxProvider = makeMockProvider([OWNER_ADDR]);
  const mmProvider = makeMockProvider([OTHER_ADDR]);

  const app = new ConnectFourApp();
  // Announce both wallets after app constructed
  env.windowMock.dispatchEvent(
    new (globalThis as any).CustomEvent('eip6963:announceProvider', {
      detail: { info: { rdns: 'io.metamask', name: 'MetaMask', icon: '', uuid: '1' }, provider: mmProvider },
    }),
  );
  env.windowMock.dispatchEvent(
    new (globalThis as any).CustomEvent('eip6963:announceProvider', {
      detail: { info: { rdns: 'com.okex.wallet', name: 'OKX Wallet', icon: '', uuid: '2' }, provider: okxProvider },
    }),
  );

  // Never auto-connects
  assert.equal(okxProvider.calls.length, 0, 'Must never auto-connect OKX on reload');
  assert.equal(mmProvider.calls.length, 0, 'Must never auto-connect MetaMask on reload');
  assert.equal(app.walletAddress, null);

  // Shows reconnect banner with game ID & remembered wallet name
  assert.equal(env.getEl('reconnectBanner').style.display, 'flex');
  assert.equal(
    env.getEl('reconnectBannerMsg').textContent,
    'You have an active ranked game (#42). Reconnect your wallet to resume.',
  );
  assert.equal(env.getEl('btnReconnectWallet').textContent, 'Reconnect OKX Wallet');

  // Fresh payable start buttons MUST NOT be shown while remembered active game exists
  assert.equal(env.getEl('btnStartRankedTrigger').style.display, 'none', 'Hide sidebar Pay & Start Ranked button');
  assert.equal(env.getEl('btnLockStartRanked').style.display, 'none', 'Hide lock overlay Pay & Start button');
  assert.equal(env.getEl('boardLockTitle').textContent, 'Active Game (#42)');

  // TEST 2: Clicking Reconnect OKX Wallet uses the remembered wallet (not MetaMask) and restores board immediately
  await env.getEl('btnReconnectWallet').click();
  // Allow async scan to flush
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(okxProvider.calls.filter((c) => c.method === 'eth_requestAccounts').length, 1, 'Used remembered OKX Wallet');
  assert.equal(mmProvider.calls.length, 0, 'Did not touch MetaMask');
  assert.equal(app.walletAddress?.toLowerCase(), OWNER_ADDR.toLowerCase());
  assert.equal(app.isRankedGame, true);
  assert.equal(app.rankedGameId, 42n);
  assert.equal(app.boardA, 1n << 35n, 'Restored boardA from chain');
  assert.equal(app.boardB, 1n << 36n, 'Restored boardB from chain');
  assert.equal(app.moveCount, 2, 'Restored moveCount = 2');
  assert.equal(env.getEl('reconnectBanner').style.display, 'none', 'Reconnect banner hidden after resume');
  assert.equal(env.getEl('boardLockOverlay').style.display, 'none', 'Board unlocked after resume');

  console.log('✓ Test 1 & 2 passed: Reload banner without auto-connect, no Pay & Start shown, one-click Reconnect restores game');
}

// =========================================================================
// TEST 3: Scan finds nothing -> inspects remembered game directly & reports status
// =========================================================================
{
  const env = setupEnv({ hash: '#ranked' });
  saveLastWalletAddress(196, CONTRACT_ADDR, OWNER_ADDR);
  saveLastWalletChoice(196, CONTRACT_ADDR, 'com.okex.wallet', 'OKX Wallet');
  saveSessionKey(196, CONTRACT_ADDR, OWNER_ADDR, 88n, SESSION_KEY_PRIV);

  // Case A: Remembered game #88 was voided & refunded on-chain (status 5)
  const games = new Map<bigint, any>([
    [88n, { human: OWNER_ADDR, boardA: 1n, boardB: 0n, turn: 1, status: 5, lastMoveAt: 1700000000n }],
  ]);
  makeRpcHandler(games, 89n);

  const okxProvider = makeMockProvider([OWNER_ADDR]);
  const app = new ConnectFourApp();
  env.windowMock.dispatchEvent(
    new (globalThis as any).CustomEvent('eip6963:announceProvider', {
      detail: { info: { rdns: 'com.okex.wallet', name: 'OKX Wallet', icon: '', uuid: '2' }, provider: okxProvider },
    }),
  );

  // While remembered active game exists, Pay & Start stays hidden
  assert.equal(env.getEl('btnLockStartRanked').style.display, 'none');

  await env.getEl('btnReconnectWallet').click();
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(app.isRankedGame, false);
  assert.match(env.getEl('rankedStatusMsg').textContent, /#88 was voided and refunded/);
  assert.equal(loadRememberedActiveGame(196, CONTRACT_ADDR), null, 'Settled remembered game cleared from localStorage');
  assert.notEqual(env.getEl('btnLockStartRanked').style.display, 'none', 'Pay & Start re-shown after remembered game settled');

  // Case B: Remembered game #89 is active under a different wallet address
  env.storage.clear();
  saveLastWalletAddress(196, CONTRACT_ADDR, OWNER_ADDR);
  saveLastWalletChoice(196, CONTRACT_ADDR, 'com.okex.wallet', 'OKX Wallet');
  saveSessionKey(196, CONTRACT_ADDR, OWNER_ADDR, 89n, SESSION_KEY_PRIV);

  games.set(89n, { human: OTHER_ADDR, boardA: 1n, boardB: 0n, turn: 0, status: 0, lastMoveAt: 1700000000n });
  makeRpcHandler(games, 90n);

  const app2 = new ConnectFourApp();
  await app2.handleSelectWallet({ info: { rdns: 'com.okex.wallet', name: 'OKX Wallet', icon: '', uuid: '2' }, provider: okxProvider });
  await new Promise((r) => setTimeout(r, 20));

  assert.match(env.getEl('rankedStatusMsg').textContent, /#89 is active under a different address/);
  console.log('✓ Test 3 passed: Remembered fallback inspects contract directly for refunded & different-address games');
}

// =========================================================================
// TEST 4: Standalone RecoverController scans last 200 games & renders buttons + preflight
// =========================================================================
{
  const env = setupEnv({ search: '', hash: '' });
  const nowSec = 1_750_000_000;
  // Seed 202 total games so IDs 2..201 are scanned (200 games), skipping ID 1
  const games = new Map<bigint, any>([
    // Game 1 is outside last 200 window
    [1n, { human: OWNER_ADDR, boardA: 1n, boardB: 0n, turn: 0, status: 0, lastMoveAt: BigInt(nowSec - 100) }],
    // Game 150: Active, bot's turn (1), elapsed 700s (>= botTimeoutSec 600s) -> Resume + Claim bot-timeout refund
    [150n, { human: OWNER_ADDR, boardA: 1n << 35n, boardB: 0n, turn: 1, status: 0, lastMoveAt: BigInt(nowSec - 700), escrowedFee: 5000000000000000n }],
    // Game 180: Active, human's turn (0), elapsed 90000s (>= moveTimeoutSec 86400s) -> Resume + Claim forfeit
    [180n, { human: OWNER_ADDR, boardA: 1n << 35n, boardB: 1n << 36n, turn: 0, status: 0, lastMoveAt: BigInt(nowSec - 90000), escrowedFee: 5000000000000000n }],
    // Game 195: Active, bot's turn (1), elapsed 30s (< 600s) -> Resume ONLY
    [195n, { human: OWNER_ADDR, boardA: 1n << 35n, boardB: 0n, turn: 1, status: 0, lastMoveAt: BigInt(nowSec - 30), escrowedFee: 5000000000000000n }],
    // Game 200: Other player's game (should be ignored)
    [200n, { human: OTHER_ADDR, boardA: 1n, boardB: 0n, turn: 0, status: 0, lastMoveAt: BigInt(nowSec - 30) }],
    // Game 201: Ended win (status 1) -> listed with zero action buttons
    [201n, { human: OWNER_ADDR, boardA: 0b1111n << 35n, boardB: 0b111n << 28n, turn: 0, status: 1, lastMoveAt: BigInt(nowSec - 120), escrowedFee: 5000000000000000n }],
  ]);

  const { rpcCalls } = makeRpcHandler(games, 202n);
  const okxProvider = makeMockProvider([OWNER_ADDR]);

  const recover = new RecoverController();
  assert.equal(okxProvider.calls.length, 0, '/recover never auto-connects');

  // Mock Date.now for deterministic timeout rendering
  const origDateNow = Date.now;
  Date.now = () => nowSec * 1000;
  try {
    await recover.handleSelectWallet({ info: { rdns: 'com.okex.wallet', name: 'OKX Wallet', icon: '', uuid: '2' }, provider: okxProvider });
    await new Promise((r) => setTimeout(r, 20));

    const cards = env.getEl('recoverGamesList').children;
    // Matched in reverse chronological order: 201, 195, 180, 150 (game 1 outside last 200)
    assert.equal(cards.length, 4, 'Listed 4 games within last 200 for connected wallet');
    assert.deepEqual(
      cards.map((c) => c.dataset.gameId),
      ['201', '195', '180', '150'],
    );

    // Card 201 (Ended): no action buttons
    assert.equal(cards[0].querySelector('.recover-btn-resume'), null);
    assert.equal(cards[0].querySelector('.recover-btn-bot-timeout'), null);
    assert.equal(cards[0].querySelector('.recover-btn-forfeit'), null);

    // Card 195 (Bot turn, not timed out): Resume link only
    assert.equal(cards[1].querySelector('.recover-btn-resume')?.href, '/game?game=195#ranked');
    assert.equal(cards[1].querySelector('.recover-btn-bot-timeout'), null);

    // Card 180 (Human turn >= moveTimeoutSec): Resume + Claim forfeit
    assert.equal(cards[2].querySelector('.recover-btn-resume')?.href, '/game?game=180#ranked');
    assert.equal(cards[2].querySelector('.recover-btn-forfeit')?.textContent, 'Claim forfeit');
    assert.equal(cards[2].querySelector('.recover-btn-bot-timeout'), null);

    // Card 150 (Bot turn >= botTimeoutSec): Resume + Claim bot-timeout refund
    const btnTimeout = cards[3].querySelector('.recover-btn-bot-timeout');
    assert.equal(btnTimeout?.textContent, 'Claim bot-timeout refund');
    assert.equal(cards[3].querySelector('.recover-btn-forfeit'), null);

    // Click Claim bot-timeout refund -> must simulate eth_call + eth_estimateGas before eth_sendTransaction
    rpcCalls.length = 0;
    await btnTimeout!.click();

    const preflightCall = rpcCalls.find(
      (c) => c.method === 'eth_call' && c.params[0]?.data?.startsWith(SELECTORS.claimBotTimeout),
    );
    const estimateCall = rpcCalls.find(
      (c) => c.method === 'eth_estimateGas' && c.params[0]?.data?.startsWith(SELECTORS.claimBotTimeout),
    );
    assert.ok(preflightCall, 'Simulated claimBotTimeout via eth_call before sending');
    assert.ok(estimateCall, 'Estimated gas via eth_estimateGas before sending');
    assert.equal(okxProvider.sentTxs.length, 1, 'Sent claimBotTimeout tx via wallet after preflight');
    assert.ok(okxProvider.sentTxs[0].data.startsWith(SELECTORS.claimBotTimeout));
  } finally {
    Date.now = origDateNow;
  }

  console.log('✓ Test 4 passed: RecoverController scans last 200 games, renders active & ended cards with right buttons & preflight');
}

// =========================================================================
// TEST 5: /game?game=N read-only mode vs owner controls
// =========================================================================
{
  const env = setupEnv({ search: '?game=7', hash: '#ranked' });
  const games = new Map<bigint, any>([
    [7n, { human: OWNER_ADDR, boardA: 1n, boardB: 2n, turn: 0, status: 0, lastMoveAt: 1700000000n }],
  ]);
  makeRpcHandler(games, 10n);

  const app = new ConnectFourApp();
  await new Promise((r) => setTimeout(r, 20));

  // Before connecting: read-only mode
  assert.equal(app.requestedGameId, 7n);
  assert.equal(app.isReadOnlyView, true, 'Unconnected viewer sees read-only mode');
  assert.equal(app.rankedGameId, 7n);
  assert.equal(app.boardA, 1n);
  assert.equal(app.boardB, 2n);
  assert.match(env.getEl('statusMessage').textContent, /Read-only/);
  assert.equal(env.getEl('boardLockOverlay').style.display, 'none', 'Board visible without lock overlay');

  // Column pickers must be disabled and clicks must be blocked
  const col0Btn = env.getEl('columnPickers').querySelector('[data-col="0"]');
  assert.equal(col0Btn?.disabled, true, 'Column buttons disabled in read-only mode');
  const prevBoardA = app.boardA;
  app.handleColumnClick(0);
  assert.equal(app.boardA, prevBoardA, 'Clicking column does nothing in read-only mode');

  // Connect non-owner wallet -> still read-only!
  const nonOwnerProvider = makeMockProvider([OTHER_ADDR]);
  await app.handleSelectWallet({ info: { rdns: 'io.metamask', name: 'MetaMask', icon: '', uuid: '1' }, provider: nonOwnerProvider });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(app.isReadOnlyView, true, 'Non-owner wallet remains in read-only mode');
  assert.equal(col0Btn?.disabled, true, 'Column buttons stay disabled for non-owner');

  // Connect owning wallet -> unlocks owner controls!
  const ownerProvider = makeMockProvider([OWNER_ADDR]);
  await app.handleSelectWallet({ info: { rdns: 'com.okex.wallet', name: 'OKX Wallet', icon: '', uuid: '2' }, provider: ownerProvider });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(app.isReadOnlyView, false, 'Owning wallet unlocks controls');
  assert.equal(app.isRankedGame, true);
  assert.equal(app.rankedGameId, 7n);
  assert.equal(col0Btn?.disabled, false, 'Column buttons enabled for owning wallet on human turn');

  console.log('✓ Test 5 passed: /game?game=N enforces read-only view for viewers/non-owners and enables controls for owner');
}

// =========================================================================
// TEST 6: Clean URL routing (/ranked, #ranked, history.replaceState mode sync)
// =========================================================================
{
  const env = setupEnv({ pathname: '/ranked', hash: '' });
  makeRpcHandler(new Map(), 0n);
  const app = new ConnectFourApp();
  assert.equal(app.gameMode, 'ranked', '/ranked pathname opens ranked mode directly');
  assert.equal(env.getEl('selectMode').value, 'ranked');

  // Switching mode from ranked to casual updates URL via history.replaceState without reloading
  env.getEl('selectMode').value = 'human-vs-bot';
  const listeners = env.getEl('selectMode').listeners.get('change') || [];
  for (const fn of listeners) {
    fn({ target: env.getEl('selectMode') });
  }
  assert.equal(app.gameMode, 'human-vs-bot');
  assert.equal(env.windowMock.location.pathname, '/game', 'Switching out of /ranked updates pathname to /game');
  assert.equal(env.windowMock.location.hash, '');
  assert.equal(env.replaceStateCalls.at(-1)?.url, '/game');

  // Switching back to ranked from /game updates hash to #ranked via history.replaceState
  env.getEl('selectMode').value = 'ranked';
  for (const fn of listeners) {
    fn({ target: env.getEl('selectMode') });
  }
  assert.equal(app.gameMode, 'ranked');
  assert.equal(env.windowMock.location.pathname, '/game');
  assert.equal(env.windowMock.location.hash, '#ranked');
  assert.equal(env.replaceStateCalls.at(-1)?.url, '/game#ranked');

  console.log('✓ Test 6 passed: /ranked opens ranked mode and mode switching syncs URL via history.replaceState');
}

// =========================================================================
// TEST 7: Flat B&W state helpers (last-move highlight, delayed/offline badge, status classes)
// =========================================================================
{
  const env = setupEnv({ pathname: '/game', hash: '#ranked' });
  makeRpcHandler(new Map(), 0n);
  const app = new ConnectFourApp();

  app.setOperatorBadge('delayed', 'Operator: Delayed...');
  assert.ok(env.getEl('operatorBadge').className.includes('delayed'), 'Operator badge keeps delayed class');
  app.setOperatorBadge('offline', 'Operator: Offline');
  assert.ok(env.getEl('operatorBadge').className.includes('offline'), 'Operator badge sets offline class');

  app.setLastMoveCell(3);
  assert.equal(app.cellElements[3].classList.contains('last-move'), true, 'Marks cell 3 with last-move');
  app.setLastMoveCell(10);
  assert.equal(app.cellElements[3].classList.contains('last-move'), false, 'Clears previous last-move');
  assert.equal(app.cellElements[10].classList.contains('last-move'), true, 'Marks cell 10 with last-move');

  app.setStatusState(env.getEl('rankedStatusMsg'), 'success');
  assert.ok(env.getEl('rankedStatusMsg').classList.contains('msg-success'));
  app.setStatusState(env.getEl('rankedStatusMsg'), 'error');
  assert.ok(env.getEl('rankedStatusMsg').classList.contains('msg-error'));
  assert.equal(env.getEl('rankedStatusMsg').classList.contains('msg-success'), false);

  console.log('✓ Test 7 passed: Visual state classes and last-move markers verified');
}

// =========================================================================
// TEST 8: Plumb branding, titles, meta tags, and GitHub constant
// =========================================================================
{
  const fs = await import('node:fs');
  const indexHtml = fs.readFileSync('web/index.html', 'utf8');
  const gameHtml = fs.readFileSync('web/game.html', 'utf8');
  const recoverHtml = fs.readFileSync('web/recover.html', 'utf8');
  const configJs = fs.readFileSync('web/config.js', 'utf8');

  assert.ok(indexHtml.includes('<title>Plumb: four in a row, enforced by a circuit</title>'));
  assert.ok(indexHtml.includes('Hello, I’m Plumb'));
  assert.ok(indexHtml.includes('Plumb is four in a row where the rules are a circuit.'));
  assert.ok(indexHtml.includes('name="description" content="Plumb is a four-in-a-row game on X Layer where every move is checked by an on-chain circuit."'));
  assert.ok(indexHtml.includes('property="og:type" content="website"'));
  assert.ok(indexHtml.includes('name="twitter:card" content="summary"'));
  assert.ok(!indexHtml.includes('og:image') && !indexHtml.includes('twitter:image'));

  assert.ok(gameHtml.includes('<title>Plumb: play</title>'));
  assert.ok(gameHtml.includes('<h1 class="logo">Plumb</h1>'));
  assert.ok(gameHtml.includes('name="description" content="Plumb is a four-in-a-row game on X Layer where every move is checked by an on-chain circuit."'));
  assert.ok(gameHtml.includes('property="og:title" content="Plumb: play"'));
  assert.ok(gameHtml.includes('property="og:type" content="website"'));
  assert.ok(gameHtml.includes('name="twitter:card" content="summary"'));
  assert.ok(!gameHtml.includes('og:image') && !gameHtml.includes('twitter:image'));

  assert.ok(recoverHtml.includes('<title>Plumb: recover a game</title>'));
  assert.ok(recoverHtml.includes('<h1 class="logo">Plumb</h1>'));

  assert.ok(configJs.includes("const GITHUB_REPO_URL = 'https://github.com/Anoi-xyz/plumb';"));

  for (const [name, html] of [['index.html', indexHtml], ['game.html', gameHtml], ['recover.html', recoverHtml]]) {
    const visibleOnly = html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '');
    assert.ok(!/connect four/i.test(visibleOnly), `${name} must not contain "Connect Four" in visible text`);
    assert.ok(!/tapefour/i.test(visibleOnly), `${name} must not contain "TapeFour" in visible text`);
  }

  console.log('✓ Test 8 passed: Plumb branding, titles, meta tags, and GitHub constant verified');
}
