// web/recover.js
// Standalone Ranked Game Recovery Controller for /recover

import { WalletManager, createOkxInstallRow } from './wallet.js';
import {
  SELECTORS,
  encodeGames,
  encodeClaimBotTimeout,
  encodeClaimForfeit,
  decodeRevertReason,
} from './abi.js';
import {
  countBoardMoves,
  decodeGameStruct,
  formatElapsedTime,
  formatWeiToOkb,
  readContractView,
  removeSessionKey,
  saveLastWalletAddress,
  saveLastWalletChoice,
  simulateAndEstimateTx,
  waitForReceipt,
} from './ranked_utils.js';

function getConfig() {
  return (typeof window !== 'undefined' && window.TAPEFOUR_CONFIG) ? window.TAPEFOUR_CONFIG : {};
}

export class RecoverController {
  constructor() {
    const cfg = getConfig();
    this.wallet = new WalletManager({
      chainId: cfg.chainId || 196,
      rpcUrl: cfg.rpcUrl || 'https://rpc.xlayer.tech',
    });
    this.wallet.initDiscovery();
    this.wallet.onAccountsChanged = (accounts) => this.handleAccountsChanged(accounts);
    this.wallet.onChainChanged = () => this.checkNetwork();

    this.walletAddress = null;
    this.foundGames = [];
    this.isScanning = false;

    this.initDOM();
    this.bindEvents();
  }

  initDOM() {
    this.btnConnectWallet = document.getElementById('btnConnectWallet');
    this.walletMenu = document.getElementById('walletMenu');
    this.btnCopyAddress = document.getElementById('btnCopyAddress');
    this.copyAddressText = document.getElementById('copyAddressText');
    this.linkViewExplorer = document.getElementById('linkViewExplorer');
    this.btnSwitchWallet = document.getElementById('btnSwitchWallet');
    this.btnDisconnectWallet = document.getElementById('btnDisconnectWallet');

    this.walletModal = document.getElementById('walletModal');
    this.btnCloseWalletModal = document.getElementById('btnCloseWalletModal');
    this.walletList = document.getElementById('walletList');
    this.noWalletsMessage = document.getElementById('noWalletsMessage');

    this.networkWarningBar = document.getElementById('networkWarningBar');
    this.networkWarningMsg = document.getElementById('networkWarningMsg');
    this.btnSwitchNetwork = document.getElementById('btnSwitchNetwork');

    this.recoverStatus = document.getElementById('recoverStatus');
    this.btnScanGames = document.getElementById('btnScanGames');
    this.btnConnectPrompt = document.getElementById('btnConnectPrompt');
    this.recoverGamesList = document.getElementById('recoverGamesList');
    this.recoverEmpty = document.getElementById('recoverEmpty');
    this.recoverTxBanner = document.getElementById('recoverTxBanner');
    this.recoverTxMsg = document.getElementById('recoverTxMsg');
    this.recoverTxLink = document.getElementById('recoverTxLink');
  }

  bindEvents() {
    if (this.btnConnectWallet) {
      this.btnConnectWallet.addEventListener('click', (e) => {
        e.stopPropagation();
        if (this.walletAddress) {
          this.toggleWalletMenu();
        } else {
          this.openWalletModal();
        }
      });
    }
    if (this.btnConnectPrompt) {
      this.btnConnectPrompt.addEventListener('click', () => this.openWalletModal());
    }
    if (this.btnScanGames) {
      this.btnScanGames.addEventListener('click', () => this.scanGames());
    }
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
      this.btnDisconnectWallet.addEventListener('click', () => this.executeDisconnect());
    }
    if (this.btnCloseWalletModal) {
      this.btnCloseWalletModal.addEventListener('click', () => this.closeWalletModal());
    }
    if (this.walletModal) {
      this.walletModal.addEventListener('click', (e) => {
        if (e.target === this.walletModal) this.closeWalletModal();
      });
    }
    if (this.btnSwitchNetwork) {
      this.btnSwitchNetwork.addEventListener('click', () => this.switchNetwork());
    }

