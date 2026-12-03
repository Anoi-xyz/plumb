// web/ranked_utils.js
// Shared helpers for Ranked mode (used by web/app.js and web/recover.js)

import { decodeRevertReason } from './abi.js';

export const BOARD_MASK = (1n << 42n) - 1n;

export function getChainKeyPrefix(chainId, contractAddr) {
  const c = chainId || 196;
  const addr = (contractAddr || '').toLowerCase();
  return `${c}_${addr}`;
}

export function getStorageKey(chainId, contractAddr, walletAddr, gameId) {
  const w = (walletAddr || '').toLowerCase();
  return `tapefour_sk_${getChainKeyPrefix(chainId, contractAddr)}_${w}_${gameId}`;
}

export function getActiveGameKey(chainId, contractAddr, walletAddr) {
  const w = (walletAddr || '').toLowerCase();
  return `tapefour_active_game_${getChainKeyPrefix(chainId, contractAddr)}_${w}`;
}

export function getLastActiveGameRecordKey(chainId, contractAddr) {
  return `tapefour_last_active_game_${getChainKeyPrefix(chainId, contractAddr)}`;
}

export function getLastWalletAddressKey(chainId, contractAddr) {
  return `tapefour_last_wallet_addr_${getChainKeyPrefix(chainId, contractAddr)}`;
}

export function getLastWalletChoiceKey(chainId, contractAddr) {
  return `tapefour_last_wallet_choice_${getChainKeyPrefix(chainId, contractAddr)}`;
}

export function saveLastWalletAddress(chainId, contractAddr, walletAddr) {
  if (!walletAddr) return;
  try {
    localStorage.setItem(getLastWalletAddressKey(chainId, contractAddr), walletAddr);
  } catch (e) {}
}

export function loadLastWalletAddress(chainId, contractAddr) {
  try {
    return localStorage.getItem(getLastWalletAddressKey(chainId, contractAddr));
  } catch (e) {
    return null;
  }
}

export function saveLastWalletChoice(chainId, contractAddr, rdns, name) {
  try {
    localStorage.setItem(
      getLastWalletChoiceKey(chainId, contractAddr),
      JSON.stringify({ rdns: rdns || '', name: name || rdns || 'Wallet' })
    );
  } catch (e) {}
}

export function loadLastWalletChoice(chainId, contractAddr) {
  try {
    const raw = localStorage.getItem(getLastWalletChoiceKey(chainId, contractAddr));
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && (parsed.rdns || parsed.name)) return parsed;
    }
    const rdnsFallback = localStorage.getItem('tapefour_last_wallet_rdns');
    if (rdnsFallback) return { rdns: rdnsFallback, name: '' };
  } catch (e) {}
  return null;
}

export function saveSessionKey(chainId, contractAddr, walletAddr, gameId, privKey) {
  try {
    if (privKey) {
      const key = getStorageKey(chainId, contractAddr, walletAddr, gameId);
      localStorage.setItem(key, privKey);
    }
    if (walletAddr) {
      const activeKey = getActiveGameKey(chainId, contractAddr, walletAddr);
      localStorage.setItem(activeKey, gameId.toString());
      saveLastWalletAddress(chainId, contractAddr, walletAddr);
    }
    localStorage.setItem(
      getLastActiveGameRecordKey(chainId, contractAddr),
      JSON.stringify({ gameId: gameId.toString(), walletAddress: walletAddr || '' })
    );
  } catch (e) {
    console.warn('Failed to save session key to localStorage:', e);
  }
}

export function loadSessionKey(chainId, contractAddr, walletAddr, gameId) {
  try {
    const key = getStorageKey(chainId, contractAddr, walletAddr, gameId);
    return localStorage.getItem(key);
  } catch (e) {
    return null;
  }
}

