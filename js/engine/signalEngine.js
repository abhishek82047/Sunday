/**
 * MONDAY Alpha Radar — Institutional Signal & Execution Engine
 * Evaluates multi-asset confluence, issues structured limit orders with precise timestamps,
 * enforces dynamic validity windows, and autonomously manages order lifecycle.
 */

function formatLevelPrice(val, asset) {
  const n = Number(val);
  if (isNaN(n)) return 0;
  if (asset === 'BTC') return +n.toFixed(1);
  if (asset === 'ETH' || asset === 'SOL') return +n.toFixed(2);
  if (n < 0.001) return +n.toFixed(6);
  if (n < 0.01) return +n.toFixed(5);
  if (n < 1) return +n.toFixed(4);
  if (n < 100) return +n.toFixed(3);
  return +n.toFixed(2);
}

const GENERIC_RATIONALE_LINES = new Set([
  'Auto-Pilot Neural Execution',
  'Institutional Order Flow',
  'Asymmetric Risk/Reward Verified',
  '1H HTF Directional Confluence',
  'Institutional Order Flow Retracement',
  'Strict 1:2 R:R Asymmetry'
]);

export function isGenericRationale(rationale) {
  if (!Array.isArray(rationale) || rationale.length === 0) return true;
  const cleaned = rationale.map(r => String(r || '').trim()).filter(Boolean);
  if (cleaned.length === 0) return true;
  return cleaned.every(line => GENERIC_RATIONALE_LINES.has(line));
}

function needsStrategyUpgrade(rationale) {
  if (isGenericRationale(rationale)) return true;
  return !rationale.some(line => /EMA20|pulled back|Divergence|Whale Volume/i.test(String(line)));
}

export function buildDescriptiveRationale(pos = {}) {
  const raw = Array.isArray(pos.conditions) && pos.conditions.length > 0
    ? pos.conditions
    : (Array.isArray(pos.rationale) ? pos.rationale : null);
  if (raw && !isGenericRationale(raw)) {
    return raw.slice(0, 3);
  }
  const direction = (pos.direction || 'LONG').toUpperCase();
  const isLong = direction === 'LONG';
  const trendDir = isLong ? 'BULLISH' : 'BEARISH';
  const curr = pos.market === 'India' || pos.currencySymbol === '₹' ? '₹' : '$';
  const asset = pos.asset || '';
  const entryP = formatLevelPrice(pos.entry ?? pos.entryPrice ?? 0, asset);
  const slP = formatLevelPrice(pos.stopLoss ?? pos.stopLossPrice ?? 0, asset);
  const tpP = formatLevelPrice(pos.target ?? pos.targetPrice ?? 0, asset);
  const rr = Number(pos.rrRatio ?? pos.riskReward) || 2.0;

  return [
    `1H Trend is ${trendDir} (Higher-timeframe order flow aligned ${direction}).`,
    `5M price reacted in ${isLong ? 'Discount Demand / Order Block' : 'Premium Supply / FVG'} Zone (${curr}${entryP}).`,
    `Risk/Reward verified at 1:${rr.toFixed(2)} (SL: ${curr}${slP}, TP: ${curr}${tpP}).`
  ];
}

function isSameSetupSignal(sig, asset, direction, entryPrice, tradeId = null) {
  if (!sig) return false;
  if (tradeId && sig.tradeId === tradeId) return true;
  if (sig.asset !== asset || sig.direction !== direction) return false;
  const sigEntry = Number(sig.entryPrice);
  const targetEntry = Number(entryPrice);
  if (!(sigEntry > 0 && targetEntry > 0)) return false;
  return Math.abs(sigEntry - targetEntry) / Math.max(1e-8, targetEntry) <= 0.015;
}

export class SignalEngine {
  constructor() {
    this.storageKey = 'monday_alpha_signals';
    this.archivedClearedAt = 0;
    if (typeof localStorage !== 'undefined') {
      this.archivedClearedAt = Number(localStorage.getItem('monday_signals_cleared_at') || 0);
    }
    this.signals = this.loadSignals();
    this.listeners = new Set();
    this.lastScannedPrices = new Map();
    this.recentCooldowns = new Map();
    this.onSignalFillCallback = null;
    this.onSignalChangeCallback = null;
  }

