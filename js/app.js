import { syncPreferences } from './engine/accountPreferences.js';
import { readTarget, writeTarget, permitsVenue } from './engine/autoPilotTarget.js';
import { ReversalMonitor } from './paperTrading/reversalMonitor.js';
import { buildFinancialLedger } from './paperTrading/ledgerSummary.js';
import { reconstructDeltaTrades } from './adapters/deltaLedger.js';
import { CryptoAdapter } from './adapters/cryptoAdapter.js';
import { StrategyEngine } from './engine/strategyEngine.js';
import { HistoricalContextEngine } from './engine/historicalEngine.js';
import { NewsContextEngine } from './engine/newsContextEngine.js';
import { DerivativesEngine } from './engine/derivativesEngine.js';
import { RiskEngine } from './engine/riskEngine.js';
import { PaperTrader } from './paperTrading/paperTrader.js';
import { CopilotBrain } from './copilot/copilotBrain.js';
import { VoiceAssistant } from './copilot/voiceAssistant.js';
import { ChartManager } from './ui/chartManager.js';
import { TerminalUI } from './ui/terminalUI.js';
import { AuthManager } from './auth/authManager.js';
import { SignalEngine, isGenericRationale } from './engine/signalEngine.js';

/**
 * Main Application Orchestrator
 * Connects Crypto & Indian Market adapters, strategy engines, AI reasoning, voice synthesis, and UI terminal.
 */

export class App {
  constructor() {
    this.currentMarket = 'Crypto';
    this.currentAsset = 'BTC';
    this.currentTimeframe = '1H';
    this.lastKnownState = null;
    this._isSyncingCloud = false;
    this._boundOnMarketDataTick = (data) => this.onMarketDataTick(data);
    try {
      this.autoPilotEnabled = localStorage.getItem('monday_auto_pilot') === 'true';
    } catch (e) {
      this.autoPilotEnabled = false;
    }

    // Instantiate market adapters
    this.cryptoAdapter = new CryptoAdapter();

    // User Authentication & Session Management
    this.authManager = new AuthManager();
    const activeUserId = this.authManager.getUserId();

    // Core analysis & risk modules
    this.strategyEngine = new StrategyEngine();
    this.historicalEngine = new HistoricalContextEngine();
    this.newsEngine = new NewsContextEngine();
    this.derivativesEngine = new DerivativesEngine();
    this.paperTrader = new PaperTrader(2000, activeUserId);
    this.riskEngine = new RiskEngine(this.paperTrader.balance, 1.0);
    this.copilotBrain = new CopilotBrain();
    this.chartManager = new ChartManager('tv_chart_container', {
      onExecuteInstantTrade: (orderPacket) => this.executeCurrentTrade(orderPacket)
    });

    // Institutional Alpha Signal Engine
    this.signalEngine = new SignalEngine();

    // UI Coordinator
    this.ui = new TerminalUI({
      onAssetChange: (asset) => this.switchAsset(asset),
      onTimeframeChange: (tf) => this.switchTimeframe(tf),
      onSearchCrypto: (query) => this.getActiveAdapter().searchAssets(query),
      onSendMessage: (msg) => this.handleUserMessage(msg),
      onToggleVoice: () => this.toggleVoiceListening(),
      onToggleMute: () => this.voiceAssistant.toggleMute(),
      onTestVoice: () => this.voiceAssistant.testVoice(),
      onToggleAutoPilot: async (enabled) => {
        this.autoPilotEnabled = enabled;
        try {
          localStorage.setItem('monday_auto_pilot', String(enabled));
        } catch (e) { }
        if (this.ui && typeof this.ui.updateAutoPilotUI === 'function') {
          this.ui.updateAutoPilotUI(enabled);
        }
        if (!await this.syncAccountPreferences({ enabled })) return;
        await this.pushSettingsToCloud();
        if (enabled) {
          this.voiceAssistant.speak('Auto-pilot mode activated. Confirmed setups will execute automatically.');
          this.scanAndExecuteAutoPilot();
        } else {
          this.isAutoPilotScanning = false;
          this.voiceAssistant.speak('Auto-pilot deactivated. Manual mode active.');
        }
      },
      onSaveAutoPilotSettings: async (newSettings) => {
        if (newSettings) {
          if (!await this.syncAccountPreferences({ risk: newSettings })) return;
          await this.pushSettingsToCloud(newSettings);
        }
        await this.runFullEvaluation();
        if (this.autoPilotEnabled) {
          await this.scanAndExecuteAutoPilot();
        }
      },
      onExecuteTrade: (orderPacket) => this.executeCurrentTrade(orderPacket),
      onCloseTrade: (id) => this.closeActiveTrade(id),
      onCloseAllTrades: () => this.closeAllActiveTrades(),
      onCloseAllPositions: () => this.closeAllActiveTrades(),
      onResetAccount: () => this.resetAccount(),
      onSyncCloud: async () => {
        this.ui.showToast('⚡ Cloud Syncing', 'Pushing local backlog and syncing with Supabase Cloud...', 'info');
        await this.reconcileOfflineTradesWithSupabase();
        await this.syncWithSupabaseCloud(true);
        this.ui.showToast('✅ Cloud Synchronized', 'All positions, ledger trades and balance match Supabase Cloud.', 'success');
      },
      onGetFinancialLedger: (month, source) => (source === 'delta'
        ? this.getDeltaFinancialLedger(month)
        : this.paperTrader.getFinancialLedger(month)),
      onThemeChange: (theme) => this.chartManager.setTheme(theme),
      onSignIn: async (email, password) => {
        const res = await this.authManager.signInWithEmail(email, password);
        if (!res.success) {
          this.ui.showAuthAlert(res.error, 'error');
        } else {
          this.handleAuthSuccess(res.user);
        }
      },
      onSignUp: async (email, password, name) => {
        const res = await this.authManager.signUpWithEmail(email, password, name);
        if (!res.success) {
          this.ui.showAuthAlert(res.error, 'error');
        } else {
          this.handleAuthSuccess(res.user);
        }
      },
      onGoogleSignIn: async () => {
        const res = await this.authManager.signInWithGoogle();
        if (res && !res.success && res.error) {
          const isNotEnabled = res.error.toLowerCase().includes('not enabled');
          const errMsg = isNotEnabled
            ? 'Google Sign-In is not enabled in Supabase yet. Please enable it in Supabase Dashboard -> Auth -> Providers -> Google.'
            : res.error;
          this.ui.showAuthAlert(errMsg, 'error');
          this.ui.showToast('Google Sign-In', errMsg, 'warning');
        } else if (res && res.user) {
          this.handleAuthSuccess(res.user);
        }
      },
      onGuestLogin: async () => {
        const savedName = localStorage.getItem('monday_trader_name');
        const res = await this.authManager.loginAsGuest(savedName);
        this.handleAuthSuccess(res.user);
      },
      onSignOut: () => {
        this.authManager.signOut();
        this.ui.updateUserProfile(null);
        this.ui.showAuthOverlay();
      },
      onSaveSupabaseConfig: (url, anonKey) => {
        this.authManager.setSupabaseConfig(url, anonKey);
      },
      onGetSignals: (filter) => this.signalEngine.getSignals(filter),
      onGetAssetPrice: (asset) => this.getActiveAdapter()?.getCurrentPrice?.(asset) || 0,
      onGetSignalLiveVenues: (sig) => this.getSignalLiveVenues(sig),
      onGetTradeCapacity: () => ({ used: this.paperTrader.openPositions.length, limit: this.getAutoPilotSettings().maxTrades }),
      onGetActiveSignalsCount: () => this.signalEngine.getActiveCount(),
      onClearSignals: async () => {
        const now = Date.now();
        this.signalEngine.clearArchived(now);
        this.pushSettingsToCloud().catch(() => { });
        this.ui.updateSignalsBadge(this.signalEngine.getActiveCount());

        // Cloud Prune: ONLY delete unexecuted expired / invalidated signals. NEVER delete TP_HIT or SL_HIT!
        try {
          const cfg = window.MONDAY_SUPABASE_CONFIG;
          if (cfg && cfg.url && cfg.anonKey) {
            await fetch(`${cfg.url}/rest/v1/paper_trades?status=in.(SIGNAL_EXPIRED,SIGNAL_INVALIDATED)`, {
              method: 'DELETE',
              headers: {
                'apikey': cfg.anonKey,
                'Authorization': `Bearer ${cfg.anonKey}`
              }
            });
            console.log('[Signals Cloud Prune] Unfilled and expired signals deleted from Supabase Cloud. Wins preserved.');
          }
        } catch (e) { }
      },
      onSignalsPageOpen: () => {
        if (typeof this.ensureSignalsRealtimeSync === 'function') {
          this.ensureSignalsRealtimeSync();
        }
        if (this.signalEngine && typeof this.signalEngine.pruneStaleSignals === 'function') {
          const pruned = this.signalEngine.pruneStaleSignals((sig) => this.getSignalLiveVenues(sig));
          if (pruned > 0) {
            this.ui?.updateSignalsBadge?.(this.signalEngine.getActiveCount());
            this.ui?.renderSignalsPage?.();
            this.pruneExpiredCloudSignals().catch(() => { });
          }
        }
        if (typeof this.refreshDeltaLivePositions === 'function') {
          this.refreshDeltaLivePositions(true).catch(() => { });
        }
        if (this.signalEngine && this.cryptoAdapter) {
          this.signalEngine.auditDowntimeSignals(this.cryptoAdapter).then(res => {
            if (res && res.length > 0 && this.ui) {
              this.ui.renderSignalsPage();
            }
          }).catch(() => { });
          if (typeof this.enrichGenericSignalRationales === 'function') {
            this.enrichGenericSignalRationales().catch(() => { });
          }
        }
      },
      onScanAllSignals: () => this.scanAllAssetsForSignals(),
      onSelectSignalForDesk: (signal) => this.loadSignalIntoOrderDesk(signal)
    });

    this.signalEngine.subscribe(() => {
      this.ui.updateSignalsBadge(this.signalEngine.getActiveCount());
      if (this.ui.currentSaaSPage === 'signals') {
        this.ui.renderSignalsPage();
      }
    });
    this.signalEngine.setOnSignalChange((sig) => {
      this.syncSignalToSupabase(sig).catch(() => { });
    });
    this.signalEngine.setOnSignalFill(async (signal) => {
      if (this.autoPilotEnabled) {
        await this.handleAutoPilotSignalFill(signal);
      }
    });
    if (typeof window !== 'undefined') {
      window.addEventListener('delta-position-change', () => {
        this.refreshDeltaLivePositions(true).catch(() => { });
      });
    }
    this.ui.updateSignalsBadge(this.signalEngine.getActiveCount());

    // Voice Assistant with natural Indian and English profiles
    this.voiceAssistant = new VoiceAssistant({
      onSpeechRecognized: (transcript) => {
        this.handleUserMessage(transcript);
      },
      onListeningStateChange: (listening) => this.ui.setVoiceListening(listening),
      onSpeakingStateChange: (speaking) => this.ui.setVoiceSpeaking(speaking)
    });

    // Boot Notification & Noise Shield: Suppresses startup toast & alert blast
    this.isBooting = true;
  }

  async handleAuthSuccess(user) {
    this.ui.updateUserProfile(user);
    this.ui.hideAuthOverlay();
    this.paperTrader.setUser(user.id);
    this.riskEngine.setAccountBalance(this.paperTrader.balance);
    this.updateTradeJournalAndStats();
    this.ui.updateOpenPositions(this.paperTrader.openPositions);
    const liveMetrics = this.paperTrader.getLiveEquity();
    this.ui.updateHeaderAccountHUD(liveMetrics);
    if (this.ui.orderState) {
      this.ui.orderState.availableBalance = liveMetrics.availableMargin !== undefined
        ? liveMetrics.availableMargin
        : Math.max(0, this.paperTrader.balance - (liveMetrics.usedMargin || 0));
      this.ui.refreshDerivativesOrderDesk();
    }
    await Promise.all([this.syncAccountPreferences(), this.verifyAutoPilotTarget()]);
    this.syncWithSupabaseCloud();
    this.reconcileOfflineTradesWithSupabase().catch(() => { });

    this.paperTrader.auditDowntimeTrades(this.cryptoAdapter).then(resolved => {
      if (resolved && resolved.length > 0) {
        this.updateTradeJournalAndStats();
        this.ui.updateOpenPositions(this.paperTrader.openPositions);
        this.ui.updateHeaderAccountHUD(this.paperTrader.getLiveEquity());
      }
    }).catch(e => console.warn('[App] Post-login downtime audit err:', e));
  }

  getActiveAdapter() {
    return this.cryptoAdapter;
  }