export function removeSessionKey(chainId, contractAddr, walletAddr, gameId) {
  try {
    if (walletAddr) {
      const key = getStorageKey(chainId, contractAddr, walletAddr, gameId);
      localStorage.removeItem(key);
      const activeKey = getActiveGameKey(chainId, contractAddr, walletAddr);
      const active = localStorage.getItem(activeKey);
      if (active === gameId.toString()) {
        localStorage.removeItem(activeKey);
      }
    }
    clearRememberedActiveGame(chainId, contractAddr, gameId);
  } catch (e) {
    console.warn('Failed to remove session key:', e);
  }
}

export function clearRememberedActiveGame(chainId, contractAddr, gameId = null) {
  try {
    const recKey = getLastActiveGameRecordKey(chainId, contractAddr);
    const raw = localStorage.getItem(recKey);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (gameId === null || parsed?.gameId === gameId.toString()) {
        localStorage.removeItem(recKey);
      }
    }
    const lastAddr = loadLastWalletAddress(chainId, contractAddr);
    if (lastAddr) {
      const activeKey = getActiveGameKey(chainId, contractAddr, lastAddr);
      const active = localStorage.getItem(activeKey);
      if (gameId === null || active === gameId.toString()) {
        localStorage.removeItem(activeKey);
      }
    }
  } catch (e) {}
}

export function loadActiveGameId(chainId, contractAddr, walletAddr) {
  try {
    const activeKey = getActiveGameKey(chainId, contractAddr, walletAddr);
    return localStorage.getItem(activeKey);
  } catch (e) {
    return null;
  }
}

export function loadRememberedActiveGame(chainId, contractAddr) {
  try {
    const walletChoice = loadLastWalletChoice(chainId, contractAddr);
    const lastAddr = loadLastWalletAddress(chainId, contractAddr);
    let gameId = null;
    let walletAddress = lastAddr || '';

    if (lastAddr) {
      gameId = loadActiveGameId(chainId, contractAddr, lastAddr);
    }

    if (!gameId) {
      const rawRec = localStorage.getItem(getLastActiveGameRecordKey(chainId, contractAddr));
      if (rawRec) {
        const parsed = JSON.parse(rawRec);
        if (parsed?.gameId) {
          gameId = parsed.gameId;
          if (!walletAddress && parsed.walletAddress) {
            walletAddress = parsed.walletAddress;
          }
        }
      }
    }

    if (!gameId) return null;

    return {
      gameId: gameId.toString(),
      walletAddress,
      walletRdns: walletChoice?.rdns || '',
      walletName: walletChoice?.name || '',
    };
  } catch (e) {
    return null;
  }
}

export function formatWeiToOkb(wei) {
  const w = BigInt(wei);
  const whole = w / 1_000_000_000_000_000_000n;
  const frac = w % 1_000_000_000_000_000_000n;
  if (frac === 0n) return whole.toString();
  const fracStr = frac.toString().padStart(18, '0').replace(/0+$/, '');
  return `${whole}.${fracStr}`;
}

export function parseOkbToWei(okbStr) {
  const str = String(okbStr ?? '').trim();
  if (!str) return 0n;
  const [wholePart, fracPart = ''] = str.split('.');
  const whole = BigInt(wholePart || '0') * 1_000_000_000_000_000_000n;
  const paddedFrac = (fracPart + '000000000000000000').slice(0, 18);
  return whole + BigInt(paddedFrac);
}

export function formatElapsedTime(elapsedSec) {
  const s = Math.max(0, Math.floor(Number(elapsedSec) || 0));
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  const remS = s % 60;
  if (m < 60) return remS > 0 ? `${m}m ${remS}s ago` : `${m}m ago`;
  const h = Math.floor(m / 60);
  const remM = m % 60;
  if (h < 24) return remM > 0 ? `${h}h ${remM}m ago` : `${h}h ago`;
  const d = Math.floor(h / 24);
  const remH = h % 24;
  return remH > 0 ? `${d}d ${remH}h ago` : `${d}d ago`;
}

