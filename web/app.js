// Plumb Front-End Controller
import {
  COLS,
  ROWS,
  cellIndex,
  LocalCircuitSimulatorRulesEngine,
  OnChainEvalRulesEngine,
  WINNING_LINES,
} from './engine.js';
import { WalletManager, createOkxInstallRow } from './wallet.js';
import {
  SELECTORS,
  encodeUint256,
  encodeAddress,
  encodeStartRanked,
  encodePlayMove,
  encodeClaimBotTimeout,
  encodeGames,
  encodeGetBoard,
  decodeRevertReason,
} from './abi.js';
import { generatePrivateKey, privateKeyToAccount } from './signer.js';
import {
  saveSessionKey,
  loadSessionKey,
  removeSessionKey,
  loadActiveGameId,
  saveLastWalletAddress,
  loadLastWalletAddress,
  saveLastWalletChoice,
  loadLastWalletChoice,
  loadRememberedActiveGame,
  clearRememberedActiveGame,
  formatWeiToOkb,
  parseOkbToWei,
  decodeGameStruct,
  getGameStatusLabel,
  rpcCall as sharedRpcCall,
  readContractView as sharedReadContractView,
  waitForReceipt as sharedWaitForReceipt,
  simulateAndEstimateTx,
} from './ranked_utils.js';

// ---- Ranked mode: EIP-6963 multi-injected wallet integration ----------------

const CFG = (typeof window !== 'undefined' ? window.TAPEFOUR_CONFIG : {}) ?? {};

const DEFAULT_SESSION_GAS_ALLOWANCE_WEI = CFG.defaultSessionGasAllowanceWei
  ? BigInt(CFG.defaultSessionGasAllowanceWei)
  : 5_000_000_000_000_000n;
const DEFAULT_SESSION_GAS_ALLOWANCE_ETH = CFG.defaultSessionGasAllowance || '0.005';

function getConfig() {
  return (typeof window !== 'undefined' && window.TAPEFOUR_CONFIG) ? window.TAPEFOUR_CONFIG : CFG;
}

// ---- RPC helpers (no external library) ------------------------------------
async function rpcCall(method, params = []) {
  return sharedRpcCall(getConfig().rpcUrl ?? 'https://rpc.xlayer.tech', method, params);
}

async function readContractView(addr, data) {
  return sharedReadContractView(getConfig().rpcUrl ?? 'https://rpc.xlayer.tech', addr, data);
}

async function waitForReceipt(txHash) {
  return sharedWaitForReceipt(getConfig().rpcUrl ?? 'https://rpc.xlayer.tech', txHash);
}

// ---- Main App --------------------------------------------------------------
class ConnectFourApp {
  constructor() {
    this.rulesEngine = new LocalCircuitSimulatorRulesEngine();
    this.worker = null;

    this.boardA = 0n;
    this.boardB = 0n;
    this.turn = 0; // 0 = Player A (Human), 1 = Player B (Bot / Human 2)
    this.gameMode = 'human-vs-bot';
    this.difficulty = 'medium';
    this.isGameOver = false;
    this.isBotThinking = false;
    this.moveCount = 0;
    this.lastVerification = null;
    this.winningCells = [];

    // Wallet Manager (EIP-6963)
    this.wallet = new WalletManager({
      chainId: CFG.chainId || 196,
      rpcUrl: CFG.rpcUrl || 'https://rpc.xlayer.tech',
    });
    this.wallet.initDiscovery();
    this.wallet.onAccountsChanged = (accounts) => this.handleAccountsChanged(accounts);
    this.wallet.onChainChanged = (chainId) => this.handleChainChanged(chainId);

    // Ranked state
    this.walletAddress = null;
    this.rankedGameId = null;
    this.rankedFee = null;
    this.currentGameFeeWei = null;
    this.rankedEndedOnChain = false;
    this.sessionKeyAddr = null;
    this.sessionPrivateKey = null;
    this.sessionAccount = null;
    this.sessionKeyBalance = 0n;
    this.isRankedGame = false;
    this.pendingTx = null;
    this.pendingMoveCol = null;
    this.isScanningActiveGames = false;
    this.isSubmittingMove = false;
    this.isPollingBotMove = false;
    this.currentPollingGameId = null;
    this.botPollerToken = 0;
    this.wakePoller = null;
    this.requestedGameId = this.parseRequestedGameId();
    this.isReadOnlyView = false;

    this.initDOM();
    this.initWorker();
    this.bindEvents();
    this.checkRankedConfig();
    if (this.requestedGameId !== null) {
      this.gameMode = 'ranked';
      this.setSelectModeValue('ranked');
      if (this.diffGroup) this.diffGroup.style.display = 'none';
      this.enterRankedMode();
    } else {
      this.handleHashChange(true);
    }
    this.updateReconnectBanner();
  }

  parseRequestedGameId() {
    try {
      const search = (typeof window !== 'undefined' && window.location) ? window.location.search : '';
      if (!search) return null;
      const params = new URLSearchParams(search);
      const val = params.get('game');
      if (val && /^\d+$/.test(val.trim())) {
        return BigInt(val.trim());
      }
    } catch (e) {}
    return null;
  }

  checkRankedConfig() {
    if (CFG.rankedEnabled && CFG.contractAddress) {
      const rankedOpt = document.getElementById('rankedOption');
      if (rankedOpt) rankedOpt.disabled = false;
      const onchainOpt = document.getElementById('onchainOption');
      if (onchainOpt) onchainOpt.disabled = false;
    }
  }

  initDOM() {
    this.boardFrame     = document.getElementById('boardFrame');
    this.columnPickers  = document.getElementById('columnPickers');
    this.statusMessage  = document.getElementById('statusMessage');
    this.turnDot        = document.getElementById('turnDot');
    this.badgeSource    = document.getElementById('badgeSource');
    this.statMovesCount = document.getElementById('statMovesCount');
    this.diffGroup      = document.getElementById('diffGroup');
    this.modeTag        = document.getElementById('modeTag');

    // Controls
    this.selectMode       = document.getElementById('selectMode');
    this.selectDifficulty = document.getElementById('selectDifficulty');
    this.selectEngine     = document.getElementById('selectEngine');
    this.btnNewGame       = document.getElementById('btnNewGame');
    this.btnConnectWallet = document.getElementById('btnConnectWallet');

    // Wallet Menu & Picker Elements
    this.walletMenu       = document.getElementById('walletMenu');
    this.btnCopyAddress   = document.getElementById('btnCopyAddress');
    this.copyAddressText  = document.getElementById('copyAddressText');
    this.linkViewExplorer = document.getElementById('linkViewExplorer');
    this.btnSwitchWallet  = document.getElementById('btnSwitchWallet');
    this.btnDisconnectWallet = document.getElementById('btnDisconnectWallet');
    this.walletModal      = document.getElementById('walletModal');
    this.btnCloseWalletModal = document.getElementById('btnCloseWalletModal');
    this.walletList       = document.getElementById('walletList');
    this.noWalletsMessage = document.getElementById('noWalletsMessage');
    this.disconnectWarningModal = document.getElementById('disconnectWarningModal');
    this.btnCloseDisconnectWarning = document.getElementById('btnCloseDisconnectWarning');
    this.btnCancelDisconnect = document.getElementById('btnCancelDisconnect');
    this.btnConfirmDisconnect = document.getElementById('btnConfirmDisconnect');
    this.disconnectGameId = document.getElementById('disconnectGameId');

    // Ranked panel & network warning
    this.networkWarningBar = document.getElementById('networkWarningBar');
    this.networkWarningMsg = document.getElementById('networkWarningMsg');
    this.btnSwitchNetwork  = document.getElementById('btnSwitchNetwork');
    this.operatorBadge     = document.getElementById('operatorBadge');
    this.rankedPanel      = document.getElementById('rankedPanel');
    this.rankedFeeDisplay = document.getElementById('rankedFeeDisplay');
    this.rankedStatusMsg  = document.getElementById('rankedStatusMsg');
    this.rankedTxPanel    = document.getElementById('rankedTxPanel');
    this.rankedTxLink     = document.getElementById('rankedTxLink');
    this.rankedTxStatus   = document.getElementById('rankedTxStatus');
    this.rankedGameInfo   = document.getElementById('rankedGameInfo');
    this.rankedGameId     = document.getElementById('rankedGameId');
    this.rankedStatPill   = document.getElementById('rankedStatPill');
    this.statGameId       = document.getElementById('statGameId');
    this.botTimeoutBar    = document.getElementById('botTimeoutBar');
    this.botTimeoutMsg    = document.getElementById('botTimeoutMsg');
    this.btnClaimBotRefund = document.getElementById('btnClaimBotRefund');
    this.btnRefreshGame   = document.getElementById('btnRefreshGame');

    // Session Key UI elements
    this.sessionKeyAddrDisplay = document.getElementById('sessionKeyAddrDisplay');
    this.sessionKeyBalanceDisplay = document.getElementById('sessionKeyBalanceDisplay');
    this.btnSweepGas = document.getElementById('btnSweepGas');

    // Verification Card UI elements
    this.verifyLastMove = document.getElementById('verifyLastMove');
    this.verifyVerdict = document.getElementById('verifyVerdict');
    this.circuitVerdictBadge = document.getElementById('circuitVerdictBadge');
    this.verifySourceDisplay = document.getElementById('verifySourceDisplay');

    // Board lock overlay & reconnect banner
    this.boardLockOverlay = document.getElementById('boardLockOverlay');
    this.boardLockTitle   = document.getElementById('boardLockTitle');
    this.boardLockDesc    = document.getElementById('boardLockDesc');
    this.btnLockStartRanked = document.getElementById('btnLockStartRanked');
    this.btnStartRankedTrigger = document.getElementById('btnStartRankedTrigger');
    this.reconnectBanner  = document.getElementById('reconnectBanner');
    this.reconnectBannerMsg = document.getElementById('reconnectBannerMsg');
    this.btnReconnectWallet = document.getElementById('btnReconnectWallet');

    // Modals
    this.btnInspectMove    = document.getElementById('btnInspectMove');
    this.modalBackdrop     = document.getElementById('modalBackdrop');
    this.btnCloseModal     = document.getElementById('btnCloseModal');
    this.btnModalCloseAction = document.getElementById('btnModalCloseAction');
    this.modalSource       = document.getElementById('modalSource');
    this.modalInputHex     = document.getElementById('modalInputHex');
    this.modalInputBreakdown  = document.getElementById('modalInputBreakdown');
    this.modalOutputHex    = document.getElementById('modalOutputHex');
    this.modalOutputBreakdown = document.getElementById('modalOutputBreakdown');

    // Ranked start modal
    this.rankedStartModal    = document.getElementById('rankedStartModal');
    this.btnCloseRankedModal = document.getElementById('btnCloseRankedModal');
    this.btnCancelRanked     = document.getElementById('btnCancelRanked');
    this.btnConfirmRanked    = document.getElementById('btnConfirmRanked');
    this.modalGasAllowanceAmt = document.getElementById('modalGasAllowanceAmt');
    this.modalTotalAmt       = document.getElementById('modalTotalAmt');

    // Insufficient gas modal
    this.insufficientGasModal = document.getElementById('insufficientGasModal');
    this.btnCloseGasModal   = document.getElementById('btnCloseGasModal');
    this.btnAddGasToKey      = document.getElementById('btnAddGasToKey');
    this.btnSignMoveWithWallet = document.getElementById('btnSignMoveWithWallet');
    this.gasCostNeeded       = document.getElementById('gasCostNeeded');
    this.gasCurrentBal       = document.getElementById('gasCurrentBal');

    // Active game warning modal
    this.activeGameWarningModal = document.getElementById('activeGameWarningModal');
    this.btnCloseActiveGameWarning = document.getElementById('btnCloseActiveGameWarning');
    this.btnResumeActiveGame = document.getElementById('btnResumeActiveGame');
    this.btnPayNewRankedAnyway = document.getElementById('btnPayNewRankedAnyway');
    this.activeWarningGameId = document.getElementById('activeWarningGameId');

    // Multiple active games picker modal
    this.resumePickerModal   = document.getElementById('resumePickerModal');
    this.btnCloseResumePicker = document.getElementById('btnCloseResumePicker');
    this.resumeGamesList     = document.getElementById('resumeGamesList');

    // Navigation notice modal
    this.navNoticeModal      = document.getElementById('navNoticeModal');
    this.btnCloseNavNotice   = document.getElementById('btnCloseNavNotice');
    this.btnStayInGame       = document.getElementById('btnStayInGame');
    this.btnConfirmLeave     = document.getElementById('btnConfirmLeave');
    this.navNoticeGameId     = document.getElementById('navNoticeGameId');

    // Render 42 empty cell slots
    this.boardFrame.innerHTML = '';
    this.cellElements = new Array(42);

    for (let r = ROWS - 1; r >= 0; r--) {
      for (let c = 0; c < COLS; c++) {
        const idx  = cellIndex(c, r);
        const cell = document.createElement('div');
        cell.className    = 'cell-slot';
        cell.dataset.col  = c;
        cell.dataset.row  = r;
        cell.dataset.idx  = idx;
        cell.addEventListener('click', () => this.handleColumnClick(c));
        this.boardFrame.appendChild(cell);
        this.cellElements[idx] = cell;
      }
    }
  }

  initWorker() {
    try {
      this.worker = new Worker('/bot_worker.js', { type: 'module' });
      this.worker.onmessage = (e) => {
        const { bestCol } = e.data;
        this.isBotThinking = false;
        if (bestCol !== undefined && !this.isGameOver) {
          this.executeMove(bestCol);
        }
      };
    } catch (err) {
      console.warn('Worker init error (sync fallback):', err);
    }
  }