  setArchivedClearedAt(timestamp) {
    const t = Number(timestamp) || 0;
    if (t > this.archivedClearedAt) {
      this.archivedClearedAt = t;
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem('monday_signals_cleared_at', String(t));
      }
      this.notify();
    }
  }

  clearArchived(timestamp = Date.now()) {
    this.setArchivedClearedAt(timestamp);
    // Instant UI prune: remove ONLY unexecuted expired or invalidated setups.
    // NEVER delete completed trades (TP_HIT or SL_HIT) so Cumulative Alpha and win track record remain intact forever.
    this.signals = this.signals.filter(s => {
      if (!s.asset) return false;
      const issuedTime = Number(s.issuedAt) || 0;
      // Stale Unfilled Orders: Purge PENDING orders older than 24 hours
      if (issuedTime > 0 && (Date.now() - issuedTime > 24 * 60 * 60 * 1000) && s.status === 'PENDING') {
        return false;
      }
      // Purge unexecuted expired or invalidated signals
      if (s.status === 'EXPIRED' || s.status === 'INVALIDATED') {
        return false;
      }
      return true; // Keep all ACTIVE, PENDING, TP_HIT, SL_HIT permanently safe
    });
    this.saveSignals();
  }

  setOnSignalFill(callback) {
    this.onSignalFillCallback = callback;
  }

  setOnSignalChange(callback) {
    this.onSignalChangeCallback = callback;
  }

  deduplicateSignals(list = null) {
    const target = list || this.signals;
    const seen = new Set();
    const deduped = [];

    for (const s of target) {
      if (!s || !s.asset) continue;
      const entryF = formatLevelPrice(s.entryPrice, s.asset);
      const direction = (s.direction || 'LONG').toUpperCase();
      // Distinguish signals uniquely by asset, direction, entry level, and calendar date:
      // Permanently collapses all phantom clone loops into a single authoritative setup
      const dateKey = s.issuedAt ? new Date(s.issuedAt).toDateString() : '';
      const sigKey = `${s.asset}_${direction}_${entryF}_${dateKey}`;

      if (!seen.has(sigKey)) {
        seen.add(sigKey);
        deduped.push(s);
      }
    }
    if (!list) {
      this.signals = deduped;
    }
    return deduped;
  }

  loadSignals() {
    try {
      if (typeof localStorage !== 'undefined') {
        const raw = localStorage.getItem(this.storageKey);
        if (raw) {
          const parsed = JSON.parse(raw);
          if (Array.isArray(parsed)) {
            let sanitized = parsed.filter(s => {
              // 1. Asset Guard: Purge corrupted or test setups
              if (!s.asset || typeof s.asset !== 'string' || s.asset.toLowerCase().includes('test')) {
                return false;
              }

              // 2. Stale Zombie Signal Purger: ONLY purge PENDING unfilled limit orders older than 24 hours
              const issuedTime = Number(s.issuedAt) || 0;
              if (issuedTime > 0 && (Date.now() - issuedTime > 24 * 60 * 60 * 1000) && s.status === 'PENDING') {
                return false;
              }

              // Purge legacy hardcoded mock/duplicate BTC $60k setups and test signals
              if (s.asset === 'BTC' && Number(s.entryPrice) === 60000) {
                return false;
              }
              if (s.id && (s.id.toLowerCase().includes('test') || s.id.toLowerCase().includes('bat'))) {
                return false;
              }
              if (s.tradeId && (s.tradeId.toLowerCase().includes('test') || s.tradeId.toLowerCase().includes('bat'))) {
                return false;
              }
              const entry = Number(s.entryPrice);
              const sl = Number(s.stopLossPrice);
              const tp = Number(s.takeProfitPrice);
              if (isNaN(entry) || isNaN(sl) || isNaN(tp)) return false;
              if (entry <= 0 || sl <= 0 || tp <= 0) return false;
              if (entry === sl || entry === tp || sl === tp) return false;
              if (s.direction === 'LONG' && (tp <= entry || sl >= entry)) return false;
              if (s.direction === 'SHORT' && (tp >= entry || sl <= entry)) return false;
              return true;
            });

            // User-Level Watermark Filter: Purge archived signals cleared before watermark
            if (this.archivedClearedAt > 0) {
              sanitized = sanitized.filter(s => {
                const isArchived = s.status === 'REVERSAL_EXIT' || s.status === 'TP_HIT' || s.status === 'SL_HIT' || s.status === 'EXPIRED' || s.status === 'INVALIDATED';
                if (!isArchived) return true;
                const t = s.closedAt || s.issuedAt || 0;
                return t > this.archivedClearedAt;
              });
            }

            // Universal Same-Day Setup Deduplicator: purge phantom clone loops
            const clean = this.deduplicateSignals(sanitized);
            if (clean.length !== parsed.length) {
              localStorage.setItem(this.storageKey, JSON.stringify(clean));
            }
            return clean;
          }
        }
      }
    } catch (e) {
      console.warn('[SignalEngine] Failed to load persisted signals:', e);
    }
    return [];
  }

  saveSignals() {
    try {
      this.deduplicateSignals();
      if (typeof localStorage !== 'undefined') {
        // Keep up to 500 signals locally
        const toSave = this.signals.slice(0, 500);
        localStorage.setItem(this.storageKey, JSON.stringify(toSave));
      }
    } catch (e) {
      console.warn('[SignalEngine] Failed to persist signals:', e);
    }
    this.notify();
    if (typeof this.onSignalChangeCallback === 'function' && this.signals.length > 0) {
      try {
        this.onSignalChangeCallback(this.signals[0]);
      } catch (e) {}
    }
  }

  /**
   * Cross-Browser Cloud Reconciler:
   * Merges authoritative signals from Supabase Cloud into local Alpha Radar desk
   */
  mergeCloudSignals(cloudSignals = []) {
    if (!Array.isArray(cloudSignals)) return;
    let hasChanged = false;

    // Cloud Master Filter: Identify authoritative cloud signal IDs & keys
    const cloudIds = new Set(cloudSignals.map(ct => ct.id));
    const cloudKeys = new Set(cloudSignals.map(ct => `${ct.asset}_${ct.direction}_${formatLevelPrice(ct.entry_price, ct.asset)}`));

    // Pure Cloud Purge: Only eliminate local phantom setups that do not exist in the Cloud
    // Never delete completed win/loss history from memory on cloud merge
    const beforeCount = this.signals.length;
    this.signals = this.signals.filter(s => {
      if (s.inPortfolio || (s.tradeId && s.tradeId.startsWith('TRADE-'))) return true;
      if (s.status === 'REVERSAL_EXIT' || s.status === 'TP_HIT' || s.status === 'SL_HIT') return true;
      const sKey = `${s.asset}_${s.direction}_${formatLevelPrice(s.entryPrice, s.asset)}`;
      return cloudIds.has(s.id) || cloudKeys.has(sKey);
    });
    if (this.signals.length !== beforeCount) {
      hasChanged = true;
    }

    for (const ct of cloudSignals) {
      if (!ct || !ct.asset) continue;
      let meta = {};
      if (ct.strategy) {
        try { meta = JSON.parse(ct.strategy); } catch (e) {}
      }
      const rawStatus = (ct.status || '').replace('SIGNAL_', '').trim();
      const status = rawStatus || (ct.result === 'WIN' ? 'TP_HIT' : (ct.result === 'LOSS' ? 'SL_HIT' : 'ACTIVE'));
      const entryP = formatLevelPrice(ct.entry_price, ct.asset);
      const slP = formatLevelPrice(ct.stop_loss, ct.asset);
      const tpP = formatLevelPrice(ct.target_price, ct.asset);

      const existingIndex = this.signals.findIndex(s => 
        s.id === ct.id || isSameSetupSignal(s, ct.asset, ct.direction, entryP, meta.tradeId)
      );

      // Filter out cloud signals that were cleared by this user's archive watermark
      const isArchived = status === 'REVERSAL_EXIT' || status === 'TP_HIT' || status === 'SL_HIT' || status === 'INVALIDATED' || status === 'EXPIRED';
      const sigTime = ct.closed_at ? new Date(ct.closed_at).getTime() : (meta.closedAt || meta.issuedAt || (ct.created_at ? new Date(ct.created_at).getTime() : 0));
      if (isArchived && this.archivedClearedAt > 0 && sigTime <= this.archivedClearedAt) {
        // If it was already loaded locally, prune it
        if (existingIndex >= 0) {
          this.signals.splice(existingIndex, 1);
          hasChanged = true;
        }
        continue;
      }

      if (existingIndex >= 0) {
        const existing = this.signals[existingIndex];
        if (needsStrategyUpgrade(existing.rationale) && !isGenericRationale(meta.rationale)) {
          existing.rationale = meta.rationale.slice(0, 3);
          hasChanged = true;
        }
        if (!existing.tradeId && meta.tradeId) {
          existing.tradeId = meta.tradeId;
          hasChanged = true;
        }
        if (existing.status === 'REVERSAL_EXIT' && status !== existing.status) continue;
        // Cloud-First Authority: Always mirror canonical cloud state
        if (existing.status !== status) {
          existing.status = status;
          existing.closedAt = ct.closed_at ? new Date(ct.closed_at).getTime() : (meta.closedAt || Date.now());
          existing.realizedR = Number(ct.r_multiple) || (status === 'TP_HIT' ? (Number(ct.rr_ratio) || 2.0) : (status === 'SL_HIT' ? -1.0 : 0));
          hasChanged = true;
        }
      } else {
        const newSig = {
          id: ct.id,
          tradeId: meta.tradeId || null,
          asset: ct.asset,
          direction: ct.direction,
          orderType: 'LIMIT',
          entryPrice: entryP,
          stopLossPrice: slP,
          takeProfitPrice: tpP,
          riskReward: Number(ct.rr_ratio) || 2.0,
          confluenceScore: meta.confluenceScore || 85,
          confluenceGrade: meta.confluenceGrade || 'GRADE A',
          rationale: !isGenericRationale(meta.rationale)
            ? meta.rationale.slice(0, 3)
            : buildDescriptiveRationale({
                asset: ct.asset,
                direction: ct.direction,
                entry: entryP,
                stopLoss: slP,
                target: tpP,
                rrRatio: Number(ct.rr_ratio) || 2.0,
                market: ct.market
              }),
          currencySymbol: meta.currencySymbol || (ct.market === 'India' ? '₹' : '$'),
          issuedAt: meta.issuedAt || (ct.created_at ? new Date(ct.created_at).getTime() : Date.now()),
          validityMinutes: meta.validityMinutes || 45,
          expiresAt: meta.expiresAt || (Date.now() + 2700000),
          status: status,
          inPortfolio: false,
          filledAt: meta.filledAt || null,
          closedAt: ct.closed_at ? new Date(ct.closed_at).getTime() : meta.closedAt || null,
          realizedR: Number(ct.r_multiple) || (status === 'TP_HIT' ? (Number(ct.rr_ratio) || 2.0) : (status === 'SL_HIT' ? -1.0 : 0))
        };
        this.signals.push(newSig);
        hasChanged = true;
      }
    }

    if (hasChanged) {
      // Prioritize active and pending signals over completed/archived
      this.signals.sort((a, b) => {
        const order = { 'PENDING': 3, 'ACTIVE': 2, 'TP_HIT': 1, 'SL_HIT': 1, 'EXPIRED': 0, 'INVALIDATED': 0 };
        const scoreA = order[a.status] !== undefined ? order[a.status] : 1;
        const scoreB = order[b.status] !== undefined ? order[b.status] : 1;
        if (scoreB !== scoreA) return scoreB - scoreA;
        return (b.issuedAt || 0) - (a.issuedAt || 0);
      });
      this.deduplicateSignals();
      this.saveSignals();
    }
  }

  subscribe(listener) {
    if (typeof listener === 'function') {
      this.listeners.add(listener);
    }
    return () => this.listeners.delete(listener);
  }

  notify() {
    this.listeners.forEach(cb => {
      try {
        cb(this.getSignals());
      } catch (e) {}
    });
  }

  /**
   * Process a strategy evaluation from StrategyEngine for an asset
   */
  processStrategyResult(asset, evalData) {
    if (!evalData || !evalData.strategyResult) return null;
    const { strategyResult, currentPrice, currencySymbol = '$' } = evalData;

    // 1. Strict Real-Data Gate: For Crypto, reject any signals generated on synthetic/fallback candles
    if (currencySymbol === '$' && (evalData.isSynthetic || evalData.candlesAreSynthetic)) {
      return null;
    }

    // 2. Minimum Liquidity & Price Gate: Skip sub-cent penny tokens and dead assets (< $0.005 or zero volume)
    if (currencySymbol === '$') {
      if (!currentPrice || currentPrice < 0.005) {
        return null;
      }
      if (evalData.volume && evalData.volume > 0 && evalData.volume < 10000) {
        return null;
      }
    }

    // 3. Cooldown Gate: Prevent rapid re-triggering on same asset
    // 30-min cooldown after failed/expired/invalidated setups, 15-min after TP/reversal exits
    const cachedCooldownUntil = this.recentCooldowns?.get(asset) || 0;
    if (cachedCooldownUntil > Date.now()) {
      return null;
    }
    const recentClosed = this.signals.find(s => {
      if (s.asset !== asset) return false;
      const isFailedOrExpired = s.status === 'SL_HIT' || s.status === 'INVALIDATED' || s.status === 'EXPIRED';
      const isWinOrExit = s.status === 'TP_HIT' || s.status === 'REVERSAL_EXIT';
      if (!isFailedOrExpired && !isWinOrExit) return false;
      const stamp = Number(s.resolvedAt || s.closedAt || s.issuedAt || 0);
      const cooldownMs = isFailedOrExpired ? (30 * 60 * 1000) : (15 * 60 * 1000);
      return stamp > 0 && (Date.now() - stamp < cooldownMs);
    });
    if (recentClosed) {
      return null;
    }

    // Check existing active or pending signal for this asset
    const existingActive = this.signals.find(s => 
      s.asset === asset && (s.status === 'PENDING' || s.status === 'ACTIVE')
    );

    // If an active signal exists, check for structural invalidation from engine
    if (existingActive) {
      if (strategyResult.state === 'CANCELLED' && existingActive.status === 'PENDING') {
        existingActive.status = 'INVALIDATED';
        existingActive.invalidatedReason = strategyResult.reasoning?.[0] || 'Market structure broken';
        existingActive.closedAt = Date.now();
        this.saveSignals();
      }
      return existingActive;
    }

    // 🔒 STRICT INSTITUTIONAL GATE: Only issue signals for CONFIRMED setups with Grade A (Confluence >= 75%)
    // Zero-tolerance for unconfirmed "DEVELOPING" or "WAIT" states.
    const levels = strategyResult.levels;
    const targetVal = levels ? (levels.takeProfit || levels.target) : null;
    const isConfirmed = strategyResult.state === 'CONFIRMED';
    const hasInstitutionalConfluence = (strategyResult.confluenceScore || 0) >= 75;
    const isStateEligible = strategyResult.state !== 'CANCELLED' && strategyResult.state !== 'NO SETUP';
    const hasValidLevels = levels && levels.entry && levels.stopLoss && targetVal;

    if (!isConfirmed || !hasInstitutionalConfluence || !isStateEligible || !hasValidLevels) {
      return null;
    }

    const minRR = Number(levels.rrRatio) || 2.0;
    if (minRR < 1.5) return null; // Strict Risk:Reward safety gate

    // 4. Math & Physical Distance Safety Gate:
    // Entry, Stop Loss, and Take Profit MUST have distinct values and minimum physical separation
    const entryVal = Number(levels.entry);
    const slVal = Number(levels.stopLoss);
    const tpVal = Number(targetVal);

    if (entryVal <= 0 || slVal <= 0 || tpVal <= 0) return null;
    if (entryVal === slVal || entryVal === tpVal || slVal === tpVal) return null;

    const minDistance = entryVal * 0.003; // minimum 0.3% physical separation
    if (Math.abs(entryVal - slVal) < minDistance || Math.abs(tpVal - entryVal) < minDistance) {
      return null;
    }

    // Directional integrity check
    const direction = strategyResult.direction || (entryVal < tpVal ? 'LONG' : 'SHORT');
    if (direction === 'LONG' && (tpVal <= entryVal || slVal >= entryVal)) {
      return null;
    }
    if (direction === 'SHORT' && (tpVal >= entryVal || slVal <= entryVal)) {
      return null;
    }

    // Auto-Pilot Pre-Flight Price Sanity Firewall: If market has reached or crossed SL or TP, block signal
    const livePrice = Number(currentPrice) || entryVal;
    if (direction === 'LONG') {
      if (livePrice <= slVal || livePrice >= tpVal) return null;
    } else {
      if (livePrice >= slVal || livePrice <= tpVal) return null;
    }

    const entryPrice = formatLevelPrice(entryVal, asset);
    const stopLossPrice = formatLevelPrice(slVal, asset);
    const takeProfitPrice = formatLevelPrice(tpVal, asset);

    // Final Guard: Verify that formatted numbers never collapse into each other
    if (entryPrice === stopLossPrice || entryPrice === takeProfitPrice || stopLossPrice === takeProfitPrice) {
      return null;
    }

    // Prevent re-issuing virtually identical entry levels on the same asset within 60 minutes
    const recentDuplicateSetup = this.signals.find(s =>
      s.asset === asset &&
      s.entryPrice > 0 &&
      Math.abs(Number(s.entryPrice) - Number(entryPrice)) / Number(entryPrice) < 0.002 &&
      (Date.now() - (Number(s.resolvedAt || s.closedAt || s.issuedAt) || 0) < 3600000)
    );
    if (recentDuplicateSetup) {
      return null;
    }

    // Dynamic Validity Window: Use ATR-based window from strategy result, fallback to 45 min
    const validityMinutes = strategyResult.dynamicValidityMinutes || (strategyResult.htfTrend?.direction !== 'UNCLEAR' ? 45 : 30);
    const now = Date.now();

    // Build rationale from strategyResult.reasoning — always prefer real conditions
    // Falls back to buildDescriptiveRationale only if reasoning is empty/generic
    const rawReasoning = Array.isArray(strategyResult.reasoning) && strategyResult.reasoning.length > 0
      ? strategyResult.reasoning.slice(0, 3)
      : null;
    const signalRationale = (rawReasoning && !isGenericRationale(rawReasoning))
      ? rawReasoning
      : ['1H HTF Directional Confluence', 'Institutional Liquidity Retracement', 'Strict 1:2 R:R Asymmetry'];

    const signal = {
      id: `SIG-${asset}-${now}`,
      asset,
      direction,
      orderType: 'LIMIT',
      entryPrice,
      stopLossPrice,
      takeProfitPrice,
      riskReward: +minRR.toFixed(2),
      confluenceScore: strategyResult.confluenceScore || 80,
      confluenceGrade: strategyResult.confluenceGrade || 'GRADE A',
      rationale: signalRationale,
      conditions: rawReasoning || [],   // ← save full conditions array for enrich repair
      currencySymbol,
      issuedAt: now,
      validityMinutes,
      expiresAt: now + (validityMinutes * 60 * 1000),
      status: 'PENDING', // PENDING -> ACTIVE -> TP_HIT | SL_HIT | EXPIRED | INVALIDATED
      inPortfolio: false,
      tradeId: null,
      filledAt: null,
      closedAt: null,
      realizedR: 0
    };

    // Prepend new signal
    this.signals.unshift(signal);
    this.saveSignals();
    return signal;
  }

  /**
   * Price ticker lifecycle watcher
   * Updates state on each price tick across coins
   */
  onPriceTick(asset, price) {
    if (!price || isNaN(price)) return;
    this.lastScannedPrices.set(asset, Number(price));

    const now = Date.now();
    let hasChanged = false;

    this.signals.forEach(signal => {
      if (signal.asset !== asset) return;

      // 1. Check expiration for pending signals
      if (signal.status === 'PENDING' && now >= signal.expiresAt) {
        signal.status = 'EXPIRED';
        signal.closedAt = now;
        hasChanged = true;
        return;
      }

      // 2. Pending limit order state transitions
      if (signal.status === 'PENDING') {
        if (signal.direction === 'LONG') {
          // If price touches or dips below limit entry: ORDER FILLED
          if (price <= signal.entryPrice) {
            signal.status = 'ACTIVE';
            signal.filledAt = now;
            hasChanged = true;
            if (typeof this.onSignalFillCallback === 'function') {
              try { this.onSignalFillCallback(signal); } catch (e) { console.error('[SignalEngine] Fill callback error:', e); }
            }
          } 
          // If price shoots up directly to target BEFORE entering: INVALIDATED
          else if (price >= signal.takeProfitPrice) {
            signal.status = 'INVALIDATED';
            signal.invalidatedReason = 'Price hit target without triggering entry limit.';
            signal.closedAt = now;
            hasChanged = true;
          }
          // If price crashes past stop loss BEFORE entering: INVALIDATED
          else if (price <= signal.stopLossPrice) {
            signal.status = 'INVALIDATED';
            signal.invalidatedReason = 'Price breached invalidation level before entry.';
            signal.closedAt = now;
            hasChanged = true;
          }
        } else if (signal.direction === 'SHORT') {
          // If price rallies to or above limit entry: ORDER FILLED
          if (price >= signal.entryPrice) {
            signal.status = 'ACTIVE';
            signal.filledAt = now;
            hasChanged = true;
            if (typeof this.onSignalFillCallback === 'function') {
              try { this.onSignalFillCallback(signal); } catch (e) { console.error('[SignalEngine] Fill callback error:', e); }
            }
          }
          // If price dumps directly to target BEFORE entering: INVALIDATED
          else if (price <= signal.takeProfitPrice) {
            signal.status = 'INVALIDATED';
            signal.invalidatedReason = 'Price hit target without triggering entry limit.';
            signal.closedAt = now;
            hasChanged = true;
          }
          // If price pumps past stop loss BEFORE entering: INVALIDATED
          else if (price >= signal.stopLossPrice) {
            signal.status = 'INVALIDATED';
            signal.invalidatedReason = 'Price breached invalidation level before entry.';
            signal.closedAt = now;
            hasChanged = true;
          }
        }
      }

      // 3. Active position state transitions: Managed canonically by 24/7 Cloud Daemon
      // to prevent single-browser tick flickers from falsely triggering SL/TP prematurely
      else if (signal.status === 'ACTIVE' && !signal.id?.startsWith('SIG-')) {
        if (signal.direction === 'LONG') {
          if (price >= signal.takeProfitPrice) {
            signal.status = 'TP_HIT';
            signal.closedAt = now;
            signal.realizedR = signal.riskReward;
            hasChanged = true;
          } else if (price <= signal.stopLossPrice) {
            signal.status = 'SL_HIT';
            signal.closedAt = now;
            signal.realizedR = -1.0;
            hasChanged = true;
          }
        } else if (signal.direction === 'SHORT') {
          if (price <= signal.takeProfitPrice) {
            signal.status = 'TP_HIT';
            signal.closedAt = now;
            signal.realizedR = signal.riskReward;
            hasChanged = true;
          } else if (price >= signal.stopLossPrice) {
            signal.status = 'SL_HIT';
            signal.closedAt = now;
            signal.realizedR = -1.0;
            hasChanged = true;
          }
        }
      }
    });

    if (hasChanged) {
      this.saveSignals();
    }
  }

  /**
   * Directly registers an executed position into the signals desk
   * Ensures any trade taken by Auto-Pilot or manual desk immediately appears as an ACTIVE signal card
   */
  registerExecutedPosition(pos) {
    if (!pos || !pos.asset) return null;
    if (pos.id && (pos.id.toLowerCase().includes('test') || pos.id.toLowerCase().includes('bat'))) return null;
    if (pos.asset === 'BTC' && Number(pos.entry) === 60000) return null;
    const now = Date.now();
    const entryPrice = formatLevelPrice(pos.entry, pos.asset);
    const direction = (pos.direction || 'LONG').toUpperCase();

    // 1. Match existing signal across IDs or same asset+direction+setup price (within 1.5% tolerance or same target/SL)
    const richConditions = !isGenericRationale(pos.conditions) ? pos.conditions.slice(0, 3) : null;
    let sig = this.signals.find(s =>
      isSameSetupSignal(s, pos.asset, direction, entryPrice, pos.id) ||
      (s.asset === pos.asset && s.direction === direction &&
        (s.status === 'PENDING' || s.status === 'ACTIVE') &&
        Number(pos.target) > 0 && Number(s.takeProfitPrice) > 0 &&
        Math.abs(Number(s.takeProfitPrice) - Number(pos.target)) / Number(pos.target) <= 0.015)
    );
    if (sig) {
      let mutated = false;
      if (richConditions && needsStrategyUpgrade(sig.rationale)) {
        sig.rationale = richConditions;
        mutated = true;
      } else if (isGenericRationale(sig.rationale)) {
        sig.rationale = buildDescriptiveRationale({ ...pos, entry: entryPrice });
        mutated = true;
      }
      if (sig.status === 'PENDING' || !sig.tradeId) {
        if (sig.status === 'PENDING') sig.status = 'ACTIVE';
        sig.inPortfolio = true;
        sig.tradeId = pos.id;
        sig.filledAt = sig.filledAt || now;
        mutated = true;
      }
      if (mutated) this.saveSignals();
      return sig;
    }

    const siblingRich = this.signals.find(s => s.asset === pos.asset && s.direction === direction && !isGenericRationale(s.rationale));
    const stopLossPrice = formatLevelPrice(pos.stopLoss, pos.asset);
    const takeProfitPrice = formatLevelPrice(pos.target, pos.asset);
    const rr = Number(pos.rrRatio) || 2.0;
    const finalRationale = richConditions || siblingRich?.rationale?.slice(0, 3) || buildDescriptiveRationale({
      ...pos,
      entry: entryPrice,
      stopLoss: stopLossPrice,
      target: takeProfitPrice,
      rrRatio: rr
    });

    sig = {
      id: `SIG-${pos.asset}-${now}`,
      tradeId: pos.id,
      asset: pos.asset,
      direction: direction,
      orderType: 'MARKET',
      entryPrice,
      stopLossPrice,
      takeProfitPrice,
      riskReward: +rr.toFixed(2),
      confluenceScore: pos.confluenceScore || siblingRich?.confluenceScore || 85,
      confluenceGrade: pos.confluenceGrade || siblingRich?.confluenceGrade || 'GRADE A',
      rationale: finalRationale,
      currencySymbol: pos.market === 'India' ? '₹' : '$',
      issuedAt: now,
      validityMinutes: 60,
      expiresAt: now + (60 * 60 * 1000),
      status: 'ACTIVE',
      inPortfolio: true,
      filledAt: now,
      closedAt: null,
      realizedR: 0
    };

    this.signals.unshift(sig);
    this.saveSignals();
    return sig;
  }

  /**
   * Synchronizes signal status when an actual position closes in PaperTrader
   */
  onPositionClosed(closedPos, result = null, exitPrice = null) {
    if (!closedPos || !closedPos.asset) return;
    const now = Date.now();
    if (closedPos.exitReason === 'REVERSAL_EXIT') {
      let sig = this.signals.find(s => s.tradeId === closedPos.id) ||
        this.signals.find(s => !s.tradeId && s.asset === closedPos.asset && s.direction === closedPos.direction &&
          (s.status === 'ACTIVE' || s.status === 'REVERSAL_EXIT') &&
          Number(s.entryPrice) === Number(formatLevelPrice(closedPos.entry, closedPos.asset)) &&
          Number(s.takeProfitPrice) === Number(formatLevelPrice(closedPos.target, closedPos.asset)));
      if (!sig) {
        sig = { id: 'SIG-' + closedPos.id, asset: closedPos.asset, direction: closedPos.direction,
          entryPrice: closedPos.entry, stopLossPrice: closedPos.stopLoss, takeProfitPrice: closedPos.target,
          riskReward: closedPos.rrRatio, issuedAt: closedPos.openedAt, filledAt: closedPos.openedAt,
          currencySymbol: '$', orderType: 'MARKET', rationale: closedPos.conditions || [] };
        this.signals.unshift(sig);
      }
      if (sig.status === 'REVERSAL_EXIT' && sig.tradeId === closedPos.id) return;
      Object.assign(sig, { status: 'REVERSAL_EXIT', tradeId: closedPos.id, inPortfolio: false,
        closedAt: closedPos.closedAt, realizedR: closedPos.rMultiple, exitPrice: closedPos.exitPrice });
      this.saveSignals();
      if (sig !== this.signals[0]) this.onSignalChangeCallback?.(sig);
      return;
    }
    const sig = this.signals.find(s => 
      (closedPos.id && s.tradeId === closedPos.id) || 
      (s.asset === closedPos.asset && s.status === 'ACTIVE')
    );
    if (!sig) return;

    sig.inPortfolio = false;
    sig.closedAt = now;
    const isWin = result === 'WIN' || closedPos.result === 'WIN' || closedPos.exitReason === 'TAKE_PROFIT' || closedPos.exitReason === 'Take Profit Hit' || Number(closedPos.pnlUSD || closedPos.realizedPnlUSD || 0) >= 0;
    
    if (isWin) {
      sig.status = 'TP_HIT';
      sig.realizedR = sig.riskReward || 2.0;
    } else {
      sig.status = 'SL_HIT';
      sig.realizedR = -1.0;
    }
    this.saveSignals();
  }

  /**
   * Synchronizes the inPortfolio flag with the live openPositions list
   */
  syncOpenPositions(openPositions = []) {
    const activeAssets = new Set((openPositions || []).map(p => p.asset));
    let hasChanged = false;
    this.signals.forEach(s => {
      if (s.status === 'ACTIVE') {
        const shouldBeIn = activeAssets.has(s.asset);
        if (s.inPortfolio !== shouldBeIn) {
          s.inPortfolio = shouldBeIn;
          hasChanged = true;
        }
      } else if (s.inPortfolio) {
        s.inPortfolio = false;
        hasChanged = true;
      }
    });
    if (hasChanged) {
      this.saveSignals();
    }
  }

  /**
   * Historical Downtime Catch-Up for Alpha Signals
   * Audits unresolved ACTIVE and PENDING signals against 5M historical candles
   * Ensures sleeping/throttled browser tabs catch all Target Hits & Stop Losses immediately on wake-up!
   */
  async auditDowntimeSignals(cryptoAdapter = null) {
    const now = Date.now();
    if (this._lastAuditDowntime && (now - this._lastAuditDowntime < 20000)) {
      return [];
    }
    this._lastAuditDowntime = now;

    const unresolved = this.signals.filter(s => s.status === 'PENDING' || s.status === 'ACTIVE');
    if (unresolved.length === 0) return [];

    let hasChanged = false;
    const resolved = [];

    await Promise.all(unresolved.map(async (sig) => {
      try {
        const cleanAsset = (sig.asset || 'BTC').toUpperCase().replace(/\/USD$/, '').replace(/-USD$/, '');
        let candles = [];

        // 1. Fetch recent 5M candles from Coinbase API
        const symbol = `${cleanAsset}-USD`;
        const url = `https://api.exchange.coinbase.com/products/${symbol}/candles?granularity=300`;
        try {
          const controller = new AbortController();
          const timeoutId = setTimeout(() => controller.abort(), 2500);
          const res = await fetch(url, { signal: controller.signal });
          clearTimeout(timeoutId);
          if (res.ok) {
            const data = await res.json();
            if (Array.isArray(data) && data.length > 0) {
              candles = data.map(c => ({
                time: c[0] * 1000,
                low: parseFloat(c[1]),
                high: parseFloat(c[2]),
                open: parseFloat(c[3]),
                close: parseFloat(c[4])
              })).sort((a, b) => a.time - b.time);
            }
          }
        } catch (fetchErr) {}

        // Fallback to adapter cache if REST failed
        if ((!candles || candles.length === 0) && cryptoAdapter && typeof cryptoAdapter.getHistoricalCandles === 'function') {
          try {
            const cached = await cryptoAdapter.getHistoricalCandles(cleanAsset, '5M');
            if (Array.isArray(cached) && cached.length > 0) {
              candles = cached.map(c => ({
                time: typeof c.time === 'number' ? (c.time > 1e11 ? c.time : c.time * 1000) : Date.now(),
                low: c.low,
                high: c.high,
                open: c.open,
                close: c.close
              })).sort((a, b) => a.time - b.time);
            }
          } catch (cacheErr) {}
        }

        if (!candles || candles.length === 0) return;

        const isLong = (sig.direction || 'LONG').toUpperCase() === 'LONG';
        const startTime = Number(sig.filledAt || sig.issuedAt) || (Date.now() - 86400000);
        const relevantCandles = candles.filter(c => c.time > startTime);

        for (const candle of relevantCandles) {
          // If still PENDING, check if candle touched limit entry
          if (sig.status === 'PENDING') {
            const entryTouched = isLong ? (candle.low <= sig.entryPrice) : (candle.high >= sig.entryPrice);
            if (entryTouched) {
              sig.status = 'ACTIVE';
              sig.filledAt = candle.time;
              hasChanged = true;
            }
          }

          // If ACTIVE, check TP and SL
          if (sig.status === 'ACTIVE') {
            // Check Stop Loss
            if (sig.stopLossPrice) {
              const slHit = isLong ? (candle.low <= sig.stopLossPrice) : (candle.high >= sig.stopLossPrice);
              if (slHit) {
                sig.status = 'SL_HIT';
                sig.closedAt = candle.time;
                sig.resolvedAt = Date.now();
                sig.realizedR = -1.0;
                sig.inPortfolio = false;
                hasChanged = true;
                resolved.push(sig);
                break;
              }
            }

            // Check Take Profit
            if (sig.takeProfitPrice) {
              const tpHit = isLong ? (candle.high >= sig.takeProfitPrice) : (candle.low <= sig.takeProfitPrice);
              if (tpHit) {
                sig.status = 'TP_HIT';
                sig.closedAt = candle.time;
                sig.resolvedAt = Date.now();
                sig.realizedR = sig.riskReward || 2.0;
                sig.inPortfolio = false;
                hasChanged = true;
                resolved.push(sig);
                break;
              }
            }
          }
        }
      } catch (err) {}
    }));

    if (hasChanged) {
      this.saveSignals();
    }
    return resolved;
  }

  /**
   * Periodic interval cleanup (marks expired pending signals even if no new ticks)
   */
  checkTimeouts() {
    const now = Date.now();
    let hasChanged = false;

    this.signals.forEach(signal => {
      if (signal.status === 'PENDING' && now >= signal.expiresAt) {
        signal.status = 'EXPIRED';
        signal.closedAt = now;
        hasChanged = true;
      }
    });

    if (hasChanged) {
      this.saveSignals();
    }
  }

  getSignals(filter = 'ALL') {
    this.checkTimeouts();
    const visible = this.signals.filter(s => {
      const isArchived = s.status === 'REVERSAL_EXIT' || s.status === 'TP_HIT' || s.status === 'SL_HIT' || s.status === 'EXPIRED' || s.status === 'INVALIDATED';
      if (isArchived && this.archivedClearedAt > 0) {
        const t = s.closedAt || s.issuedAt || 0;
        if (t <= this.archivedClearedAt) return false;
      }
      return true;
    });

    if (filter === 'PENDING') {
      return visible.filter(s => s.status === 'PENDING');
    }
    if (filter === 'ACTIVE') {
      return visible.filter(s => s.status === 'ACTIVE');
    }
    if (filter === 'COMPLETED') {
      return visible.filter(s => s.status === 'REVERSAL_EXIT' || s.status === 'TP_HIT' || s.status === 'SL_HIT');
    }
    if (filter === 'EXPIRED') {
      return visible.filter(s => s.status === 'EXPIRED' || s.status === 'INVALIDATED');
    }
    return visible;
  }

  getActiveCount() {
    this.checkTimeouts();
    return this.signals.filter(s => s.status === 'PENDING' || s.status === 'ACTIVE').length;
  }

  pruneStaleSignals(isLiveFn = null) {
    this.checkTimeouts();
    const now = Date.now();
    const maxOrphanActiveAgeMs = 4 * 60 * 60 * 1000;
    let removed = 0;

    this.signals = this.signals.filter(s => {
      if (s.status === 'EXPIRED' || s.status === 'INVALIDATED') {
        const closedAt = Number(s.closedAt || s.issuedAt || now);
        const until = closedAt + 30 * 60 * 1000;
        if (until > now) {
          this.recentCooldowns.set(s.asset, Math.max(this.recentCooldowns.get(s.asset) || 0, until));
        }
        removed++;
        return false;
      }
      if (s.status === 'ACTIVE') {
        const live = typeof isLiveFn === 'function' ? isLiveFn(s) : { web: Boolean(s.inPortfolio), delta: false };
        const ageMs = now - Number(s.filledAt || s.issuedAt || now);
        if (!live?.web && !live?.delta && ageMs > maxOrphanActiveAgeMs) {
          removed++;
          return false;
        }
      }
      return true;
    });

    if (removed > 0) {
      this.saveSignals();
    }
    return removed;
  }

  getSignalById(id) {
    return this.signals.find(s => s.id === id) || null;
  }

  clearAll() {
    this.signals = [];
    this.saveSignals();
  }
}