    if (typeof document !== 'undefined' && document.addEventListener) {
      document.addEventListener('click', (e) => {
        if (this.walletMenu && this.walletMenu.style.display === 'flex') {
          const container = document.querySelector('.wallet-control-container');
          if (container && !container.contains(e.target)) {
            this.closeWalletMenu();
          }
        }
      });
    }
  }

  toggleWalletMenu() {
    if (!this.walletMenu) return;
    this.walletMenu.style.display = this.walletMenu.style.display === 'flex' ? 'none' : 'flex';
  }

  closeWalletMenu() {
    if (this.walletMenu) this.walletMenu.style.display = 'none';
  }

  handleCopyAddress() {
    if (!this.walletAddress || typeof navigator === 'undefined' || !navigator.clipboard) return;
    navigator.clipboard.writeText(this.walletAddress).then(() => {
      if (this.copyAddressText) {
        this.copyAddressText.textContent = 'Copied!';
        setTimeout(() => {
          if (this.copyAddressText) this.copyAddressText.textContent = 'Copy address';
        }, 1500);
      }
    }).catch(() => {});
  }

  openWalletModal() {
    this.closeWalletMenu();
    this.renderWalletList();
    if (this.walletModal) this.walletModal.classList.add('active');
  }

  closeWalletModal() {
    if (this.walletModal) this.walletModal.classList.remove('active');
  }

  createFallbackIcon() {
    const el = document.createElement('div');
    el.className = 'wallet-icon-fallback';
    el.innerHTML = '⚡';
    return el;
  }

  renderWalletList() {
    if (!this.walletList) return;
    this.walletList.innerHTML = '';
    const wallets = this.wallet.getDiscoveredWallets();
    const hasOkx = this.wallet.hasOkxWallet();

    if (this.noWalletsMessage) {
      this.noWalletsMessage.style.display = wallets.length === 0 ? 'block' : 'none';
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
        img.onerror = () => img.replaceWith(this.createFallbackIcon());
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

    if (!hasOkx) {
      this.walletList.appendChild(createOkxInstallRow());
    }
  }

  async handleSelectWallet(walletDetail) {
    this.closeWalletModal();
    if (this.recoverStatus) {
      this.recoverStatus.textContent = `Connecting to ${walletDetail.info.name}...`;
    }

    try {
      const result = await this.wallet.connect(walletDetail);
      this.walletAddress = result.address;
      const cfg = getConfig();
      saveLastWalletAddress(cfg.chainId, cfg.contractAddress, this.walletAddress);
      saveLastWalletChoice(cfg.chainId, cfg.contractAddress, walletDetail.info.rdns, walletDetail.info.name);

      if (this.btnConnectWallet) {
        this.btnConnectWallet.textContent = `${this.walletAddress.slice(0, 6)}…${this.walletAddress.slice(-4)}`;
      }
      if (this.linkViewExplorer) {
        this.linkViewExplorer.href = `https://www.oklink.com/xlayer/address/${this.walletAddress}`;
      }
      if (this.btnConnectPrompt) this.btnConnectPrompt.style.display = 'none';
      if (this.btnScanGames) this.btnScanGames.style.display = 'inline-flex';
    } catch (err) {
      console.error('Wallet connect error:', err);
      if (this.recoverStatus) {
        this.recoverStatus.textContent = err.isUserRejection
          ? 'Connection canceled in wallet.'
          : 'Could not connect wallet. Please try again.';
      }
      return;
    }

    await this.checkNetwork();
    await this.scanGames();
  }

  async handleAccountsChanged(accounts) {
    if (!accounts || accounts.length === 0) {
      await this.executeDisconnect();
      return;
    }
    this.walletAddress = accounts[0];
    const cfg = getConfig();
    saveLastWalletAddress(cfg.chainId, cfg.contractAddress, this.walletAddress);
    if (this.btnConnectWallet) {
      this.btnConnectWallet.textContent = `${this.walletAddress.slice(0, 6)}…${this.walletAddress.slice(-4)}`;
    }
    await this.checkNetwork();
    await this.scanGames();
  }

  async executeDisconnect() {
    this.closeWalletMenu();
    await this.wallet.disconnect();
    this.walletAddress = null;
    this.foundGames = [];
    if (this.btnConnectWallet) this.btnConnectWallet.textContent = 'Connect Wallet';
    if (this.btnConnectPrompt) this.btnConnectPrompt.style.display = 'inline-flex';
    if (this.btnScanGames) this.btnScanGames.style.display = 'none';
    if (this.recoverGamesList) this.recoverGamesList.innerHTML = '';
    if (this.recoverEmpty) this.recoverEmpty.style.display = 'none';
    if (this.networkWarningBar) this.networkWarningBar.style.display = 'none';
    if (this.recoverStatus) {
      this.recoverStatus.textContent = 'Connect your wallet to scan your ranked games on X Layer.';
      this.setStatusState(this.recoverStatus, null);
    }
  }

  setStatusState(el, kind = null) {
    if (!el || !el.classList) return;
    el.classList.remove('msg-success', 'msg-warning', 'msg-error');
    if (kind === 'success') el.classList.add('msg-success');
    else if (kind === 'warning') el.classList.add('msg-warning');
    else if (kind === 'error') el.classList.add('msg-error');
  }

  async checkNetwork() {
    if (!this.wallet.chosenProvider) return true;
    const cfg = getConfig();
    const expectedChainId = cfg.chainId || 196;
    try {
      const currentChainId = await this.wallet.getChainId();
      if (currentChainId !== expectedChainId) {
        if (this.networkWarningBar) {
          this.networkWarningBar.style.display = 'flex';
          if (this.networkWarningMsg) {
            this.networkWarningMsg.textContent = `Wrong Network: Connected to chain ${currentChainId}. Switch to X Layer (Chain ID ${expectedChainId}).`;
            this.setStatusState(this.networkWarningMsg, 'warning');
          }
        }
        return false;
      }
      if (this.networkWarningBar) this.networkWarningBar.style.display = 'none';
      return true;
    } catch {
      return true;
    }
  }

  async switchNetwork() {
    const cfg = getConfig();
    try {
      await this.wallet.switchChain(cfg.chainId || 196, cfg.rpcUrl || 'https://rpc.xlayer.tech');
      await this.checkNetwork();
    } catch (err) {
      console.warn('Switch network failed:', err);
    }
  }

  async scanGames() {
    const cfg = getConfig();
    if (!this.walletAddress || !cfg.contractAddress || this.isScanning) return [];
    this.isScanning = true;
    if (this.btnScanGames) this.btnScanGames.disabled = true;
    if (this.recoverStatus) {
      this.recoverStatus.textContent = 'Scanning the last 200 ranked games on-chain...';
    }

    try {
      const rpcUrl = cfg.rpcUrl || 'https://rpc.xlayer.tech';
      const countHex = await readContractView(rpcUrl, cfg.contractAddress, SELECTORS.gameCount);
      const totalGames = (!countHex || countHex === '0x') ? 0n : BigInt(countHex);

      const scanLimit = 200n;
      const startId = totalGames > scanLimit ? totalGames - scanLimit : 0n;
      const matched = [];
      const targetAddr = this.walletAddress.toLowerCase();

      for (let id = totalGames - 1n; id >= startId; id--) {
        try {
          const gHex = await readContractView(rpcUrl, cfg.contractAddress, encodeGames(id));
          const decoded = decodeGameStruct(gHex);
          if (decoded && decoded.human === targetAddr) {
            matched.push({ gameId: id, ...decoded });
          }
        } catch (err) {
          console.warn(`Failed reading game #${id}:`, err);
        }
      }

      this.foundGames = matched;
      this.renderGames();

      if (this.recoverStatus) {
        const scannedCount = totalGames > scanLimit ? Number(scanLimit) : Number(totalGames);
        this.recoverStatus.textContent = `Scanned ${scannedCount} recent games on-chain — found ${matched.length} game(s) for ${this.walletAddress.slice(0, 6)}…${this.walletAddress.slice(-4)}.`;
        this.setStatusState(this.recoverStatus, matched.length > 0 ? 'success' : null);
      }
      return matched;
    } catch (err) {
      console.error('scanGames error:', err);
      if (this.recoverStatus) {
        this.recoverStatus.textContent = 'Could not scan games from X Layer right now. Please try again.';
        this.setStatusState(this.recoverStatus, 'error');
      }
      return [];
    } finally {
      this.isScanning = false;
      if (this.btnScanGames) this.btnScanGames.disabled = false;
    }
  }

  getStatusDisplay(status) {
    switch (status) {
      case 0: return { label: 'Active', cls: 'status-active' };
      case 1: return { label: 'You Won', cls: 'status-win' };
      case 2: return { label: 'Bot Won', cls: 'status-loss' };
      case 3: return { label: 'Draw (Refunded)', cls: 'status-refund' };
      case 4: return { label: 'Ended (Forfeit)', cls: 'status-loss' };
      case 5: return { label: 'Voided (Refunded)', cls: 'status-refund' };
      default: return { label: `Ended (${status})`, cls: 'status-ended' };
    }
  }

  renderGames(nowSecOverride = null) {
    if (!this.recoverGamesList) return;
    this.recoverGamesList.innerHTML = '';

    if (this.foundGames.length === 0) {
      if (this.recoverEmpty) this.recoverEmpty.style.display = 'block';
      return;
    }
    if (this.recoverEmpty) this.recoverEmpty.style.display = 'none';

    const cfg = getConfig();
    const botTimeoutSec = cfg.botTimeoutSec || 600;
    const moveTimeoutSec = cfg.moveTimeoutSec || 86400;
    const nowSec = nowSecOverride !== null ? nowSecOverride : Math.floor(Date.now() / 1000);

    for (const g of this.foundGames) {
      const card = document.createElement('div');
      card.className = 'recover-game-card glass';
      card.dataset.gameId = g.gameId.toString();

      const statusInfo = this.getStatusDisplay(g.status);
      const { humanCount, botCount, totalMoves } = countBoardMoves(g.boardA, g.boardB);
      const elapsedSec = Math.max(0, nowSec - Number(g.lastMoveAt));
      const elapsedStr = formatElapsedTime(elapsedSec);
      const turnText = g.status === 0
        ? (g.turn === 0 ? 'Your turn (Human)' : 'Bot turn')
        : 'Finished';
      const feeStr = `${formatWeiToOkb(g.escrowedFee)} OKB`;

      const header = document.createElement('div');
      header.className = 'recover-card-header';
      const title = document.createElement('h3');
      title.className = 'recover-card-title mono';
      title.textContent = `Game #${g.gameId}`;
      const badge = document.createElement('span');
      badge.className = `chip chip-sm ${statusInfo.cls}`;
      badge.textContent = statusInfo.label;
      header.appendChild(title);
      header.appendChild(badge);
      card.appendChild(header);

      const meta = document.createElement('div');
      meta.className = 'recover-card-meta';
      const rows = [
        ['Board Summary', `${totalMoves} moves (You: ${humanCount}, Bot: ${botCount})`],
        ['Turn', turnText],
        ['Escrowed Fee', feeStr],
        ['Last Move', elapsedStr],
      ];
      for (const [k, v] of rows) {
        const row = document.createElement('div');
        row.className = 'info-data-row';
        const lbl = document.createElement('span');
        lbl.className = 'info-data-label';
        lbl.textContent = `${k}:`;
        const val = document.createElement('span');
        val.className = 'info-data-val mono';
        val.textContent = v;
        row.appendChild(lbl);
        row.appendChild(val);
        meta.appendChild(row);
      }
      card.appendChild(meta);

      if (g.status === 0) {
        const actions = document.createElement('div');
        actions.className = 'recover-card-actions';

        const resumeLink = document.createElement('a');
        resumeLink.className = 'pill pri recover-btn-resume';
        resumeLink.href = `/game?game=${g.gameId}#ranked`;
        resumeLink.textContent = 'Resume in game';
        actions.appendChild(resumeLink);

        if (g.turn === 1 && elapsedSec >= botTimeoutSec) {
          const btnRefund = document.createElement('button');
          btnRefund.type = 'button';
          btnRefund.className = 'pill recover-btn-bot-timeout';
          btnRefund.textContent = 'Claim bot-timeout refund';
          btnRefund.addEventListener('click', () => this.handleClaimBotTimeout(g.gameId));
          actions.appendChild(btnRefund);
        }

        if (g.turn === 0 && elapsedSec >= moveTimeoutSec) {
          const btnForfeit = document.createElement('button');
          btnForfeit.type = 'button';
          btnForfeit.className = 'pill recover-btn-forfeit';
          btnForfeit.textContent = 'Claim forfeit';
          btnForfeit.addEventListener('click', () => this.handleClaimForfeit(g.gameId));
          actions.appendChild(btnForfeit);
        }

        card.appendChild(actions);
      }

      this.recoverGamesList.appendChild(card);
    }
  }

  showTxStatus(msg, txHash = null, kind = null) {
    const cfg = getConfig();
    if (this.recoverTxBanner) this.recoverTxBanner.style.display = 'flex';
    if (this.recoverTxMsg) {
      this.recoverTxMsg.textContent = msg;
      this.setStatusState(this.recoverTxMsg, kind);
    }
    if (this.recoverTxLink) {
      if (txHash) {
        this.recoverTxLink.style.display = 'inline';
        this.recoverTxLink.href = `${cfg.explorerBase || 'https://www.oklink.com/xlayer/tx/'}${txHash}`;
        this.recoverTxLink.textContent = `${txHash.slice(0, 10)}…`;
      } else {
        this.recoverTxLink.style.display = 'none';
      }
    }
  }

  async simulateAndSendAction(gameId, calldata, gasFloor, actionLabel) {
    const cfg = getConfig();
    if (!this.walletAddress || !cfg.contractAddress) return false;
    const rpcUrl = cfg.rpcUrl || 'https://rpc.xlayer.tech';

    this.showTxStatus(`Simulating ${actionLabel} for Game #${gameId}...`, null, 'warning');

    try {
      const gasLimit = await simulateAndEstimateTx({
        rpcUrl,
        from: this.walletAddress,
        to: cfg.contractAddress,
        data: calldata,
        value: '0x0',
        defaultGasFloor: gasFloor,
      });

      this.showTxStatus(`Confirm ${actionLabel} for Game #${gameId} in your wallet...`, null, 'warning');
      const txHash = await this.wallet.sendTransaction({
        to: cfg.contractAddress,
        data: calldata,
        value: '0x0',
      }, gasLimit);

      this.showTxStatus(`${actionLabel} submitted — waiting for confirmation...`, txHash, 'warning');
      const rc = await waitForReceipt(rpcUrl, txHash);
      if (rc && rc.status && rc.status !== '0x1') {
        this.showTxStatus(`${actionLabel} reverted on-chain.`, txHash, 'error');
        return false;
      }

      removeSessionKey(cfg.chainId, cfg.contractAddress, this.walletAddress, gameId);
      this.showTxStatus(`${actionLabel} confirmed for Game #${gameId}!`, txHash, 'success');
      await this.scanGames();
      return true;
    } catch (err) {
      console.error(`${actionLabel} error:`, err);
      const reason = decodeRevertReason(err);
      if (err.isUserRejection) {
        this.showTxStatus(`${actionLabel} canceled in wallet.`, null, 'warning');
      } else if (err.isSimulationRevert || err.isSimulationError) {
        this.showTxStatus(`Cannot ${actionLabel.toLowerCase()} yet: ${reason}`, null, 'error');
      } else {
        this.showTxStatus(`Could not complete ${actionLabel.toLowerCase()}. Please try again.`, null, 'error');
      }
      return false;
    }
  }

  async handleClaimBotTimeout(gameId) {
    const cfg = getConfig();
    const data = encodeClaimBotTimeout(gameId);
    return this.simulateAndSendAction(
      gameId,
      data,
      cfg.timeoutRefundGas || 200000,
      'Bot-timeout refund'
    );
  }

  async handleClaimForfeit(gameId) {
    const cfg = getConfig();
    const data = encodeClaimForfeit(gameId);
    return this.simulateAndSendAction(
      gameId,
      data,
      cfg.timeoutRefundGas || 200000,
      'Claim forfeit'
    );
  }
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  window.addEventListener('DOMContentLoaded', () => {
    if (document.getElementById('recoverGamesList')) {
      new RecoverController();
    }
  });
}