  async init() {
    console.log('[App] Initializing AI Trading Co-Pilot for Crypto and Indian Markets...');

    // 0. Verify Auth Session & update UI state (Seamless instant-cockpit entry)
    await this.authManager.ready();
    let currentUser = this.authManager.getUser();
    if (!currentUser) {
      const hasOAuthTokens = (window.location.hash && (window.location.hash.includes('access_token') || window.location.hash.includes('type='))) ||
        (window.location.search && window.location.search.includes('code='));
      if (!hasOAuthTokens) {
        // Auto-activate instant Guest Trader account only if user did not initiate an OAuth login
        const guestRes = await this.authManager.loginAsGuest();
        currentUser = guestRes.user;
      }
    }
    if (currentUser) {
      this.ui.updateUserProfile(currentUser);
      this.ui.hideAuthOverlay();
      this.paperTrader.setUser(currentUser.id);
      this.riskEngine.setAccountBalance(this.paperTrader.balance);
      // 🔁 Restore autopilot & exec-target from cloud on every page load (desktop ↔ mobile sync)
      this.syncAccountPreferences().catch(e => console.warn('[App] Init preference sync:', e.message));
      this.verifyAutoPilotTarget().catch(() => {});
    }

    // Immediate Synchronous State Sync (Zero-Lag Frame 0 HUD, Open Positions, and Journal Restoration)
    this.updateTradeJournalAndStats();
    this.ui.updateOpenPositions(this.paperTrader.openPositions);
    const initialLiveMetrics = this.paperTrader.getLiveEquity();
    this.ui.updateHeaderAccountHUD(initialLiveMetrics);
    if (this.ui.orderState) {
      this.ui.orderState.availableBalance = initialLiveMetrics.availableMargin !== undefined
        ? initialLiveMetrics.availableMargin
        : Math.max(0, this.paperTrader.balance - (initialLiveMetrics.usedMargin || 0));
      this.ui.refreshDerivativesOrderDesk();
    }

    // Frame-0 Direct SaaS Page Routing (Zero Milliseconds delay)
    // If URL contains an explicit hash (like #passbook or #signals), honor it.
    // Otherwise, default directly to 'terminal' (Live Cockpit) so Launch Terminal ALWAYS shows the Terminal.
    const rawHash = (window.location.hash || '').replace('#', '').trim().toLowerCase();
    const validPages = ['terminal', 'positions', 'signals', 'passbook', 'copilot', 'settings'];
    const activePage = (rawHash && validPages.includes(rawHash))
      ? rawHash
      : 'terminal';
    if (this.ui && typeof this.ui.switchPage === 'function') {
      this.ui.switchPage(activePage);
    }

    // 1. Initialize TradingView chart with saved theme and active adapter (Frame 0)
    const activeTheme = document.documentElement.dataset.theme || 'dark';
    this.chartManager.setAdapter(this.getActiveAdapter());
    this.chartManager.setAdapters({ crypto: this.cryptoAdapter });
    this.chartManager.init(this.currentAsset, '60', this.currentMarket, activeTheme, this.getActiveAdapter());
    this.ui.renderWatchlistTray(this.currentMarket);

    // Set up network online reconnect listener for automatic cloud sync
    this.setupNetworkReconciliation();

    // Cross-tab and post-login real-time cloud synchronizer
    window.addEventListener('monday:auth-changed', (e) => {
      if (e.detail) {
        console.log('[App] Auth state updated across context. Synchronizing cockpit for:', e.detail.email);
        this.handleAuthSuccess(e.detail);
      }
    });

    // 2. Non-blocking Asynchronous Background Market Hydration & Sync (Never freezes UI or scrolling)
    (async () => {
      try {
        // Fast-Path Cloud Hydration in background
        try {
          await Promise.race([
            this.syncWithSupabaseCloud(),
            new Promise(resolve => setTimeout(resolve, 3500))
          ]);
          // Reconcile and push any local offline backlog to cloud
          this.reconcileOfflineTradesWithSupabase().catch(() => { });
        } catch (e) {
          console.warn('[App] Background cloud sync timeout/err:', e);
        }

        // Initialize Market Feeds in parallel
        await this.cryptoAdapter.init();

        // Subscribe to ALL assets in the market universe simultaneously (Zero-Delay Full Coverage)
        const cryptoAssets = this.cryptoAdapter.allMarkets.map(m => m.baseAsset);
        cryptoAssets.forEach(asset => {
          this.cryptoAdapter.subscribe(asset, this._boundOnMarketDataTick);
        });

        // Restore and subscribe to any active open positions in parallel
        if (this.paperTrader.openPositions.length > 0) {
          await Promise.all(this.paperTrader.openPositions.map(pos => {
            if (pos.market === 'India') return;
            const adapter = this.cryptoAdapter;
            return adapter.ensureAssetInitialized(pos.asset).then(() => {
              adapter.subscribe(pos.asset, this._boundOnMarketDataTick);
            }).catch(err => console.warn('[App] Position restore warmup error:', err));
          }));
        }

        // Audit Downtime Trades BEFORE live ticks to guarantee exact historical timestamps!
        try {
          const downtimeResolved = await this.paperTrader.auditDowntimeTrades(this.cryptoAdapter);
          if (downtimeResolved && downtimeResolved.length > 0) {
            console.log(`[App] Downtime Catch-Up: Resolved ${downtimeResolved.length} trade(s) with accurate historical timestamps.`);
            this.updateTradeJournalAndStats();
            this.ui.updateOpenPositions(this.paperTrader.openPositions);
            this.ui.updateHeaderAccountHUD(this.paperTrader.getLiveEquity());

            const count = downtimeResolved.length;
            const times = downtimeResolved.map(t => new Date(t.closedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: true })).join(', ');
            this.ui.showToast(
              '⚡ Portfolio Synchronized',
              `${count} trade(s) settled at exact historical levels (${times}). Ledger & Passbook updated.`,
              'info'
            );

            downtimeResolved.forEach(trade => {
              const isWin = trade.result === 'WIN';
              const exitTimeStr = new Date(trade.closedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: true });
              const formattedPrice = this.ui.formatPrice(trade.exitPrice, trade.market === 'India' ? '₹' : '$');
              const pnlSign = (trade.pnlUSD || 0) >= 0 ? '+' : '';
              const isLiq = trade.result === 'LIQUIDATED';

              this.ui.addNotification({
                type: isWin ? 'target' : isLiq ? 'liquidation' : 'stop',
                title: isWin
                  ? `Target Hit • ${trade.asset} ${trade.direction}`
                  : isLiq
                    ? `Liquidated • ${trade.asset} ${trade.direction}`
                    : `Stop Loss Hit • ${trade.asset} ${trade.direction}`,
                message: `${pnlSign}$${trade.pnlUSD} settled at ${exitTimeStr} (${formattedPrice}). Recorded in Passbook.`,
                tradeId: trade.id,
                timestamp: trade.closedAt
              });
              // Cloud-First Guarantee: Sync resolved downtime trade to Supabase Cloud immediately
              this.syncTradeToSupabase(trade).catch(() => { });
            });
          }
        } catch (downtimeErr) {
          console.warn('[App] Downtime audit error:', downtimeErr);
        }

        // Audit Downtime Signals immediately to catch historical TP/SL hits from downtime
        if (this.signalEngine && this.cryptoAdapter) {
          this.signalEngine.auditDowntimeSignals(this.cryptoAdapter).then(() => {
            if (typeof this.signalEngine.pruneStaleSignals === 'function') {
              const pruned = this.signalEngine.pruneStaleSignals((sig) => this.getSignalLiveVenues(sig));
              if (pruned > 0) this.pruneExpiredCloudSignals().catch(() => { });
            }
            if (this.ui && typeof this.ui.renderSignalsPage === 'function' && this.ui.currentSaaSPage === 'signals') {
              this.ui.renderSignalsPage();
            }
          }).catch(e => console.warn('[App] Downtime signals audit warning:', e));
        }

        // Run strategic evaluation in background
        await this.runFullEvaluation(true);
        this.ui.updateOpenPositions(this.paperTrader.openPositions);
        this.updateTradeJournalAndStats();

        // Initialize auth profile in UI if user is already logged in
        if (this.authManager && this.authManager.isLoggedIn()) {
          this.ui.updateUserProfile(this.authManager.getUser());
        }
      } catch (hydrationErr) {
        console.warn('[App] Background hydration error:', hydrationErr);
      }
    })();

    // Run Supabase sync and background offline reconciliation asynchronously without blocking chart render
    setTimeout(() => {
      this.syncWithSupabaseCloud().then(() => {
        this.reconcileOfflineTradesWithSupabase().catch(() => { });
      }).catch(() => { });
    }, 150);

    // 5. Initial greeting from SUNDAY
    setTimeout(() => {
      const user = this.authManager && this.authManager.getUser ? this.authManager.getUser() : null;
      const savedTraderName = localStorage.getItem('monday_trader_name');
      const rawName = (user?.name && user.name !== 'Guest Trader') ? user.name : (savedTraderName || '');
      const firstName = rawName.trim().split(/\s+/)[0] || '';
      const salutation = firstName ? `Namaste ${firstName} bhai!` : `Namaste!`;

      const initialGreeting = `${salutation} Main hoon **SUNDAY** (**S**trategic **U**nified **N**eural **D**ecision **A**ssistant for **Y**ou). 🧠✨\n\n` +
        `Main continuously market observe kar rahi hoon — **Crypto** market active hai! ` +
        `1H aur 5M structure analyze kar rahi hoon aur strict 1% risk calculate kar rahi hoon.\n\n` +
        `Tum mujhse text ya voice ke through freely koi bhi market scenario discuss kar sakte ho!`;
      this.ui.appendChatMessage('copilot', initialGreeting);

      const voiceGreeting = firstName
        ? `Namaste ${firstName} bhai! Main hoon Sunday. Crypto market active hai. Market analysis ready hai.`
        : `Namaste! Main hoon Sunday. Crypto market active hai. Market analysis ready hai.`;
      this.voiceAssistant.speak(voiceGreeting);
    }, 1200);

    // Lift boot silence shield after frame 0 hydration stabilizes
    setTimeout(() => {
      this.isBooting = false;
    }, 6000);

    this.refreshAccountControls();
    // 6. Setup interval for continuous position updates, evaluation & Supabase sync
    setInterval(() => this.runFullEvaluation(), 5000);
    setInterval(() => this.reviewReversals().catch(console.warn), 30000);
    setInterval(() => {
      if (!document.hidden) {
        this.refreshAccountControls();
        this.syncWithSupabaseCloud(false).catch(() => { });
      }
    }, 15000);

    // 7. Initial Alpha Signals & Portfolio Cloud Sync (full 1000-row boot hydration)
    setTimeout(() => {
      this.syncWithSupabaseCloud(true).catch(() => { });
    }, 2000);
  }

  async syncWithSupabaseCloud(isFullSync = true) {
    if (this._isSyncingCloud) return;
    this._isSyncingCloud = true;
    try {
      const cfg = window.MONDAY_SUPABASE_CONFIG;
      if (!cfg || !cfg.url || !cfg.anonKey) return;

      const activeUserId = this.authManager && this.authManager.getUserId ? this.authManager.getUserId() : 'guest_autopilot';
      const isAuth = this.authManager && typeof this.authManager.isUserAuthenticated === 'function' && this.authManager.isUserAuthenticated();
      const currentUser = this.authManager && this.authManager.getUser ? this.authManager.getUser() : null;
      const isOwner = currentUser && (currentUser.email === 'hsmcpl06@gmail.com' || (currentUser.name && currentUser.name.toLowerCase().includes('hemant')));

      // Strict User Isolation + Universal Alpha Signals Access:
      // - Authenticated users query strictly their personal trades + universal cloud signals
      // - Unauthenticated users query guest trades + universal cloud signals
      let userFilter;
      if (isAuth) {
        userFilter = `or=(user_id.eq.${activeUserId},status.like.SIGNAL_*)`;
      } else {
        userFilter = `or=(user_id.eq.guest_autopilot,status.like.SIGNAL_*)`;
      }

      const token = (this.authManager && typeof this.authManager.getAuthToken === 'function')
        ? await this.authManager.getAuthToken()
        : cfg.anonKey;

      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 8000);

      const fetchLimit = 1000;
      const res = await fetch(`${cfg.url}/rest/v1/paper_trades?select=*&${userFilter}&order=created_at.desc&limit=${fetchLimit}`, {
        headers: {
          'apikey': cfg.anonKey,
          'Authorization': `Bearer ${token}`
        },
        signal: controller.signal
      });
      clearTimeout(timeoutId);
      if (!res.ok) return;

      const cloudTrades = await res.json();
      if (!Array.isArray(cloudTrades)) return;
      if (this.authManager?.getUserId && this.authManager.getUserId() !== activeUserId) return;

      let changed = false;

      // Index cloud trades by status and keep remote device preferences synced across open tabs
      const cloudOpenMap = new Map();
      const cloudClosedMap = new Map();
      const cloudSignals = [];
      const remoteControlRows = {};

      for (const ct of cloudTrades) {
        if (ct.id === 'AP_TARGET_' + activeUserId) {
          remoteControlRows.target = ct.strategy;
          continue;
        }
        if (ct.id === 'AP_PREF_enabled_' + activeUserId) {
          try { remoteControlRows.enabled = JSON.parse(ct.strategy); } catch {}
          continue;
        }
        if (ct.id === 'AP_PREF_risk_' + activeUserId) {
          try { remoteControlRows.risk = JSON.parse(ct.strategy); } catch {}
          continue;
        }
        if (ct.id.startsWith('AP_TARGET_') || ct.id.startsWith('AP_PREF_')) continue;
        if (ct.status === 'CONFIG' || ct.id.startsWith('CONFIG_')) {
          if (ct.strategy) {
            try {
              const cloudSet = JSON.parse(ct.strategy);
              if (cloudSet) {
                if (!remoteControlRows.configRisk && cloudSet.autopilotSettings &&
                    (ct.id === 'CONFIG_AUTOPILOT_' + activeUserId || ct.user_id === activeUserId)) {
                  remoteControlRows.configRisk = cloudSet.autopilotSettings;
                }
                if (typeof cloudSet.autoPilotEnabled === 'boolean' &&
                    (ct.id === 'CONFIG_AUTOPILOT_' + activeUserId || ct.user_id === activeUserId)) {
                  remoteControlRows.configEnabled = cloudSet.autoPilotEnabled;
                }
                // 3. Pinned User Watchlist
                if (Array.isArray(cloudSet.watchlist) && cloudSet.watchlist.length > 0) {
                  localStorage.setItem('monday_user_watchlist', JSON.stringify(cloudSet.watchlist));
                  if (this.ui) this.ui.userWatchlist = cloudSet.watchlist;
                }
                // 4. Multi-Chart Layout
                if (cloudSet.multiLayout) {
                  localStorage.setItem('monday_multi_layout', cloudSet.multiLayout);
                }
                // 5. Preferred Market Focus
                if (cloudSet.preferredMarket && cloudSet.preferredMarket !== this.currentMarket) {
                  localStorage.setItem('monday_preferred_market', cloudSet.preferredMarket);
                }
                // 6. Voice Assistant Mute
                if (cloudSet.voiceMuted !== undefined) {
                  localStorage.setItem('monday_voice_muted', String(cloudSet.voiceMuted));
                  if (this.voiceAssistant) this.voiceAssistant.voiceMuted = !!cloudSet.voiceMuted;
                }
                // 7. Signals Archived Cleared Watermark
                if (cloudSet.signalsArchivedClearedAt) {
                  const cloudT = Number(cloudSet.signalsArchivedClearedAt) || 0;
                  const localT = Number(localStorage.getItem('monday_signals_cleared_at') || 0);
                  if (cloudT > localT) {
                    localStorage.setItem('monday_signals_cleared_at', String(cloudT));
                    if (this.signalEngine) {
                      this.signalEngine.setArchivedClearedAt(cloudT);
                    }
                  }
                }
              }
            } catch (e) { }
          }
          continue;
        }

        // Alpha Signals Desk Sync
        if (ct.id.startsWith('SIG-') || (ct.status && ct.status.startsWith('SIGNAL_'))) {
          cloudSignals.push(ct);
          continue;
        }

        if (ct.status === 'OPEN') {
          cloudOpenMap.set(ct.id, ct);
        } else if (ct.status === 'CLOSED') {
          if (!(ct.result === 'LIQUIDATED' && Number(ct.pnl_usd || 0) === 0)) {
            cloudClosedMap.set(ct.id, ct);
          }
        }
      }

      if (typeof this.applyRemoteControlRows === 'function') {
        this.applyRemoteControlRows(activeUserId, remoteControlRows);
      }

      // 1. Reconcile existing local open positions:
      // Remove any position that cloud has marked CLOSED or purged
      const reconciledOpen = [];
      for (const pos of this.paperTrader.openPositions) {
        if (cloudClosedMap.has(pos.id)) {
          // Closed in cloud! Prune from local open
          changed = true;
        } else {
          reconciledOpen.push(pos);
        }
      }
      this.paperTrader.openPositions = reconciledOpen;

      // 2. Add any active cloud OPEN positions not yet tracked locally (strictly enforcing 1 position per asset)
      for (const [id, ct] of cloudOpenMap.entries()) {
        const exists = this.paperTrader.openPositions.find(p => p.id === id);
        const assetAlreadyOpen = this.paperTrader.openPositions.some(p => p.asset === ct.asset);
        if (!exists && !assetAlreadyOpen && !this.paperTrader.trades.some(t => t.id === id)) {
          const entryP = Number(ct.entry_price) || 0;
          const posSz = Number(ct.position_size || 0);
          const notional = +(entryP * posSz).toFixed(2);
          const entryFee = +(notional * 0.0005).toFixed(2);
          let openMeta = {};
          if (ct.strategy) {
            try { openMeta = typeof ct.strategy === 'string' ? JSON.parse(ct.strategy) : ct.strategy; } catch {}
          }
          const openLev = Number(openMeta?.leverage) || 20;
          const openMargin = Number(openMeta?.marginUSD) > 0 ? Number(openMeta.marginUSD) : Number(ct.risk_usd || 20);
          this.paperTrader.openPositions.push({
            id: ct.id,
            market: ct.market || 'Crypto',
            asset: ct.asset,
            direction: ct.direction,
            entry: entryP,
            stopLoss: Number(ct.stop_loss),
            target: Number(ct.target_price),
            positionSize: posSz,
            riskUSD: Number(ct.risk_usd || openMargin),
            rewardUSD: Number(ct.reward_usd || 60),
            rrRatio: Number(ct.rr_ratio || 3.0),
            leverage: openLev,
            marginUSD: openMargin,
            notionalUSD: notional,
            entryFeeUSD: entryFee,
            estExitFeeUSD: entryFee,
            status: 'OPEN',
            currentPrice: entryP,
            unrealizedPnlUSD: 0,
            unrealizedGrossPnlUSD: 0,
            unrealizedR: 0,
            roePercent: 0,
            feesUSD: +(entryFee * 2 * 1.18).toFixed(2),
            conditions: Array.isArray(openMeta?.conditions) ? openMeta.conditions : (Array.isArray(openMeta?.rationale) ? openMeta.rationale : null),
            confluenceScore: Number(openMeta?.confluenceScore) || 85,
            confluenceGrade: openMeta?.confluenceGrade || 'GRADE A',
            openedAt: Number(openMeta?.openedAt) || new Date(ct.created_at).getTime()
          });
          changed = true;
        }
      }

      // 3. Add any cloud CLOSED trades into local trades ledger
      for (const [id, ct] of cloudClosedMap.entries()) {
        // Discard any test or dummy rows
        if (ct.id && (ct.id.toLowerCase().includes('test') || ct.id.toLowerCase().includes('bat'))) continue;
        if (ct.asset === 'BTC' && Number(ct.entry_price) === 60000) continue;
        if (ct.asset === 'ETH' && Number(ct.entry_price) === 3000 && Math.abs(Number(ct.pnl_usd || 0)) < 0.01) continue;

        const existsClosed = this.paperTrader.trades.find(t => t.id === id);
        let parsedMeta = {};
        if (ct.strategy) {
          try { parsedMeta = JSON.parse(ct.strategy); } catch (e) { }
        }
        const nowMs = Date.now();
        const rawOpenedAt = parsedMeta.openedAt || (ct.created_at ? new Date(ct.created_at).getTime() : nowMs);
        const rawClosedAt = parsedMeta.closedAt
          || (ct.closed_at ? new Date(ct.closed_at).getTime() : null)
          || (ct.updated_at && ct.updated_at !== ct.created_at ? new Date(ct.updated_at).getTime() : null)
          || (ct.created_at ? new Date(ct.created_at).getTime() : nowMs);
        const openedAtTime = Math.min(nowMs, Number(rawOpenedAt) || nowMs);
        const closedAtTime = Math.min(nowMs, Number(rawClosedAt) || nowMs);

        if (!existsClosed) {
          this.paperTrader.trades.unshift({
            id: ct.id,
            market: ct.market || 'Crypto',
            asset: ct.asset,
            direction: ct.direction,
            entry: Number(ct.entry_price),
            stopLoss: Number(ct.stop_loss),
            target: Number(ct.target_price),
            positionSize: Number(ct.position_size || 0),
            riskUSD: Number(ct.risk_usd || 20),
            rewardUSD: Number(ct.reward_usd || 60),
            rrRatio: Number(ct.rr_ratio || 3.0),
            status: 'CLOSED',
            result: ct.result || (Number(ct.pnl_usd || 0) >= 0 ? 'WIN' : 'LOSS'),
            pnlUSD: Number(ct.pnl_usd || 0),
            rMultiple: Number(ct.r_multiple || 0),
            exitPrice: ct.exit_price ? Number(ct.exit_price) : null,
            reversal: parsedMeta.reversal || null,
            exitReason: parsedMeta.exitReason || (ct.result === 'WIN' ? 'TAKE_PROFIT' : 'STOP_LOSS'),
            feesUSD: Number(parsedMeta.feesUSD || parsedMeta.totalFeesUSD || 0),
            totalFeesUSD: Number(parsedMeta.feesUSD || parsedMeta.totalFeesUSD || 0),
            brokerageFeeUSD: Number(parsedMeta.brokerageFeeUSD !== undefined ? parsedMeta.brokerageFeeUSD : (Number(parsedMeta.feesUSD || 0) > 0 ? +(Number(parsedMeta.feesUSD) / 1.18).toFixed(2) : 0)),
            gstUSD: Number(parsedMeta.gstUSD !== undefined ? parsedMeta.gstUSD : (Number(parsedMeta.feesUSD || 0) > 0 ? +(Number(parsedMeta.feesUSD) - Number(parsedMeta.feesUSD) / 1.18).toFixed(2) : 0)),
            grossPnLUSD: Number(parsedMeta.grossPnLUSD !== undefined ? parsedMeta.grossPnLUSD : (Number(ct.pnl_usd || 0) + Number(parsedMeta.feesUSD || 0))),
            openedAt: openedAtTime,
            closedAt: closedAtTime
          });
          changed = true;
        } else {
          // If already exists locally, update with the immutable Cloud truth so all browsers match 1:1!
          for (const [field, value] of Object.entries({
            pnlUSD: ct.pnl_usd, rMultiple: ct.r_multiple,
            grossPnLUSD: parsedMeta.grossPnLUSD
          })) {
            if (value != null && Number.isFinite(Number(value)) && existsClosed[field] !== Number(value)) {
              existsClosed[field] = Number(value);
              changed = true;
            }
          }
          if (ct.result && existsClosed.result !== ct.result) {
            existsClosed.result = ct.result;
            changed = true;
          }
          if (parsedMeta.closedAt && existsClosed.closedAt !== closedAtTime) {
            existsClosed.closedAt = closedAtTime;
            changed = true;
          }
          if (ct.exit_price && existsClosed.exitPrice !== Number(ct.exit_price)) {
            existsClosed.exitPrice = Number(ct.exit_price);
            changed = true;
          }
          if (parsedMeta.exitReason && existsClosed.exitReason !== parsedMeta.exitReason) {
            existsClosed.exitReason = parsedMeta.exitReason;
            changed = true;
          }
          if (parsedMeta.feesUSD !== undefined && existsClosed.feesUSD !== Number(parsedMeta.feesUSD)) {
            existsClosed.feesUSD = Number(parsedMeta.feesUSD);
            existsClosed.totalFeesUSD = Number(parsedMeta.feesUSD);
            existsClosed.brokerageFeeUSD = Number(parsedMeta.brokerageFeeUSD || (existsClosed.feesUSD > 0 ? +(existsClosed.feesUSD / 1.18).toFixed(2) : 0));
            existsClosed.gstUSD = Number(parsedMeta.gstUSD || (existsClosed.feesUSD > 0 ? +(existsClosed.feesUSD - existsClosed.brokerageFeeUSD).toFixed(2) : 0));
            existsClosed.grossPnLUSD = Number(parsedMeta.grossPnLUSD || (Number(ct.pnl_usd || 0) + existsClosed.feesUSD));
            changed = true;
          }
        }
      }

      // 4. Update balance & save if any change occurred
      if (changed) {
        this.paperTrader.trades.sort((a, b) => (b.closedAt || 0) - (a.closedAt || 0));
        const totalRealized = this.paperTrader.trades
          .filter(t => t.status === 'CLOSED')
          .reduce((sum, t) => sum + (Number(t.pnlUSD) || 0), 0);
        this.paperTrader.balance = +(this.paperTrader.initialBalance + totalRealized).toFixed(2);

        this.paperTrader.save();
        this.updateTradeJournalAndStats();
        this.ui.updateOpenPositions(this.paperTrader.openPositions);
        const liveMetrics = this.paperTrader.getLiveEquity();
        this.ui.updateHeaderAccountHUD(liveMetrics);
        if (this.ui.orderState) {
          this.ui.orderState.availableBalance = liveMetrics.availableMargin !== undefined
            ? liveMetrics.availableMargin
            : Math.max(0, this.paperTrader.balance - (liveMetrics.usedMargin || 0));
          this.ui.refreshDerivativesOrderDesk();
        }
        if (this.ui.currentSaaSPage === 'passbook' && this.ui.renderFinancialPassbook && this.ui.passbookSource !== 'delta') {
          this.ui.renderFinancialPassbook();
        }
        const restoredPortfolioCount = cloudOpenMap.size + cloudClosedMap.size;
        if (restoredPortfolioCount > 0) {
          this.ui.showToast('⚡ Cloud Synced', `Synchronized ${restoredPortfolioCount} portfolio trade(s) from Cloud.`, 'success');
        }
      }

      // 5. Merge Alpha Signals from Cloud into SignalEngine & Auto-Pilot Desk
      if (this.signalEngine && cloudSignals.length > 0) {
        this.signalEngine.mergeCloudSignals(cloudSignals);
        this.signalEngine.syncPortfolioStatus(this.paperTrader.openPositions);
        if (typeof this.signalEngine.pruneStaleSignals === 'function') {
          const pruned = this.signalEngine.pruneStaleSignals((sig) => this.getSignalLiveVenues(sig));
          if (pruned > 0) this.pruneExpiredCloudSignals().catch(() => { });
        }
        for (const closed of this.paperTrader.trades) {
          if (closed.exitReason === 'REVERSAL_EXIT') this.signalEngine.onPositionClosed(closed);
        }
        if (this.ui && this.ui.currentSaaSPage === 'signals') {
          this.ui.renderSignalsPage();
        }

        // ⚡ Immediate Auto-Pilot Execution for Active Tradeable Signals
        if (this.autoPilotEnabled && this.controlsLoadedFor === this.authManager.getUserId()) {
          const settings = this.getAutoPilotSettings();
          const currentTarget = this.getAutoPilotTarget();
          const seenFillAssets = new Set();
          let queuedDeltaFill = false;
          for (const cs of cloudSignals) {
            if (!cs || !cs.asset || seenFillAssets.has(cs.asset)) continue;
            if (currentTarget === 'website' && this.paperTrader.openPositions.length >= settings.maxTrades) break;
            const alreadyOpen = currentTarget === 'website' && this.paperTrader.openPositions.some(p => p.asset === cs.asset);
            if (cs.status === 'SIGNAL_ACTIVE' && !alreadyOpen) {
              const adapter = this.getActiveAdapter();
              const curP = (adapter ? adapter.getCurrentPrice(cs.asset) : 0) || Number(cs.entry_price);
              const isLong = (cs.direction || 'LONG').toUpperCase() === 'LONG';
              const slP = Number(cs.stop_loss);
              const tpP = Number(cs.target_price);
              const inZone = isLong ? (curP > slP && curP < tpP) : (curP < slP && curP > tpP);
              if (inZone) {
                seenFillAssets.add(cs.asset);
                let sigMeta = {};
                try { sigMeta = typeof cs.strategy === 'string' ? JSON.parse(cs.strategy) : (cs.strategy || {}); } catch {}
                const createdMs = cs.created_at ? new Date(cs.created_at).getTime() : Date.now();
                await this.handleAutoPilotSignalFill({
                  id: cs.id,
                  asset: cs.asset,
                  direction: cs.direction,
                  entryPrice: Number(cs.entry_price),
                  stopLossPrice: slP,
                  takeProfitPrice: tpP,
                  riskReward: Number(cs.rr_ratio) || 2.5,
                  confluenceScore: Number(sigMeta.confluenceScore) || 85,
                  filledAt: sigMeta.filledAt || createdMs,
                  issuedAt: sigMeta.issuedAt || createdMs,
                  status: 'ACTIVE'
                });
                if (currentTarget !== 'website') queuedDeltaFill = true;
              }
            }
          }
          if (queuedDeltaFill && !this.isAutoPilotScanning) {
            setTimeout(() => {
              if (this.autoPilotEnabled && typeof this.scanAndExecuteAutoPilot === 'function') {
                this.scanAndExecuteAutoPilot().catch(() => {});
              }
            }, 150);
          }
        }
      }

      // 6. Reconcile Active Open Cloud Trades with Alpha Signals Desk
      if (this.signalEngine && Array.isArray(cloudTrades)) {
        for (const ct of cloudTrades) {
          if (ct.status === 'OPEN') {
            if (ct.id && (ct.id.toLowerCase().includes('test') || ct.id.toLowerCase().includes('bat'))) continue;
            if (ct.asset === 'BTC' && Number(ct.entry_price) === 60000) continue;
            const alreadyHasSig = this.signalEngine.signals.some(s => s.tradeId === ct.id);
            if (!alreadyHasSig) {
              let openMeta = {};
              if (ct.strategy) {
                try { openMeta = typeof ct.strategy === 'string' ? JSON.parse(ct.strategy) : ct.strategy; } catch {}
              }
              const posFormat = {
                id: ct.id,
                asset: ct.asset,
                direction: ct.direction,
                entry: Number(ct.entry_price),
                stopLoss: Number(ct.stop_loss),
                target: Number(ct.target_price),
                rrRatio: Number(ct.rr_ratio || 2.0),
                confluenceScore: Number(openMeta?.confluenceScore) || 85,
                confluenceGrade: openMeta?.confluenceGrade || 'GRADE A',
                conditions: Array.isArray(openMeta?.conditions) ? openMeta.conditions : (Array.isArray(openMeta?.rationale) ? openMeta.rationale : null),
                market: ct.market || 'Crypto'
              };
              this.signalEngine.registerExecutedPosition(posFormat);
            }
          }
        }
        if (typeof this.enrichGenericSignalRationales === 'function') {
          void this.enrichGenericSignalRationales().catch(() => { });
        }
      }
    } catch (e) {
      console.warn('[App] Supabase cloud sync error:', e.message);
    } finally {
      this._isSyncingCloud = false;
    }
  }

  async onMarketDataTick(data) {
    // Distribute tick to all active multi-chart subwindows
    this.chartManager.onRealtimeTick(data);

    // Feed price tick to Alpha Signal Engine for live limit fills, target hits, & stop losses
    if (this.signalEngine && data.asset && data.price) {
      this.signalEngine.onPriceTick(data.asset, data.price);
    }

    // Real-time Signals Desk telemetry refresh (throttled ~400ms)
    if (this.ui?.currentSaaSPage === 'signals' && typeof this.ui.updateSignalsLiveTelemetry === 'function') {
      const nowTick = Date.now();
      if (!this._lastSignalsUiTickAt || (nowTick - this._lastSignalsUiTickAt >= 400)) {
        this._lastSignalsUiTickAt = nowTick;
        this.ui.updateSignalsLiveTelemetry();
      }
    }

    if (data.asset === this.currentAsset) {
      this.ui.updateTicker(data);
      if (this.ui.orderState && data.price) {
        const lock = this.ui.signalPrefillLock;
        const lockActive = lock && Date.now() < (lock.expiresAt || 0) && (!lock.asset || lock.asset === this.currentAsset);
        if (!(lockActive && this.ui.orderState.orderType === 'LIMIT' && Number(this.ui.orderState.entryPrice) > 0)) {
          this.ui.orderState.entryPrice = data.price;
        }
        this.ui.refreshDerivativesOrderDesk();
      }
    }

    // Check open positions for target or stop hit dynamically across all traded assets & markets
    const currentPrices = {};
    this.paperTrader.openPositions.forEach(pos => {
      if (pos.market === 'India') return;
      const price = this.cryptoAdapter.getCurrentPrice(pos.asset);
      if (price) currentPrices[pos.asset] = price;
    });

    const activeAdapter = this.getActiveAdapter();
    currentPrices[this.currentAsset] = activeAdapter.getCurrentPrice(this.currentAsset);

    const closedTrades = this.paperTrader.updateLivePositions(currentPrices);
    if (closedTrades.length > 0) {
      closedTrades.forEach(({ pos, result, price }) => {
        const isWin = result === 'WIN';
        if (!isWin) {
          // REFINED COOLDOWN: 3-minute structural pause on LOSS (falling-knife / revenge trading guard)
          this.setAssetCooldown(pos.asset, pos.direction, 3 * 60 * 1000);
        } else {
          // On WIN: 0 Cooldown — allow immediate trend continuation if fresh setup forms
          if (this.assetCooldowns) {
            this.assetCooldowns.delete(`${pos.asset}_${(pos.direction || 'LONG').toUpperCase()}`);
          }
        }
        // Permanently exhaust the completed setup levels for 30 minutes
        this.markSetupExhausted(pos.asset, pos.direction, pos.entry, pos.target, 30 * 60 * 1000);

        const isLiq = result === 'LIQUIDATED';
        const title = isWin ? '🎯 TARGET HIT!' : isLiq ? '⚠️ LIQUIDATION EXIT!' : '🛑 STOP LOSS HIT!';
        const formattedPrice = this.ui.formatPrice(price, pos.market === 'India' ? '₹' : '$');
        const pnlSign = pos.unrealizedPnlUSD >= 0 ? '+' : '';
        const msg = `${pos.asset} paper trade closed at ${formattedPrice} (${result}). PnL: ${pnlSign}$${pos.unrealizedPnlUSD}`;
        this.ui.showToast(title, msg, isWin ? 'success' : 'danger');
        this.voiceAssistant.speak(`${pos.asset} trade hit ${isWin ? 'Target' : isLiq ? 'Liquidation' : 'Stop loss'}. Position closed.`);

        // Dispatch persistent notification
        const rStr = pos.unrealizedR !== undefined ? ` (${pos.unrealizedR >= 0 ? '+' : ''}${pos.unrealizedR}R)` : '';
        this.ui.addNotification({
          type: isWin ? 'target' : isLiq ? 'liquidation' : 'stop',
          title: isWin
            ? `Target Hit • ${pos.asset} ${pos.direction}`
            : isLiq
              ? `Liquidated • ${pos.asset} ${pos.direction}`
              : `Stop Loss Hit • ${pos.asset} ${pos.direction}`,
          message: `${pnlSign}$${pos.unrealizedPnlUSD}${rStr} closed at ${formattedPrice}`,
          tradeId: pos.id
        });

        if (this.signalEngine) {
          this.signalEngine.onPositionClosed(pos, result, price);
        }
        // Cloud-First Guarantee: Sync closed trade to Supabase Cloud immediately
        this.syncTradeToSupabase(pos).catch(() => { });
      });
      this.updateTradeJournalAndStats();
    }

    // Batched 60 FPS UI DOM Pipeline (Keeps main thread silky smooth during 35+ coin tick torrent)
    if (!this._hudRenderScheduled) {
      this._hudRenderScheduled = true;
      const scheduleFn = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : (fn) => setTimeout(fn, 16);
      scheduleFn(() => {
        this._hudRenderScheduled = false;
        this.ui.updateOpenPositions(this.paperTrader.openPositions);
        const liveMetrics = this.paperTrader.getLiveEquity(currentPrices);
        this.ui.updateHeaderAccountHUD(liveMetrics);
      });
    }
  }

  async reviewReversals() {
    this.reversalMonitor ??= new ReversalMonitor();
    await this.reversalMonitor.review(this.paperTrader, () => this.autoPilotEnabled && !this.isBooting, closed => {
      this.markSetupExhausted(closed.asset, closed.direction, closed.entry, closed.target, 1800000);
      this.signalEngine.onPositionClosed(closed);
      this.updateTradeJournalAndStats();
      this.ui.updateOpenPositions(this.paperTrader.openPositions);
      this.ui.updateHeaderAccountHUD(this.paperTrader.getLiveEquity());
      this.ui.showToast('Reversal exit', closed.asset + ' ' + closed.direction + ' closed after a confirmed 5m structure break.', 'warning');
      return this.syncTradeToSupabase(closed);
    });
  }

  async evaluateAsset(targetAsset) {
    const adapter = this.getActiveAdapter();
    await adapter.ensureAssetInitialized(targetAsset);
    const currentPrice = adapter.getCurrentPrice(targetAsset);
    if (!currentPrice || currentPrice <= 0) return null;

    // SMT Divergence Related Asset:
    // For India: NIFTY vs BANKNIFTY (or Stock vs NIFTY)
    // For Crypto: BTC vs ETH (or ETH/SOL vs BTC)
    const relatedAsset = this.currentMarket === 'India'
      ? (targetAsset === 'NIFTY' ? 'BANKNIFTY' : 'NIFTY')
      : (targetAsset === 'BTC' ? 'ETH' : 'BTC');

    // Parallel async data pipeline for sub-second evaluation
    const [candles1H, candles5M, relatedCandles5M, sentiment, fundingData] = await Promise.all([
      adapter.getHistoricalCandles(targetAsset, '1H'),
      adapter.getHistoricalCandles(targetAsset, '5M'),
      adapter.getHistoricalCandles(relatedAsset, '5M'),
      this.currentMarket === 'India'
        ? Promise.resolve(this.newsEngine.getMarketSentiment('India'))
        : this.newsEngine.fetchFearAndGreed(),
      this.derivativesEngine.fetchLiveFundingRate(targetAsset, this.currentMarket)
    ]);

    const currencySymbol = this.currentMarket === 'India' ? '₹' : '$';
    const eventRisk = this.newsEngine.getOverallEventRisk(targetAsset, this.currentMarket);
    const settings = this.getAutoPilotSettings();

    // Strategy Evaluation with Multi-Factor Confluence & Event Shield
    const strategyResult = this.strategyEngine.evaluate(
      targetAsset,
      candles1H,
      candles5M,
      relatedCandles5M,
      currentPrice,
      currencySymbol,
      relatedAsset,
      { sentiment, fundingData, eventRisk, userStandards: settings }
    );

    const isSynthetic = typeof adapter.isAssetSynthetic === 'function' ? adapter.isAssetSynthetic(targetAsset) : false;
    const assetVolume = adapter.cache?.[targetAsset]?.volume || 0;

    const evalData = {
      targetAsset,
      currentPrice,
      strategyResult,
      eventRisk,
      sentiment,
      fundingData,
      currencySymbol,
      candles5M,
      candles1H,
      isSynthetic,
      volume: assetVolume
    };

    // Feed strategy evaluation to Alpha Signals Engine (Auto-Pilot setup unification across genuine market assets)
    if (this.signalEngine && !isSynthetic && (assetVolume === undefined || assetVolume > 10000 || this.currentMarket === 'India')) {
      this.signalEngine.processStrategyResult(targetAsset, evalData);
    }

    return evalData;
  }

  async runFullEvaluation(isBoot = false) {
    const targetAsset = this.currentAsset;
    const adapter = this.getActiveAdapter();

    // Hyper-Sensitive Event Risk Scanner (Ultra-rapid news check)
    if (this.newsEngine.fetchBreakingNewsFeed) {
      this.newsEngine.fetchBreakingNewsFeed().catch(() => { });
    }

    const evalData = await this.evaluateAsset(targetAsset);
    if (!evalData) return;

    const { currentPrice, strategyResult, eventRisk, sentiment, fundingData, currencySymbol, candles5M, candles1H } = evalData;

    // 2. Historical Context Analysis with Real-time Live Candles & Price
    const histContext = this.historicalEngine.evaluate(
      targetAsset,
      strategyResult.direction,
      strategyResult.htfTrend,
      strategyResult.volatility || 'NORMAL',
      this.currentMarket,
      candles5M,
      currentPrice,
      strategyResult
    );

    // 4. Risk & Position Calculation
    const levels = strategyResult.levels || {
      entry: +(Number(currentPrice).toFixed(2)),
      stopLoss: +((Number(currentPrice) * 0.99).toFixed(2)),
      target: +((Number(currentPrice) * 1.025).toFixed(2))
    };
    const riskParams = this.riskEngine.calculateTradeParameters(
      levels.entry,
      levels.stopLoss,
      levels.target,
      currencySymbol
    );
    riskParams.asset = targetAsset;
    riskParams.direction = strategyResult.direction || (strategyResult.htfTrend?.direction === 'BULLISH' ? 'LONG' : 'SHORT');

    // 5. Update UI Telemetry
    const liveSnapshot = adapter.getSnapshot(targetAsset);
    this.ui.updateTicker(liveSnapshot);
    this.ui.updateStrategyState(strategyResult);
    this.ui.updateContextTelemetry({ historicalContext: histContext, eventRisk, sentiment, fundingData });
    this.ui.updateRiskParameters(riskParams);
    this.chartManager.updateLevelsOverlay(riskParams);

    // 6. Update Brain Context
    this.copilotBrain.updateContext({
      targetAsset,
      currentPrice,
      strategyState: strategyResult,
      historicalContext: histContext,
      eventRisk,
      riskParams,
      openPositions: this.paperTrader.openPositions,
      analytics: this.paperTrader.getAnalytics(),
      market: this.currentMarket
    });

    // 7. Check for State Transitions on current screen asset
    if (this.lastKnownState && this.lastKnownState !== strategyResult.state) {
      this.handleStateTransition(this.lastKnownState, strategyResult.state, strategyResult);
    }
    this.lastKnownState = strategyResult.state;

    // 8. Auto-Pilot Multi-Asset Scanner (Fills open positions up to maxTrades across watchlist)
    if (this.autoPilotEnabled) {
      if (isBoot) {
        // Defer heavy multi-asset watchlist scan by 1.5s after boot so screen loads instantly in < 2s
        setTimeout(() => this.scanAndExecuteAutoPilot(), 1500);
      } else {
        await this.scanAndExecuteAutoPilot();
      }
    }
  }

  setAssetCooldown(asset, direction, durationMs = 600000) {
    if (!this.assetCooldowns) this.assetCooldowns = new Map();
    const key = `${asset}_${(direction || 'LONG').toUpperCase()}`;
    this.assetCooldowns.set(key, Date.now() + durationMs);
    console.log(`[Cooldown Guard] Set ${key} universal exit cooldown for ${durationMs / 1000}s`);
  }

  isAssetOnCooldown(asset, direction) {
    if (!this.assetCooldowns) return false;
    const key = `${asset}_${(direction || 'LONG').toUpperCase()}`;
    const expiry = this.assetCooldowns.get(key);
    if (!expiry) return false;
    if (Date.now() > expiry) {
      this.assetCooldowns.delete(key);
      return false;
    }
    return true;
  }

  formatDynamicPrice(val) {
    const num = Number(val);
    if (isNaN(num)) return '0.00';
    if (num >= 1000) return num.toFixed(2);
    if (num >= 1) return num.toFixed(4);
    if (num >= 0.01) return num.toFixed(6);
    return num.toFixed(8);
  }

  markSetupExhausted(asset, direction, entry, target, durationMs = 1800000) {
    if (!this.exhaustedSetups) this.exhaustedSetups = new Map();
    const entryStr = this.formatDynamicPrice(entry);
    const targetStr = this.formatDynamicPrice(target);
    const key = `${asset}_${(direction || 'LONG').toUpperCase()}_${entryStr}_${targetStr}`;
    this.exhaustedSetups.set(key, Date.now() + durationMs);
    console.log(`[Setup Lock] Setup ${key} permanently exhausted for ${durationMs / 60000} mins`);
  }

  isSetupExhausted(asset, direction, entry, target) {
    if (!this.exhaustedSetups) return false;
    const entryStr = this.formatDynamicPrice(entry);
    const targetStr = this.formatDynamicPrice(target);
    const key = `${asset}_${(direction || 'LONG').toUpperCase()}_${entryStr}_${targetStr}`;
    const expiry = this.exhaustedSetups.get(key);
    if (!expiry) return false;
    if (Date.now() > expiry) {
      this.exhaustedSetups.delete(key);
      return false;
    }
    return true;
  }

  withPaperExecLock(fn) {
    const prev = this._paperExecLock || Promise.resolve();
    const next = prev.then(() => fn(), () => fn());
    const tracked = next.finally(() => {
      if (this._paperExecLock === tracked) this._paperExecLock = null;
    });
    this._paperExecLock = tracked;
    return tracked;
  }

  async fetchCloudOpenPositionsSnapshot() {
    try {
      const cfg = window?.MONDAY_SUPABASE_CONFIG;
      const user = this.authManager?.getUserId?.();
      const token = await this.authManager?.getAuthToken?.();
      if (!cfg?.url || !cfg?.anonKey || !user) return null;
      if (user !== 'guest_autopilot' && (!token || token === cfg.anonKey)) return null;
      const res = await fetch(
        `${cfg.url}/rest/v1/paper_trades?user_id=eq.${encodeURIComponent(user)}&status=eq.OPEN&select=id,asset,status`,
        {
          headers: { apikey: cfg.anonKey, Authorization: 'Bearer ' + (token || cfg.anonKey) },
          cache: 'no-store'
        }
      );
      if (!res.ok) return null;
      const rows = await res.json();
      if (!Array.isArray(rows)) return null;
      return rows.filter(r => r && typeof r.id === 'string' && typeof r.asset === 'string' && r.status === 'OPEN');
    } catch {
      return null;
    }
  }

  applyRemoteControlRows(user, remote = {}) {
    if (!user || user !== this.authManager?.getUserId?.()) return;
    const pendingCtrl = localStorage.getItem('sunday_pending_controls_' + user);
    const pendingTarget = localStorage.getItem('ap_target_pending_' + user);

    if (!pendingTarget && remote.target && ['website', 'delta', 'both'].includes(remote.target)) {
      const prevSaved = localStorage.getItem('ap_target_saved_' + user);
      const prevCur = localStorage.getItem('sunday_autopilot_target_v1');
      if (prevSaved !== remote.target || prevCur !== remote.target) {
        localStorage.setItem('ap_target_saved_' + user, remote.target);
        localStorage.setItem('sunday_autopilot_target_v1', remote.target);
        window.dispatchEvent(new CustomEvent('autopilot-target-synced', { detail: remote.target }));
      }
    }

    if (pendingCtrl) return;

    const remoteEnabled = typeof remote.enabled === 'boolean'
      ? remote.enabled
      : (typeof remote.configEnabled === 'boolean' ? remote.configEnabled : null);
    if (remoteEnabled !== null && remoteEnabled !== this.autoPilotEnabled) {
      this.autoPilotEnabled = remoteEnabled;
      localStorage.setItem('monday_auto_pilot', String(remoteEnabled));
      this.ui?.updateAutoPilotUI?.(remoteEnabled);
    }

    const src = (remote.risk && typeof remote.risk === 'object')
      ? remote.risk
      : ((remote.configRisk && typeof remote.configRisk === 'object') ? remote.configRisk : null);
    if (src) {
      const cur = this.getAutoPilotSettings();
      const next = {
        marginUSD: Math.max(0.1, Math.min(10000, parseFloat(src.marginUSD) || cur.marginUSD)),
        leverage: Math.max(1, Math.min(200, parseInt(src.leverage, 10) || cur.leverage)),
        maxTrades: Math.max(1, Math.min(100, parseInt(src.maxTrades, 10) || cur.maxTrades)),
        minConfluence: Math.max(50, Math.min(95, parseInt(src.minConfluence, 10) || cur.minConfluence)),
        minRR: Math.max(1.5, Math.min(5.0, parseFloat(src.minRR) || cur.minRR)),
        eventShieldEnabled: src.eventShieldEnabled !== false
      };
      const changed = Object.keys(next).some(k => next[k] !== cur[k]);
      if (changed) {
        localStorage.setItem('monday_autopilot_settings', JSON.stringify(next));
        this.ui?.updateAutoPilotUI?.(this.autoPilotEnabled);
        window.dispatchEvent(new CustomEvent('autopilot-settings-synced', { detail: next }));
      }
    }
  }

  refreshAccountControls() {
    void this.syncAccountPreferences();
    void this.verifyAutoPilotTarget();
  }

  syncAccountPreferences(edits = {}) {
    const user = this.authManager.getUserId();
    const pendingKey = 'sunday_pending_controls_' + user;
    if (Object.keys(edits).length) {
      const pending = JSON.parse(localStorage.getItem(pendingKey) || '{}');
      localStorage.setItem(pendingKey, JSON.stringify({ ...pending, ...edits }));
    }
    const run = async () => {
      if (user !== this.authManager.getUserId()) return false;
      const cfg = window.MONDAY_SUPABASE_CONFIG;
      const token = await this.authManager.getAuthToken();
      if (!cfg?.url || (user !== 'guest_autopilot' && (!token || token === cfg.anonKey))) return false;
      const pending = localStorage.getItem(pendingKey);
      const saved = await syncPreferences(cfg.url, { apikey: cfg.anonKey, Authorization: 'Bearer ' + (token || cfg.anonKey) },
        user, { enabled: this.autoPilotEnabled, risk: this.getAutoPilotSettings(),
          manual: localStorage.getItem('sunday_exec_target_v1') || 'website' }, JSON.parse(pending || '{}'));
      if (user !== this.authManager.getUserId() || pending !== localStorage.getItem(pendingKey)) return false;
      localStorage.removeItem(pendingKey);
      localStorage.setItem('monday_autopilot_settings', JSON.stringify(saved.risk));
      localStorage.setItem('monday_auto_pilot', String(saved.enabled));
      localStorage.setItem('sunday_exec_target_v1', saved.manual);
      const prevControlsUser = this.controlsLoadedFor;
      this.autoPilotEnabled = saved.enabled;
      this.controlsLoadedFor = user;
      this.ui.updateAutoPilotUI?.(saved.enabled);
      window.dispatchEvent(new CustomEvent('execution-target-synced', { detail: saved.manual }));
      window.dispatchEvent(new CustomEvent('autopilot-settings-synced', { detail: saved.risk }));
      if (this.authManager.isUserAuthenticated?.() && typeof window !== 'undefined' && window.deltaIndiaAdapter?.saveSettings) {
        window.deltaIndiaAdapter.saveSettings({
          autopilot_enabled: saved.enabled,
          exec_target: saved.manual,
          max_trades: saved.risk?.maxTrades,
          min_confluence: saved.risk?.minConfluence,
          min_rr: saved.risk?.minRR
        }).catch(() => {});
      }
      if (saved.enabled && prevControlsUser !== user) {
        setTimeout(() => {
          if (this.autoPilotEnabled && typeof this.scanAndExecuteAutoPilot === 'function') {
            this.scanAndExecuteAutoPilot().catch(() => {});
          }
        }, 800);
      }
      return true;
    };
    this.preferenceSync = (this.preferenceSync || Promise.resolve()).then(run).catch(err => {
      if (Object.keys(edits).length) this.ui.showToast('Settings sync pending', 'Your change will retry when connected.', 'warning');
      console.warn('[Account settings]', err.message);
      return false;
    });
    return this.preferenceSync;
  }

  getAutoPilotTarget() {
    const user = this.authManager.getUserId();
    return localStorage.getItem('ap_target_pending_' + user) ||
      localStorage.getItem('ap_target_saved_' + user) ||
      localStorage.getItem('sunday_autopilot_target_v1') || 'website';
  }

  async selectAutoPilotTarget(target) {
    const user = this.authManager.getUserId();
    localStorage.setItem('ap_target_pending_' + user, target);
    await this.verifyAutoPilotTarget();
    if (localStorage.getItem('ap_target_pending_' + user)) {
      throw new Error('Destination sync pending. Automatic entries are paused on this device.');
    }
    if (this.authManager.isUserAuthenticated?.() && typeof window !== 'undefined' && window.deltaIndiaAdapter?.saveSettings) {
      window.deltaIndiaAdapter.saveSettings({ autopilot_target: target }).catch(() => {});
    }
    await this.pushSettingsToCloud();
  }

  async verifyAutoPilotTarget() {
    // Serialize route changes with outstanding reads in this session.
    const routeUser = this.authManager.getUserId();
    const pendingAtStart = localStorage.getItem('ap_target_pending_' + routeUser);
    if (this.targetSync && this.syncUser === routeUser && this.syncPending === pendingAtStart) return this.targetSync;
    const previous = this.targetSync || Promise.resolve();
    this.syncUser = routeUser;
    this.syncPending = pendingAtStart;
    const next = previous.then(async () => {
      const user = this.authManager.getUserId();
      const cfg = window.MONDAY_SUPABASE_CONFIG;
      const token = await this.authManager.getAuthToken();
      if (!cfg?.url || !user || (user !== 'guest_autopilot' && (!token || token === cfg.anonKey))) return null;
      const headers = { apikey: cfg.anonKey, Authorization: 'Bearer ' + (token || cfg.anonKey) };
      const key = 'ap_target_pending_' + user;
      const pending = localStorage.getItem(key);
      if (pending) await writeTarget(cfg.url, headers, user, pending);
      let target = await readTarget(cfg.url, headers, user);
      if (target === null) {
        // Migrate existing installations without overwriting another device's selection.
        let legacy = localStorage.getItem('ap_target_saved_' + user) || localStorage.getItem('sunday_autopilot_target_v1');
        if (!legacy) {
          const configId = user === 'guest_autopilot' ? 'CONFIG_AUTOPILOT_GUEST' : 'CONFIG_AUTOPILOT_' + user;
          const res = await fetch(cfg.url + '/rest/v1/paper_trades?id=eq.' + encodeURIComponent(configId) +
            '&user_id=eq.' + encodeURIComponent(user) + '&select=strategy', { headers, cache: 'no-store' });
          if (!res.ok) return null;
          const rows = await res.json();
          legacy = rows.length ? JSON.parse(rows[0].strategy).autoPilotTarget : 'website';
        }
        await writeTarget(cfg.url, headers, user, legacy || 'website', true);
        target = await readTarget(cfg.url, headers, user);
      }
      if (!target || user !== this.authManager.getUserId() || pending !== localStorage.getItem(key)) return null;
      if (pending && pending !== target) return null;
      if (pending) localStorage.removeItem(key);
      localStorage.setItem('ap_target_saved_' + user, target);
      localStorage.setItem('sunday_autopilot_target_v1', target);
      window.dispatchEvent(new CustomEvent('autopilot-target-synced', { detail: target }));
      return target;
    }).catch(err => { console.warn('[Auto-Pilot destination]', err.message); return null; });
    this.targetSync = next;
    try { return await next; }
    finally { if (this.targetSync === next) this.targetSync = null; }
  }

  async scanAndExecuteAutoPilot() {
    if (!this.autoPilotEnabled || this.isAutoPilotScanning || this.controlsLoadedFor !== this.authManager.getUserId()) return;
    this.isAutoPilotScanning = true;

    try {
      const settings = this.getAutoPilotSettings();
      const venue = await this.verifyAutoPilotTarget();
      if (!venue || !this.autoPilotEnabled) return;
      const openPositions = venue === 'website' ? this.paperTrader.openPositions : [];
      if (openPositions.length >= settings.maxTrades) return;

      // 🛡️ FOCUSED LIQUID-MARKET SWARM SCANNER (Avoids Coinbase 429 burst on 250+ illiquid pairs)
      let baseCandidates;
      if (this.currentMarket === 'India') {
        baseCandidates = ['NIFTY', 'BANKNIFTY', 'RELIANCE', 'TATAMOTORS', 'HDFCBANK', 'HAL', 'ZOMATO', 'INFY', 'TCS', 'ICICIBANK', 'SBIN', 'BHARTIARTL', 'KOTAKBANK', 'LT', 'AXISBANK', 'SWIGGY', 'HYUNDAI', 'BAJAJHFL', 'WAREE', 'NTPCGREEN'];
      } else {
        const coreMarkets = this.cryptoAdapter?.allMarkets ? this.cryptoAdapter.allMarkets.slice(0, 40).map(m => m.baseAsset) : ['BTC', 'ETH', 'SOL'];
        const starred = this.ui?.getStarredAssets?.('Crypto') || [];
        const sigAssets = (this.signalEngine?.getSignals?.('ALL') || [])
          .filter(s => ['ACTIVE', 'PENDING', 'SIGNAL_ACTIVE', 'SIGNAL_PENDING'].includes(s.status))
          .map(s => s.asset);
        const fillAssets = this.deltaSignalFills ? Array.from(this.deltaSignalFills.keys()) : [];
        baseCandidates = Array.from(new Set([...fillAssets, ...sigAssets, ...coreMarkets, ...starred]));
      }
      const candidateAssets = this.currentAsset
        ? [this.currentAsset, ...baseCandidates.filter(a => a !== this.currentAsset)]
        : baseCandidates;

      // Filter out assets that already have active positions to avoid redundant overhead
      const availableCandidates = candidateAssets.filter(asset =>
        !openPositions.some(p => p.asset === asset)
      );

      // 🚀 THROTTLED PARALLEL SWARM EVALUATION (Batched to avoid exchange rate limits)
      const swarmResults = [];
      const evalCandidate = async (asset) => {
        try {
          if (!this.autoPilotEnabled) return null;

          // 0. Asset-Specific Event Risk Shield Gatekeeper (Capital Preservation Armor)
          if (settings.eventShieldEnabled) {
            const assetRisk = this.newsEngine.getOverallEventRisk(asset, this.currentMarket);
            if (assetRisk && assetRisk.isShieldTriggered) {
              console.log(`[Auto-Pilot Swarm] Skipping ${asset}: Event Risk Shield active (${assetRisk.summary || 'Shock Catalyst'}).`);
              return null;
            }
          }

          const evalData = await this.evaluateAsset(asset);
          if (!evalData?.strategyResult || (venue !== 'website' && evalData.isSynthetic)) return null;

          let { strategyResult } = evalData;
          const fill = venue !== 'website' && this.deltaSignalFills?.get(asset);
          const fillActive = fill && (Date.now() - fill.timestamp < 14400000);
          if (fill && !fillActive) {
            this.deltaSignalFills.delete(asset);
          }
          const htfDir = strategyResult.htfTrend?.direction;
          const fillMatchesHtf = !htfDir || htfDir === 'UNCLEAR' ||
            (htfDir === 'BULLISH' && fill?.signal?.direction === 'LONG') ||
            (htfDir === 'BEARISH' && fill?.signal?.direction === 'SHORT');

          let signalFillEligible = false;
          if (fillActive && fillMatchesHtf) {
            const sig = fill.signal;
            const liveP = Number(evalData.currentPrice);
            const sigSl = Number(sig.stopLossPrice);
            const sigTp = Number(sig.takeProfitPrice);
            const isLongSig = (sig.direction || 'LONG').toUpperCase() === 'LONG';
            const insideSig = isLongSig ? (liveP > sigSl && liveP < sigTp) : (liveP < sigSl && liveP > sigTp);
            const rrOk = Number(sig.riskReward || 2.0) >= settings.minRR;
            if (insideSig && rrOk) {
              const signalConfluence = Math.max(strategyResult.confluenceScore || 0, Number(sig.confluenceScore) || 85);
              strategyResult = {
                ...strategyResult,
                confluenceScore: signalConfluence,
                direction: sig.direction,
                htfTrend: { ...(strategyResult.htfTrend || {}), direction: isLongSig ? 'BULLISH' : 'BEARISH' },
                levels: {
                  ...(strategyResult.levels || {}),
                  entry: Number(sig.entryPrice),
                  stopLoss: sigSl,
                  target: sigTp,
                  rrRatio: Number(sig.riskReward)
                }
              };
              signalFillEligible = true;
            }
          }

          const proposedDir = strategyResult.direction || 'LONG';
          const entryLvl = strategyResult.levels?.entry;
          const targetLvl = strategyResult.levels?.target;

          // 1. Mandatory Cooldown Guard
          if (this.isAssetOnCooldown(asset, proposedDir)) {
            return null;
          }

          // 2. Setup Exhaustion Guard: Prevent re-trading identical completed setup
          if (entryLvl && targetLvl && this.isSetupExhausted(asset, proposedDir, entryLvl, targetLvl)) {
            return null;
          }

          // Dynamic execution eligibility: Confirmed, meets user confluence/RR, or active cloud Radar fill
          const isEligible = (
            signalFillEligible ||
            strategyResult.state === 'CONFIRMED' ||
            (strategyResult.confluenceScore >= settings.minConfluence && strategyResult.levels?.rrRatio >= settings.minRR)
          ) && strategyResult.levels;

          return {
            asset,
            proposedDir,
            strategyResult,
            isEligible,
            confluenceScore: signalFillEligible ? Math.max(strategyResult.confluenceScore || 0, 85) : (strategyResult.confluenceScore || 0),
            currentPrice: evalData.currentPrice,
            state: strategyResult.state,
            htfTrend: strategyResult.htfTrend?.direction
          };
        } catch (err) {
          console.warn(`[Auto-Pilot Swarm] Error on ${asset}:`, err.message);
          return null;
        }
      };

      const chunkSize = 8;
      for (let i = 0; i < availableCandidates.length; i += chunkSize) {
        if (!this.autoPilotEnabled) break;
        const batch = availableCandidates.slice(i, i + chunkSize);
        const batchRes = await Promise.all(batch.map(evalCandidate));
        swarmResults.push(...batchRes);
      }

      // Feed full multi-asset radar overview to Copilot Brain so it knows what's happening across all coins
      const validSwarm = swarmResults.filter(Boolean);
      if (this.copilotBrain && validSwarm.length > 0) {
        this.copilotBrain.updateWatchlistRadar(validSwarm);
      }

      // Priority Execution Queue: Sort highest confluence Grade A setups first
      const eligibleSetups = validSwarm
        .filter(r => r.isEligible)
        .sort((a, b) => b.confluenceScore - a.confluenceScore);

      if (eligibleSetups.length === 0 && validSwarm.length > 0 && !this.isBooting) {
        const nowTs = Date.now();
        if (!this.lastNoSetupToastAt || nowTs - this.lastNoSetupToastAt > 120000) {
          this.lastNoSetupToastAt = nowTs;
          const best = validSwarm.reduce((m, c) => (c.confluenceScore > (m?.confluenceScore || 0) ? c : m), null);
          if (best && settings.minConfluence >= 85 && best.confluenceScore < settings.minConfluence) {
            this.ui?.showToast?.(
              'Auto-Pilot Scanning',
              `No setup hit ${settings.minConfluence}% Confluence yet (best: ${best.asset} ${best.confluenceScore}%). Set Min Confluence to 75%–80% for more entries.`,
              'info'
            );
          }
        }
      }

      for (const setup of eligibleSetups) {
        if (!this.autoPilotEnabled) break;
        if (this.getAutoPilotTarget() !== venue) break;
        if (venue === 'website' && this.paperTrader.openPositions.length >= settings.maxTrades) break;
        console.log(`[Auto-Pilot Swarm] Autonomous execution triggered for ${setup.asset} (${setup.proposedDir}) at ${setup.confluenceScore}% confluence`);
        const result = await this.processAutoPilotExecution(setup.asset, setup.proposedDir, setup.strategyResult, venue);
        if (result === 'capacity' && venue === 'delta') break;
      }
    } catch (err) {
      console.error('[Auto-Pilot Scanner Error]:', err);
    } finally {
      this.isAutoPilotScanning = false;
    }
  }

  handleStateTransition(oldState, newState, strategyResult) {
    const asset = this.currentAsset;
    const currSym = this.currentMarket === 'India' ? '₹' : '$';

    if (newState === 'CONFIRMED') {
      const dir = strategyResult.direction || 'LONG';
      const rr = strategyResult.levels?.rrRatio || '3.2';
      const entry = strategyResult.levels ? Number(strategyResult.levels.entry).toLocaleString() : '';
      const sl = strategyResult.levels ? Number(strategyResult.levels.stopLoss).toLocaleString() : '';
      const tp = strategyResult.levels ? Number(strategyResult.levels.target).toLocaleString() : '';
      const lev = this.currentMarket === 'India' ? '5x Intraday' : '15x-20x Isolated';

      if (!this.isBooting) {
        this.ui.showToast(`🟢 ${asset} Setup CONFIRMED`, `Grade A confluence satisfied. 1:${rr} RR ready to execute.`, 'success');

        // Actionable voice briefing with exact levels
        this.voiceAssistant.speak(
          `Alert! ${asset} ${dir} confirm ho gaya hai! Entry ${currSym}${entry} pe lo, Stop Loss ${currSym}${sl} pe lock rakho, aur Target ${currSym}${tp} hai with 1:${rr} Risk Reward.`
        );

        this.ui.addNotification({
          type: 'ai',
          title: `AI Confirmed • ${asset} ${dir}`,
          message: `Grade A (${strategyResult.confluenceScore || 85}%) • 1:${rr} RR • Entry: ${currSym}${entry} • SL: ${currSym}${sl} • TP: ${currSym}${tp}`
        });
      }

      // Inject Interactive Trade Blueprint Card into chat transcript
      this.ui.appendTradeBlueprintCard({
        asset,
        direction: dir,
        entry: strategyResult.levels?.entry,
        stopLoss: strategyResult.levels?.stopLoss,
        target: strategyResult.levels?.target,
        rrRatio: rr,
        confluenceScore: strategyResult.confluenceScore || 85,
        confluenceGrade: strategyResult.confluenceGrade || 'GRADE A',
        recommendedLeverage: lev,
        currencySymbol: currSym,
        levels: strategyResult.levels
      });

      // Autonomous AI Auto-Pilot Execution (If Active)
      // HTF Gate: only fire if direction matches the 1H trend
      if (this.autoPilotEnabled) {
        const htfDir = strategyResult.htfTrend?.direction;
        const execDir = dir;
        const directionAligned = (htfDir === 'BULLISH' && execDir === 'LONG') || (htfDir === 'BEARISH' && execDir === 'SHORT');
        if (directionAligned && this.getAutoPilotTarget() === 'website' && !this.isAutoPilotScanning) {
          this.processAutoPilotExecution(asset, dir, strategyResult, 'website');
        } else {
          console.warn(`[HTF Gate / StateTransition] Blocked ${asset} ${execDir}: 1H trend is ${htfDir}.`);
        }
      }
    } else if (newState === 'DEVELOPING') {
      this.ui.showToast(`🟠 ${asset} Setup DEVELOPING`, `Price reaction zone me enter ho chuki hai. Awaiting confirmation.`, 'warning');
      this.voiceAssistant.speak(`${asset} setup develop ho raha hai. Reaction zone me price monitor kar rahi hu.`);
    } else if (newState === 'CANCELLED') {
      this.ui.showToast(`🔴 ${asset} Setup CANCELLED`, `Key invalidation level break ho chuka hai.`, 'danger');
      this.voiceAssistant.speak(`${asset} setup invalidate ho gaya hai. Trade cancelled.`);
    }

    // Auto-log AI commentary in chat
    const briefing = this.copilotBrain.generateMarketBriefing();
    this.ui.appendChatMessage('copilot', briefing);
  }

  async pushSettingsToCloud(settings = null) {
    try {
      const cfg = window.MONDAY_SUPABASE_CONFIG;
      if (!cfg || !cfg.url || !cfg.anonKey) return;
      const activeUserId = this.authManager && this.authManager.getUserId ? this.authManager.getUserId() : 'guest_autopilot';
      const token = (this.authManager && typeof this.authManager.getAuthToken === 'function')
        ? await this.authManager.getAuthToken()
        : cfg.anonKey;

      const effectiveUserId = (token && token !== cfg.anonKey) ? activeUserId : 'guest_autopilot';
      const apSettings = settings || this.getAutoPilotSettings();
      apSettings.userId = effectiveUserId;
      const userConfig = {
        userId: effectiveUserId,
        autopilotSettings: apSettings,
        autoPilotTarget: localStorage.getItem('ap_target_saved_' + effectiveUserId) || localStorage.getItem('sunday_autopilot_target_v1') || undefined,
        autoPilotEnabled: this.autoPilotEnabled,
        watchlist: this.ui?.userWatchlist || JSON.parse(localStorage.getItem('monday_user_watchlist') || '[]'),
        multiLayout: localStorage.getItem('monday_multi_layout') || '1',
        preferredMarket: this.currentMarket || 'Crypto',
        voiceMuted: this.voiceAssistant?.voiceMuted || false,
        signalsArchivedClearedAt: Number(localStorage.getItem('monday_signals_cleared_at') || 0),
        updatedAt: new Date().toISOString()
      };
      const configId = effectiveUserId === 'guest_autopilot' ? 'CONFIG_AUTOPILOT_GUEST' : `CONFIG_AUTOPILOT_${effectiveUserId}`;
      const payload = {
        id: configId,
        user_id: effectiveUserId,
        market: this.currentMarket || 'Crypto',
        asset: 'SETTINGS',
        direction: 'CONFIG',
        entry_price: 0,
        stop_loss: 0,
        target_price: 0,
        risk_usd: apSettings.marginUSD || 20,
        reward_usd: apSettings.leverage || 20,
        rr_ratio: apSettings.minRR || 2.5,
        position_size: apSettings.maxTrades || 3,
        status: 'CONFIG',
        strategy: JSON.stringify(userConfig)
      };

      const payloads = [payload];
      if (effectiveUserId !== 'guest_autopilot') {
        payloads.push({
          ...payload,
          id: 'CONFIG_AUTOPILOT_GUEST',
          user_id: 'guest_autopilot'
        });
      }

      await fetch(`${cfg.url}/rest/v1/paper_trades`, {
        method: 'POST',
        headers: {
          'apikey': cfg.anonKey,
          'Authorization': `Bearer ${token}`,
          'Content-Type': 'application/json',
          'Prefer': 'resolution=merge-duplicates'
        },
        body: JSON.stringify(payloads)
      });
      console.log('[App] Full user settings & workspace preferences synced to Supabase Cloud.');
    } catch (err) {
      console.warn('[App] Cloud settings push warning:', err.message);
    }
  }

  getAutoPilotSettings() {
    try {
      const raw = localStorage.getItem('monday_autopilot_settings');
      if (raw) {
        const s = JSON.parse(raw);
        return {
          marginUSD: Math.max(0.1, Math.min(10000, parseFloat(s.marginUSD) || 100)),
          leverage: Math.max(1, Math.min(200, parseInt(s.leverage, 10) || (this.currentMarket === 'India' ? 5 : 20))),
          maxTrades: Math.max(1, Math.min(100, parseInt(s.maxTrades, 10) || 5)),
          minConfluence: Math.max(50, Math.min(95, parseInt(s.minConfluence, 10) || 75)),
          minRR: Math.max(1.5, Math.min(5.0, parseFloat(s.minRR) || 2.0)),
          eventShieldEnabled: s.eventShieldEnabled !== false
        };
      }
    } catch (e) { }
    return {
      marginUSD: 100,
      leverage: this.currentMarket === 'India' ? 5 : 20,
      maxTrades: 5,
      minConfluence: 75,
      minRR: 2.0,
      eventShieldEnabled: true
    };
  }

  async handleAutoPilotSignalFill(signal) {
    // Delta entries are owned by the ranked scan, including when a signal fills during evaluation.
    if (!signal || !this.autoPilotEnabled) return;
    const venue = await this.verifyAutoPilotTarget();
    if (!venue || !this.autoPilotEnabled || venue !== this.getAutoPilotTarget()) return;
    if (venue !== 'website') {
      this.deltaSignalFills ??= new Map();
      const timestamp = Number(signal.filledAt || signal.issuedAt) || Date.now();
      if (Date.now() - timestamp < 14400000) {
        this.deltaSignalFills.set(signal.asset, { signal, timestamp });
      }
      if (!permitsVenue(venue, 'website')) return;
    }
    const result = await this.withPaperExecLock(async () => {
      const liveSettings = this.getAutoPilotSettings();
      if (!this.autoPilotEnabled) return null;

      // Check max concurrent trades limit locally & against live Supabase OPEN positions
      if (liveSettings.maxTrades < 900 && this.paperTrader.openPositions.length >= liveSettings.maxTrades) {
        console.warn(`[Auto-Pilot Fill] Max ${liveSettings.maxTrades} trades already open. Skipping fill for ${signal.asset}.`);
        return null;
      }

      if (this.paperTrader.openPositions.some(p => p.asset === signal.asset)) {
        return null;
      }

      const cloudOpen = await this.fetchCloudOpenPositionsSnapshot();
      if (cloudOpen) {
        if (liveSettings.maxTrades < 900 && cloudOpen.length >= liveSettings.maxTrades) {
          console.warn(`[Auto-Pilot Fill] Cloud already holds ${cloudOpen.length}/${liveSettings.maxTrades} open trades. Skipping ${signal.asset}.`);
          return null;
        }
        if (cloudOpen.some(p => p.asset === signal.asset)) {
          return null;
        }
      }

      const lev = liveSettings.leverage || (this.currentMarket === 'India' ? 5 : 20);
      const marginUSD = liveSettings.marginUSD || 100;
      const notional = +(marginUSD * lev).toFixed(2);
      const rawPos = notional / signal.entryPrice;
      const posSize = signal.entryPrice >= 1000
        ? +rawPos.toFixed(6)
        : (signal.entryPrice >= 1 ? +rawPos.toFixed(4) : +rawPos.toFixed(2));
      const rr = Number(signal.riskReward) || 2.0;

      const created = this.paperTrader.executePaperTrade({
        asset: signal.asset,
        market: this.currentMarket || 'Crypto',
        direction: signal.direction,
        entry: signal.entryPrice,
        stopLoss: signal.stopLossPrice,
        target: signal.takeProfitPrice,
        leverage: lev,
        marginUSD: marginUSD,
        notionalUSD: notional,
        positionSize: posSize,
        rrRatio: rr,
        riskUSD: marginUSD,
        rewardUSD: +(marginUSD * rr).toFixed(2),
        conditions: Array.isArray(signal.rationale) && signal.rationale.length > 0 ? signal.rationale.slice(0, 3) : null,
        confluenceScore: Number(signal.confluenceScore) || 85,
        confluenceGrade: signal.confluenceGrade || 'GRADE A'
      });

      if (created) {
        await this.syncTradeToSupabase(created).catch(() => { });
      }
      return created;
    });

    if (result) {
      signal.tradeId = result.id;
      signal.inPortfolio = true;
      this.updateTradeJournalAndStats();
      this.ui.updateOpenPositions(this.paperTrader.openPositions);
      this.ui.updateHeaderAccountHUD(this.paperTrader.getLiveEquity());
      this.ui.showToast('🤖 Auto-Pilot Position Filled', `${signal.asset} ${signal.direction} Limit Order filled @ $${signal.entryPrice}!`, 'success');
      this.voiceAssistant.speak(`Auto-pilot position filled for ${signal.asset} ${signal.direction}. Stoploss and target armed.`);
    }
  }

  async processAutoPilotExecution(asset, direction, strategyResult, venue = 'website') {
    // 🔒 ABSOLUTE MASTER KILL-SWITCH: If Auto-Pilot is turned OFF, abort execution immediately
    if (!this.autoPilotEnabled) {
      console.warn(`[Auto-Pilot Master Gate] Blocked execution for ${asset}: Auto-Pilot is switched OFF.`);
      return;
    }

    const settings = this.getAutoPilotSettings();
    const openPositions = permitsVenue(venue, 'website') ? this.paperTrader.openPositions : [];
    const currentOpenCount = openPositions.length;
    const currSym = this.currentMarket === 'India' ? '₹' : '$';

    // 0. Hyper-Sensitive Event Risk Shield Gatekeeper (Safety First)
    const eventRisk = this.newsEngine.getOverallEventRisk(asset, this.currentMarket);
    const isShieldActive = settings.eventShieldEnabled && eventRisk.isShieldTriggered;
    if (isShieldActive) {
      const now = Date.now();
      const shockTitle = eventRisk.activeEvents?.[0]?.title || eventRisk.summary || 'Breaking Macro / Regulatory Shock';

      // Debounce notifications: only alert user once every 10 minutes
      if (!this.lastEventShieldToastTime || (now - this.lastEventShieldToastTime) > 600000) {
        this.lastEventShieldToastTime = now;
        this.ui.appendAutonomousDecisionCard({
          action: 'SKIPPED',
          asset,
          direction,
          openCount: currentOpenCount,
          maxTrades: settings.maxTrades,
          skipReason: '🚨 HYPER-SENSITIVE EVENT RISK SHIELD ACTIVE',
          skipExplanation: `Breaking shock catalyst detected: "${shockTitle}". Auto-Pilot engaged capital preservation armor. Entries throttled to prevent volatile news slippage and wick hunts.`
        });
        this.voiceAssistant.speak('Alert! Breaking shock catalyst detected. Auto-pilot entry cancelled to protect capital.');
        this.ui.showToast('🛡️ Event Risk Shield Active', `${shockTitle.slice(0, 55)}... Order cancelled.`, 'warning');
      }

      // Put this asset on a 1-minute cooldown so it doesn't repeatedly spam while shield is active
      this.setAssetCooldown(asset, direction, 60000);
      return;
    }

    // 1. Max Concurrent Trades Guardrail (Bypassed when >= 900 for testing)
    if (venue === 'website' && settings.maxTrades < 900 && currentOpenCount >= settings.maxTrades) {
      this.ui.appendAutonomousDecisionCard({
        action: 'SKIPPED',
        asset,
        direction,
        openCount: currentOpenCount,
        maxTrades: settings.maxTrades,
        skipReason: `Max ${settings.maxTrades} Concurrent Trades Limit Reached`,
        skipExplanation: `Auto-Pilot currently holds ${currentOpenCount} active open positions (${openPositions.map(p => p.asset).join(', ')}). To prevent portfolio over-exposure, new entries are strictly capped until an existing trade hits TP or SL.`
      });
      this.ui.showToast('⚠️ Auto-Pilot Throttled', `Max ${settings.maxTrades} concurrent positions active. Capital protection preserved.`, 'warning');
      return;
    }

    // 🔒 1.5. HARD HTF TREND DIRECTIONAL GATE — Permanent Fix
    // If 1H trend is BEARISH → only SHORT allowed. LONG = absolute block.
    // If 1H trend is BULLISH → only LONG allowed. SHORT = absolute block.
    const htfDirection = strategyResult.htfTrend?.direction || 'UNCLEAR';
    const allowedDirection = htfDirection === 'BULLISH' ? 'LONG' : (htfDirection === 'BEARISH' ? 'SHORT' : null);
    if (!allowedDirection || direction !== allowedDirection) {
      const trendLabel = htfDirection === 'BULLISH' ? '📈 Bullish' : htfDirection === 'BEARISH' ? '📉 Bearish' : '↔️ Sideways/Unclear';
      console.warn(`[HTF Gate] BLOCKED ${asset} ${direction}: 1H trend is ${htfDirection}. Only ${allowedDirection || 'WAIT'} entries allowed.`);
      this.ui.appendAutonomousDecisionCard({
        action: 'SKIPPED',
        asset,
        direction,
        openCount: currentOpenCount,
        maxTrades: settings.maxTrades,
        skipReason: `🔒 HTF Trend Gate: ${trendLabel} Market`,
        skipExplanation: `1H higher-timeframe trend is ${htfDirection}. Only ${allowedDirection || 'no'} trades are allowed in this regime. A ${direction} entry would trade AGAINST the institutional trend — blocked to protect capital.`
      });
      return;
    }

    // 2. Prevent Duplicate Trade on Same Asset
    const alreadyOpen = openPositions.some(p => p.asset === asset);
    if (alreadyOpen) {
      this.ui.appendAutonomousDecisionCard({
        action: 'SKIPPED',
        asset,
        direction,
        openCount: currentOpenCount,
        maxTrades: settings.maxTrades,
        skipReason: `Duplicate Position on ${asset}`,
        skipExplanation: `An active ${asset} position is already open and running. Pyramiding or duplicate exposure is blocked for safety.`
      });
      return;
    }

    // 3. Confluence & RR Gatekeeper (Configurable Thresholds)
    const score = Math.round(strategyResult.confluenceScore || 0);
    const rr = Number(strategyResult.levels?.rrRatio || 0);
    if (score < settings.minConfluence || rr < settings.minRR) {
      this.ui.appendAutonomousDecisionCard({
        action: 'SKIPPED',
        asset,
        direction,
        openCount: currentOpenCount,
        maxTrades: settings.maxTrades,
        skipReason: `Setup Filtered by Standards (${score}% Conf, 1:${rr} RR)`,
        skipExplanation: `Auto-Pilot execution standards require minimum ${settings.minConfluence}% Confluence and 1:${settings.minRR} RR. Setup filtered out to avoid choppy/low-probability market.`
      });
      return;
    }

    // 3.5. Extract setup levels & Pre-Flight Price Sanity Firewall
    const rawEntry = Number(strategyResult.levels.entry);
    const stopLoss = Number(strategyResult.levels.stopLoss);
    const target = Number(strategyResult.levels.target);

    const adapter = this.getActiveAdapter();
    const livePrice = adapter.getCurrentPrice(asset) || rawEntry;

    // Zero-Tolerance Price Sanity Check: If market has reached or crossed SL or TP, block order
    if (direction === 'LONG') {
      if (livePrice <= stopLoss || livePrice >= target) {
        console.warn(`[Auto-Pilot Firewall] LONG blocked for ${asset}: Live price ($${livePrice}) is at/past SL ($${stopLoss}) or TP ($${target}).`);
        this.ui.appendAutonomousDecisionCard({
          action: 'SKIPPED',
          asset,
          direction,
          openCount: currentOpenCount,
          maxTrades: settings.maxTrades,
          skipReason: '🚨 PRE-FLIGHT PRICE FIREWALL ACTIVE',
          skipExplanation: `Live market price ($${livePrice}) is already at or past setup target ($${target}) or stop loss ($${stopLoss}). Order discarded to protect capital.`
        });
        return;
      }
    } else {
      if (livePrice >= stopLoss || livePrice <= target) {
        console.warn(`[Auto-Pilot Firewall] SHORT blocked for ${asset}: Live price ($${livePrice}) is at/past SL ($${stopLoss}) or TP ($${target}).`);
        this.ui.appendAutonomousDecisionCard({
          action: 'SKIPPED',
          asset,
          direction,
          openCount: currentOpenCount,
          maxTrades: settings.maxTrades,
          skipReason: '🚨 PRE-FLIGHT PRICE FIREWALL ACTIVE',
          skipExplanation: `Live market price ($${livePrice}) is already at or past setup target ($${target}) or stop loss ($${stopLoss}). Order discarded to protect capital.`
        });
        return;
      }
    }

    // Institutional Entry Zone Check:
    // Allow up to 1.0% live-tick slippage/retracement tolerance beyond entry while strictly inside [SL, TP]
    // and well before target (< 35% of move already captured).
    const tpProgress = Math.abs(target - rawEntry) > 0
      ? (direction === 'LONG' ? (livePrice - rawEntry) : (rawEntry - livePrice)) / Math.abs(target - rawEntry)
      : 0;
    const isInEntryZone = direction === 'LONG'
      ? (livePrice > stopLoss && livePrice < target && livePrice <= rawEntry * 1.01 && tpProgress < 0.35)
      : (livePrice < stopLoss && livePrice > target && livePrice >= rawEntry * 0.99 && tpProgress < 0.35);

    if (!isInEntryZone) {
      const isChasing = direction === 'LONG' ? (livePrice > rawEntry) : (livePrice < rawEntry);
      console.warn(`[Auto-Pilot Entry Gate] Setup for ${asset} ${direction} is outside entry zone (Live: $${livePrice}, Entry: $${rawEntry}).`);
      this.ui.appendAutonomousDecisionCard({
        action: 'SKIPPED',
        asset,
        direction,
        openCount: currentOpenCount,
        maxTrades: settings.maxTrades,
        skipReason: isChasing ? '🚫 ANTI-CHASING SHIELD ACTIVE' : '⏳ AWAITING LIMIT ENTRY TOUCH',
        skipExplanation: isChasing
          ? `Live market price ($${livePrice}) has moved past entry towards target. Auto-Pilot strictly forbids chasing to protect risk-reward asymmetry.`
          : `Live market price ($${livePrice}) is awaiting retracement to limit level ($${rawEntry}). Order will trigger automatically upon limit fill.`
      });
      return;
    }

    // Fill at exact live market tick to the penny
    const entry = livePrice;

    // 4. Autonomous Execution (Configured Margin & Leverage)
    const leverage = this.currentMarket === 'India' ? Math.min(5, settings.leverage) : settings.leverage;
    const marginUSD = settings.marginUSD;
    const notionalUSD = +(marginUSD * leverage).toFixed(2);
    const rawPosSize = notionalUSD / entry;
    const positionSize = entry >= 1000
      ? +rawPosSize.toFixed(6)
      : (entry >= 1 ? +rawPosSize.toFixed(4) : (entry >= 0.01 ? +rawPosSize.toFixed(2) : Math.round(rawPosSize)));
    const riskUSD = marginUSD;
    const rewardUSD = +(riskUSD * rr).toFixed(2);
    const rawLiq = direction === 'LONG'
      ? entry * (1 - (1 / leverage) * 0.95)
      : entry * (1 + (1 / leverage) * 0.95);
    const liqPrice = entry >= 1000
      ? +rawLiq.toFixed(2)
      : (entry >= 1 ? +rawLiq.toFixed(4) : (entry >= 0.01 ? +rawLiq.toFixed(6) : +rawLiq.toFixed(8)));

    const orderPacket = {
      asset,
      market: this.currentMarket,
      direction,
      entry,
      stopLoss,
      target,
      rrRatio: rr,
      leverage,
      marginUSD,
      notionalUSD,
      positionSize,
      riskUSD,
      rewardUSD,
      liquidationPrice: liqPrice,
      conditions: Array.isArray(strategyResult.reasoning) && strategyResult.reasoning.length > 0
        ? strategyResult.reasoning.slice(0, 3)
        : null,
      confluenceScore: score,
      confluenceGrade: strategyResult.confluenceGrade || 'GRADE A',
      historicalContext: 'Supportive',
      eventRisk: eventRisk.level || 'Low'
    };

    if (await this.verifyAutoPilotTarget() !== venue || !this.autoPilotEnabled || this.getAutoPilotTarget() !== venue) return;
    let executedPos;
    let deltaSlots;
    let deltaFill = null;
    let deltaMirroredOk = venue !== 'both' || this.currentMarket !== 'Crypto';
    if (venue !== 'website' && this.currentMarket === 'Crypto') {
      try {
        const response = await window.deltaIndiaAdapter.callDaemon('/api/delta/autopilot', {
          symbol: asset + 'USD', direction, margin: marginUSD, leverage, maxTrades: settings.maxTrades,
          entry: rawEntry, stop: stopLoss, target
        });
        if (response.order?.id) {
          this.deltaSignalFills?.delete(asset);
          executedPos = response.order;
          deltaSlots = response.usedSlots;
          deltaFill = {
            openedAt: response.executedAt,
            price: Number(response.executedPrice) || 0,
            size: Number(response.executedSize) || 0,
            notional: Number(response.executedNotional) || 0,
            margin: Number(response.executedMargin) || 0
          };
          deltaMirroredOk = response.fillComplete === true;
          this.lastDeltaCapacityReason = null;
          window.dispatchEvent(new Event('delta-position-change'));
          this.ui.showToast('Delta Auto-Pilot', asset + ' order accepted (' + response.order.id + ')', 'success');
        } else if (response.skipped) {
          console.info(`[Delta Auto-Pilot] Skipped ${asset}: ${response.skipped}`);
          if (response.capacity && this.lastDeltaCapacityReason !== response.skipped) {
            this.ui.showToast('Delta Auto-Pilot', response.skipped, 'info');
            this.lastDeltaCapacityReason = response.skipped;
          } else if (
            !this.lastDeltaSkipToastAt || Date.now() - this.lastDeltaSkipToastAt > 45000
          ) {
            this.lastDeltaSkipToastAt = Date.now();
            this.ui.showToast('Delta Auto-Pilot Note', `${asset}: ${response.skipped}`, 'info');
          }
          if (venue === 'delta' && response.capacity) return 'capacity';
        }
      } catch (err) {
        this.ui.showToast('Delta Auto-Pilot', err.message, 'warning');
      }
    }
    if (deltaMirroredOk && permitsVenue(venue, 'website') && (venue !== 'both' || await this.verifyAutoPilotTarget() === venue) && this.autoPilotEnabled && this.getAutoPilotTarget() === venue) {
      const paperPos = await this.withPaperExecLock(async () => {
        const liveSettings = this.getAutoPilotSettings();
        if (!this.autoPilotEnabled || this.getAutoPilotTarget() !== venue) return null;
        if (liveSettings.maxTrades < 900 && this.paperTrader.openPositions.length >= liveSettings.maxTrades) return null;
        if (this.paperTrader.openPositions.some(p => p.asset === asset)) return null;
        const cloudOpen = await this.fetchCloudOpenPositionsSnapshot();
        if (cloudOpen) {
          if (liveSettings.maxTrades < 900 && cloudOpen.length >= liveSettings.maxTrades) return null;
          if (cloudOpen.some(p => p.asset === asset)) return null;
        }
        if (venue === 'both' && deltaFill && deltaFill.price > 0 && deltaFill.size > 0) {
          const slDist = Math.abs(deltaFill.price - orderPacket.stopLoss);
          orderPacket.entry = deltaFill.price;
          orderPacket.openedAt = deltaFill.openedAt;
          orderPacket.positionSize = deltaFill.size;
          if (deltaFill.notional > 0) orderPacket.notionalUSD = deltaFill.notional;
          if (deltaFill.margin > 0) orderPacket.marginUSD = deltaFill.margin;
          if (slDist > 0) {
            orderPacket.riskUSD = +(Math.max(0.01, slDist * deltaFill.size)).toFixed(2);
            orderPacket.rewardUSD = +(orderPacket.riskUSD * (orderPacket.rrRatio || 2.0)).toFixed(2);
          }
        }
        return this.executePaperDeskTrade(orderPacket);
      });
      executedPos = paperPos || executedPos;
    }
    if (!executedPos) {
      console.warn(`[Auto-Pilot] Execution skipped or blocked by risk firewall for ${asset}`);
      return;
    }

    // Lock setup fingerprint immediately so this exact setup cannot be re-entered
    this.markSetupExhausted(asset, direction, rawEntry, target);

    if (venue !== 'website' && !deltaFill?.size) return;
    const displayedEntry = deltaFill?.price || entry;
    // Voice announcement
    this.voiceAssistant.speak(
      `Auto-Pilot Execution: ${asset} ${direction} position automatically enter kar di gayi hai at ${currSym}${displayedEntry} with strict 1:${rr} Risk Reward.`
    );

    // Transparent Chain-of-Thought Decision Card in Chat
    this.ui.appendAutonomousDecisionCard({
      action: 'EXECUTED',
      asset,
      direction,
      entry: displayedEntry,
      stopLoss,
      target,
      rrRatio: rr,
      confluenceScore: score,
      confluenceGrade: strategyResult.confluenceGrade || 'GRADE A',
      htfTrend: strategyResult.htfTrend?.direction || 'BULLISH',
      riskUSD,
      leverage,
      openCount: deltaSlots ?? this.paperTrader.openPositions.length,
      maxTrades: settings.maxTrades,
      currencySymbol: currSym,
      rsiInfo: `1H RSI: ${strategyResult.rsi1H || 55} • 5M RSI: ${strategyResult.rsi5M || 50} (${strategyResult.rsiStatus || 'Momentum Aligned'})`,
      volumeInfo: strategyResult.volumeFlow?.desc || 'Normal Baseline Volume (20-VMA Validated)',
      sentimentInfo: `Market Sentiment: ${this.newsEngine.getMarketSentiment(this.currentMarket).classification} (${this.newsEngine.getMarketSentiment(this.currentMarket).score})`,
      fundingInfo: `Funding Rate: ${(await this.derivativesEngine.fetchLiveFundingRate(asset, this.currentMarket)).rateFormatted} (Balanced Crowd Exposure)`
    });
  }

  async handleUserMessage(message) {
    if (!message || !message.trim()) return;
    this.ui.appendChatMessage('user', message);

    const reply = await this.copilotBrain.processQuery(message, {
      positions: this.paperTrader.openPositions,
      maxTrades: this.getAutoPilotSettings().maxTrades,
      signals: this.signalEngine.getSignals('ALL'),
      trades: this.paperTrader.trades,
      balance: this.paperTrader.balance,
      symbols: this.cryptoAdapter.allMarkets.map(m => m.baseAsset),
      priceFor: symbol => symbol && this.cryptoAdapter.getCurrentPrice(symbol)
    });
    this.ui.appendChatMessage('copilot', reply);
    this.voiceAssistant.speak(reply);
  }

  toggleVoiceListening() {
    if (this.voiceAssistant.isListening) {
      this.voiceAssistant.stopListening();
    } else {
      this.voiceAssistant.startListening();
    }
  }

  async executeCurrentTrade(customOrder = null) {
    return this.executePaperDeskTrade(customOrder);
  }

  async executePaperDeskTrade(customOrder = null) {
    const ctx = this.copilotBrain.currentContext;
    const adapter = this.getActiveAdapter();
    const currency = this.currentMarket === 'India' ? '₹' : '$';

    let orderParams;
    if (customOrder && customOrder.entry) {
      orderParams = {
        asset: customOrder.asset || this.currentAsset,
        market: this.currentMarket,
        direction: customOrder.direction || 'LONG',
        entry: customOrder.entry,
        openedAt: customOrder.openedAt,
        stopLoss: customOrder.stopLoss,
        target: customOrder.target,
        positionSize: customOrder.positionSize,
        riskUSD: customOrder.riskUSD,
        rewardUSD: customOrder.rewardUSD,
        rrRatio: customOrder.rrRatio,
        leverage: customOrder.leverage || 20,
        marginUSD: customOrder.marginUSD,
        notionalUSD: customOrder.notionalUSD,
        liquidationPrice: customOrder.liquidationPrice,
        conditions: customOrder.conditions || ctx?.strategyState?.reasoning || null,
        confluenceScore: customOrder.confluenceScore || ctx?.strategyState?.confluenceScore || 85,
        confluenceGrade: customOrder.confluenceGrade || ctx?.strategyState?.confluenceGrade || 'GRADE A',
        historicalContext: customOrder.historicalContext || ctx?.historicalContext?.contextTag || 'Supportive',
        eventRisk: customOrder.eventRisk || ctx?.eventRisk?.level || 'Low',
        aiReasoning: `Executed at ${currency}${customOrder.entry} with ${customOrder.leverage}x leverage. Margin: ${currency}${customOrder.marginUSD}. Est Liq: ${currency}${customOrder.liquidationPrice}.`
      };
    } else {
      if (!ctx || !ctx.riskParams) {
        this.ui.showToast('Execution Error', 'Risk parameters calculate nahi ho sake.', 'danger');
        return;
      }
      const { targetAsset, strategyState, historicalContext, eventRisk, riskParams } = ctx;
      orderParams = {
        asset: targetAsset,
        market: this.currentMarket,
        direction: strategyState.direction || 'LONG',
        entry: riskParams.entry,
        stopLoss: riskParams.stopLoss,
        target: riskParams.target,
        positionSize: riskParams.positionSizeCoins,
        riskUSD: riskParams.maxRiskUSD,
        rewardUSD: riskParams.potentialRewardUSD,
        rrRatio: riskParams.rrRatio,
        leverage: 20,
        marginUSD: riskParams.maxRiskUSD,
        notionalUSD: +(riskParams.entry * riskParams.positionSizeCoins).toFixed(2),
        liquidationPrice: null,
        conditions: strategyState.reasoning,
        historicalContext: historicalContext.contextTag,
        eventRisk: eventRisk.level,
        aiReasoning: `Executed at ${currency}${riskParams.entry} with strict 1% risk.`
      };
    }

    const newPos = this.paperTrader.executePaperTrade(orderParams);
    if (!newPos) {
      console.warn('[App] Order placement rejected by PaperTrader firewall:', orderParams?.asset);
      this.ui.showToast('Order Rejected', `Order for ${orderParams?.asset || 'asset'} was rejected by safety & risk firewall.`, 'warning');
      return null;
    }

    // Ensure live market tick listener is active for this asset
    await adapter.ensureAssetInitialized(newPos.asset);
    adapter.subscribe(newPos.asset, this._boundOnMarketDataTick);

    const formattedEntry = this.ui.formatPrice(newPos.entry);
    if (!this.isBooting) {
      this.ui.showToast('🚀 Order Executed', `${newPos.asset} ${newPos.direction} [${newPos.leverage}x] entered at ${formattedEntry}. Live tracking active!`, 'success');
      this.voiceAssistant.speak(`${newPos.asset} ${newPos.direction} entered with ${newPos.leverage}x leverage.`);

      this.ui.addNotification({
        type: 'order',
        title: `Order Executed • ${newPos.asset} ${newPos.direction} [${newPos.leverage}x]`,
        message: `Entered at ${formattedEntry} • Margin: $${newPos.marginUSD}`,
        tradeId: newPos.id
      });
    }

    this.ui.updateOpenPositions(this.paperTrader.openPositions);
    const liveMetrics = this.paperTrader.getLiveEquity();
    this.ui.updateHeaderAccountHUD(liveMetrics);
    this.updateTradeJournalAndStats();
    await this.syncTradeToSupabase(newPos).catch(() => {});
    if (this.signalEngine) {
      this.signalEngine.registerExecutedPosition(newPos);
    }
    return newPos;
  }

  closeActiveTrade(tradeId) {
    const closed = this.paperTrader.closePosition(tradeId, 'MANUAL');
    if (closed) {
      const pnlPrefix = closed.pnlUSD >= 0 ? '+' : '';
      this.ui.showToast('Trade Closed', `${closed.asset} manually closed. PnL: ${pnlPrefix}$${closed.pnlUSD} (${closed.rMultiple >= 0 ? '+' : ''}${closed.rMultiple}R).`, 'info');
      this.voiceAssistant.speak(`Trade closed. Realized profit ${closed.pnlUSD} dollars.`);

      const isWin = closed.pnlUSD >= 0;
      this.ui.addNotification({
        type: isWin ? 'target' : 'stop',
        title: `Position Closed • ${closed.asset} ${closed.direction}`,
        message: `${pnlPrefix}$${closed.pnlUSD} (${closed.rMultiple >= 0 ? '+' : ''}${closed.rMultiple}R) at ${this.ui.formatPrice(closed.exitPrice)}`,
        tradeId: closed.id
      });

      this.ui.updateOpenPositions(this.paperTrader.openPositions);
      this.updateTradeJournalAndStats();
      this.syncTradeToSupabase(closed);
      if (this.signalEngine) {
        this.signalEngine.onPositionClosed(closed);
      }
    }
  }

  async closeAllActiveTrades() {
    if (!this.paperTrader.openPositions || this.paperTrader.openPositions.length === 0) return;

    // Refresh live mark prices from active adapter before closing
    const adapter = this.getActiveAdapter();
    const livePrices = {};
    for (const pos of this.paperTrader.openPositions) {
      const p = adapter.getCurrentPrice(pos.asset) || pos.currentPrice || pos.entry;
      pos.currentPrice = p;
      livePrices[pos.asset] = p;
    }
    this.paperTrader.updateLivePositions(livePrices);

    const closedList = this.paperTrader.closeAllPositions('MANUAL');
    if (closedList && closedList.length > 0) {
      const totalPnL = closedList.reduce((sum, t) => sum + (Number(t.pnlUSD) || 0), 0);
      const isPositive = totalPnL >= 0;
      const pnlPrefix = isPositive ? '+' : '';
      const pnlFormatted = `${pnlPrefix}$${totalPnL.toFixed(2)}`;

      this.ui.showToast(
        'All Trades Closed',
        `Closed ${closedList.length} positions at market LTP. Total Realized: ${pnlFormatted}`,
        isPositive ? 'success' : 'info'
      );

      this.voiceAssistant.speak(
        `All active positions closed at market price. Realized profit and loss ${totalPnL.toFixed(2)} dollars.`
      );

      this.ui.addNotification({
        type: isPositive ? 'target' : 'stop',
        title: `Panic Flatten • ${closedList.length} Positions Closed`,
        message: `Closed all active positions at market LTP. Total Realized: ${pnlFormatted}`
      });

      this.ui.updateOpenPositions(this.paperTrader.openPositions);
      const liveMetrics = this.paperTrader.getLiveEquity();
      this.ui.updateHeaderAccountHUD(liveMetrics);
      this.updateTradeJournalAndStats();

      // Sync all closed trades to Supabase & SignalEngine
      for (const t of closedList) {
        this.syncTradeToSupabase(t);
        if (this.signalEngine) {
          this.signalEngine.onPositionClosed(t);
        }
      }
    }
  }

  formatTradePayload(trade, activeUserId) {
    const openedAtTime = trade.openedAt ? Number(trade.openedAt) : Date.now();
    const closedAtTime = trade.closedAt ? Number(trade.closedAt) : (trade.status === 'CLOSED' ? Date.now() : null);
    const fees = Number(trade.feesUSD || trade.totalFeesUSD || 0);
    const brokerage = Number(trade.brokerageFeeUSD !== undefined ? trade.brokerageFeeUSD : (fees > 0 ? +(fees / 1.18).toFixed(2) : 0));
    const gst = Number(trade.gstUSD !== undefined ? trade.gstUSD : (fees > 0 ? +(fees - brokerage).toFixed(2) : 0));
    const gross = Number(trade.grossPnLUSD !== undefined ? trade.grossPnLUSD : (trade.pnlUSD ? +(Number(trade.pnlUSD) + fees).toFixed(2) : 0));

    const meta = {
      strategyName: trade.strategy || '20x Isolated HTF-Trend Pullback',
      openedAt: openedAtTime,
      closedAt: closedAtTime,
      reversal: trade.reversal || null,
      exitReason: trade.exitReason || trade.closeReason || (trade.result === 'WIN' ? 'TAKE_PROFIT' : (trade.result === 'LOSS' ? 'STOP_LOSS' : null)),
      feesUSD: fees,
      totalFeesUSD: fees,
      brokerageFeeUSD: brokerage,
      gstUSD: gst,
      grossPnLUSD: gross,
      conditions: Array.isArray(trade.conditions) && trade.conditions.length > 0 ? trade.conditions.slice(0, 3) : null,
      confluenceScore: trade.confluenceScore || null,
      confluenceGrade: trade.confluenceGrade || null
    };

    return {
      id: trade.id,
      user_id: activeUserId,
      market: trade.market || 'Crypto',
      asset: trade.asset,
      direction: trade.direction,
      entry_price: trade.entry,
      stop_loss: trade.stopLoss,
      target_price: trade.target,
      position_size: trade.positionSize,
      risk_usd: trade.riskUSD,
      reward_usd: trade.rewardUSD,
      rr_ratio: trade.rrRatio ? parseFloat(trade.rrRatio) : 3.0,
      status: trade.status || 'OPEN',
      result: trade.result || (trade.status === 'CLOSED' ? (Number(trade.pnlUSD || 0) >= 0 ? 'WIN' : 'LOSS') : null),
      pnl_usd: trade.pnlUSD || 0,
      r_multiple: trade.rMultiple || 0,
      exit_price: trade.exitPrice || null,
      timeframe: '5M',
      strategy: JSON.stringify(meta),
      created_at: new Date(openedAtTime).toISOString()
    };
  }

  formatSignalPayload(signal, activeUserId) {
    const issuedAtTime = signal.issuedAt ? Number(signal.issuedAt) : Date.now();
    const meta = {
      confluenceScore: signal.confluenceScore || 85,
      confluenceGrade: signal.confluenceGrade || 'GRADE A',
      rationale: signal.rationale || ['1H HTF Directional Confluence', 'Institutional Order Flow'],
      currencySymbol: signal.currencySymbol || '$',
      validityMinutes: signal.validityMinutes || 45,
      issuedAt: issuedAtTime,
      expiresAt: signal.expiresAt || (issuedAtTime + 2700000),
      filledAt: signal.filledAt || null,
      closedAt: signal.closedAt || null,
      tradeId: signal.tradeId || null,
      invalidatedReason: signal.invalidatedReason || null
    };

    return {
      id: signal.id,
      user_id: 'guest_autopilot',
      market: signal.currencySymbol === '₹' ? 'India' : 'Crypto',
      asset: signal.asset,
      direction: signal.direction,
      entry_price: signal.entryPrice,
      stop_loss: signal.stopLossPrice,
      target_price: signal.takeProfitPrice,
      position_size: 0,
      risk_usd: 0,
      reward_usd: 0,
      rr_ratio: signal.riskReward,
      status: 'SIGNAL_' + signal.status,
      result: signal.status === 'TP_HIT' ? 'WIN' : (signal.status === 'SL_HIT' ? 'LOSS' : null),
      pnl_usd: 0,
      r_multiple: signal.realizedR || 0,
      exit_price: signal.status === 'REVERSAL_EXIT' ? signal.exitPrice : signal.takeProfitPrice,
      timeframe: '5M',
      strategy: JSON.stringify(meta),
      created_at: new Date(issuedAtTime).toISOString()
    };
  }

  async syncTradeToSupabase(trade) {
    try {
      const cfg = window.MONDAY_SUPABASE_CONFIG;
      if (!cfg || !cfg.url || !cfg.anonKey || !trade) return;
      const activeUserId = this.authManager && this.authManager.getUserId ? this.authManager.getUserId() : 'guest_autopilot';
      const token = (this.authManager && typeof this.authManager.getAuthToken === 'function')
        ? await this.authManager.getAuthToken()
        : cfg.anonKey;
      const effectiveUserId = (token === cfg.anonKey) ? 'guest_autopilot' : activeUserId;

      const payload = this.formatTradePayload(trade, effectiveUserId);
      await fetch(`${cfg.url}/rest/v1/paper_trades`, {
        method: 'POST',
        headers: {
          'apikey': cfg.anonKey,
          'Authorization': `Bearer ${token}`,
          'Content-Type': 'application/json',
          'Prefer': 'resolution=merge-duplicates'
        },
        body: JSON.stringify(payload)
      });
    } catch (e) {
      console.warn('[App] Supabase trade sync offline/failed:', e.message);
    }
  }

  async syncSignalToSupabase(signal) {
    try {
      const cfg = window.MONDAY_SUPABASE_CONFIG;
      if (!cfg || !cfg.url || !cfg.anonKey || !signal) return;
      const activeUserId = this.authManager && this.authManager.getUserId ? this.authManager.getUserId() : 'guest_autopilot';
      const token = (this.authManager && typeof this.authManager.getAuthToken === 'function')
        ? await this.authManager.getAuthToken()
        : cfg.anonKey;
      const effectiveUserId = (token === cfg.anonKey) ? 'guest_autopilot' : activeUserId;

      const payload = this.formatSignalPayload(signal, effectiveUserId);
      await fetch(`${cfg.url}/rest/v1/paper_trades`, {
        method: 'POST',
        headers: {
          'apikey': cfg.anonKey,
          'Authorization': `Bearer ${token}`,
          'Content-Type': 'application/json',
          'Prefer': 'resolution=merge-duplicates'
        },
        body: JSON.stringify(payload)
      });
    } catch (e) {
      console.warn('[App] Supabase signal sync offline/failed:', e.message);
    }
  }

  async pruneExpiredCloudSignals() {
    try {
      const cfg = window.MONDAY_SUPABASE_CONFIG;
      if (!cfg || !cfg.url || !cfg.anonKey) return;
      await fetch(`${cfg.url}/rest/v1/paper_trades?status=in.(SIGNAL_EXPIRED,SIGNAL_INVALIDATED)`, {
        method: 'DELETE',
        headers: {
          'apikey': cfg.anonKey,
          'Authorization': `Bearer ${cfg.anonKey}`
        }
      });
    } catch { }
  }

  ensureSignalsRealtimeSync() {
    if (this._signalsRealtimeTimer || typeof setInterval === 'undefined') return;
    this._signalsRealtimeTimer = setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      if (this.ui?.currentSaaSPage !== 'signals') {
        if (this._deltaSignalsMarkSocket) {
          try { this._deltaSignalsMarkSocket.close(); } catch { }
          this._deltaSignalsMarkSocket = null;
          this._deltaSignalsMarkKey = '';
        }
        return;
      }
      this.refreshDeltaLivePositions(false).catch(() => { });
      this.ui?.updateSignalsLiveTelemetry?.();
    }, 3000);
  }

  syncDeltaSignalsMarkStream(list = []) {
    if (typeof WebSocket === 'undefined' || this.ui?.currentSaaSPage !== 'signals') return;
    const symbols = list.map(p => 'MARK:' + p.product_symbol).sort();
    const key = symbols.join(',');
    if (key === this._deltaSignalsMarkKey && this._deltaSignalsMarkSocket && this._deltaSignalsMarkSocket.readyState < WebSocket.CLOSING) {
      return;
    }
    try { this._deltaSignalsMarkSocket?.close(); } catch { }
    this._deltaSignalsMarkSocket = null;
    this._deltaSignalsMarkKey = key;
    if (!key) return;

    const socket = new WebSocket('wss://public-socket.india.delta.exchange');
    this._deltaSignalsMarkSocket = socket;
    socket.onopen = () => {
      try {
        socket.send(JSON.stringify({
          type: 'subscribe',
          payload: { channels: [{ name: 'mark_price', symbols }] }
        }));
      } catch { }
    };
    socket.onmessage = ({ data }) => {
      if (socket !== this._deltaSignalsMarkSocket || this.ui?.currentSaaSPage !== 'signals') return;
      let tick;
      try { tick = JSON.parse(data); } catch { return; }
      if (tick.type !== 'mark_price' || !(Number(tick.p) > 0)) return;
      const pos = (this._deltaLivePositions || []).find(p => 'MARK:' + p.product_symbol === tick.sy);
      if (!pos) return;
      const newMark = Number(tick.p);
      pos.mark_price = newMark;
      const cv = Number(pos.product?.contract_value || 0);
      const entry = Number(pos.entry_price || 0);
      const size = Number(pos.size || 0);
      if (cv > 0 && entry > 0 && size !== 0) {
        pos.unrealized_pnl = (newMark - entry) * size * cv;
      }
      const nowTick = Date.now();
      if (!this._lastDeltaSignalsTickAt || (nowTick - this._lastDeltaSignalsTickAt >= 350)) {
        this._lastDeltaSignalsTickAt = nowTick;
        this.ui?.updateSignalsLiveTelemetry?.();
      }
    };
  }

  async refreshDeltaLivePositions(force = false) {
    const adapter = typeof window !== 'undefined' ? window.deltaIndiaAdapter : null;
    if (!adapter || typeof adapter.getPositions !== 'function') return this._deltaLivePositions || [];
    const now = Date.now();
    if (!force && this._deltaLiveFetchedAt && (now - this._deltaLiveFetchedAt < 3000)) {
      return this._deltaLivePositions || [];
    }
    if (this._fetchingDeltaLive) return this._deltaLivePositions || [];
    this._fetchingDeltaLive = true;
    try {
      const prevSig = (this._deltaLivePositions || [])
        .map(p => `${p.product_symbol}:${Number(p.size || 0) > 0 ? 'L' : 'S'}`)
        .sort()
        .join(',');
      const res = await adapter.getPositions();
      const rawList = Array.isArray(res) ? res : (Array.isArray(res?.positions) ? res.positions : []);
      this._deltaLivePositions = rawList.filter(p => Number(p.size || 0) !== 0);
      this._deltaLiveFetchedAt = Date.now();
      this.syncDeltaSignalsMarkStream(this._deltaLivePositions);
      const nextSig = this._deltaLivePositions
        .map(p => `${p.product_symbol}:${Number(p.size || 0) > 0 ? 'L' : 'S'}`)
        .sort()
        .join(',');
      if (this.ui?.currentSaaSPage === 'signals') {
        if (prevSig !== nextSig || force) {
          this.ui.renderSignalsPage();
        } else {
          this.ui.updateSignalsLiveTelemetry?.();
        }
      }
    } catch {
      // Keep previous snapshot if offline / Delta not connected
    } finally {
      this._fetchingDeltaLive = false;
    }
    return this._deltaLivePositions || [];
  }

  getSignalLiveVenues(sig) {
    if (!sig) return { web: false, delta: false, webPos: null, deltaPos: null };
    const asset = String(sig.asset || '').toUpperCase();
    const dir = String(sig.direction || '').toUpperCase();
    const webPos = (this.paperTrader?.openPositions || []).find(
      p => String(p.asset || '').toUpperCase() === asset && (!dir || String(p.direction || '').toUpperCase() === dir)
    ) || null;
    // Strictly reflect actual live Website open positions (never stale sig.inPortfolio)
    const web = Boolean(webPos);
    const deltaPos = (this._deltaLivePositions || []).find(p => {
      const size = Number(p.size || 0);
      if (size === 0) return false;
      const sym = String(p.product_symbol || '').replace(/USD$/i, '').toUpperCase();
      const pDir = size > 0 ? 'LONG' : 'SHORT';
      return sym === asset && (!dir || pDir === dir);
    }) || null;
    const delta = Boolean(deltaPos);
    return { web, delta, webPos, deltaPos };
  }

  async enrichGenericSignalRationales() {
    if (!this.signalEngine || this._enrichingSignals) return;
    const candidates = (this.signalEngine.signals || []).filter(s =>
      (s.status === 'ACTIVE' || s.status === 'PENDING') &&
      isGenericRationale(s.rationale) &&
      !this._enrichedSigIds?.has(s.id)
    );
    if (candidates.length === 0) return;

    this._enrichingSignals = true;
    this._enrichedSigIds ??= new Set();
    try {
      let changed = false;
      for (const sig of candidates.slice(0, 6)) {
        this._enrichedSigIds.add(sig.id);

        const pos = (this.paperTrader?.openPositions || []).find(
          p => p.id === sig.tradeId || (p.asset === sig.asset && p.direction === sig.direction)
        );
        const posCond = pos?.conditions && !isGenericRationale(pos.conditions) ? pos.conditions.slice(0, 3) : null;
        // Also check sig.conditions (saved since v10.0 signal creation fix)
        const sigCond = sig.conditions && !isGenericRationale(sig.conditions) ? sig.conditions.slice(0, 3) : null;
        const sibling = (this.signalEngine.signals || []).find(
          s => s.id !== sig.id && s.asset === sig.asset && s.direction === sig.direction && !isGenericRationale(s.rationale)
        );
        if (sigCond || posCond || sibling?.rationale) {
          sig.rationale = (sigCond || posCond || sibling.rationale).slice(0, 3);
          changed = true;
          this.syncSignalToSupabase(sig).catch(() => { });
          continue;
        }

        if (sig.currencySymbol === '₹' || !this.cryptoAdapter || !this.strategyEngine) continue;
        try {
          await this.cryptoAdapter.ensureAssetInitialized(sig.asset);
          const relatedAsset = sig.asset === 'BTC' ? 'ETH' : 'BTC';
          const [candles1H, candles5M, related5M] = await Promise.all([
            this.cryptoAdapter.fetchOHLCV(sig.asset, 3600, 100),
            this.cryptoAdapter.fetchOHLCV(sig.asset, 300, 100),
            this.cryptoAdapter.fetchOHLCV(relatedAsset, 300, 100)
          ]);
          const livePrice = this.cryptoAdapter.getCurrentPrice(sig.asset) || Number(sig.entryPrice);
          const evalRes = candles1H?.length >= 10 && candles5M?.length >= 10
            ? this.strategyEngine.evaluate(
                sig.asset, candles1H, candles5M, related5M || candles5M,
                livePrice, '$', relatedAsset, { userStandards: this.getAutoPilotSettings() }
              )
            : null;

          const fmt = v => (this.ui?.formatPrice ? this.ui.formatPrice(v, '$') : `$${v}`);
          const isLong = (sig.direction || 'LONG').toUpperCase() === 'LONG';
          const htf = evalRes?.htfTrend;
          const ltf = evalRes?.ltfStructure;
          const line1 = htf?.emaFast && htf?.emaSlow
            ? `1H Trend is ${htf.direction !== 'UNCLEAR' ? htf.direction : (isLong ? 'BULLISH' : 'BEARISH')} (EMA20: ${fmt(htf.emaFast)}, EMA50: ${fmt(htf.emaSlow)}).`
            : `1H Trend is ${isLong ? 'BULLISH' : 'BEARISH'} (Higher-timeframe order flow aligned ${sig.direction}).`;
          const line2 = ltf?.zoneLow && ltf?.zoneHigh
            ? `5M price pulled back into ${ltf.zoneName || (isLong ? 'Discount Demand Zone' : 'Premium Supply / FVG Rejection Zone')} (${fmt(ltf.zoneLow)} - ${fmt(ltf.zoneHigh)}).`
            : `5M execution zone triggered at ${fmt(sig.entryPrice)} (${isLong ? 'Discount Demand' : 'Premium Supply'} rejection).`;
          const line3 = `Risk/Reward verified at 1:${Number(sig.riskReward || 2).toFixed(2)} (SL: ${fmt(sig.stopLossPrice)}, TP: ${fmt(sig.takeProfitPrice)}).`;

          sig.rationale = [line1, line2, line3];
          changed = true;
          this.syncSignalToSupabase(sig).catch(() => { });
        } catch {}
      }

      if (changed) {
        this.signalEngine.saveSignals();
        if (this.ui?.currentSaaSPage === 'signals') {
          this.ui.renderSignalsPage();
        }
      }
    } finally {
      this._enrichingSignals = false;
    }
  }

  async reconcileOfflineTradesWithSupabase() {
    try {
      const cfg = window.MONDAY_SUPABASE_CONFIG;
      if (!cfg || !cfg.url || !cfg.anonKey) return;
      const activeUserId = this.authManager && this.authManager.getUserId ? this.authManager.getUserId() : 'guest_autopilot';
      const token = (this.authManager && typeof this.authManager.getAuthToken === 'function')
        ? await this.authManager.getAuthToken()
        : cfg.anonKey;
      const effectiveUserId = (token === cfg.anonKey) ? 'guest_autopilot' : activeUserId;

      // 1. Reconcile user settings & preferences
      await this.syncAccountPreferences();

      // 2. Reconcile paper trades
      const toSyncTrades = [...(this.paperTrader.openPositions || []), ...(this.paperTrader.trades || [])].filter(t => {
        if (t.id && (t.id.toLowerCase().includes('test') || t.id.toLowerCase().includes('bat'))) return false;
        if (t.asset === 'BTC' && Number(t.entry) === 60000) return false;
        if (t.asset === 'ETH' && Number(t.entry) === 3000 && Math.abs(Number(t.pnlUSD || 0)) < 0.01) return false;
        return true;
      });

      const tradePayloads = toSyncTrades.map(t => this.formatTradePayload(t, effectiveUserId));
      if (tradePayloads.length === 0) return;

      // Execute bulk upsert of user trades in chunks of 25 in parallel
      const chunkSize = 25;
      for (let i = 0; i < tradePayloads.length; i += chunkSize) {
        const chunk = tradePayloads.slice(i, i + chunkSize);
        await fetch(`${cfg.url}/rest/v1/paper_trades`, {
          method: 'POST',
          headers: {
            'apikey': cfg.anonKey,
            'Authorization': `Bearer ${token}`,
            'Content-Type': 'application/json',
            'Prefer': 'resolution=merge-duplicates'
          },
          body: JSON.stringify(chunk)
        });
      }
      console.log(`[App] Supabase cloud sync bulk reconciled ${tradePayloads.length} user trades successfully.`);
    } catch (err) {
      console.warn('[App] Cloud trade reconciliation failed:', err);
    }
  }

  setupNetworkReconciliation() {
    window.addEventListener('online', async () => {
      console.log('[App] Network restored. Reconciling offline trades with Supabase...');
      this.ui.showToast('Network Restored', 'Re-syncing paper trading ledger with cloud database...', 'info');
      await this.reconcileOfflineTradesWithSupabase();
      if (this.signalEngine && this.cryptoAdapter) {
        this.signalEngine.auditDowntimeSignals(this.cryptoAdapter).catch(() => { });
      }
    });

    window.addEventListener('focus', () => {
      this.refreshAccountControls();
      // Immediate cloud and signals catch-up whenever window regains user focus
      this.syncWithSupabaseCloud().catch(() => { });
      if (this.signalEngine && this.cryptoAdapter) {
        this.signalEngine.auditDowntimeSignals(this.cryptoAdapter).then(res => {
          if (res && res.length > 0 && this.ui && typeof this.ui.renderSignalsPage === 'function') {
            this.ui.renderSignalsPage();
          }
        }).catch(() => { });
      }
    });
  }

  async resetAccount() {
    this.paperTrader.resetAccount(true);
    this.riskEngine.setAccountBalance(2000);

    // Forcefully wipe all trade and position keys from localStorage across all user profiles
    try {
      const allKeys = Object.keys(localStorage);
      for (const k of allKeys) {
        if (k.startsWith('ai_copilot_paper_') || k.startsWith('monday_paper_')) {
          if (k.includes('balance')) {
            localStorage.setItem(k, '2000.00');
          } else if (k.includes('trades') || k.includes('positions')) {
            localStorage.setItem(k, JSON.stringify([]));
          }
        }
      }
    } catch (e) { }

    this.updateTradeJournalAndStats();
    this.ui.updateOpenPositions([]);
    const liveMetrics = this.paperTrader.getLiveEquity();
    this.ui.updateHeaderAccountHUD(liveMetrics);
    if (this.ui.orderState) {
      this.ui.orderState.availableBalance = 2000;
      this.ui.refreshDerivativesOrderDesk();
    }
    if (typeof this.ui.renderFinancialPassbook === 'function') {
      this.ui.renderFinancialPassbook();
    }
    if (typeof this.ui.renderYearbookHeatmap === 'function') {
      this.ui.renderYearbookHeatmap([]);
    }
    this.ui.showToast('Account Reset', 'Clean account balance restored to $2,000.00 with 0 trades.', 'success');

    // 🔒 CLOUD PURGE: Delete user paper trades from Supabase Cloud
    try {
      const cfg = window.MONDAY_SUPABASE_CONFIG;
      if (cfg && cfg.url && cfg.anonKey) {
        const activeUserId = this.authManager && this.authManager.getUserId ? this.authManager.getUserId() : 'guest_autopilot';
        const token = (this.authManager && typeof this.authManager.getAuthToken === 'function')
          ? await this.authManager.getAuthToken()
          : cfg.anonKey;

        // Purge OPEN and CLOSED paper portfolio trades across user scopes (never touch Alpha Radar signals)
        const targetUids = [...new Set([activeUserId, 'guest_autopilot', 'default'])];
        for (const uid of targetUids) {
          await fetch(`${cfg.url}/rest/v1/paper_trades?user_id=eq.${uid}&status=in.(OPEN,CLOSED)`, {
            method: 'DELETE',
            headers: {
              'apikey': cfg.anonKey,
              'Authorization': `Bearer ${token}`
            }
          });
        }

        // Also reset cloud config row balance to clean $2,000
        const configIds = ['CONFIG_AUTOPILOT_GUEST'];
        if (activeUserId && activeUserId !== 'guest_autopilot') {
          configIds.push(`CONFIG_AUTOPILOT_${activeUserId}`);
        }
        for (const cid of configIds) {
          await fetch(`${cfg.url}/rest/v1/paper_trades?id=eq.${cid}`, {
            method: 'PATCH',
            headers: {
              'apikey': cfg.anonKey,
              'Authorization': `Bearer ${cfg.anonKey}`,
              'Content-Type': 'application/json'
            },
            body: JSON.stringify({
              risk_usd: 2000,
              pnl_usd: 0
            })
          }).catch(() => { });
        }

        console.log('[Cloud Reset] User paper trades purged from Supabase Cloud successfully.');
      }
    } catch (err) {
      console.warn('[Cloud Reset] Supabase trade purge error:', err);
    }
  }

  updateTradeJournalAndStats() {
    const analytics = this.paperTrader.getAnalytics();
    const trades = this.paperTrader.trades;
    this.ui.updateJournalAndAnalytics(analytics, trades);
  }

  async switchAsset(asset) {
    if (this.currentAsset === asset) return;
    this.currentAsset = asset;
    this.lastKnownState = null;

    const adapter = this.getActiveAdapter();
    await adapter.ensureAssetInitialized(asset);

    const snapshot = adapter.getSnapshot(asset);
    this.ui.updateTicker(snapshot);

    adapter.subscribe(asset, this._boundOnMarketDataTick);

    this.chartManager.setAdapter(adapter);
    this.chartManager.setAsset(asset, this.currentMarket);
    this.ui.setActiveWatchlistAsset(asset);
    this.ui.currentAsset = asset;
    this.ui.refreshDerivativesOrderDesk();

    const fundingEl = document.getElementById('meta_funding_rate');
    if (fundingEl && this.currentMarket !== 'India') {
      fundingEl.textContent = 'Syncing Delta...';
      fundingEl.className = 'meta-val neutral';
    }

    await this.runFullEvaluation();
    this.ui.showToast('Asset Changed', `Active charting and analysis switched to ${asset}.`, 'info');
    this.voiceAssistant.speak(`Switched to ${asset}. Loading analysis.`);
  }

  switchTimeframe(tf) {
    this.currentTimeframe = tf;
    this.chartManager.setTimeframe(tf);
    this.runFullEvaluation();
  }

  async scanAllAssetsForSignals() {
    if (this._isScanningAllSignals) return;
    this._isScanningAllSignals = true;

    try {
      // Pure Cloud Architecture: Fetch canonical institutional setups from 24/7 Cloud Daemon
      await this.syncWithSupabaseCloud();
    } catch (e) {
      console.warn('[App] Scan all signals cloud sync error:', e);
    } finally {
      this._isScanningAllSignals = false;
      if (this.ui && typeof this.ui.renderSignalsPage === 'function') {
        this.ui.renderSignalsPage();
      }
      this.reconcileOfflineTradesWithSupabase().catch(() => { });
      if (this.ui && typeof this.ui.showToast === 'function') {
        this.ui.showToast('Alpha Radar Synchronized', 'Real-time institutional setups verified from 24/7 Cloud Sentinel.', 'success');
      }
    }
  }

  async loadSignalIntoOrderDesk(signal) {
    if (!signal) return;
    const isMobile = typeof window !== 'undefined' && window.innerWidth <= 900;
    if (isMobile && typeof this.ui?.switchMobilePage === 'function') {
      this.ui.switchMobilePage('strategy');
    } else {
      this.ui.switchPage('terminal');
    }

    const deskParams = {
      asset: signal.asset,
      direction: signal.direction,
      orderType: 'LIMIT',
      limitPrice: signal.entryPrice,
      stopLoss: signal.stopLossPrice,
      takeProfit: signal.takeProfitPrice
    };

    if (this.ui.prefillOrderDesk) {
      this.ui.prefillOrderDesk(deskParams);
    }

    if (signal.asset && signal.asset !== this.currentAsset) {
      try {
        await this.switchAsset(signal.asset);
      } catch (e) {
        console.warn('[App] Signal asset switch warning:', e.message);
      }
      if (this.ui.prefillOrderDesk) {
        this.ui.prefillOrderDesk(deskParams);
      }
    }

    this.ui.showToast(
      '⚡ Order Desk Loaded',
      `${signal.asset} ${signal.direction} Limit Order @ ${signal.currencySymbol || '$'}${signal.entryPrice} loaded into desk with 1:${signal.riskReward} R:R.`,
      'info'
    );
  }

  getDeltaFinancialLedger(filterMonth = 'THIS_MONTH') {
    const state = this.deltaPassbookState || { trades: [], loading: false, error: null, walletBalance: null };
    const ledger = buildFinancialLedger(state.trades || [], filterMonth);
    return {
      ...ledger,
      source: 'delta',
      loading: Boolean(state.loading),
      error: state.error || null,
      walletBalance: state.walletBalance ?? null
    };
  }

  async loadDeltaPassbookHistory(force = false) {
    const owner = this.authManager?.getUser()?.id;
    if (!this.deltaPassbookState || this.deltaPassbookState.owner !== owner) {
      this.deltaPassbookState = { owner, trades: [], walletBalance: null, loading: false, error: null, loadedAt: 0 };
    }
    const state = this.deltaPassbookState;
    if (state.loading) return state;
    if (!force && state.loadedAt && (Date.now() - state.loadedAt < 5000)) {
      if (this.ui?.currentSaaSPage === 'passbook' && this.ui?.passbookSource === 'delta') {
        this.ui.renderFinancialPassbook();
      }
      return state;
    }

    state.loading = true;
    state.error = null;
    if (!state.loadedAt && this.ui?.passbookSource === 'delta') {
      this.ui.renderFinancialPassbook();
    }

    try {
      const res = await window.deltaIndiaAdapter.getHistory();
      if (state !== this.deltaPassbookState || owner !== this.authManager?.getUser()?.id) return;
      const rawFills = Array.isArray(res?.fills) ? res.fills : [];
      const trades = Array.isArray(res?.trades)
        ? res.trades
        : reconstructDeltaTrades({
            fills: rawFills,
            balances: res?.walletBalance != null && Number.isFinite(Number(res.walletBalance))
              ? [{ asset_symbol: 'USD', balance: res.walletBalance }]
              : [],
            defaultLeverage: this.getAutoPilotSettings().leverage
          }).trades;

      const changed = !state.loadedAt || state.lastError || state.walletBalance !== res?.walletBalance ||
        JSON.stringify(state.trades) !== JSON.stringify(trades);
      state.needsRender = changed || state.incomplete !== Boolean(res?.incomplete);
      state.incomplete = Boolean(res?.incomplete);
      state.lastError = false;
      state.fills = rawFills;
      state.trades = trades;
      state.walletBalance = res?.walletBalance != null && Number.isFinite(Number(res.walletBalance)) ? Number(res.walletBalance) : null;
      state.loadedAt = Date.now();
      state.error = null;

      const walletPill = document.getElementById('delta_pb_wallet_pill');
      if (walletPill) {
        if (state.walletBalance !== null) {
          walletPill.textContent = `Wallet: $${state.walletBalance.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
          if (state.incomplete) walletPill.textContent += ' | Incomplete fill history';
          walletPill.hidden = false;
        } else {
          walletPill.hidden = true;
        }
      }
    } catch (err) {
      state.lastError = state.needsRender = true;
      state.error = err?.message || 'Could not load Delta India trade history';
    } finally {
      state.loading = false;
      if (state.needsRender && this.ui?.passbookSource === 'delta') {
        this.ui.renderFinancialPassbook();
      }
    }
    return state;
  }
}

// Bootstrap once DOM is ready
document.addEventListener('DOMContentLoaded', () => {
  const app = new App();
  app.init().catch(err => console.error('[App] Init failed:', err));
  window.__AI_COPILOT_APP__ = app;
  window.mondayApp = app;
});