export function decodeGameStruct(hexInput) {
  if (!hexInput || hexInput === '0x') return null;
  const hex = hexInput.startsWith('0x') ? hexInput.slice(2) : hexInput;
  if (hex.length < 448) return null;

  const human = ('0x' + hex.slice(24, 64)).toLowerCase();
  const sessionKey = ('0x' + hex.slice(88, 128)).toLowerCase();
  const board = BigInt('0x' + hex.slice(128, 192));
  const turn = parseInt(hex.slice(192, 256), 16);
  const status = parseInt(hex.slice(256, 320), 16);
  const lastMoveAt = BigInt('0x' + hex.slice(320, 384));
  const escrowedFee = BigInt('0x' + hex.slice(384, 448));

  const boardA = board & BOARD_MASK;
  const boardB = (board >> 42n) & BOARD_MASK;

  return {
    human,
    sessionKey,
    board,
    boardA,
    boardB,
    turn,
    status,
    lastMoveAt,
    escrowedFee,
  };
}

export function countBoardMoves(boardA, boardB) {
  let humanCount = 0;
  let botCount = 0;
  for (let i = 0; i < 42; i++) {
    const bit = 1n << BigInt(i);
    if ((boardA & bit) !== 0n) humanCount++;
    else if ((boardB & bit) !== 0n) botCount++;
  }
  return { humanCount, botCount, totalMoves: humanCount + botCount };
}

export function getGameStatusLabel(status) {
  switch (status) {
    case 0: return 'Active';
    case 1: return 'You Won';
    case 2: return 'Bot Won';
    case 3: return 'Draw (Refunded)';
    case 4: return 'Ended (Forfeit)';
    case 5: return 'Voided (Refunded)';
    default: return `Unknown (${status})`;
  }
}

export async function rpcCall(rpcUrl, method, params = []) {
  const res = await fetch(rpcUrl || 'https://rpc.xlayer.tech', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const json = await res.json();
  if (json.error) {
    const err = new Error(`RPC ${method}: ${json.error.message || JSON.stringify(json.error)}`);
    err.data = json.error.data;
    err.rpcError = json.error;
    throw err;
  }
  return json.result;
}

export async function readContractView(rpcUrl, addr, data) {
  return rpcCall(rpcUrl, 'eth_call', [{ to: addr, data }, 'latest']);
}

export async function waitForReceipt(rpcUrl, txHash) {
  for (let i = 0; i < 60; i++) {
    await new Promise(r => setTimeout(r, 2000));
    const rc = await rpcCall(rpcUrl, 'eth_getTransactionReceipt', [txHash]);
    if (rc) return rc;
  }
  throw new Error('Transaction not mined after 2 minutes');
}

export async function simulateAndEstimateTx({ rpcUrl, from, to, data, value = '0x0', defaultGasFloor = 300000 }) {
  // 1. Preflight simulation: run eth_call from user's address
  try {
    const callResult = await rpcCall(rpcUrl, 'eth_call', [{ from, to, data, value }, 'latest']);
    if (typeof callResult === 'string' && (callResult.startsWith('0x08c379a0') || callResult.startsWith('0x4e487b71'))) {
      const reason = decodeRevertReason(callResult);
      const err = new Error(`Transaction reverted in simulation: ${reason}`);
      err.isSimulationRevert = true;
      err.revertReason = reason;
      throw err;
    }
  } catch (callErr) {
    if (callErr.isSimulationRevert) throw callErr;
    const reason = decodeRevertReason(callErr);
    const err = new Error(`Transaction simulation reverted: ${reason}`);
    err.isSimulationRevert = true;
    err.revertReason = reason;
    throw err;
  }

  // 2. Preflight gas estimation: run eth_estimateGas from user's address
  let estimatedGas;
  try {
    const estHex = await rpcCall(rpcUrl, 'eth_estimateGas', [{ from, to, data, value }]);
    estimatedGas = BigInt(estHex);
  } catch (estErr) {
    const reason = decodeRevertReason(estErr);
    const err = new Error(`Gas estimation failed (transaction would revert): ${reason}`);
    err.isSimulationRevert = true;
    err.revertReason = reason;
    throw err;
  }

  // 3. Safety margin (+25%) above estimate, respecting floor
  const marginGas = (estimatedGas * 125n) / 100n;
  const floorGas = BigInt(defaultGasFloor);
  return marginGas > floorGas ? marginGas : floorGas;
}