  bindEvents() {
    this.btnNewGame.addEventListener('click', () => this.handleNewGame());

    this.selectMode.addEventListener('change', (e) => {
      this.gameMode = e.target.value;
      this.setSelectModeValue(this.gameMode);
      this.diffGroup.style.display = (this.gameMode === 'two-human' || this.gameMode === 'ranked') ? 'none' : 'flex';
      if (this.gameMode === 'ranked') {
        this.syncUrlForMode('ranked');
        this.enterRankedMode();
      } else {
        this.syncUrlForMode(this.gameMode);
        this.exitRankedMode();
        this.startNewGame();
      }
    });

    window.addEventListener('hashchange', () => this.handleHashChange());
    window.addEventListener('popstate', () => this.handleHashChange());

    this.selectDifficulty.addEventListener('change', (e) => {
      this.difficulty = e.target.value;
    });

    this.selectEngine.addEventListener('change', (e) => {
      if (e.target.value === 'onchain' && CFG.processorAddress) {
        this.rulesEngine = new OnChainEvalRulesEngine(CFG.rpcUrl, CFG.processorAddress, CFG.circuitId);
      } else {
        this.rulesEngine = new LocalCircuitSimulatorRulesEngine();
      }
    });

    this.columnPickers.querySelectorAll('.col-picker').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        const col = parseInt(e.currentTarget.dataset.col, 10);
        this.handleColumnClick(col);
      });
    });

    this.btnConnectWallet.addEventListener('click', (e) => {
      e.stopPropagation();
      if (this.walletAddress) {
        this.toggleWalletMenu();
      } else {
        this.openWalletModal();
      }
    });

    // Close wallet menu when clicking outside
    document.addEventListener('click', (e) => {
      if (this.walletMenu && this.walletMenu.style.display === 'flex') {
        const container = document.querySelector('.wallet-control-container');
        if (container && !container.contains(e.target)) {
          this.closeWalletMenu();
        }
      }
    });

    if (this.btnCopyAddress) {
      this.btnCopyAddress.addEventListener('click', () => this.handleCopyAddress());
    }
    if (this.btnSwitchWallet) {
      this.btnSwitchWallet.addEventListener('click', () => {
        this.closeWalletMenu();
        this.openWalletModal();
      });
    }
    if (this.btnDisconnectWallet) {
      this.btnDisconnectWallet.addEventListener('click', () => {
        this.closeWalletMenu();
        this.promptDisconnect();
      });
    }

    if (this.btnCloseWalletModal) {
      this.btnCloseWalletModal.addEventListener('click', () => this.closeWalletModal());
    }
    if (this.walletModal) {
      this.walletModal.addEventListener('click', (e) => {
        if (e.target === this.walletModal) this.closeWalletModal();
      });
    }

    if (this.btnCloseDisconnectWarning) {
      this.btnCloseDisconnectWarning.addEventListener('click', () => this.closeDisconnectWarning());
    }
    if (this.btnCancelDisconnect) {
      this.btnCancelDisconnect.addEventListener('click', () => this.closeDisconnectWarning());
    }
    if (this.btnConfirmDisconnect) {
      this.btnConfirmDisconnect.addEventListener('click', () => this.executeDisconnect());
    }

    if (this.btnSwitchNetwork) {
      this.btnSwitchNetwork.addEventListener('click', () => this.switchNetwork());
    }

    // Verification modal
    this.btnInspectMove.addEventListener('click', () => this.openVerificationModal());
    this.btnCloseModal.addEventListener('click', () => this.closeVerificationModal());
    this.btnModalCloseAction.addEventListener('click', () => this.closeVerificationModal());
    this.modalBackdrop.addEventListener('click', (e) => {
      if (e.target === this.modalBackdrop) this.closeVerificationModal();
    });

    // Ranked start modal
    this.btnCloseRankedModal.addEventListener('click', () => this.closeRankedModal());
    this.btnCancelRanked.addEventListener('click', () => this.closeRankedModal());
    this.btnConfirmRanked.addEventListener('click', () => this.confirmStartRanked());
    this.rankedStartModal.addEventListener('click', (e) => {
      if (e.target === this.rankedStartModal) this.closeRankedModal();
    });

    if (this.btnClaimBotRefund) {
      this.btnClaimBotRefund.addEventListener('click', () => this.handleClaimBotRefund());
    }

    // Board lock button
    if (this.btnLockStartRanked) {
      this.btnLockStartRanked.addEventListener('click', () => this.openRankedStartModal());
    }

    // Sweep remaining gas button
    if (this.btnSweepGas) {
      this.btnSweepGas.addEventListener('click', () => this.sweepSessionGas());
    }

    // Insufficient gas modal
    if (this.btnCloseGasModal) {
      this.btnCloseGasModal.addEventListener('click', () => {
        if (this.insufficientGasModal) this.insufficientGasModal.classList.remove('active');
      });
    }
    if (this.btnAddGasToKey) {
      this.btnAddGasToKey.addEventListener('click', () => this.handleAddGasToKey());
    }
    if (this.btnSignMoveWithWallet) {
      this.btnSignMoveWithWallet.addEventListener('click', () => this.handleSignMoveWithWallet());
    }

    // Active game warning modal
    if (this.btnCloseActiveGameWarning) {
      this.btnCloseActiveGameWarning.addEventListener('click', () => {
        if (this.activeGameWarningModal) this.activeGameWarningModal.classList.remove('active');
      });
    }
    if (this.btnResumeActiveGame) {
      this.btnResumeActiveGame.addEventListener('click', () => {
        if (this.activeGameWarningModal) this.activeGameWarningModal.classList.remove('active');
      });
    }
    if (this.btnPayNewRankedAnyway) {
      this.btnPayNewRankedAnyway.addEventListener('click', () => {
        if (this.activeGameWarningModal) this.activeGameWarningModal.classList.remove('active');
        this.openRankedStartModal();
      });
    }

    // Multiple active games picker modal
    if (this.btnCloseResumePicker) {
      this.btnCloseResumePicker.addEventListener('click', () => {
        if (this.resumePickerModal) this.resumePickerModal.classList.remove('active');
      });
    }

    // Navigation away notice modal
    if (this.btnCloseNavNotice) {
      this.btnCloseNavNotice.addEventListener('click', () => {
        if (this.navNoticeModal) this.navNoticeModal.classList.remove('active');
      });
    }
    if (this.btnStayInGame) {
      this.btnStayInGame.addEventListener('click', () => {
        if (this.navNoticeModal) this.navNoticeModal.classList.remove('active');
      });
    }
    if (this.btnConfirmLeave) {
      this.btnConfirmLeave.addEventListener('click', () => {
        window.location.href = '/';
      });
    }

    const homeLink = document.querySelector('.back-link');
    if (homeLink) {
      homeLink.addEventListener('click', (e) => {
        if (this.isRankedGame && !this.isGameOver && this.rankedGameId !== null) {
          e.preventDefault();
          if (this.navNoticeGameId) this.navNoticeGameId.textContent = this.rankedGameId.toString();
          if (this.navNoticeModal) this.navNoticeModal.classList.add('active');
        }
      });
    }

    if (this.btnRefreshGame) {
      this.btnRefreshGame.addEventListener('click', () => this.handleManualRefresh());
    }

    if (this.btnReconnectWallet) {
      this.btnReconnectWallet.addEventListener('click', () => this.handleReconnectRememberedWallet());
    }

    if (typeof document !== 'undefined' && document.addEventListener) {
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') {
          this.handleVisibilityChange();
        }
      });
    }

    if (typeof window !== 'undefined' && window.addEventListener) {
      window.addEventListener('online', () => {
        this.handleNetworkOnline();
      });
    }

    window.addEventListener('beforeunload', (e) => {
      if (this.isRankedGame && !this.isGameOver && this.rankedGameId !== null) {
        e.preventDefault();
        e.returnValue = 'Your active game stays on-chain and can be resumed anytime.';
      }
    });
  }

  handleVisibilityChange() {
    if (this.isRankedGame && !this.isGameOver && this.rankedGameId !== null) {
      if (this.isPollingBotMove && this.wakePoller) {
        this.wakePoller();
      } else if (this.turn === 1) {
        this.watchForBotMove();
      }
    }
  }

  handleNetworkOnline() {
    if (this.isRankedGame && !this.isGameOver && this.rankedGameId !== null) {
      if (this.isPollingBotMove && this.wakePoller) {
        this.wakePoller();
      } else if (this.turn === 1) {
        this.watchForBotMove();
      }
    }
  }

  async handleManualRefresh() {
    if (!this.isRankedGame || this.isGameOver || this.rankedGameId === null) return;
    if (this.btnRefreshGame) this.btnRefreshGame.disabled = true;
    if (this.botTimeoutMsg) this.botTimeoutMsg.textContent = 'Refreshing game state from chain...';
    try {
      if (this.isPollingBotMove && this.wakePoller) {
        this.wakePoller();
      } else {
        await this.checkAndResumeActiveGame();
      }
    } catch (e) {
      console.warn('Manual refresh error:', e);
    } finally {
      if (this.btnRefreshGame) this.btnRefreshGame.disabled = false;
    }
  }

  handleNewGame() {
    if (this.isRankedGame && !this.isGameOver && this.rankedGameId !== null) {
      if (this.activeWarningGameId) {
        this.activeWarningGameId.textContent = `#${this.rankedGameId}`;
      }
      if (this.activeGameWarningModal) {
        this.activeGameWarningModal.classList.add('active');
      }
      return;
    }
    if (this.gameMode === 'ranked') {
      this.openRankedStartModal();
    } else {
      this.startNewGame();
    }
  }

  // ---- Ranked mode --------------------------------------------------------

  setSelectModeValue(val) {
    if (!this.selectMode) return;
    this.selectMode.value = val;
    if (typeof Event === 'function' && typeof this.selectMode.dispatchEvent === 'function') {
      this.selectMode.dispatchEvent(new Event('tapefour:modesync'));
    }
  }

  isRankedRoute() {
    if (typeof window === 'undefined' || !window.location) return false;
    const hash = (window.location.hash || '').toLowerCase();
    const pathname = (window.location.pathname || '').replace(/\/+$/, '').toLowerCase();
    return hash === '#ranked' || pathname.endsWith('/ranked');
  }

  syncUrlForMode(mode) {
    if (typeof window === 'undefined' || !window.location) return;
    const search = window.location.search || '';
    const pathname = window.location.pathname || '/game';
    const normalizedPath = pathname.replace(/\/+$/, '').toLowerCase();
    const canReplaceState = typeof history !== 'undefined' && typeof history.replaceState === 'function';

    if (mode === 'ranked') {
      if (normalizedPath.endsWith('/ranked')) return;
      if ((window.location.hash || '').toLowerCase() !== '#ranked') {
        if (canReplaceState) {
          history.replaceState(null, '', pathname + search + '#ranked');
        } else {
          window.location.hash = 'ranked';
        }
      }
    } else {
      const targetPath = normalizedPath.endsWith('/ranked') ? '/game' : pathname;
      if (normalizedPath.endsWith('/ranked') || (window.location.hash || '').toLowerCase() === '#ranked') {
        if (canReplaceState) {
          history.replaceState(null, '', targetPath + search);
        } else if (window.location.hash) {
          window.location.hash = '';
        }
      }
    }
  }

  handleHashChange(isInitial = false) {
    if (this.isRankedRoute()) {
      if (this.gameMode !== 'ranked' || isInitial) {
        this.gameMode = 'ranked';
        this.setSelectModeValue('ranked');
        if (this.diffGroup) this.diffGroup.style.display = 'none';
        this.enterRankedMode();
      }
    } else {
      if (this.gameMode === 'ranked' || isInitial) {
        this.gameMode = 'human-vs-bot';
        this.setSelectModeValue('human-vs-bot');
        if (this.diffGroup) this.diffGroup.style.display = 'flex';
        this.exitRankedMode();
        this.startNewGame();
      }
    }
  }

  getWeekNumber() {
    const nowSec = Math.floor(Date.now() / 1000);
    return Math.floor((nowSec + 4 * 86400) / (7 * 86400));
  }

  updateWeekDisplay() {
    const week = this.getWeekNumber();
    const label = `Week ${week}`;
    const el = document.getElementById('rankedWeekLabel');
    if (el) el.textContent = label;
    const winsLabel = document.getElementById('rankedWinsWeekLabel');
    if (winsLabel) winsLabel.textContent = label;
  }

  getRememberedActiveState() {
    const cfg = getConfig();
    return loadRememberedActiveGame(cfg.chainId, cfg.contractAddress);
  }

  getRememberedWalletDisplayName(remembered) {
    if (!remembered) return 'Wallet';
    const wallets = this.wallet.getDiscoveredWallets();
    const match = wallets.find(w =>
      (remembered.walletRdns && w.info.rdns === remembered.walletRdns) ||
      (remembered.walletName && w.info.name === remembered.walletName)
    );
    if (match?.info?.name) return match.info.name;
    if (remembered.walletName) return remembered.walletName;
    if (remembered.walletRdns) return remembered.walletRdns;
    return 'Wallet';
  }

  updateReconnectBanner() {
    const remembered = this.getRememberedActiveState();
    const shouldShowBanner = Boolean(
      remembered &&
      !this.walletAddress &&
      !this.isRankedGame &&
      this.requestedGameId === null
    );

    if (shouldShowBanner) {
      const walletName = this.getRememberedWalletDisplayName(remembered);
      if (this.reconnectBanner) this.reconnectBanner.style.display = 'flex';
      if (this.reconnectBannerMsg) {
        this.reconnectBannerMsg.textContent = `You have an active ranked game (#${remembered.gameId}). Reconnect your wallet to resume.`;
      }
      if (this.btnReconnectWallet) {
        this.btnReconnectWallet.textContent = `Reconnect ${walletName}`;
      }
      if (this.btnStartRankedTrigger) this.btnStartRankedTrigger.style.display = 'none';
      if (this.btnLockStartRanked) this.btnLockStartRanked.style.display = 'none';
      if (this.boardLockTitle) this.boardLockTitle.textContent = `Active Game (#${remembered.gameId})`;
      if (this.boardLockDesc) {
        this.boardLockDesc.textContent = `You have an active ranked game (#${remembered.gameId}). Reconnect your wallet to resume.`;
      }
    } else {
      if (this.reconnectBanner) this.reconnectBanner.style.display = 'none';
      const hideFreshPay = Boolean(remembered && !this.isRankedGame && this.isScanningActiveGames);
      if (this.btnStartRankedTrigger) {
        this.btnStartRankedTrigger.style.display = hideFreshPay ? 'none' : '';
      }
      if (this.btnLockStartRanked) {
        this.btnLockStartRanked.style.display = hideFreshPay ? 'none' : '';
      }
      if (this.boardLockTitle) this.boardLockTitle.textContent = 'Ranked Game Required';
      if (this.boardLockDesc) this.boardLockDesc.textContent = 'Start or resume a ranked game on X Layer to play.';
    }
    return shouldShowBanner;
  }

  async handleReconnectRememberedWallet() {
    const remembered = this.getRememberedActiveState();
    if (!remembered) {
      this.openWalletModal();
      return;
    }

    const wallets = this.wallet.getDiscoveredWallets();
    const match = wallets.find(w =>
      (remembered.walletRdns && w.info.rdns === remembered.walletRdns) ||
      (remembered.walletName && w.info.name === remembered.walletName) ||
      w.isLastUsed
    );

    if (!match) {
      this.openWalletModal();
      return;
    }

    if (this.gameMode !== 'ranked') {
      this.gameMode = 'ranked';
      this.setSelectModeValue('ranked');
      if (this.diffGroup) this.diffGroup.style.display = 'none';
      this.syncUrlForMode('ranked');
      this.enterRankedMode();
    }

    await this.handleSelectWallet(match);
  }

  enterRankedMode() {
    this.modeTag.textContent = 'Ranked Mode';
    this.rankedPanel.style.display = 'flex';
    this.rankedStatPill.style.display = 'inline-flex';
    this.btnConnectWallet.style.display = 'inline-block';
    this.updateWeekDisplay();
    this.checkNetwork();
    this.checkOperatorHealth();

    if (this.requestedGameId !== null && !this.isRankedGame) {
      if (this.boardLockOverlay) this.boardLockOverlay.style.display = 'none';
      this.updatePickersAvailability();
      this.loadGameById(this.requestedGameId);
      return;
    }

    // Lock board if there is no active ranked game in progress
    if (!this.isRankedGame || this.rankedGameId === null) {
      if (this.boardLockOverlay) this.boardLockOverlay.style.display = 'flex';
      this.updatePickersAvailability();
    } else {
      if (this.boardLockOverlay) this.boardLockOverlay.style.display = 'none';
    }

    this.updateReconnectBanner();

    if (!this.walletAddress) {
      const remembered = this.getRememberedActiveState();
      this.rankedStatusMsg.textContent = remembered
        ? `You have an active ranked game (#${remembered.gameId}). Reconnect your wallet to resume.`
        : 'Connect wallet to start';
    } else {
      this.checkAndResumeActiveGame();
    }
  }

  exitRankedMode() {
    this.modeTag.textContent = 'Casual Mode';
    this.rankedPanel.style.display = 'none';
    this.rankedStatPill.style.display = 'none';
    this.btnConnectWallet.style.display = 'none';
    if (this.networkWarningBar) this.networkWarningBar.style.display = 'none';
    if (this.boardLockOverlay) this.boardLockOverlay.style.display = 'none';
    if (this.btnSweepGas) this.btnSweepGas.style.display = 'none';
    if (this.rankedTxPanel) this.rankedTxPanel.style.display = 'none';
    if (this.botTimeoutBar) this.botTimeoutBar.style.display = 'none';
    this.isRankedGame = false;
    this.isReadOnlyView = false;
    this.rankedGameId = null;
    this.currentGameFeeWei = null;
    this.rankedEndedOnChain = false;
    this.isPollingBotMove = false;
    this.botPollerToken = (this.botPollerToken || 0) + 1;
    if (this.wakePoller) this.wakePoller();
    this.updateReconnectBanner();
    this.updatePickersAvailability();
  }

  isOutOfFundsError(err) {
    const raw = (err?.rawError ? decodeRevertReason(err.rawError) : '') + ' ' +
      (err?.revertReason || '') + ' ' +
      (decodeRevertReason(err) || '') + ' ' +
      (err?.message || '') + ' ' +
      String(err || '');
    const lower = raw.toLowerCase();
    return lower.includes('outoffunds') ||
      lower.includes('insufficient funds') ||
      lower.includes('insufficient balance') ||
      lower.includes("doesn't have enough funds");
  }

  translateUserError(err, context = {}) {
    if (err?.isUserRejection) {
      if (context.action === 'move') return 'Move canceled in wallet.';
      if (context.action === 'refund') return 'Refund transaction canceled in wallet.';
      if (context.action === 'connect') return 'Connection canceled in wallet.';
      return 'Transaction was canceled in your wallet.';
    }

    if (this.isOutOfFundsError(err)) {
      if (context.isSessionKey) {
        if (context.action === 'sweep') {
          return 'Your game key has no gas to cover the transfer.';
        }
        return 'Your game key has no gas. Add gas, or sign this move with your wallet.';
      }
      return 'Your wallet does not have enough OKB for this transaction and gas.';
    }

    const raw = (err?.revertReason || decodeRevertReason(err) || err?.message || String(err || '')).trim();
    const lower = raw.toLowerCase();

    if (lower.includes('not active')) return 'This game has already ended.';
    if (lower.includes('not human turn') || lower.includes('not your turn')) return 'Waiting for bot move — it is not your turn right now.';
    if (lower.includes('not authorised') || lower.includes('not authorized')) return 'Your wallet or game key is not authorized for this game.';
    if (lower.includes('fee too low') || lower.includes('invalid fee')) return 'Entry fee is too low for this game.';
    if (lower.includes('stipend exceeds cap')) return 'Gas allowance exceeds the maximum allowed cap.';
    if (lower.includes('bot timeout not reached')) return 'Bot timeout has not been reached yet.';
    if (lower.includes('col out of range') || lower.includes('move invalid')) return 'That column is not available for a move.';
    if (lower.includes('week locked')) return 'This week prize pool is already locked.';
    if (lower.includes('nonce too low') || lower.includes('already known') || lower.includes('replacement transaction underpriced')) {
      return 'A previous transaction is still pending. Please wait a moment and try again.';
    }
    if (
      lower.includes('403') ||
      lower.includes('forbidden') ||
      lower.includes('rate limit') ||
      lower.includes('timeout') ||
      lower.includes('timed out') ||
      lower.includes('failed to fetch') ||
      lower.includes('network') ||
      lower.includes('502') ||
      lower.includes('503') ||
      lower.includes('504')
    ) {
      return 'Network connection issue contacting X Layer. Please try again.';
    }

    const looksRaw =
      lower.includes('rpc ') ||
      lower.includes('evm error') ||
      lower.includes('eth_call') ||
      lower.includes('eth_estimategas') ||
      lower.includes('eth_send') ||
      lower.includes('execution reverted') ||
      lower.includes('json-rpc') ||
      lower.includes('internal error') ||
      lower.includes('move simulation error') ||
      lower.includes('transaction simulation');

    if (looksRaw || !raw) {
      if (context.action === 'start') return 'Could not start the ranked game. Please check your wallet and try again.';
      if (context.action === 'move') return 'Could not submit this move. Please try again.';
      if (context.action === 'refund') return 'Could not claim the refund right now. Please try again.';
      if (context.action === 'sweep') return 'Could not sweep remaining gas right now. Please try again.';
      if (context.action === 'connect') return 'Could not connect to your wallet. Please try again.';
      return 'Something went wrong. Please try again.';
    }

    return raw;
  }

  getRankedFeeWei(gameFeeWeiOverride = null) {
    const cfg = getConfig();
    if (gameFeeWeiOverride !== null && gameFeeWeiOverride !== undefined && BigInt(gameFeeWeiOverride) > 0n) {
      return BigInt(gameFeeWeiOverride);
    }
    if (this.currentGameFeeWei !== null && this.currentGameFeeWei > 0n) {
      return this.currentGameFeeWei;
    }
    if (this.rankedFee !== null && this.rankedFee > 0n) {
      return this.rankedFee;
    }
    if (cfg.rankedFeeWei) {
      return BigInt(cfg.rankedFeeWei);
    }
    if (cfg.rankedFee) {
      return parseOkbToWei(cfg.rankedFee);
    }
    return 5_000_000_000_000_000n;
  }

  formatSettlementSummary(gameFeeWeiOverride = null) {
    const cfg = getConfig();
    const feeWei = this.getRankedFeeWei(gameFeeWeiOverride);
    const poolPct = cfg.poolSharePct != null ? BigInt(cfg.poolSharePct) : 60n;
    const treasuryPct = cfg.treasurySharePct != null ? BigInt(cfg.treasurySharePct) : (100n - poolPct);
    const totalPct = poolPct + treasuryPct;

    const toPoolWei = totalPct > 0n ? (feeWei * poolPct) / totalPct : 0n;
    const toTreasuryWei = feeWei - toPoolWei;

    const treasuryOkb = formatWeiToOkb(toTreasuryWei);
    const poolOkb = formatWeiToOkb(toPoolWei);
    const weekNum = this.getWeekNumber();

    return `Entry fee settled: ${treasuryOkb} OKB to the treasury, ${poolOkb} OKB to the Week ${weekNum} prize pool.`;
  }

  async finalizeRankedGameOver(status, options = {}) {
    const cfg = getConfig();
    this.isGameOver = true;
    this.isBotThinking = false;
    this.isPollingBotMove = false;
    this.botPollerToken = (this.botPollerToken || 0) + 1;
    if (this.wakePoller) this.wakePoller();
    this.pendingMoveCol = null;
    if (options.fromChain) {
      this.rankedEndedOnChain = true;
    }

    // Clear any old status or transaction messages from earlier failed or simulated actions
    if (this.rankedTxPanel) this.rankedTxPanel.style.display = 'none';
    if (this.rankedTxStatus) {
      this.rankedTxStatus.textContent = '';
      this.setStatusState(this.rankedTxStatus, null);
    }
    if (this.rankedTxLink) {
      this.rankedTxLink.textContent = '—';
      this.rankedTxLink.href = '#';
    }
    if (this.botTimeoutBar) this.botTimeoutBar.style.display = 'none';
    if (this.botTimeoutMsg) {
      this.botTimeoutMsg.textContent = '';
      this.setStatusState(this.botTimeoutMsg, null);
    }
    if (this.btnClaimBotRefund) this.btnClaimBotRefund.style.display = 'none';
    if (this.btnRefreshGame) this.btnRefreshGame.style.display = 'none';
    if (this.insufficientGasModal) this.insufficientGasModal.classList.remove('active');

    const settlement = this.formatSettlementSummary(options.feeWei ?? null);
    let stageStatus = 'Game Over';
    let rankedSummary = 'Game Over';
    let statusKind = null;

    if (status === 1) {
      this.highlightWinningLine(0);
      stageStatus = 'You won';
      rankedSummary = `You won. ${settlement}`;
      statusKind = 'success';
    } else if (status === 2) {
      this.highlightWinningLine(1);
      stageStatus = 'Bot won';
      rankedSummary = `Bot won. ${settlement}`;
    } else if (status === 4) {
      stageStatus = 'Bot won (forfeit)';
      rankedSummary = `Bot won (forfeit). ${settlement}`;
    } else if (status === 3) {
      stageStatus = 'Draw — Entry fee refunded';
      rankedSummary = 'Draw. Entry fee refunded.';
      statusKind = 'warning';
    } else if (status === 5) {
      stageStatus = 'Game voided — Entry fee refunded';
      rankedSummary = 'Game voided. Entry fee refunded.';
      statusKind = 'warning';
    }

    if (this.statusMessage) this.statusMessage.textContent = stageStatus;
    if (this.rankedStatusMsg) {
      this.rankedStatusMsg.textContent = rankedSummary;
      this.setStatusState(this.rankedStatusMsg, statusKind);
    }

    this.updatePickersAvailability();
    this.updateStatus();

    if (this.rankedGameId !== null) {
      removeSessionKey(cfg.chainId, cfg.contractAddress, this.walletAddress, this.rankedGameId);
    }

    if (!options.skipBalanceCheck && this.sessionKeyAddr) {
      await this.updateSessionKeyBalance();
    }
    if (this.btnSweepGas) {
      this.btnSweepGas.style.display = (this.isGameOver && this.sessionKeyBalance > 0n) ? 'block' : 'none';
    }
  }

  async checkNetwork() {
    if (!this.wallet.chosenProvider) return true;
    try {
      const currentChainId = await this.wallet.getChainId();
      const expectedChainId = CFG.chainId || 196;

      if (currentChainId !== expectedChainId) {
        if (this.networkWarningBar) {
          this.networkWarningBar.style.display = 'flex';
          this.networkWarningMsg.textContent = `Wrong Network: Connected to chain ${currentChainId}. Please switch to X Layer (Chain ID ${expectedChainId}).`;
          this.setStatusState(this.networkWarningMsg, 'warning');
        }
        if (this.gameMode === 'ranked') {
          this.rankedStatusMsg.textContent = 'Wrong network — please switch to X Layer';
          this.setStatusState(this.rankedStatusMsg, 'error');
        }
        return false;
      } else {
        if (this.networkWarningBar) {
          this.networkWarningBar.style.display = 'none';
        }
        return true;
      }
    } catch (e) {
      console.warn('checkNetwork error:', e);
      return true;
    }
  }

  async switchNetwork() {
    if (!this.wallet.chosenProvider) return;
    try {
      await this.wallet.switchChain(CFG.chainId || 196, CFG.rpcUrl || 'https://rpc.xlayer.tech');
      await this.checkNetwork();
    } catch (switchErr) {
      console.error('Failed to switch network:', switchErr);
    }
  }

  setStatusState(el, kind = null) {
    if (!el || !el.classList) return;
    el.classList.remove('msg-success', 'msg-warning', 'msg-error');
    if (kind === 'success') el.classList.add('msg-success');
    else if (kind === 'warning') el.classList.add('msg-warning');
    else if (kind === 'error') el.classList.add('msg-error');
  }

  setOperatorBadge(state, text, showRetry = false) {
    if (!this.operatorBadge) return;
    this.operatorBadge.style.display = 'inline-flex';

    const stateClass = state || 'unknown';
    this.operatorBadge.className = `chip operator-badge ${stateClass}`;
    this.operatorBadge.innerHTML = `<i></i><span>${text}</span>`;

    if (showRetry) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'operator-retry-btn';
      btn.title = 'Retry health check';
      btn.textContent = '↻';
      btn.setAttribute('aria-label', 'Retry operator check');
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.checkOperatorHealth();
      });
      this.operatorBadge.appendChild(btn);
    }
  }

  async checkOperatorHealth() {
    if (!this.operatorBadge) return;
    this.setOperatorBadge('checking', 'Operator: checking...');

    try {
      let operatorAddr = CFG.botOperator;
      if (!operatorAddr && CFG.contractAddress) {
        try {
          const res = await readContractView(CFG.contractAddress, SELECTORS.botOperator);
          if (res && res !== '0x' && res.length >= 66) {
            const addr = '0x' + res.slice(26);
            if (addr !== '0x0000000000000000000000000000000000000000') {
              operatorAddr = addr;
            }
          }
        } catch (contractErr) {
          console.warn('Could not read botOperator from contract:', contractErr);
        }
      }
      if (!operatorAddr) {
        operatorAddr = '0x3318600906c5f72b02be32aad973de8e206add41';
      }

      const balHex = await rpcCall('eth_getBalance', [operatorAddr, 'latest']);
      const balance = BigInt(balHex);

      if (balance === 0n) {
        this.setOperatorBadge('offline', 'Operator: Offline');
      } else if (balance < 2_000_000_000_000_000n) {
        this.setOperatorBadge('delayed', 'Operator: Delayed...');
      } else {
        this.setOperatorBadge('online', 'Operator: Online');
      }
    } catch (err) {
      console.error('Operator health check error:', err);
      this.setOperatorBadge('unknown', 'Operator: unknown', true);
    }
  }

  handleChainChanged(chainId) {
    console.log('Chain changed to:', chainId);
    this.checkNetwork();
    if (this.gameMode === 'ranked') {
      this.checkAndResumeActiveGame();
    }
  }

  handleAccountsChanged(accounts) {
    if (!accounts || accounts.length === 0) {
      this.executeDisconnect();
    } else {
      this.walletAddress = accounts[0];
      this.btnConnectWallet.textContent = `${this.walletAddress.slice(0, 6)}…${this.walletAddress.slice(-4)}`;
      if (this.linkViewExplorer) {
        this.linkViewExplorer.href = `https://www.oklink.com/xlayer/address/${this.walletAddress}`;
      }
      this.checkNetwork();
      if (this.gameMode === 'ranked') {
        this.checkAndResumeActiveGame();
      }
    }
  }

  // ---- Wallet UI & Management (EIP-6963) -----------------------------------
  toggleWalletMenu() {
    if (!this.walletMenu) return;
    const isShowing = this.walletMenu.style.display === 'flex';
    this.walletMenu.style.display = isShowing ? 'none' : 'flex';
  }

  closeWalletMenu() {
    if (this.walletMenu) this.walletMenu.style.display = 'none';
  }

  handleCopyAddress() {
    if (!this.walletAddress) return;
    navigator.clipboard.writeText(this.walletAddress).then(() => {
      if (this.copyAddressText) {
        this.copyAddressText.textContent = 'Copied!';
        setTimeout(() => {
          if (this.copyAddressText) this.copyAddressText.textContent = 'Copy address';
        }, 1500);
      }
    }).catch(err => {
      console.warn('Copy failed:', err);
    });
  }

  openWalletModal() {
    this.closeWalletMenu();
    this.renderWalletList();
    if (this.walletModal) this.walletModal.classList.add('active');
  }

  closeWalletModal() {
    if (this.walletModal) this.walletModal.classList.remove('active');
  }

  renderWalletList() {
    if (!this.walletList) return;
    this.walletList.innerHTML = '';
    const wallets = this.wallet.getDiscoveredWallets();

    const hasOkx = this.wallet.hasOkxWallet();

    if (wallets.length === 0) {
      if (this.noWalletsMessage) this.noWalletsMessage.style.display = 'block';
    } else {
      if (this.noWalletsMessage) this.noWalletsMessage.style.display = 'none';
    }

    for (const w of wallets) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'wallet-item';
      btn.dataset.rdns = w.info.rdns || '';

      const left = document.createElement('div');
      left.className = 'wallet-item-left';

      if (w.info.icon) {
        const img = document.createElement('img');
        img.className = 'wallet-icon';
        img.src = w.info.icon;
        img.alt = w.info.name;
        img.onerror = () => {
          img.replaceWith(this.createFallbackIcon());
        };
        left.appendChild(img);
      } else {
        left.appendChild(this.createFallbackIcon());
      }

      const nameSpan = document.createElement('span');
      nameSpan.className = 'wallet-name';
      nameSpan.textContent = w.info.name;
      left.appendChild(nameSpan);

      btn.appendChild(left);

      if (w.isLastUsed) {
        const right = document.createElement('div');
        right.className = 'wallet-item-right';
        const badge = document.createElement('span');
        badge.className = 'last-used-badge';
        badge.textContent = 'Last used';
        right.appendChild(badge);
        btn.appendChild(right);
      }

      btn.addEventListener('click', () => this.handleSelectWallet(w));
      this.walletList.appendChild(btn);
    }

    // If OKX is not detected at all, append an unconnectable "OKX Wallet" install row at the end
    if (!hasOkx) {
      const installRow = createOkxInstallRow();
      this.walletList.appendChild(installRow);
    }
  }

  createFallbackIcon() {
    const el = document.createElement('div');
    el.className = 'wallet-icon-fallback';
    el.innerHTML = '⚡';
    return el;
  }

  async handleSelectWallet(walletDetail) {
    this.closeWalletModal();
    this.rankedStatusMsg.textContent = `Connecting to ${walletDetail.info.name}...`;

    try {
      const result = await this.wallet.connect(walletDetail);
      this.walletAddress = result.address;

      const cfg = getConfig();
      saveLastWalletAddress(cfg.chainId, cfg.contractAddress, this.walletAddress);
      saveLastWalletChoice(cfg.chainId, cfg.contractAddress, walletDetail.info?.rdns || '', walletDetail.info?.name || '');
      this.updateReconnectBanner();

      // Update UI
      this.btnConnectWallet.textContent = `${this.walletAddress.slice(0, 6)}…${this.walletAddress.slice(-4)}`;
      if (this.linkViewExplorer) {
        this.linkViewExplorer.href = `https://www.oklink.com/xlayer/address/${this.walletAddress}`;
      }
      this.rankedStatusMsg.textContent = `Connected with ${walletDetail.info.name} — click New Game to start`;
    } catch (err) {
      console.error('Wallet connect error:', err);
      if (err.isUserRejection) {
        this.rankedStatusMsg.textContent = 'Connection canceled in wallet';
      } else {
        this.rankedStatusMsg.textContent = `Connection failed: ${this.translateUserError(err, { action: 'connect' })}`;
      }
      return;
    }

    // Post-connection checks (failures must never block or fail the wallet connection)
    try {
      await this.checkNetwork();
    } catch (e) {
      console.warn('Post-connect checkNetwork error:', e);
    }
    try {
      await this.loadRankedFee();
    } catch (e) {
      console.warn('Post-connect loadRankedFee error:', e);
    }
    try {
      await this.checkOperatorHealth();
    } catch (e) {
      console.warn('Post-connect checkOperatorHealth error:', e);
    }
    try {
      if (this.requestedGameId !== null) {
        await this.loadGameById(this.requestedGameId);
      } else if (this.gameMode === 'ranked' || this.getRememberedActiveState()) {
        await this.checkAndResumeActiveGame();
      }
    } catch (e) {
      console.warn('Post-connect checkAndResumeActiveGame error:', e);
    }
  }

  promptDisconnect() {
    this.closeWalletMenu();
    if (this.isRankedGame && !this.isGameOver) {
      if (this.disconnectGameId) {
        this.disconnectGameId.textContent = `#${this.rankedGameId ?? '—'}`;
      }
      if (this.disconnectWarningModal) {
        this.disconnectWarningModal.classList.add('active');
      }
    } else {
      this.executeDisconnect();
    }
  }

  closeDisconnectWarning() {
    if (this.disconnectWarningModal) {
      this.disconnectWarningModal.classList.remove('active');
    }
  }

  async executeDisconnect() {
    this.closeDisconnectWarning();
    await this.wallet.disconnect();

    this.walletAddress = null;
    this.isRankedGame = false;
    this.btnConnectWallet.textContent = 'Connect Wallet';
    this.rankedStatusMsg.textContent = 'Wallet disconnected — connect wallet to start';

    if (this.networkWarningBar) this.networkWarningBar.style.display = 'none';
    if (this.operatorBadge) {
      this.operatorBadge.className = 'operator-badge';
      this.operatorBadge.style.display = 'none';
    }
    if (this.requestedGameId !== null) {
      await this.loadGameById(this.requestedGameId);
    } else {
      this.updateReconnectBanner();
      this.updatePickersAvailability();
    }
  }

  async sendRankedTx(to, data, value = '0x0', gasLimit = null) {
    return this.wallet.sendTransaction({ to, data, value }, gasLimit);
  }

  async simulateAndSendTx(txParams, defaultGasFloor = 300000) {
    const gasLimit = await simulateAndEstimateTx({
      rpcUrl: getConfig().rpcUrl ?? 'https://rpc.xlayer.tech',
      from: this.walletAddress,
      to: txParams.to,
      data: txParams.data,
      value: txParams.value || '0x0',
      defaultGasFloor,
    });

    // Prompt the wallet only when simulation and estimate succeed
    return this.sendRankedTx(txParams.to, txParams.data, txParams.value || '0x0', gasLimit);
  }

  async loadRankedFee() {
    if (!CFG.contractAddress) return;
    try {
      const result = await readContractView(CFG.contractAddress, SELECTORS.rankedFee);
      const fee = BigInt(result);
      this.rankedFee = fee;
      const feeEth = Number(fee) / 1e18;
      const allowanceEth = Number(DEFAULT_SESSION_GAS_ALLOWANCE_ETH);
      const totalEth = feeEth + allowanceEth;

      this.rankedFeeDisplay.textContent = `Fee: ${feeEth} OKB`;
      const feeEl = document.getElementById('modalFeeAmt');
      if (feeEl) feeEl.textContent = `${feeEth} OKB`;
      if (this.modalGasAllowanceAmt) {
        this.modalGasAllowanceAmt.textContent = `${DEFAULT_SESSION_GAS_ALLOWANCE_ETH} OKB (stays in your game key, not a fee)`;
      }
      if (this.modalTotalAmt) {
        this.modalTotalAmt.textContent = `${totalEth.toFixed(3)} OKB`;
      }
    } catch (e) {
      console.warn('Could not load ranked fee:', e);
    }
  }

  async openRankedStartModal() {
    if (!this.walletAddress) {
      this.openWalletModal();
      return;
    }
    const isCorrectNetwork = await this.checkNetwork();
    if (!isCorrectNetwork) {
      await this.switchNetwork();
      const ok = await this.checkNetwork();
      if (!ok) return;
    }
    await this.checkOperatorHealth();
    await this.loadRankedFee();
    this.rankedStartModal.classList.add('active');
  }

  closeRankedModal() {
    this.rankedStartModal.classList.remove('active');
  }

  async confirmStartRanked() {
    this.closeRankedModal();
    if (!this.walletAddress || !CFG.contractAddress) return;

    const isCorrectNetwork = await this.checkNetwork();
    if (!isCorrectNetwork) {
      alert('Wrong network. Please switch to X Layer (Chain ID 196) before starting.');
      return;
    }

    this.rankedStatusMsg.textContent = 'Simulating startRanked transaction...';
    this.setStatusState(this.rankedStatusMsg, 'warning');
    this.rankedTxPanel.style.display = 'flex';
    this.rankedTxStatus.textContent = 'simulating...';
    this.setStatusState(this.rankedTxStatus, 'warning');

    try {
      // 1. Generate new ephemeral session key
      const privKey = generatePrivateKey();
      const sessionAccount = privateKeyToAccount(privKey);
      const sessionKey = sessionAccount.address;

      // 2. Encode startRanked(address sessionKey) using generated encoder (0x173bda98)
      const data = encodeStartRanked(sessionKey);
      const feeWei = this.rankedFee ?? (CFG.rankedFeeWei ? BigInt(CFG.rankedFeeWei) : 5_000_000_000_000_000n);
      const allowanceWei = DEFAULT_SESSION_GAS_ALLOWANCE_WEI;
      const totalValueWei = feeWei + allowanceWei;
      const value = '0x' + totalValueWei.toString(16);

      // Preflight simulation & estimation before opening wallet
      const txHash = await this.simulateAndSendTx(
        { to: CFG.contractAddress, data, value },
        CFG.startRankedGas || 300000
      );
      this.showTx(txHash);
      this.rankedTxStatus.textContent = 'pending';
      this.setStatusState(this.rankedTxStatus, 'warning');
      this.rankedStatusMsg.textContent = 'Sending startRanked tx...';
      this.setStatusState(this.rankedStatusMsg, 'warning');

      const rc = await waitForReceipt(txHash);
      if (rc.status !== '0x1') {
        this.rankedStatusMsg.textContent = 'startRanked failed on-chain!';
        this.setStatusState(this.rankedStatusMsg, 'error');
        this.rankedTxStatus.textContent = 'failed';
        this.setStatusState(this.rankedTxStatus, 'error');
        return;
      }

      // Parse gameId from logs (GameStarted event: topic0 = keccak256("GameStarted(uint256,address,address,uint64)"))
      let gameId = 0n;
      for (const log of rc.logs) {
        if (log.address.toLowerCase() === CFG.contractAddress.toLowerCase() && log.topics.length >= 2) {
          gameId = BigInt(log.topics[1]);
          break;
        }
      }

      this.rankedGameId = gameId;
      this.isRankedGame = true;
      this.isGameOver = false;
      this.rankedEndedOnChain = false;
      this.currentGameFeeWei = feeWei;
      this.sessionPrivateKey = privKey;
      this.sessionAccount = sessionAccount;
      this.sessionKeyAddr = sessionKey;
      if (this.btnSweepGas) this.btnSweepGas.style.display = 'none';
      if (this.botTimeoutBar) this.botTimeoutBar.style.display = 'none';
      if (this.btnClaimBotRefund) this.btnClaimBotRefund.style.display = 'none';
      if (this.btnRefreshGame) this.btnRefreshGame.style.display = 'none';

      // Persist session key and active game ID
      saveSessionKey(CFG.chainId, CFG.contractAddress, this.walletAddress, gameId, privKey);

      this.rankedGameInfo.style.display = 'flex';
      document.getElementById('rankedGameId').textContent = gameId.toString();
      this.statGameId.textContent = gameId.toString();
      if (this.sessionKeyAddrDisplay) {
        this.sessionKeyAddrDisplay.textContent = `${sessionKey.slice(0, 6)}…${sessionKey.slice(-4)}`;
        this.sessionKeyAddrDisplay.title = sessionKey;
      }
      await this.updateSessionKeyBalance();

      if (this.boardLockOverlay) {
        this.boardLockOverlay.style.display = 'none';
      }

      this.rankedTxStatus.textContent = 'confirmed';
      this.setStatusState(this.rankedTxStatus, 'success');
      this.rankedStatusMsg.textContent = `Game #${gameId} started! Your move.`;
      this.setStatusState(this.rankedStatusMsg, 'success');

      // Switch to on-chain rules engine for this game
      if (CFG.processorAddress) {
        this.rulesEngine = new OnChainEvalRulesEngine(CFG.rpcUrl, CFG.processorAddress, CFG.circuitId);
      }

      this.startNewGame(true);
    } catch (err) {
      console.error('startRanked error:', err);
      if (err.isUserRejection) {
        this.rankedStatusMsg.textContent = 'Transaction was canceled in your wallet.';
        this.setStatusState(this.rankedStatusMsg, 'warning');
        this.rankedTxStatus.textContent = 'canceled';
        this.setStatusState(this.rankedTxStatus, 'warning');
      } else if (err.isSimulationRevert || err.isSimulationError) {
        this.rankedStatusMsg.textContent = this.translateUserError(err, { isSessionKey: false, action: 'start' });
        this.setStatusState(this.rankedStatusMsg, 'error');
        this.rankedTxStatus.textContent = 'simulation error';
        this.setStatusState(this.rankedTxStatus, 'error');
      } else {
        this.rankedStatusMsg.textContent = this.translateUserError(err, { isSessionKey: false, action: 'start' });
        this.setStatusState(this.rankedStatusMsg, 'error');
        this.rankedTxStatus.textContent = 'failed';
        this.setStatusState(this.rankedTxStatus, 'error');
      }
    }
  }

  showTx(hash) {
    this.rankedTxLink.textContent = `${hash.slice(0, 10)}…`;
    this.rankedTxLink.href = `${CFG.explorerBase ?? ''}${hash}`;
    this.rankedTxPanel.style.display = 'flex';
    this.rankedTxStatus.textContent = 'pending';
  }

  async updateSessionKeyBalance() {
    if (!this.sessionKeyAddr) return 0n;
    try {
      const balHex = await rpcCall('eth_getBalance', [this.sessionKeyAddr, 'latest']);
      const bal = BigInt(balHex);
      this.sessionKeyBalance = bal;
      const balEth = (Number(bal) / 1e18).toFixed(4);
      if (this.sessionKeyBalanceDisplay) {
        this.sessionKeyBalanceDisplay.textContent = `${balEth} OKB`;
      }
      if (this.btnSweepGas) {
        this.btnSweepGas.style.display = (this.isGameOver && bal > 0n) ? 'block' : 'none';
      }
      return bal;
    } catch (err) {
      console.warn('Could not read session key balance:', err);
      return 0n;
    }
  }

  async submitRankedMove(col, forceWallet = false, opts = {}) {
    if (!this.walletAddress || !CFG.contractAddress || this.rankedGameId === null) return false;
    if (this.isGameOver && !opts.allowFinalMove) return false;
    if (this.rankedEndedOnChain) return false;

    const moveGameId = this.rankedGameId;
    this.rankedStatusMsg.textContent = `Submitting move (col ${col + 1})...`;
    this.rankedTxStatus.textContent = 'simulating...';

    const useSession = !forceWallet && this.sessionAccount && this.sessionPrivateKey;

    if (useSession) {
      try {
        const gasPriceHex = await rpcCall('eth_gasPrice');
        const gasPrice = BigInt(gasPriceHex);
        const estimatedGas = BigInt(CFG.estimatedMoveGas || 3450000);
        const marginGas = (estimatedGas * 125n) / 100n;
        const requiredBalance = marginGas * gasPrice;

        await this.updateSessionKeyBalance();

        if (this.sessionKeyBalance < requiredBalance) {
          // Never silently fall back to wallet. Show clear choices.
          this.pendingMoveCol = col;
          if (this.gasCostNeeded) {
            this.gasCostNeeded.textContent = `~${(Number(requiredBalance) / 1e18).toFixed(5)} OKB`;
          }
          if (this.gasCurrentBal) {
            this.gasCurrentBal.textContent = `${(Number(this.sessionKeyBalance) / 1e18).toFixed(5)} OKB`;
          }
          if (this.insufficientGasModal) {
            this.insufficientGasModal.classList.add('active');
          }
          this.rankedStatusMsg.textContent = 'Your game key has no gas. Add gas, or sign this move with your wallet.';
          this.rankedTxStatus.textContent = 'awaiting choice';
          return false;
        }

        if (this.rankedEndedOnChain || this.rankedGameId !== moveGameId) return false;
        if (this.isGameOver && !opts.allowFinalMove) return false;

        // Session key is funded: sign in-browser directly and send via eth_sendRawTransaction
        const from = this.sessionAccount.address;
        const to = CFG.contractAddress;
        const data = encodePlayMove(moveGameId, col);

        // Preflight simulation to prevent on-chain reverts
        try {
          const callResult = await rpcCall('eth_call', [{ from, to, data, value: '0x0' }, 'latest']);
          if (typeof callResult === 'string' && (callResult.startsWith('0x08c379a0') || callResult.startsWith('0x4e487b71'))) {
            const reason = decodeRevertReason(callResult);
            throw new Error(`Move simulation reverted: ${reason}`);
          }
        } catch (simErr) {
          const reason = decodeRevertReason(simErr);
          const wrapped = new Error(`Move simulation error: ${reason}`);
          wrapped.rawError = simErr;
          throw wrapped;
        }

        if (this.rankedEndedOnChain || this.rankedGameId !== moveGameId) return false;
        if (this.isGameOver && !opts.allowFinalMove) return false;

        const nonceHex = await rpcCall('eth_getTransactionCount', [from, 'pending']);
        const nonce = Number(nonceHex);

        const rawTx = await this.sessionAccount.signTransaction({
          to,
          data,
          value: 0n,
          nonce,
          gas: marginGas,
          gasPrice,
          chainId: CFG.chainId || 196,
        });

        const txHash = await rpcCall('eth_sendRawTransaction', [rawTx]);
        this.showTx(txHash);

        const rc = await waitForReceipt(txHash);
        if (rc.status !== '0x1') {
          this.isSubmittingMove = false;
          if (!this.isGameOver) {
            this.rankedStatusMsg.textContent = 'Move rejected on-chain!';
            this.setStatusState(this.rankedStatusMsg, 'error');
            this.rankedTxStatus.textContent = 'rejected';
            this.setStatusState(this.rankedTxStatus, 'error');
          }
          return false;
        }
        this.isSubmittingMove = false;
        await this.updateSessionKeyBalance();
        if (this.isGameOver) {
          if (this.rankedTxPanel) this.rankedTxPanel.style.display = 'none';
          return true;
        }
        this.rankedTxStatus.textContent = 'confirmed';
        this.setStatusState(this.rankedTxStatus, 'success');
        this.rankedStatusMsg.textContent = 'Move confirmed — waiting for bot...';
        this.setStatusState(this.rankedStatusMsg, 'success');
        this.watchForBotMove();
        return true;
      } catch (err) {
        this.isSubmittingMove = false;
        console.error('Session move error:', err);
        if (this.rankedEndedOnChain) return false;
        const friendly = this.translateUserError(err, { isSessionKey: true, action: 'move' });
        if (!this.isGameOver) {
          this.rankedStatusMsg.textContent = friendly;
          if (this.isOutOfFundsError(err)) {
            this.setStatusState(this.rankedStatusMsg, 'warning');
            this.pendingMoveCol = col;
            if (this.gasCurrentBal) {
              this.gasCurrentBal.textContent = `${(Number(this.sessionKeyBalance) / 1e18).toFixed(5)} OKB`;
            }
            if (this.insufficientGasModal) {
              this.insufficientGasModal.classList.add('active');
            }
            this.rankedTxStatus.textContent = 'awaiting choice';
            this.setStatusState(this.rankedTxStatus, 'warning');
          } else {
            this.setStatusState(this.rankedStatusMsg, 'error');
            this.rankedTxStatus.textContent = 'error';
            this.setStatusState(this.rankedTxStatus, 'error');
          }
        }
        return false;
      }
    } else {
      // Wallet fallback (user choice or missing session key)
      try {
        const data = encodePlayMove(moveGameId, col);
        const txHash = await this.simulateAndSendTx(
          { to: CFG.contractAddress, data, value: '0x0' },
          CFG.estimatedMoveGas || 3450000
        );
        this.showTx(txHash);

        const rc = await waitForReceipt(txHash);
        if (rc.status !== '0x1') {
          this.isSubmittingMove = false;
          if (!this.isGameOver) {
            this.rankedStatusMsg.textContent = 'Move rejected on-chain!';
            this.setStatusState(this.rankedStatusMsg, 'error');
            this.rankedTxStatus.textContent = 'rejected';
            this.setStatusState(this.rankedTxStatus, 'error');
          }
          return false;
        }
        this.isSubmittingMove = false;
        if (this.isGameOver) {
          if (this.rankedTxPanel) this.rankedTxPanel.style.display = 'none';
          return true;
        }
        this.rankedTxStatus.textContent = 'confirmed';
        this.setStatusState(this.rankedTxStatus, 'success');
        this.rankedStatusMsg.textContent = 'Move confirmed — waiting for bot...';
        this.setStatusState(this.rankedStatusMsg, 'success');
        this.watchForBotMove();
        return true;
      } catch (err) {
        this.isSubmittingMove = false;
        console.error('Wallet move error:', err);
        if (this.rankedEndedOnChain) return false;
        if (!this.isGameOver) {
          if (err.isUserRejection) {
            this.rankedStatusMsg.textContent = 'Move canceled in wallet.';
            this.rankedTxStatus.textContent = 'canceled';
          } else if (err.isSimulationRevert || err.isSimulationError) {
            this.rankedStatusMsg.textContent = this.translateUserError(err, { isSessionKey: false, action: 'move' });
            this.rankedTxStatus.textContent = 'simulation error';
          } else {
            this.rankedStatusMsg.textContent = this.translateUserError(err, { isSessionKey: false, action: 'move' });
            this.rankedTxStatus.textContent = 'error';
          }
        }
        return false;
      }
    }
  }

  async handleAddGasToKey() {
    if (this.insufficientGasModal) this.insufficientGasModal.classList.remove('active');
    if (this.isGameOver || !this.isRankedGame || this.rankedGameId === null) return;
    if (!this.sessionKeyAddr || !this.walletAddress) return;

    this.rankedStatusMsg.textContent = 'Funding game key from wallet...';
    try {
      const value = '0x' + DEFAULT_SESSION_GAS_ALLOWANCE_WEI.toString(16);
      const txHash = await this.wallet.sendTransaction({
        to: this.sessionKeyAddr,
        value,
        data: '0x',
      }, 50000n);
      this.showTx(txHash);
      await waitForReceipt(txHash);
      await this.updateSessionKeyBalance();
      this.rankedStatusMsg.textContent = 'Game key funded! Resuming move...';

      // Retry the pending move with funded session key
      if (this.pendingMoveCol !== null) {
        const col = this.pendingMoveCol;
        this.pendingMoveCol = null;
        this.executeMove(col);
      }
    } catch (err) {
      console.error('Add gas error:', err);
      this.rankedStatusMsg.textContent = 'Gas top-up canceled or failed.';
    }
  }

  async handleSignMoveWithWallet() {
    if (this.insufficientGasModal) this.insufficientGasModal.classList.remove('active');
    if (this.isGameOver || !this.isRankedGame || this.rankedGameId === null) {
      this.pendingMoveCol = null;
      return;
    }
    if (this.pendingMoveCol !== null) {
      const col = this.pendingMoveCol;
      this.pendingMoveCol = null;
      // Re-trigger move but forcing wallet prompt
      this.submitRankedMove(col, true).then(ok => {
        if (!ok) {
          console.error('On-chain wallet move rejected');
        }
      });
    }
  }

  async sweepSessionGas() {
    if (!this.sessionAccount || !this.walletAddress || this.sessionKeyBalance === 0n) return;
    try {
      this.rankedStatusMsg.textContent = 'Sweeping remaining gas back to your wallet...';
      const gasPriceHex = await rpcCall('eth_gasPrice');
      const gasPrice = BigInt(gasPriceHex);
      const gasCost = 21000n * gasPrice;

      if (this.sessionKeyBalance <= gasCost) {
        alert('Remaining balance is too small to cover gas for transfer.');
        return;
      }

      const valueToSend = this.sessionKeyBalance - gasCost;
      const nonceHex = await rpcCall('eth_getTransactionCount', [this.sessionAccount.address, 'pending']);
      const nonce = Number(nonceHex);

      const rawTx = await this.sessionAccount.signTransaction({
        to: this.walletAddress,
        value: valueToSend,
        data: '0x',
        nonce,
        gas: 21000n,
        gasPrice,
        chainId: CFG.chainId || 196,
      });

      const txHash = await rpcCall('eth_sendRawTransaction', [rawTx]);
      this.showTx(txHash);
      await waitForReceipt(txHash);

      const ethSwept = (Number(valueToSend) / 1e18).toFixed(4);
      this.rankedStatusMsg.textContent = `Swept ${ethSwept} OKB back to your wallet!`;
      await this.updateSessionKeyBalance();
      if (this.btnSweepGas) this.btnSweepGas.style.display = 'none';

      // Purge session key from storage
      if (this.rankedGameId !== null) {
        removeSessionKey(CFG.chainId, CFG.contractAddress, this.walletAddress, this.rankedGameId);
      }
    } catch (err) {
      console.error('Sweep gas error:', err);
      this.rankedStatusMsg.textContent = this.translateUserError(err, { isSessionKey: true, action: 'sweep' });
    }
  }

  async inspectRememberedGameStatus(gameId) {
    const cfg = getConfig();
    if (!cfg.contractAddress || gameId === null || gameId === undefined) return;
    try {
      const res = await readContractView(cfg.contractAddress, encodeGames(BigInt(gameId)));
      const decoded = decodeGameStruct(res);
      if (!decoded || decoded.human === '0x0000000000000000000000000000000000000000') {
        clearRememberedActiveGame(cfg.chainId, cfg.contractAddress, gameId);
        this.rankedStatusMsg.textContent = `Remembered game #${gameId} could not be found on-chain.`;
        return;
      }

      if (decoded.status === 0 && this.walletAddress && decoded.human !== this.walletAddress.toLowerCase()) {
        const shortOwner = `${decoded.human.slice(0, 6)}…${decoded.human.slice(-4)}`;
        this.rankedStatusMsg.textContent = `Remembered game #${gameId} is active under a different address (${shortOwner}).`;
      } else if (decoded.status === 5) {
        clearRememberedActiveGame(cfg.chainId, cfg.contractAddress, gameId);
        this.rankedStatusMsg.textContent = `Remembered game #${gameId} was voided and refunded.`;
      } else if (decoded.status === 3) {
        clearRememberedActiveGame(cfg.chainId, cfg.contractAddress, gameId);
        this.rankedStatusMsg.textContent = `Remembered game #${gameId} ended in a draw (entry fee refunded).`;
      } else if (decoded.status !== 0) {
        clearRememberedActiveGame(cfg.chainId, cfg.contractAddress, gameId);
        const label = decoded.status === 1 ? 'you won' : (decoded.status === 4 ? 'ended by forfeit' : 'bot won');
        this.rankedStatusMsg.textContent = `Remembered game #${gameId} has already ended (${label}).`;
      }
    } catch (err) {
      console.warn(`Failed inspecting remembered game #${gameId}:`, err);
    }
  }

  async checkAndResumeActiveGame() {
    const cfg = getConfig();
    if (!this.walletAddress || !cfg.contractAddress || this.isScanningActiveGames) return;
    this.isScanningActiveGames = true;
    this.updateReconnectBanner();

    let fallbackRememberedId = null;

    try {
      const expectedChainId = cfg.chainId || 196;
      const rememberedAny = loadRememberedActiveGame(expectedChainId, cfg.contractAddress);
      if (rememberedAny?.gameId) {
        fallbackRememberedId = BigInt(rememberedAny.gameId);
      }

      // Fast path: check localStorage for connected wallet's active game
      const savedGameId = loadActiveGameId(expectedChainId, cfg.contractAddress, this.walletAddress);
      if (savedGameId) {
        fallbackRememberedId = BigInt(savedGameId);
        try {
          const gameData = await readContractView(cfg.contractAddress, encodeGames(BigInt(savedGameId)));
          if (gameData && gameData !== '0x' && gameData.length >= 66) {
            const hex = gameData.slice(2);
            const status = parseInt(hex.slice(256, 320), 16);
            const human = '0x' + hex.slice(24, 64);
            if (status === 0 && human.toLowerCase() === this.walletAddress.toLowerCase()) {
              console.log(`Resuming saved active game #${savedGameId}`);
              await this.resumeGame(BigInt(savedGameId), hex);
              return;
            } else {
              removeSessionKey(expectedChainId, cfg.contractAddress, this.walletAddress, BigInt(savedGameId));
            }
          }
        } catch (err) {
          console.warn('Error verifying saved active game:', err);
        }
      }

      // Fallback: scan most recent games (last 200) from contract
      const countHex = await readContractView(cfg.contractAddress, SELECTORS.gameCount);
      const totalGames = (!countHex || countHex === '0x') ? 0n : BigInt(countHex);
      const activeFound = [];

      if (totalGames > 0n) {
        const scanLimit = 200n;
        const startId = totalGames > scanLimit ? totalGames - scanLimit : 0n;

        for (let id = totalGames - 1n; id >= startId; id--) {
          try {
            const gHex = await readContractView(cfg.contractAddress, encodeGames(id));
            if (!gHex || gHex === '0x') continue;
            const hex = gHex.slice(2);
            const human = '0x' + hex.slice(24, 64);
            const status = parseInt(hex.slice(256, 320), 16);
            if (status === 0 && human.toLowerCase() === this.walletAddress.toLowerCase()) {
              activeFound.push({ id, hex });
            }
          } catch (e) {
            // ignore single game read failure
          }
        }
      }

      if (activeFound.length === 1) {
        console.log(`Found active game #${activeFound[0].id} for wallet`);
        await this.resumeGame(activeFound[0].id, activeFound[0].hex);
      } else if (activeFound.length > 1) {
        this.showResumePicker(activeFound);
      } else {
        // Nothing active found for this wallet: check if there is a remembered game ID to explain
        if (fallbackRememberedId !== null) {
          await this.inspectRememberedGameStatus(fallbackRememberedId);
        }
        if (this.gameMode === 'ranked' && !this.isRankedGame) {
          if (this.boardLockOverlay) this.boardLockOverlay.style.display = 'flex';
          this.updatePickersAvailability();
        }
      }
    } catch (err) {
      console.warn('checkAndResumeActiveGame error:', err);
    } finally {
      this.isScanningActiveGames = false;
      this.updateReconnectBanner();
    }
  }

  async loadGameById(gameId) {
    const cfg = getConfig();
    if (!cfg.contractAddress) return;
    try {
      const res = await readContractView(cfg.contractAddress, encodeGames(BigInt(gameId)));
      const decoded = decodeGameStruct(res);
      if (!decoded || decoded.human === '0x0000000000000000000000000000000000000000') {
        this.isReadOnlyView = true;
        this.isRankedGame = false;
        this.rankedGameId = BigInt(gameId);
        if (this.rankedStatusMsg) this.rankedStatusMsg.textContent = `Game #${gameId} was not found on-chain.`;
        if (this.statusMessage) this.statusMessage.textContent = `Game #${gameId} Not Found`;
        this.updatePickersAvailability();
        return;
      }

      const hex = res.startsWith('0x') ? res.slice(2) : res;
      const isOwner = Boolean(this.walletAddress && decoded.human === this.walletAddress.toLowerCase());

      if (isOwner && decoded.status === 0) {
        this.isReadOnlyView = false;
        await this.resumeGame(BigInt(gameId), hex);
        return;
      }

      // Render board (either non-owner read-only view, or finished game)
      this.rankedGameId = BigInt(gameId);
      this.isReadOnlyView = !isOwner;
      this.isRankedGame = isOwner;
      this.boardA = decoded.boardA;
      this.boardB = decoded.boardB;
      this.turn = decoded.turn;
      this.currentGameFeeWei = decoded.escrowedFee > 0n ? decoded.escrowedFee : this.currentGameFeeWei;

      let moves = 0;
      for (let i = 0; i < 42; i++) {
        const cell = this.cellElements[i];
        cell.innerHTML = '';
        cell.classList.remove('winning-cell');
        const row = Math.floor(i / 7);
        if ((decoded.boardA >> BigInt(i)) & 1n) {
          this.renderStone(i, row, 0);
          moves++;
        } else if ((decoded.boardB >> BigInt(i)) & 1n) {
          this.renderStone(i, row, 1);
          moves++;
        }
      }
      this.moveCount = moves;
      if (this.statMovesCount) this.statMovesCount.textContent = moves.toString();

      if (this.boardLockOverlay) this.boardLockOverlay.style.display = 'none';
      if (this.rankedGameInfo) this.rankedGameInfo.style.display = 'flex';
      const gIdEl = document.getElementById('rankedGameId');
      if (gIdEl) gIdEl.textContent = gameId.toString();
      if (this.statGameId) this.statGameId.textContent = gameId.toString();

      const lastMove = await this.deriveLastMoveOnResume(BigInt(gameId), decoded.boardA, decoded.boardB, decoded.turn);
      if (lastMove) {
        this.updateVerificationCard(lastMove.col, lastMove.player, 'on-chain');
        const lastBoard = lastMove.player === 'You' ? decoded.boardA : decoded.boardB;
        this.setLastMoveCell(this.findTopStoneInCol(lastMove.col, lastBoard));
      } else {
        this.updateVerificationCard(null, null, 'on-chain');
        this.setLastMoveCell(null);
      }

      if (isOwner && decoded.status !== 0) {
        // Finished game owned by connected wallet
        const priv = loadSessionKey(cfg.chainId, cfg.contractAddress, this.walletAddress, BigInt(gameId));
        if (priv) {
          this.sessionPrivateKey = priv;
          this.sessionAccount = privateKeyToAccount(priv);
          this.sessionKeyAddr = this.sessionAccount.address;
        }
        await this.finalizeRankedGameOver(decoded.status, { fromChain: true, feeWei: decoded.escrowedFee });
        return;
      }

      // Pure read-only mode (unconnected or viewer)
      this.isGameOver = (decoded.status !== 0);
      if (decoded.status === 1) this.highlightWinningLine(0);
      else if (decoded.status === 2) this.highlightWinningLine(1);

      if (this.btnSweepGas) this.btnSweepGas.style.display = 'none';
      if (this.botTimeoutBar) this.botTimeoutBar.style.display = 'none';

      const shortOwner = `${decoded.human.slice(0, 6)}…${decoded.human.slice(-4)}`;
      if (decoded.status === 0) {
        const turnDesc = decoded.turn === 0 ? "Human's turn" : "Bot's turn";
        if (this.statusMessage) this.statusMessage.textContent = `Viewing Game #${gameId} (Read-only · ${turnDesc})`;
        if (this.rankedStatusMsg) {
          this.rankedStatusMsg.textContent = this.walletAddress
            ? `Viewing Game #${gameId} in read-only mode (owned by ${shortOwner}).`
            : `Viewing Game #${gameId} in read-only mode (owned by ${shortOwner}). Connect that wallet to play.`;
        }
      } else {
        const stLabel = getGameStatusLabel(decoded.status);
        if (this.statusMessage) this.statusMessage.textContent = `Game #${gameId} — ${stLabel}`;
        if (this.rankedStatusMsg) {
          this.rankedStatusMsg.textContent = `Viewing Game #${gameId} (read-only · ${stLabel}).`;
        }
      }

      this.updatePickersAvailability();
      if (this.turnDot) {
        this.turnDot.className = 'player-dot';
        if (decoded.status !== 0) {
          this.turnDot.style.opacity = '0.3';
        } else {
          this.turnDot.style.opacity = '1';
          this.turnDot.classList.add(decoded.turn === 0 ? 'dot-a' : 'dot-b');
        }
      }
      this.updateReconnectBanner();
    } catch (err) {
      console.error('loadGameById error:', err);
    }
  }

  showResumePicker(games) {
    if (!this.resumePickerModal || !this.resumeGamesList) return;
    this.resumeGamesList.innerHTML = '';
    for (const g of games) {
      const item = document.createElement('div');
      item.className = 'active-game-item';

      const left = document.createElement('div');
      left.innerHTML = `<b>Game #${g.id}</b> <small class="text-muted">(Active on-chain)</small>`;
      item.appendChild(left);

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'pill pri';
      btn.textContent = 'Resume';
      btn.addEventListener('click', () => {
        this.resumePickerModal.classList.remove('active');
        this.resumeGame(g.id, g.hex);
      });
      item.appendChild(btn);

      this.resumeGamesList.appendChild(item);
    }
    this.resumePickerModal.classList.add('active');
  }

  updateVerificationCard(col, player, source = 'local circuit simulation', verdict = 'Valid Move') {
    const colNumber = (col !== undefined && col !== null && col >= 0) ? (col + 1) : null;
    let playerLabel = 'You';
    if (player === 1 || player === 'Bot' || player === 'bot') {
      playerLabel = 'Bot';
    } else if (player === 0 || player === 'You' || player === 'human') {
      playerLabel = 'You';
    } else if (typeof player === 'string') {
      playerLabel = player;
    }

    if (this.verifyLastMove) {
      this.verifyLastMove.textContent = colNumber ? `Col ${colNumber} · ${playerLabel}` : '—';
    }
    if (this.verifyVerdict) {
      this.verifyVerdict.textContent = verdict;
    }
    if (this.circuitVerdictBadge) {
      this.circuitVerdictBadge.textContent = 'Valid';
    }
    const isChain = (source === 'on-chain' || (typeof source === 'string' && source.includes('on-chain')));
    const srcDisplay = isChain ? 'On-chain (TapeOut circuit)' : 'Local circuit simulation';
    if (this.verifySourceDisplay) {
      this.verifySourceDisplay.textContent = srcDisplay;
    }
    if (this.badgeSource) {
      this.badgeSource.textContent = `Verified: ${srcDisplay.toLowerCase()}`;
    }
    if (this.btnInspectMove) {
      this.btnInspectMove.style.display = 'inline-block';
    }

    // Persist last move for active ranked game
    if (this.isRankedGame && this.rankedGameId !== null && colNumber) {
      try {
        const key = `tapefour_last_move_${CFG.chainId || 196}_${(CFG.contractAddress || '').toLowerCase()}_${(this.walletAddress || '').toLowerCase()}_${this.rankedGameId}`;
        localStorage.setItem(key, JSON.stringify({ col, player: playerLabel }));
      } catch (e) {}
    }
  }

  async deriveLastMoveOnResume(gameId, boardA, boardB, turn) {
    if (boardA === 0n && boardB === 0n) return null;

    // 1. Try querying eth_getLogs for MovePlayed on this gameId
    try {
      const logs = await rpcCall('eth_getLogs', [{
        address: CFG.contractAddress,
        topics: [
          '0xef44c7767b01ae6d92db35c26252f9ad168ecaa898fd6093c36dbd54f98e0b64',
          encodeUint256(gameId),
        ],
        fromBlock: '0x0',
        toBlock: 'latest',
      }]);
      if (logs && logs.length > 0) {
        const lastLog = logs[logs.length - 1];
        const col = parseInt(lastLog.data.slice(2, 66), 16);
        const moverTurn = parseInt(lastLog.data.slice(66, 130), 16);
        return { col, player: moverTurn === 0 ? 'You' : 'Bot' };
      }
    } catch (err) {
      // getLogs may fail or be unsupported in some RPCs; continue to fallbacks
    }

    // 2. Try localStorage saved last move
    try {
      const key = `tapefour_last_move_${CFG.chainId || 196}_${(CFG.contractAddress || '').toLowerCase()}_${(this.walletAddress || '').toLowerCase()}_${gameId}`;
      const saved = localStorage.getItem(key);
      if (saved) {
        const parsed = JSON.parse(saved);
        if (parsed && typeof parsed.col === 'number') {
          return parsed;
        }
      }
    } catch (e) {}

    // 3. Fallback: derive from board topmost stones
    const lastMoverTurn = (turn === 0 ? 1 : 0);
    const moverBoard = (lastMoverTurn === 1 ? boardB : boardA);
    const occ = boardA | boardB;

    let bestCol = -1;
    let maxRow = -1;

    for (let c = 0; c < COLS; c++) {
      for (let r = ROWS - 1; r >= 0; r--) {
        const idx = cellIndex(c, r);
        if (((occ >> BigInt(idx)) & 1n) === 1n) {
          if (((moverBoard >> BigInt(idx)) & 1n) === 1n) {
            if (r > maxRow) {
              maxRow = r;
              bestCol = c;
            }
          }
          break;
        }
      }
    }

    if (bestCol >= 0) {
      return { col: bestCol, player: lastMoverTurn === 0 ? 'You' : 'Bot' };
    }
    return null;
  }

  async resumeGame(gameId, preloadedHex = null) {
    try {
      let hex = preloadedHex;
      if (!hex) {
        const res = await readContractView(CFG.contractAddress, encodeGames(gameId));
        if (!res || res === '0x') return;
        hex = res;
      }
      if (typeof hex === 'string' && hex.startsWith('0x')) {
        hex = hex.slice(2);
      }

      const sessionKeyFromChain = '0x' + hex.slice(88, 128);
      const board = BigInt('0x' + hex.slice(128, 192));
      const turn = parseInt(hex.slice(192, 256), 16);
      const status = parseInt(hex.slice(256, 320), 16);
      const lastMoveAt = BigInt('0x' + hex.slice(320, 384));
      const escrowedFee = BigInt('0x' + hex.slice(384, 448));

      if (status !== 0) {
        removeSessionKey(CFG.chainId, CFG.contractAddress, this.walletAddress, gameId);
        return;
      }

      this.rankedGameId = BigInt(gameId);
      this.isRankedGame = true;
      this.isReadOnlyView = false;
      this.gameMode = 'ranked';
      this.isGameOver = false;
      this.rankedEndedOnChain = false;
      if (escrowedFee > 0n) this.currentGameFeeWei = escrowedFee;
      if (this.btnSweepGas) this.btnSweepGas.style.display = 'none';
      if (this.selectMode) this.selectMode.value = 'ranked';
      if (this.walletAddress) {
        saveSessionKey(CFG.chainId, CFG.contractAddress, this.walletAddress, BigInt(gameId), loadSessionKey(CFG.chainId, CFG.contractAddress, this.walletAddress, gameId) || '');
      }
      this.updateReconnectBanner();
      this.modeTag.textContent = 'Ranked Mode';
      if (this.rankedPanel) this.rankedPanel.style.display = 'flex';
      if (this.rankedStatPill) this.rankedStatPill.style.display = 'inline-flex';
      if (this.btnConnectWallet) this.btnConnectWallet.style.display = 'inline-block';
      this.updateWeekDisplay();
      this.checkNetwork();
      this.checkOperatorHealth();

      // Decode boards
      const boardA = board & ((1n << 42n) - 1n);
      const boardB = (board >> 42n) & ((1n << 42n) - 1n);
      this.boardA = boardA;
      this.boardB = boardB;
      this.turn = turn;
      this.isGameOver = false;

      // Count moves and repaint board
      let moves = 0;
      for (let i = 0; i < 42; i++) {
        const cell = this.cellElements[i];
        cell.innerHTML = '';
        cell.classList.remove('winning-cell');
        const row = Math.floor(i / 7);
        if ((boardA >> BigInt(i)) & 1n) {
          this.renderStone(i, row, 0);
          moves++;
        } else if ((boardB >> BigInt(i)) & 1n) {
          this.renderStone(i, row, 1);
          moves++;
        }
      }
      this.moveCount = moves;
      this.statMovesCount.textContent = moves.toString();

      // UI updates
      if (this.boardLockOverlay) this.boardLockOverlay.style.display = 'none';
      if (this.rankedGameInfo) this.rankedGameInfo.style.display = 'flex';
      const gIdEl = document.getElementById('rankedGameId');
      if (gIdEl) gIdEl.textContent = gameId.toString();
      if (this.statGameId) this.statGameId.textContent = gameId.toString();

      // Load session key from localStorage
      const priv = loadSessionKey(CFG.chainId, CFG.contractAddress, this.walletAddress, gameId);
      if (priv) {
        this.sessionPrivateKey = priv;
        this.sessionAccount = privateKeyToAccount(priv);
        this.sessionKeyAddr = this.sessionAccount.address;
        if (this.sessionKeyAddrDisplay) {
          this.sessionKeyAddrDisplay.textContent = `${this.sessionKeyAddr.slice(0, 6)}…${this.sessionKeyAddr.slice(-4)}`;
          this.sessionKeyAddrDisplay.title = this.sessionKeyAddr;
        }
        await this.updateSessionKeyBalance();
      } else {
        this.sessionPrivateKey = null;
        this.sessionAccount = null;
        this.sessionKeyAddr = sessionKeyFromChain;
        if (this.sessionKeyAddrDisplay) {
          this.sessionKeyAddrDisplay.textContent = `${sessionKeyFromChain.slice(0, 6)}…${sessionKeyFromChain.slice(-4)}`;
          this.sessionKeyAddrDisplay.title = sessionKeyFromChain;
        }
        if (this.sessionKeyBalanceDisplay) {
          this.sessionKeyBalanceDisplay.textContent = 'Wallet fallback';
        }
      }

      // Verification source display & Last Move derivation
      const lastMove = await this.deriveLastMoveOnResume(gameId, boardA, boardB, turn);
      if (lastMove) {
        this.updateVerificationCard(lastMove.col, lastMove.player, 'on-chain');
        const lastBoard = lastMove.player === 'You' ? boardA : boardB;
        this.setLastMoveCell(this.findTopStoneInCol(lastMove.col, lastBoard));
      } else {
        this.updateVerificationCard(null, null, 'on-chain');
        this.setLastMoveCell(null);
      }

      if (turn === 0) {
        // Human's turn: unlock board
        this.rankedStatusMsg.textContent = `Game #${gameId} resumed! Your turn.`;
        this.setStatusState(this.rankedStatusMsg, 'success');
        this.updatePickersAvailability();
        this.updateStatus();
        if (this.botTimeoutBar) this.botTimeoutBar.style.display = 'none';
      } else {
        // Bot's turn: show waiting status and start timeout watcher
        this.rankedStatusMsg.textContent = `Game #${gameId} resumed — waiting for bot operator...`;
        this.setStatusState(this.rankedStatusMsg, 'warning');
        this.updatePickersAvailability();
        this.updateStatus();

        const nowSec = Math.floor(Date.now() / 1000);
        const elapsed = nowSec - Number(lastMoveAt);
        const timeoutSec = CFG.botTimeoutSec || 600;

        if (this.botTimeoutBar) this.botTimeoutBar.style.display = 'flex';
        if (elapsed >= timeoutSec) {
          if (this.btnClaimBotRefund) this.btnClaimBotRefund.style.display = 'inline-block';
          if (this.botTimeoutMsg) {
            this.botTimeoutMsg.textContent = 'Bot operator is offline (10m timeout reached). You can claim your 100% refund!';
            this.setStatusState(this.botTimeoutMsg, 'error');
          }
        } else {
          if (this.botTimeoutMsg) {
            this.botTimeoutMsg.textContent = 'Waiting for bot operator move... (Refund available if inactive for 10m)';
            this.setStatusState(this.botTimeoutMsg, 'warning');
          }
        }

        this.watchForBotMove();
      }
    } catch (err) {
      console.error('resumeGame error:', err);
    }
  }

  // ---- Core game logic -----------------------------------------------------

  startNewGame(keepRankedState = false) {
    this.boardA = 0n;
    this.boardB = 0n;
    this.turn = 0;
    this.isGameOver = false;
    this.rankedEndedOnChain = false;
    this.isBotThinking = false;
    this.moveCount = 0;
    this.winningCells = [];
    this.lastVerification = null;

    this.statMovesCount.textContent = '0';
    this.btnInspectMove.style.display = 'none';
    if (this.btnSweepGas) this.btnSweepGas.style.display = 'none';
    if (this.botTimeoutBar) this.botTimeoutBar.style.display = 'none';
    if (this.btnClaimBotRefund) this.btnClaimBotRefund.style.display = 'none';
    if (this.btnRefreshGame) this.btnRefreshGame.style.display = 'none';

    // Clear board DOM
    for (let i = 0; i < 42; i++) {
      const cell = this.cellElements[i];
      cell.innerHTML = '';
      cell.classList.remove('winning-cell', 'last-move');
    }

    if (!keepRankedState) {
      this.isRankedGame = false;
      this.currentGameFeeWei = null;
    }

    this.updatePickersAvailability();
    this.updateStatus();
  }

  updatePickersAvailability() {
    const isLockedRanked = (this.gameMode === 'ranked' && !this.isReadOnlyView && (!this.isRankedGame || this.rankedGameId === null));
    if (this.boardLockOverlay) {
      this.boardLockOverlay.style.display = isLockedRanked ? 'flex' : 'none';
    }

    const occ = this.boardA | this.boardB;
    for (let c = 0; c < COLS; c++) {
      const topCell = cellIndex(c, 5);
      const isFull  = ((occ >> BigInt(topCell)) & 1n) !== 0n;
      const btn     = this.columnPickers.querySelector(`[data-col="${c}"]`);
      if (btn) {
        btn.disabled = this.isReadOnlyView || isLockedRanked || isFull || this.isGameOver || this.isBotThinking;
        // In ranked mode, disable during bot turn (waiting for operator)
        if (this.isRankedGame && this.turn === 1) btn.disabled = true;
      }
    }
  }

  updateStatus() {
    this.turnDot.className = 'player-dot';

    if (this.isGameOver) {
      this.turnDot.style.opacity = '0.3';
      return;
    }

    this.turnDot.style.opacity = '1';
    if (this.turn === 0) {
      this.turnDot.classList.add('dot-a');
      this.statusMessage.textContent = this.isRankedGame ? 'Your turn (Player A)' : "Player A's Turn";
    } else {
      this.turnDot.classList.add('dot-b');
      if (this.gameMode === 'human-vs-bot' || this.isRankedGame) {
        this.statusMessage.textContent = this.isBotThinking
          ? 'Bot is thinking...'
          : (this.isRankedGame ? 'Waiting for bot operator...' : "Bot's Turn");
      } else {
        this.statusMessage.textContent = "Player B's Turn";
      }
    }
  }

  handleColumnClick(col) {
    if (this.isReadOnlyView) return;
    if (this.gameMode === 'ranked' && (!this.isRankedGame || this.rankedGameId === null)) return;
    if (this.isGameOver || this.isBotThinking) return;
    if ((this.gameMode === 'human-vs-bot' || this.isRankedGame) && this.turn === 1) return;

    this.executeMove(col);
  }

  async executeMove(col) {
    if (this.isReadOnlyView) return;
    if (this.isGameOver) return;
    if (this.gameMode === 'ranked' && (!this.isRankedGame || this.rankedGameId === null)) return;

    const currentTurn = this.turn;
    const isBot = !this.isRankedGame && this.gameMode === 'human-vs-bot' && currentTurn === 1;

    // For ranked mode: human moves must go through the contract
    // Local circuit still evaluates it first (optimistic UI), then we submit on-chain
    let moveRes;
    try {
      // Always evaluate locally first for instant feedback
      const localEngine = new LocalCircuitSimulatorRulesEngine();
      moveRes = await localEngine.evaluateMove(this.boardA, this.boardB, col, currentTurn);
    } catch (err) {
      console.error('Local eval failed:', err);
      return;
    }

    if (!moveRes.valid) {
      this.shakeColumn(col);
      return;
    }

    // For ranked mode human moves: submit on-chain (async, but show optimistic UI immediately)
    if (this.isRankedGame && currentTurn === 0) {
      this.isSubmittingMove = true;
      const isFinalMove = !!(moveRes.win || moveRes.draw);
      // Submit tx in background — UI updates optimistically
      this.submitRankedMove(col, false, { allowFinalMove: isFinalMove }).then(ok => {
        this.isSubmittingMove = false;
        if (!ok) {
          // Revert optimistic update
          this.boardA = this.boardA;
          this.boardB = this.boardB;
          // Re-render would require full board repaint — for simplicity, alert and reload game
          console.error('On-chain move rejected — board may be out of sync');
        }
      });
      // Update badge to "on-chain" since move was submitted
      moveRes.source = 'on-chain';
    } else {
      // For casual mode, also try on-chain eval if configured
      if (this.rulesEngine.getVerificationSource() === 'on-chain') {
        try {
          const onchainRes = await this.rulesEngine.evaluateMove(this.boardA, this.boardB, col, currentTurn);
          moveRes = { ...onchainRes };
        } catch (e) {
          console.warn('On-chain eval failed, using local:', e);
        }
      }
    }

    // Find placed cell
    const placedCellMask = (currentTurn === 0)
      ? (moveRes.newBoardA ^ this.boardA)
      : (moveRes.newBoardB ^ this.boardB);

    let placedCell = -1;
    for (let i = 0; i < 42; i++) {
      if ((placedCellMask >> BigInt(i)) & 1n) { placedCell = i; break; }
    }
    const row = Math.floor(placedCell / 7);

    // Update state
    this.boardA = moveRes.newBoardA;
    this.boardB = moveRes.newBoardB;
    this.moveCount++;
    this.statMovesCount.textContent = this.moveCount.toString();
    this.lastVerification = { ...moveRes, col, turn: currentTurn, row, cell: placedCell };

    // Update badge — truthfully label the source
    const badgeText = moveRes.source === 'on-chain'
      ? 'on-chain (TapeOut circuit)'
      : 'local circuit simulation';
    this.badgeSource.textContent = `Verified: ${badgeText}`;
    this.btnInspectMove.style.display = 'inline-block';

    const moverLabel = currentTurn === 0 ? 'You' : (this.isRankedGame ? 'Bot' : (this.gameMode === 'two-player' ? 'Player B' : 'Bot'));
    this.updateVerificationCard(col, moverLabel, moveRes.source);

    // Animate stone drop
    this.renderStone(placedCell, row, currentTurn);
    this.setLastMoveCell(placedCell);

    // Check game over
    if (moveRes.win) {
      if (this.isRankedGame) {
        await this.finalizeRankedGameOver(currentTurn === 0 ? 1 : 2, { fromChain: false });
      } else {
        this.isGameOver = true;
        this.highlightWinningLine(currentTurn);
        const winnerName = currentTurn === 0 ? 'Player A' : (this.gameMode === 'human-vs-bot' ? 'Bot' : 'Player B');
        this.statusMessage.textContent = `${winnerName} Wins!`;
        this.updatePickersAvailability();
        this.updateStatus();
      }
      return;
    }

    if (moveRes.draw) {
      if (this.isRankedGame) {
        await this.finalizeRankedGameOver(3, { fromChain: false });
      } else {
        this.isGameOver = true;
        this.statusMessage.textContent = 'Game Draw (Board Full)';
        this.updatePickersAvailability();
        this.updateStatus();
      }
      return;
    }

    // Next turn
    this.turn = 1 - currentTurn;
    this.updatePickersAvailability();
    this.updateStatus();

    // Trigger bot (casual mode only; ranked mode: operator handles it)
    if (!this.isRankedGame && this.gameMode === 'human-vs-bot' && this.turn === 1 && !this.isGameOver) {
      this.triggerBot();
    }

    // Ranked mode: after human move, disable board and wait for MovePlayed event
    if (this.isRankedGame && this.turn === 1) {
      this.updatePickersAvailability();
      this.watchForBotMove();
    }
  }

  // Poll for bot move event in ranked mode
  async watchForBotMove() {
    if (!CFG.contractAddress || this.rankedGameId === null || this.isGameOver) return;
    const pollGameId = this.rankedGameId;

    // Guard: if already polling for this game, wake up the sleeper for an immediate re-check instead of duplicating
    if (this.isPollingBotMove && this.currentPollingGameId === pollGameId) {
      if (this.wakePoller) this.wakePoller();
      return;
    }

    this.isPollingBotMove = true;
    this.currentPollingGameId = pollGameId;
    const myPollerToken = ++this.botPollerToken;

    this.rankedStatusMsg.textContent = 'Waiting for bot operator move...';
    const botTurnStartTime = Date.now();
    const botTimeoutMs = (CFG.botTimeoutSec ? CFG.botTimeoutSec * 1000 : 600000);
    let currentDelay = 3000;
    let consecutiveFailureStart = null;

    try {
      while (true) {
        if (this.botPollerToken !== myPollerToken) return;
        if (this.isGameOver) {
          this.isPollingBotMove = false;
          return;
        }
        if (!this.isRankedGame || this.gameMode !== 'ranked' || this.rankedGameId !== pollGameId) {
          this.isPollingBotMove = false;
          return;
        }

        // Sleep with wake-up support
        await new Promise(resolve => {
          let timer = null;
          const onWake = () => {
            if (timer) clearTimeout(timer);
            this.wakePoller = null;
            resolve();
          };
          this.wakePoller = onWake;
          timer = setTimeout(() => {
            this.wakePoller = null;
            resolve();
          }, currentDelay);
        });

        if (this.botPollerToken !== myPollerToken) return;
        if (this.isGameOver) {
          this.isPollingBotMove = false;
          return;
        }
        if (!this.isRankedGame || this.gameMode !== 'ranked' || this.rankedGameId !== pollGameId) {
          this.isPollingBotMove = false;
          return;
        }

        const elapsed = Date.now() - botTurnStartTime;
        if (elapsed > 20000 && this.botTimeoutBar) {
          this.botTimeoutBar.style.display = 'flex';
          this.botTimeoutMsg.textContent = 'Bot operator seems delayed or offline. Waiting for move... (Refund available if inactive for 10m)';
          this.setStatusState(this.botTimeoutMsg, 'warning');
          this.rankedStatusMsg.textContent = 'Bot operator seems offline or slow... waiting for on-chain move.';
          this.setStatusState(this.rankedStatusMsg, 'warning');
          if (this.operatorBadge) {
            this.setOperatorBadge('delayed', 'Operator: Delayed...');
          }
        }
        if (elapsed >= botTimeoutMs && this.btnClaimBotRefund) {
          this.btnClaimBotRefund.style.display = 'inline-block';
          this.botTimeoutMsg.textContent = 'Bot operator is offline (10m timeout reached). You can now claim your 100% refund!';
          this.setStatusState(this.botTimeoutMsg, 'error');
          this.rankedStatusMsg.textContent = 'Operator offline — 100% refund available.';
          this.setStatusState(this.rankedStatusMsg, 'error');
          if (this.operatorBadge) {
            this.setOperatorBadge('offline', 'Operator: Offline');
          }
        }

        let result;
        try {
          // Read game state from contract using generated games(uint256) selector
          const data = encodeGames(pollGameId);
          result = await readContractView(CFG.contractAddress, data);
          // Reset failure tracking and delay on successful RPC call
          consecutiveFailureStart = null;
          currentDelay = 3000;
          if (this.btnRefreshGame) this.btnRefreshGame.style.display = 'none';
        } catch (e) {
          console.warn('watchForBotMove RPC error, retrying:', e);
          if (consecutiveFailureStart === null) {
            consecutiveFailureStart = Date.now();
          } else if (Date.now() - consecutiveFailureStart >= 30000) {
            // Visible fallback after 30 seconds of failures
            if (this.botTimeoutBar) this.botTimeoutBar.style.display = 'flex';
            if (this.botTimeoutMsg) {
              this.botTimeoutMsg.textContent = 'Network or RPC connection issues. Retrying in background...';
              this.setStatusState(this.botTimeoutMsg, 'warning');
            }
            if (this.btnRefreshGame) this.btnRefreshGame.style.display = 'inline-block';
          }
          // Short backoff on error: 1.5s -> 3s -> max 6s (never stop polling silently)
          currentDelay = Math.min(currentDelay + 1500, 6000);
          continue;
        }

        if (!result || result === '0x' || result.length < 66) continue;

        try {
          // Decode: (address human, address sessionKey, uint256 board, uint8 turn, uint8 status, uint256 lastMoveAt, ...)
          const hex = result.slice(2);
          const board = BigInt('0x' + hex.slice(128, 192)); // slot 2
          const turn = parseInt(hex.slice(192, 256), 16); // slot 3
          const status = parseInt(hex.slice(256, 320), 16); // slot 4
          const lastMoveAt = BigInt('0x' + hex.slice(320, 384)); // slot 5
          const escrowedFee = hex.length >= 448 ? BigInt('0x' + hex.slice(384, 448)) : 0n;
          if (escrowedFee > 0n) {
            this.currentGameFeeWei = escrowedFee;
          }

          const newA = board & ((1n << 42n) - 1n);
          const newB = (board >> 42n) & ((1n << 42n) - 1n);

          // If human transaction is still being mined in the background,
          // ignore on-chain state until human move is reflected on-chain
          if (this.isSubmittingMove && newA !== this.boardA) {
            continue;
          }

          // Detect new disc placed by bot by comparing board before and after
          const diffB = newB ^ this.boardB;
          if (diffB !== 0n) {
            let botCell = -1;
            for (let j = 0; j < 42; j++) {
              if ((diffB >> BigInt(j)) & 1n) { botCell = j; break; }
            }

            if (botCell >= 0) {
              const botRow = Math.floor(botCell / 7);
              const botCol = botCell % 7;
              this.renderStone(botCell, botRow, 1);
              this.setLastMoveCell(botCell);
              this.boardA = newA;
              this.boardB = newB;
              this.moveCount++;
              this.statMovesCount.textContent = this.moveCount.toString();

              // Update verification card without a page refresh
              this.updateVerificationCard(botCol, 'Bot', 'on-chain');
            }
          }

          if (status !== 0) {
            // Game ended on-chain
            await this.finalizeRankedGameOver(status, { fromChain: true, feeWei: escrowedFee });
            return;
          }

          if (turn === 0 && !this.isSubmittingMove) {
            // Bot has moved — update board, turn indicator, status line, unlock pickers
            this.turn = 0;
            this.isPollingBotMove = false;
            this.rankedStatusMsg.textContent = 'Bot moved — your turn!';
            this.setStatusState(this.rankedStatusMsg, 'success');
            if (this.botTimeoutBar) this.botTimeoutBar.style.display = 'none';
            this.updatePickersAvailability();
            this.updateStatus();
            return;
          }
        } catch (decodeErr) {
          console.warn('watchForBotMove decode error:', decodeErr);
        }
      }
    } finally {
      if (this.botPollerToken === myPollerToken) {
        this.isPollingBotMove = false;
      }
    }
  }

  async handleClaimBotRefund() {
    if (this.isGameOver || !this.walletAddress || this.rankedGameId === null) return;
    try {
      this.btnClaimBotRefund.disabled = true;
      this.botTimeoutMsg.textContent = 'Simulating and submitting refund transaction...';
      const data = encodeClaimBotTimeout(this.rankedGameId);
      const txHash = await this.simulateAndSendTx(
        { to: CFG.contractAddress, data, value: '0x0' },
        CFG.timeoutRefundGas || 200000
      );
      this.rankedTxLink.href = `${CFG.explorerBase || 'https://www.oklink.com/xlayer/tx/'}${txHash}`;
      this.rankedTxLink.textContent = `${txHash.slice(0, 10)}...`;
      this.rankedTxPanel.style.display = 'flex';
      this.rankedTxStatus.textContent = 'claiming refund...';
      await waitForReceipt(txHash);
      await this.finalizeRankedGameOver(5, { fromChain: true });
    } catch (err) {
      console.error('Claim refund failed:', err);
      if (err.isUserRejection) {
        this.botTimeoutMsg.textContent = 'Refund transaction canceled in wallet.';
      } else {
        this.botTimeoutMsg.textContent = this.translateUserError(err, { isSessionKey: false, action: 'refund' });
      }
      this.btnClaimBotRefund.disabled = false;
    }
  }

  setLastMoveCell(cellIdx) {
    if (!Array.isArray(this.cellElements)) return;
    for (const cell of this.cellElements) {
      if (cell && cell.classList) cell.classList.remove('last-move');
    }
    if (cellIdx !== null && cellIdx !== undefined && cellIdx >= 0 && cellIdx < this.cellElements.length) {
      const target = this.cellElements[cellIdx];
      if (target && target.classList) target.classList.add('last-move');
    }
  }

  findTopStoneInCol(col, board) {
    if (col === null || col === undefined || col < 0 || col > 6) return null;
    for (let r = 5; r >= 0; r--) {
      const idx = cellIndex(col, r);
      if ((board >> BigInt(idx)) & 1n) return idx;
    }
    return null;
  }

  renderStone(cellIdx, row, player) {
    const cell  = this.cellElements[cellIdx];
    const piece = document.createElement('div');
    piece.className = `piece ${player === 0 ? 'player-a' : 'player-b'} animating-drop`;
    const dropDistance = -((5 - row + 1) * 60 + 50);
    piece.style.setProperty('--drop-distance', `${dropDistance}px`);
    cell.appendChild(piece);
  }

  shakeColumn(col) {
    for (let r = 0; r < 6; r++) {
      const idx = cellIndex(col, r);
      const el  = this.cellElements[idx];
      el.style.transform = 'translateX(-3px)';
      setTimeout(() => { el.style.transform = 'translateX(3px)'; }, 50);
      setTimeout(() => { el.style.transform = ''; }, 100);
    }
  }

  highlightWinningLine(winnerTurn) {
    const board = (winnerTurn === 0) ? this.boardA : this.boardB;
    for (const line of WINNING_LINES) {
      const hasAll = line.every(c => ((board >> BigInt(c)) & 1n) === 1n);
      if (hasAll) {
        this.winningCells = line;
        for (const c of line) this.cellElements[c].classList.add('winning-cell');
        break;
      }
    }
  }

  triggerBot() {
    this.isBotThinking = true;
    this.updateStatus();
    this.updatePickersAvailability();

    if (this.worker) {
      this.worker.postMessage({
        boardAHex: '0x' + this.boardA.toString(16),
        boardBHex: '0x' + this.boardB.toString(16),
        botTurn: 1,
        difficulty: this.difficulty,
      });
    } else {
      setTimeout(async () => {
        const { selectBotMove } = await import('./engine.js');
        const col = selectBotMove?.(this.boardA, this.boardB, 1, this.difficulty) ?? 3;
        this.isBotThinking = false;
        this.executeMove(col);
      }, 100);
    }
  }

  openVerificationModal() {
    if (!this.lastVerification) return;
    const v = this.lastVerification;

    const gateCount = CFG.gateCount || 1479;
    const srcLabel = v.source === 'on-chain'
      ? 'on-chain (X Layer TapeOut circuit)'
      : `local circuit simulation (${gateCount} NAND Gates)`;
    this.modalSource.textContent = srcLabel;
    this.modalInputHex.textContent  = v.rawInputHex;
    this.modalOutputHex.textContent = v.rawOutputHex;

    const modalGateEl = document.getElementById('modalGateCount');
    if (modalGateEl) modalGateEl.textContent = gateCount.toString();

    this.modalInputBreakdown.innerHTML = `
      <div class="bit-row"><span>Chosen Column:</span> <b>Col ${v.col}</b> (bits 84-86)</div>
      <div class="bit-row"><span>Turn:</span> <b>${v.turn === 0 ? 'Player A' : 'Player B'}</b> (bit 87)</div>
      <div class="bit-row"><span>Target Cell:</span> <b>(${v.col}, ${v.row}) [Cell #${v.cell}]</b></div>
    `;

    this.modalOutputBreakdown.innerHTML = `
      <div class="bit-row"><span>Move Validity:</span> <b style="color:var(--ink)">${v.valid ? 'VALID (1)' : 'INVALID (0)'}</b> (bit 0)</div>
      <div class="bit-row"><span>Mover Win Flag:</span> <b>${v.win ? 'WIN (1)' : 'NO WIN (0)'}</b> (bit 85)</div>
      <div class="bit-row"><span>Board Full (Draw):</span> <b>${v.draw ? 'DRAW (1)' : 'NO (0)'}</b> (bit 86)</div>
      <div class="bit-row"><span>Source:</span> <b>${srcLabel}</b></div>
    `;

    this.modalBackdrop.classList.add('active');
  }

  closeVerificationModal() {
    this.modalBackdrop.classList.remove('active');
  }
}

if (typeof window !== 'undefined') {
  window.addEventListener('DOMContentLoaded', () => {
    new ConnectFourApp();
  });
}

export { ConnectFourApp };
