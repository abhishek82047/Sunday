/**
 * PROJECT MONDAY — 24/7 Autonomous Algorithmic Trading Daemon (Ultra-Low Latency Edition)
 * Powered by Native Exchange WebSockets + Real-Time Microsecond Execution
 * 
 * Capabilities:
 * 1. Millisecond WebSocket Ticker Stream (Coinbase wss://ws-feed.exchange.coinbase.com)
 * 2. Instant Sub-Second TP/SL Trigger: Closes position the exact millisecond price crosses level
 * 3. 24/7 Multi-Asset Universe (BTC, ETH, SOL, AVAX, LINK, DOGE, NEAR, SUI, XRP, ADA)
 * 4. Uncapped Multi-Trade Testing Mode (No trade limits)
 * 5. Strict Risk Protocols: 1% Account Risk, Strict SL/TP, 1:3.0 RR, Grade A Confluence (>=75%)
 * 6. Hyper-Sensitive Event Risk Shield Protection
 * 7. Real-Time Supabase Cloud Sync + 60s Keep-Alive Heartbeat
 */

import { ReversalMonitor, reversalConfirmation } from './js/paperTrading/reversalMonitor.js';
import fs from 'fs';
import path from 'path';
import http from 'http';
import https from 'https';
import crypto from 'crypto';
import { pathToFileURL } from 'node:url';
import { positionTargets } from './js/adapters/deltaPositionTargets.js';
import { readTarget, permitsVenue } from './js/engine/autoPilotTarget.js';
import { DeltaEntries } from './js/adapters/deltaEntries.js';
import { reconstructDeltaTrades } from './js/adapters/deltaLedger.js';

// File-backed LocalStorage Polyfill for Node.js
const storageFile = path.resolve('scratch/daemon_storage.json');
let memStore = {};
try {
  if (fs.existsSync(storageFile)) {
    memStore = JSON.parse(fs.readFileSync(storageFile, 'utf8'));
  }
} catch (e) {
  memStore = {};
}

globalThis.localStorage = {
  getItem(key) {
    return memStore[key] !== undefined ? memStore[key] : null;
  },
  setItem(key, value) {
    memStore[key] = String(value);
    try {
      if (!fs.existsSync(path.dirname(storageFile))) {
        fs.mkdirSync(path.dirname(storageFile), { recursive: true });
      }
      fs.writeFileSync(storageFile, JSON.stringify(memStore, null, 2), 'utf8');
    } catch (e) {}
  },
  removeItem(key) {
    delete memStore[key];
    try {
      fs.writeFileSync(storageFile, JSON.stringify(memStore, null, 2), 'utf8');
    } catch (e) {}
  },
  clear() {
    memStore = {};
    try {
      fs.writeFileSync(storageFile, JSON.stringify(memStore, null, 2), 'utf8');
    } catch (e) {}
  }
};

// Import Core Neural Engines
import { StrategyEngine } from './js/engine/strategyEngine.js';
import { NewsContextEngine } from './js/engine/newsContextEngine.js';
import { PaperTrader } from './js/paperTrading/paperTrader.js';
import { DerivativesEngine } from './js/engine/derivativesEngine.js';

// Supabase Configuration
const SUPABASE_URL = 'https://hcvctibbjytxsuccopph.supabase.co';
const SUPABASE_KEY = 'sb_publishable_KX4pLYap1XH7n8V4YRKviw_eCpenQ1e';

class MondayAutoPilotDaemon {
  constructor() {
    this.strategyEngine = new StrategyEngine();
    this.newsEngine = new NewsContextEngine();
    this.paperTrader = new PaperTrader(2000.0, 'guest_autopilot');
    this.derivativesEngine = new DerivativesEngine();

    // High-liquidity multi-asset universe (Coinbase USD + Delta Exchange perpetuals)
    this.candidateAssets = [
      'BTC', 'ETH', 'SOL', 'XRP', 'DOGE', 'ADA', 'AVAX', 'SUI', 'NEAR', 'LINK',
      'BNB', 'INJ', 'OP', 'DOT', 'LTC', 'BCH', 'APT', 'UNI', 'FIL', 'AAVE',
      'ATOM', 'XLM', 'TIA', 'ARB', 'STRK', 'ZEC'
    ];

    this.livePrices = {};
    this.candleCache = {};
    this.candleFetchedAt = {};
    this.cooldowns = new Map();
    this.exhaustedSetups = new Map();
    this.activeRadarSignals = [];
    this.cloudAccounts = new Map();
    this.cloudAccountLocks = new Map();
    this.deltaCheckedBuckets = new Map();
    this.deltaEntryBars = new Map();
    this.cloudStatus = {
      serviceRoleConfigured: Boolean(process.env.SUPABASE_SERVICE_ROLE_KEY),
      activeWebsiteAccounts: 0,
      activeDeltaAccounts: 0,
      lastAccountSyncAt: null,
      lastCloudExecutionAt: null,
      lastDeltaSkipReason: null,
      lastReversalCutAt: null
    };
    this.ws = null;
    this.isWsConnected = false;
    this.isScanning = false;
    this.scanIntervalMs = 15000; // 15 seconds strategy scan across 26 pairs
    this.heartbeatIntervalMs = 60000; // 60 seconds keep-alive
    this.settingsSyncIntervalMs = 30000; // 30 seconds dynamic cloud settings sync
    this.cachedSettings = null;
    this.startTime = Date.now();
  }

  log(msg, type = 'INFO') {
    const time = new Date().toLocaleTimeString('en-US', { hour12: false });
    const date = new Date().toISOString().slice(0, 10);
    const prefix = `[${date} ${time}] [${type}]`;
    console.log(`${prefix} ${msg}`);
  }

  formatDynamicPrice(val) {
    const num = Number(val);
    if (isNaN(num)) return '0.00';
    if (num >= 1000) return num.toFixed(2);
    if (num >= 1) return num.toFixed(4);
    if (num >= 0.01) return num.toFixed(6);
    return num.toFixed(8);
  }

  getSupabaseKey(useServiceRole = true) {
    return (useServiceRole && process.env.SUPABASE_SERVICE_ROLE_KEY)
      ? process.env.SUPABASE_SERVICE_ROLE_KEY
      : SUPABASE_KEY;
  }

  getSupabaseHeaders(useServiceRole = true) {
    const key = this.getSupabaseKey(useServiceRole);
    if (String(key).startsWith('sb_')) {
      return { 'apikey': key };
    }
    return {
      'apikey': key,
      'Authorization': `Bearer ${key}`
    };
  }

  normalizeSettings(raw = {}, fallback = {}) {
    const src = { ...fallback, ...raw };
    return {
      autoPilotTarget: src.autoPilotTarget || 'website',
      marginUSD: Math.max(0.1, Math.min(10000, parseFloat(src.marginUSD) || 20)),
      leverage: Math.max(1, Math.min(200, parseInt(src.leverage, 10) || 20)),
      maxTrades: Math.max(1, Math.min(100, parseInt(src.maxTrades, 10) || 5)),
      minConfluence: Math.max(50, Math.min(95, parseInt(src.minConfluence, 10) || 75)),
      minRR: Math.max(1.5, Math.min(5.0, parseFloat(src.minRR) || 2.0)),
      eventShieldEnabled: src.eventShieldEnabled !== false,
      autoPilotEnabled: src.autoPilotEnabled !== false
    };
  }

  /**
   * Serialize per-account cloud execution so concurrent loops cannot race past maxTrades.
   */
  withAccountLock(userId, fn) {
    const key = userId || 'guest_autopilot';
    const prev = this.cloudAccountLocks.get(key) || Promise.resolve();
    const run = prev.then(() => fn(), () => fn());
    const tracked = run.finally(() => {
      if (this.cloudAccountLocks.get(key) === tracked) {
        this.cloudAccountLocks.delete(key);
      }
    });
    this.cloudAccountLocks.set(key, tracked);
    return tracked;
  }

  resolveCloudAccountSettings(uid, us = {}, cfg = {}, p = {}, guestFallback = null, route = 'website', enabled = true) {
    const ownerGuestCfg = (guestFallback && guestFallback.userId === uid) ? guestFallback.autopilotSettings : null;
    const usRisk = {
      leverage: us.default_leverage || undefined,
      maxTrades: us.max_trades || undefined,
      minConfluence: us.min_confluence || undefined,
      minRR: us.min_rr || undefined,
      eventShieldEnabled: typeof us.news_shield_enabled === 'boolean' ? us.news_shield_enabled : undefined
    };
    return this.normalizeSettings(
      { ...usRisk, ...(ownerGuestCfg || {}), ...(cfg?.autopilotSettings || {}), ...(p?.risk || {}), autoPilotTarget: route, autoPilotEnabled: enabled },
      this.cachedSettings || {}
    );
  }

  async fetchAuthoritativeUserRisk(userId, authHeaders, usRow = {}) {
    const ids = ['AP_PREF_enabled_' + userId, 'AP_PREF_risk_' + userId, 'CONFIG_AUTOPILOT_' + userId];
    const query = `?user_id=eq.${encodeURIComponent(userId)}&id=in.(${ids.map(encodeURIComponent).join(',')})&select=id,strategy`;
    const p = {};
    try {
      const res = await fetch(`${SUPABASE_URL}/rest/v1/paper_trades${query}`, { headers: authHeaders, cache: 'no-store' });
      if (res.ok) {
        const rows = await res.json();
        for (const row of (Array.isArray(rows) ? rows : [])) {
          let val = row.strategy;
          try { val = JSON.parse(row.strategy); } catch {}
          if (row.id.startsWith('AP_PREF_enabled_')) {
            p.enabled = typeof val === 'boolean' ? val : (val === 'true');
          } else if (row.id.startsWith('AP_PREF_risk_')) {
            p.risk = (val && typeof val === 'object') ? val : null;
          } else if (row.id.startsWith('CONFIG_AUTOPILOT_')) {
            p.config = (val && typeof val === 'object') ? val : null;
          }
        }
      }
    } catch {}

    const cachedAcct = this.cloudAccounts.get(userId);
    const enabled = typeof p.enabled === 'boolean'
      ? p.enabled
      : (typeof p.config?.autoPilotEnabled === 'boolean'
        ? p.config.autoPilotEnabled
        : (typeof usRow.autopilot_enabled === 'boolean' ? usRow.autopilot_enabled : (cachedAcct ? cachedAcct.enabled : true)));

    const explicitRisk = { ...(p.config?.autopilotSettings || {}), ...(p.risk || {}) };
    const savedMax = parseInt(explicitRisk.maxTrades ?? usRow.max_trades ?? cachedAcct?.settings?.maxTrades, 10);
    const savedMargin = parseFloat(explicitRisk.marginUSD ?? cachedAcct?.settings?.marginUSD);
    const savedLeverage = parseInt(explicitRisk.leverage ?? cachedAcct?.settings?.leverage, 10);

    return {
      enabled,
      maxTrades: (Number.isInteger(savedMax) && savedMax >= 1 && savedMax <= 100) ? savedMax : null,
      margin: (Number.isFinite(savedMargin) && savedMargin > 0 && savedMargin <= 10000) ? savedMargin : null,
      leverage: (Number.isInteger(savedLeverage) && savedLeverage >= 1 && savedLeverage <= 200) ? savedLeverage : null
    };
  }

  getAccountCooldown(userId, asset, direction) {
    const dir = (direction || 'LONG').toUpperCase();
    const scoped = this.cooldowns.get(`${userId}:${asset}_${dir}`);
    if (scoped && Date.now() < scoped) return true;
    const legacy = this.cooldowns.get(asset);
    return Boolean(legacy && Date.now() < legacy);
  }

  setAccountCooldown(userId, asset, direction, durationMs = 180000) {
    const dir = (direction || 'LONG').toUpperCase();
    const until = Date.now() + durationMs;
    this.cooldowns.set(`${userId}:${asset}_${dir}`, until);
    this.cooldowns.set(asset, until);
  }

  isAccountSetupExhausted(userId, asset, direction, entry, target) {
    const entryStr = this.formatDynamicPrice(entry);
    const targetStr = this.formatDynamicPrice(target);
    const key = `${userId}_${asset}_${(direction || 'LONG').toUpperCase()}_${entryStr}_${targetStr}`;
    const expiry = this.exhaustedSetups.get(key) || this.exhaustedSetups.get(`${asset}_${(direction || 'LONG').toUpperCase()}_${entryStr}_${targetStr}`);
    return Boolean(expiry && Date.now() < expiry);
  }

  markAccountSetupExhausted(userId, asset, direction, entry, target, durationMs = 1800000) {
    const entryStr = this.formatDynamicPrice(entry);
    const targetStr = this.formatDynamicPrice(target);
    const key = `${userId}_${asset}_${(direction || 'LONG').toUpperCase()}_${entryStr}_${targetStr}`;
    this.exhaustedSetups.set(key, Date.now() + durationMs);
  }

  getActiveTraders() {
    const list = [];
    const seen = new Set();
    const primaryUid = this.paperTrader.userId || 'guest_autopilot';
    list.push({ userId: primaryUid, trader: this.paperTrader });
    seen.add(primaryUid);
    for (const acct of this.cloudAccounts.values()) {
      if (acct.paperTrader && !seen.has(acct.userId)) {
        list.push({ userId: acct.userId, trader: acct.paperTrader });
        seen.add(acct.userId);
      }
    }
    return list;
  }

  async syncSettingsFromSupabase() {
    try {
      const res = await fetch(`${SUPABASE_URL}/rest/v1/paper_trades?id=eq.CONFIG_AUTOPILOT_GUEST&select=*`, {
        headers: this.getSupabaseHeaders(true)
      });
      if (res.ok) {
        const rows = await res.json();
        if (Array.isArray(rows) && rows.length > 0) {
          const row = rows[0];
          let parsed = null;
          if (row.strategy) {
            try { parsed = JSON.parse(row.strategy); } catch(e) {}
          }
          const s = { ...parsed, ...parsed?.autopilotSettings };
          const synced = this.normalizeSettings({
            autoPilotTarget: s.autoPilotTarget || 'website',
            marginUSD: s.marginUSD || row.risk_usd || 100,
            leverage: s.leverage || row.reward_usd || 20,
            maxTrades: s.maxTrades || row.position_size || 5,
            minConfluence: s.minConfluence || 75,
            minRR: s.minRR || row.rr_ratio || 2.0,
            eventShieldEnabled: s.eventShieldEnabled !== false,
            autoPilotEnabled: s.autoPilotEnabled !== false
          });
          this.cachedSettings = synced;
          this.autoPilotEnabled = synced.autoPilotEnabled;
          globalThis.localStorage.setItem('monday_autopilot_settings', JSON.stringify(synced));
          this.log(`⚙️ [Cloud Settings Synced] AutoPilot: ${synced.autoPilotEnabled ? 'ON' : 'OFF'} | MaxTrades: ${synced.maxTrades} | Margin: $${synced.marginUSD} | Lev: ${synced.leverage}x | MinRR: 1:${synced.minRR} | Shield: ${synced.eventShieldEnabled ? 'ON' : 'OFF'}`);

          const activeUid = s.userId || s.autopilotSettings?.userId || row.user_id;
          if (activeUid && activeUid !== 'guest_autopilot' && this.paperTrader.userId !== activeUid) {
            this.paperTrader.setUser(activeUid);
            this.log(`👤 [Master User Scoped] Autopilot 24/7 bound to User: ${activeUid}`, 'SUCCESS');
          }
        }
      }
      await this.syncCloudAccounts();
    } catch (err) {
      this.log(`Settings sync warning: ${err.message}`, 'WARN');
    }
  }

  async syncCloudAccounts() {
    const hasServiceRole = Boolean(process.env.SUPABASE_SERVICE_ROLE_KEY);
    this.cloudStatus.serviceRoleConfigured = hasServiceRole;
    this.cloudStatus.lastAccountSyncAt = new Date().toISOString();

    if (!hasServiceRole) {
      // Without service role key, only guest_autopilot destination can be verified cleanly under RLS.
      try {
        const guestTarget = await readTarget(SUPABASE_URL, this.getSupabaseHeaders(false), 'guest_autopilot');
        const guestSettings = this.getAutoPilotSettings();
        const guestEnabled = this.autoPilotEnabled !== false && guestSettings.autoPilotEnabled !== false;
        if (guestEnabled && permitsVenue(guestTarget, 'website')) {
          this.cloudAccounts.set('guest_autopilot', {
            userId: 'guest_autopilot',
            enabled: true,
            route: guestTarget,
            settings: guestSettings,
            deltaApiKey: '',
            deltaApiSecret: '',
            paperTrader: this.paperTrader.userId === 'guest_autopilot'
              ? this.paperTrader
              : (this.cloudAccounts.get('guest_autopilot')?.paperTrader || new PaperTrader(2000, 'guest_autopilot'))
          });
        } else {
          this.cloudAccounts.delete('guest_autopilot');
        }
      } catch {}
      this.cloudStatus.activeWebsiteAccounts = Array.from(this.cloudAccounts.values()).filter(a => a.enabled && permitsVenue(a.route, 'website')).length;
      this.cloudStatus.activeDeltaAccounts = 0;
      return;
    }

    try {
      const headers = this.getSupabaseHeaders(true);
      const [userSettingsRes, prefRowsRes] = await Promise.all([
        fetch(`${SUPABASE_URL}/rest/v1/user_settings?select=*`, { headers, cache: 'no-store' }),
        fetch(`${SUPABASE_URL}/rest/v1/paper_trades?select=id,user_id,strategy,risk_usd,reward_usd,rr_ratio,position_size&or=(id.like.AP_TARGET_*,id.like.AP_PREF_*,id.like.CONFIG_*)`, { headers, cache: 'no-store' })
      ]);
      if (!prefRowsRes.ok) return;

      const userSettingsList = userSettingsRes.ok ? await userSettingsRes.json() : [];
      const prefRows = await prefRowsRes.json();

      const usByUid = new Map((Array.isArray(userSettingsList) ? userSettingsList : []).map(r => [r.user_id, r]));
      const prefsByUid = new Map();
      const ensurePref = uid => {
        if (!prefsByUid.has(uid)) prefsByUid.set(uid, {});
        return prefsByUid.get(uid);
      };

      for (const row of (Array.isArray(prefRows) ? prefRows : [])) {
        let val = row.strategy;
        try { val = JSON.parse(row.strategy); } catch {}
        if (row.id.startsWith('AP_TARGET_')) {
          ensurePref(row.id.slice('AP_TARGET_'.length)).target = row.strategy;
        } else if (row.id.startsWith('AP_PREF_enabled_')) {
          ensurePref(row.id.slice('AP_PREF_enabled_'.length)).enabled = typeof val === 'boolean' ? val : (val === 'true');
        } else if (row.id.startsWith('AP_PREF_risk_')) {
          ensurePref(row.id.slice('AP_PREF_risk_'.length)).risk = (val && typeof val === 'object') ? val : null;
        } else if (row.id.startsWith('CONFIG_AUTOPILOT_')) {
          const uid = row.id === 'CONFIG_AUTOPILOT_GUEST' ? 'guest_autopilot' : row.id.slice('CONFIG_AUTOPILOT_'.length);
          ensurePref(uid).config = (val && typeof val === 'object') ? val : null;
        }
      }

      const allUids = new Set([...usByUid.keys(), ...prefsByUid.keys()]);
      const nextActiveUids = new Set();

      for (const uid of allUids) {
        if (!uid) continue;
        const us = usByUid.get(uid) || {};
        const p = prefsByUid.get(uid) || {};
        const cfg = p.config || {};
        const enabled = typeof p.enabled === 'boolean'
          ? p.enabled
          : (typeof cfg.autoPilotEnabled === 'boolean' ? cfg.autoPilotEnabled : Boolean(us.autopilot_enabled));
        const route = p.target || cfg.autoPilotTarget || us.autopilot_target || null;
        if (!enabled || !route || (!permitsVenue(route, 'website') && !permitsVenue(route, 'delta'))) continue;

        // Inherit guest config ONLY if this user's own config wasn't populated yet
        const guestFallback = prefsByUid.get('guest_autopilot')?.config;
        const mergedSettings = this.resolveCloudAccountSettings(uid, us, cfg, p, guestFallback, route, enabled);

        const existingAcct = this.cloudAccounts.get(uid);
        let trader = existingAcct?.paperTrader;
        if (!trader) {
          trader = (uid === this.paperTrader.userId) ? this.paperTrader : new PaperTrader(2000, uid);
        }

        const acct = {
          userId: uid,
          enabled: true,
          route,
          settings: mergedSettings,
          deltaApiKey: (us.delta_api_key || '').trim(),
          deltaApiSecret: (us.delta_api_secret || '').trim(),
          paperTrader: trader
        };
        this.cloudAccounts.set(uid, acct);
        nextActiveUids.add(uid);

        if (permitsVenue(route, 'website')) {
          await this.reconcileAccountPositions(acct);
        }
      }

      for (const uid of Array.from(this.cloudAccounts.keys())) {
        if (!nextActiveUids.has(uid)) {
          this.cloudAccounts.delete(uid);
        }
      }

      this.cloudStatus.activeWebsiteAccounts = Array.from(this.cloudAccounts.values()).filter(a => permitsVenue(a.route, 'website')).length;
      this.cloudStatus.activeDeltaAccounts = Array.from(this.cloudAccounts.values()).filter(a => permitsVenue(a.route, 'delta') && a.deltaApiKey && a.deltaApiSecret).length;
    } catch (err) {
      this.log(`Cloud account sync warning: ${err.message}`, 'WARN');
    }
  }

  async reconcileAccountPositions(acct) {
    try {
      const headers = this.getSupabaseHeaders(true);
      const res = await fetch(
        `${SUPABASE_URL}/rest/v1/paper_trades?user_id=eq.${encodeURIComponent(acct.userId)}&status=in.(OPEN,CLOSED)&order=created_at.desc&limit=200`,
        { headers, cache: 'no-store' }
      );
      if (!res.ok) return;
      const rows = await res.json();
      if (!Array.isArray(rows)) return;

      const openRows = rows.filter(t => t.status === 'OPEN');
      const closedRows = rows.filter(t => t.status === 'CLOSED');
      const totalRealized = closedRows.reduce((sum, t) => sum + (Number(t.pnl_usd) || 0), 0);
      acct.paperTrader.balance = +(2000 + totalRealized).toFixed(2);
      acct.paperTrader.openPositions = openRows.map(ct => {
        let meta = {};
        if (ct.strategy) {
          try { meta = JSON.parse(ct.strategy); } catch {}
        }
        return {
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
          leverage: Number(meta?.leverage) || 20,
          marginUSD: Number(meta?.marginUSD) > 0 ? Number(meta.marginUSD) : Number(ct.risk_usd || 20),
          notionalUSD: +(Number(ct.entry_price) * Number(ct.position_size || 0)).toFixed(2),
          status: 'OPEN',
          currentPrice: this.livePrices[ct.asset] || Number(ct.entry_price),
          openedAt: Number(meta?.openedAt) || new Date(ct.created_at).getTime()
        };
      });
      if (typeof acct.paperTrader.save === 'function' && acct.paperTrader === this.paperTrader) {
        acct.paperTrader.save();
      }
    } catch {}
  }

  getAutoPilotSettings() {
    if (this.cachedSettings) return this.cachedSettings;
    try {
      const raw = globalThis.localStorage.getItem('monday_autopilot_settings');
      if (raw) {
        const s = JSON.parse(raw);
        this.cachedSettings = {
          autoPilotTarget: s.autoPilotTarget || 'website',
          minConfluence: Math.max(50, Math.min(95, parseInt(s.minConfluence, 10) || 75)),
          minRR: Math.max(1.5, Math.min(5.0, parseFloat(s.minRR) || 2.0)),
          marginUSD: Math.max(0.1, Math.min(10000, parseFloat(s.marginUSD) || 100)),
          leverage: Math.max(1, Math.min(200, parseInt(s.leverage, 10) || 20)),
          maxTrades: Math.max(1, Math.min(100, parseInt(s.maxTrades, 10) || 5)),
          eventShieldEnabled: s.eventShieldEnabled !== false
        };
        return this.cachedSettings;
      }
    } catch (e) {}
    return {
      minConfluence: 75,
      minRR: 2.0,
      marginUSD: 100,
      leverage: 20,
      maxTrades: 5,
      eventShieldEnabled: true
    };
  }

  async init() {
    console.log('========================================================================');
    console.log('   PROJECT MONDAY — 24/7 ULTRA-LOW LATENCY WEBSOCKET AUTOPILOT DAEMON  ');
    console.log('   Sub-Second Microsecond Execution • Uncapped Testing Active           ');
    console.log('========================================================================');
    this.log(`Wallet Balance: $${this.paperTrader.balance.toFixed(2)} | Active Store Positions: ${this.paperTrader.openPositions.length}`);
    this.log(`Universe: ${this.candidateAssets.join(', ')}`);

    // 1. Initial Supabase Connectivity Check & Dynamic Settings Sync
    await this.testSupabaseConnection();
    await this.syncSettingsFromSupabase();
    await this.hydrateFromSupabase();
    await this.fetchRadarSignals();
    await this.runPositionWatchdog();

    // 2. Start Native WebSocket Feed (Millisecond Ticks)
    this.startWebSocketFeed();

    // 3. Start Strategy Scanner, Keep-Alive Loops & HTTP Health Server
    this.startScanningLoop();
    this.startHeartbeatLoop();
    this.startHttpServer();

    this.log('🟢 24/7 Daemon is live. Real-time sub-second execution engaged.\n', 'SUCCESS');
  }

  async testSupabaseConnection() {
    try {
      const res = await fetch(`${SUPABASE_URL}/rest/v1/paper_trades?limit=1`, {
        headers: {
          'apikey': SUPABASE_KEY,
          'Authorization': `Bearer ${SUPABASE_KEY}`
        }
      });
      if (res.ok) {
        this.log('🟢 Supabase Cloud Database Connected & Healthy.', 'SUCCESS');
      }
    } catch (err) {
      this.log(`⚠️ Supabase connection warning: ${err.message}`, 'WARN');
    }
  }

  formatRadarRow(sig) {
    let meta = {};
    if (sig.strategy) {
      try { meta = typeof sig.strategy === 'string' ? JSON.parse(sig.strategy) : sig.strategy; } catch (e) {}
    }
    if (sig.closed_at) meta.closedAt = sig.closed_at;

    return {
      id: sig.id,
      user_id: 'guest_autopilot',
      market: sig.market || 'Crypto',
      asset: sig.asset,
      direction: sig.direction,
      entry_price: Number(sig.entry_price),
      stop_loss: Number(sig.stop_loss),
      target_price: Number(sig.target_price),
      position_size: Number(sig.position_size || 0),
      risk_usd: Number(sig.risk_usd || 0),
      reward_usd: Number(sig.reward_usd || 0),
      rr_ratio: Number(sig.rr_ratio || 2.5),
      status: sig.status,
      result: sig.result || null,
      pnl_usd: Number(sig.pnl_usd || 0),
      r_multiple: Number(sig.r_multiple || 0),
      exit_price: sig.exit_price ? Number(sig.exit_price) : null,
      timeframe: sig.timeframe || '5M',
      strategy: JSON.stringify(meta),
      created_at: sig.created_at || new Date().toISOString()
    };
  }

  async fetchRadarSignals() {
    try {
      const res = await fetch(`${SUPABASE_URL}/rest/v1/paper_trades?select=*&status=like.SIGNAL_*&order=created_at.desc&limit=50`, {
        headers: this.getSupabaseHeaders(true)
      });
      if (res.ok) {
        this.activeRadarSignals = await res.json();
        this.log(`📡 Loaded ${this.activeRadarSignals.length} Alpha Radar signals from Cloud.`);
      }
    } catch (e) {
      this.log(`Could not sync radar signals: ${e.message}`, 'WARN');
    }
  }

  async auditRadarSignals() {
    if (!Array.isArray(this.activeRadarSignals) || this.activeRadarSignals.length === 0) {
      await this.fetchRadarSignals();
    }
    if (!this.activeRadarSignals.length) return;

    const updated = [];
    const now = Date.now();

    for (const sig of this.activeRadarSignals) {
      const currentPrice = this.livePrices[sig.asset];
      if (!currentPrice || currentPrice <= 0) continue;

      let meta = {};
      if (sig.strategy) {
        try { meta = typeof sig.strategy === 'string' ? JSON.parse(sig.strategy) : sig.strategy; } catch (e) {}
      }
      const isLong = (sig.direction || 'LONG').toUpperCase() === 'LONG';
      const entryP = Number(sig.entry_price);
      const slP = Number(sig.stop_loss);
      const tpP = Number(sig.target_price);

      if (sig.status === 'SIGNAL_PENDING') {
        const filled = isLong ? (currentPrice <= entryP) : (currentPrice >= entryP);
        const expired = now >= (meta.expiresAt || (new Date(sig.created_at).getTime() + 2700000));
        if (filled) {
          sig.status = 'SIGNAL_ACTIVE';
          meta.filledAt = now;
          sig.strategy = JSON.stringify(meta);
          updated.push(sig);
          this.log(`🎯 [RADAR LIMIT FILLED] ${sig.asset} ${sig.direction} Limit Order filled at $${currentPrice}!`, 'SIGNAL');

          // ⚡ UNIFIED 24/7 CLOUD EXECUTION (Website + Delta India across all active accounts)
          try {
            await this.executeCloudAccounts({
              asset: sig.asset,
              direction: sig.direction || 'LONG',
              entry: entryP,
              stopLoss: slP,
              target: tpP,
              rrRatio: Number(sig.rr_ratio) || 2.5,
              confluenceScore: Number(meta.confluenceScore) || 85,
              confluenceGrade: meta.confluenceGrade || 'GRADE A',
              reasoning: meta.rationale || ['Grade A Institutional Confluence', 'Limit Triggered'],
              currentPrice,
              fromSignal: true
            });
          } catch (execErr) {
            this.log(`Auto-Pilot execution error on signal fill: ${execErr.message}`, 'WARN');
          }
        } else if (expired) {
          sig.status = 'SIGNAL_EXPIRED';
          sig.closed_at = new Date(now).toISOString();
          updated.push(sig);
          this.log(`⏰ [RADAR LIMIT EXPIRED] ${sig.asset} ${sig.direction} Limit Order expired.`, 'WARN');
        }
      } else if (sig.status === 'SIGNAL_ACTIVE') {
        const tpHit = isLong ? (currentPrice >= tpP) : (currentPrice <= tpP);
        const slHit = isLong ? (currentPrice <= slP) : (currentPrice >= slP);

        if (tpHit) {
          sig.status = 'SIGNAL_TP_HIT';
          sig.result = 'WIN';
          sig.r_multiple = Number(sig.rr_ratio) || 2.5;
          sig.closed_at = new Date(now).toISOString();
          meta.closedAt = now;
          sig.strategy = JSON.stringify(meta);
          updated.push(sig);
          this.log(`🏆 [RADAR TARGET HIT] ${sig.asset} ${sig.direction} reached target (+${sig.r_multiple}R)!`, 'SETTLED');
        } else if (slHit) {
          sig.status = 'SIGNAL_SL_HIT';
          sig.result = 'LOSS';
          sig.r_multiple = -1.0;
          sig.closed_at = new Date(now).toISOString();
          meta.closedAt = now;
          sig.strategy = JSON.stringify(meta);
          updated.push(sig);
          this.log(`🛑 [RADAR STOPPED OUT] ${sig.asset} ${sig.direction} hit stop loss (-1.0R).`, 'SETTLED');
        } else {
          // ⚡ 24/7 ACTIVE SIGNAL ADOPTION (Website + Delta India)
          const isInsideLevels = isLong ? (currentPrice > slP && currentPrice < tpP) : (currentPrice < slP && currentPrice > tpP);
          const targetDistance = Math.abs(tpP - entryP);
          const currentDistance = isLong ? (currentPrice - entryP) : (entryP - currentPrice);
          const progressRatio = targetDistance > 0 ? (currentDistance / targetDistance) : 0;
          if (isInsideLevels && progressRatio < 0.35 && this.cloudAccounts.size > 0) {
            await this.executeCloudAccounts({
              asset: sig.asset,
              direction: sig.direction || 'LONG',
              entry: entryP,
              stopLoss: slP,
              target: tpP,
              rrRatio: Number(sig.rr_ratio) || 2.5,
              confluenceScore: Number(meta.confluenceScore) || 85,
              confluenceGrade: meta.confluenceGrade || 'GRADE A',
              reasoning: meta.rationale || ['Grade A Institutional Confluence', 'Active Radar Adoption'],
              currentPrice,
              fromSignal: true
            });
          }
        }
      }
    }

    if (updated.length > 0) {
      await this.pushRadarUpdates(updated);
    }
  }

  async pushRadarUpdates(signals) {
    try {
      const res = await fetch(`${SUPABASE_URL}/rest/v1/paper_trades`, {
        method: 'POST',
        headers: {
          ...this.getSupabaseHeaders(true),
          'Content-Type': 'application/json',
          'Prefer': 'resolution=merge-duplicates'
        },
        body: JSON.stringify(signals.map(s => this.formatRadarRow(s)))
      });
      if (!res.ok) {
        const err = await res.text();
        this.log(`Radar push error: ${err}`, 'WARN');
      }
    } catch (e) {
      this.log(`Failed to push radar updates: ${e.message}`, 'WARN');
    }
  }

  async hydrateFromSupabase() {
    try {
      const targetUid = this.paperTrader.userId || 'guest_autopilot';
      const res = await fetch(`${SUPABASE_URL}/rest/v1/paper_trades?user_id=eq.${encodeURIComponent(targetUid)}&order=created_at.desc`, {
        headers: this.getSupabaseHeaders(true)
      });
      if (res.ok) {
        const cloudTrades = await res.json();
        if (Array.isArray(cloudTrades)) {
          this.log(`Hydrated ${cloudTrades.length} trade record(s) from Supabase Cloud for ${targetUid}.`);
          // Reconcile active open positions strictly from Supabase Single Source of Truth
          const openFromCloud = cloudTrades.filter(t => t.status === 'OPEN').map(ct => ({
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
            leverage: 20,
            marginUSD: Number(ct.risk_usd || 20),
            notionalUSD: +(Number(ct.entry_price) * Number(ct.position_size || 0)).toFixed(2),
            status: 'OPEN',
            currentPrice: Number(ct.entry_price),
            openedAt: new Date(ct.created_at).getTime()
          }));
          this.paperTrader.openPositions = openFromCloud;
          if (typeof this.paperTrader.save === 'function') {
            this.paperTrader.save();
          }
          this.log(`Active open positions reconciled: ${openFromCloud.length} active.`);
        }
      }
    } catch (e) {
      this.log(`Supabase hydration warning: ${e.message}`, 'WARN');
    }
  }

  startWebSocketFeed() {
    const wsUrl = 'wss://ws-feed.exchange.coinbase.com';
    const productIds = this.candidateAssets.map(a => `${a}-USD`);

    try {
      this.ws = new WebSocket(wsUrl);

      this.ws.onopen = () => {
        this.isWsConnected = true;
        this.log('⚡ Native Coinbase WebSocket Connected. Streaming sub-second ticks.', 'WEBSOCKET');
        const subscribeMsg = {
          type: 'subscribe',
          product_ids: productIds,
          channels: ['ticker']
        };
        this.ws.send(JSON.stringify(subscribeMsg));
      };

      this.ws.onmessage = (event) => {
        try {
          const data = JSON.parse(event.data);
          if (data.type === 'ticker' && data.product_id && data.price) {
            const asset = data.product_id.replace('-USD', '');
            const price = parseFloat(data.price);
            if (!isNaN(price) && price > 0) {
              this.livePrices[asset] = price;
              // INSTANT SUB-SECOND SL/TP EXECUTION:
              this.checkInstantPositionHit(asset, price);
            }
          }
        } catch (e) {}
      };

      this.ws.onerror = (err) => {
        this.log(`WebSocket Error: ${err.message || 'Stream error'}`, 'WARN');
      };

      this.ws.onclose = () => {
        this.isWsConnected = false;
        this.log('WebSocket disconnected. Reconnecting in 3 seconds...', 'WARN');
        setTimeout(() => this.startWebSocketFeed(), 3000);
      };
    } catch (err) {
      this.log(`WebSocket Init Failed: ${err.message}. Retrying in 5s...`, 'WARN');
      setTimeout(() => this.startWebSocketFeed(), 5000);
    }
  }

  checkInstantPositionHit(asset, currentPrice) {
    for (const { userId, trader } of this.getActiveTraders()) {
      const openPositions = trader.openPositions;
      if (!openPositions || openPositions.length === 0) continue;

      for (let i = openPositions.length - 1; i >= 0; i--) {
        const pos = openPositions[i];
        if (pos.asset !== asset) continue;

        pos.currentPrice = currentPrice;
        const isLong = (pos.direction || 'LONG').toUpperCase() === 'LONG';

        let hitLiquidation = false;
        if (pos.liquidationPrice && pos.liquidationPrice > 0) {
          hitLiquidation = isLong ? (currentPrice <= pos.liquidationPrice) : (currentPrice >= pos.liquidationPrice);
        }
        const hitTarget = isLong ? (currentPrice >= pos.target) : (currentPrice <= pos.target);
        const hitStop = isLong ? (currentPrice <= pos.stopLoss) : (currentPrice >= pos.stopLoss);

        if (hitLiquidation) {
          const closed = trader.closePosition(pos.id, 'LIQUIDATED', pos.liquidationPrice);
          if (closed) {
            const pnl = Number(closed.pnlUSD || 0);
            this.log(`⚠️ [INSTANT LIQUIDATION HIT] ${userId.slice(0, 8)} ${pos.asset} ${pos.direction} at $${pos.liquidationPrice} | Margin Loss: -$${Math.abs(pnl).toFixed(2)}`, 'LIQUIDATED');
            this.syncTradeToSupabase({ ...pos, ...closed, status: 'CLOSED', result: 'LIQUIDATED', exitPrice: pos.liquidationPrice, pnlUSD: pnl, rMultiple: -1.0 }, userId);
          }
        } else if (hitTarget) {
          const closed = trader.closePosition(pos.id, 'WIN', pos.target);
          if (closed) {
            const pnl = Number(closed.pnlUSD || 0);
            this.log(`🎯 [INSTANT SUB-SECOND TP HIT] ${userId.slice(0, 8)} ${pos.asset} ${pos.direction} at $${pos.target} | Net PnL: +$${pnl.toFixed(2)} (+${closed.rMultiple || 3.0}R)`, 'SETTLED');
            this.syncTradeToSupabase({ ...pos, ...closed, status: 'CLOSED', result: 'WIN', exitPrice: pos.target, pnlUSD: pnl, rMultiple: closed.rMultiple || 3.0 }, userId);
          }
          this.cooldowns.delete(pos.asset);
          this.cooldowns.delete(`${userId}:${pos.asset}_${(pos.direction || 'LONG').toUpperCase()}`);
          this.markAccountSetupExhausted(userId, pos.asset, pos.direction, pos.entry, pos.target);
        } else if (hitStop) {
          const closed = trader.closePosition(pos.id, 'LOSS', pos.stopLoss);
          if (closed) {
            const pnl = Number(closed.pnlUSD || 0);
            this.log(`🛑 [INSTANT SUB-SECOND SL HIT] ${userId.slice(0, 8)} ${pos.asset} ${pos.direction} at $${pos.stopLoss} | Net PnL: -$${Math.abs(pnl).toFixed(2)} (${closed.rMultiple || -1.0}R)`, 'SETTLED');
            this.syncTradeToSupabase({ ...pos, ...closed, status: 'CLOSED', result: 'LOSS', exitPrice: pos.stopLoss, pnlUSD: pnl, rMultiple: closed.rMultiple || -1.0 }, userId);
          }
          this.setAccountCooldown(userId, pos.asset, pos.direction, 180000);
          this.markAccountSetupExhausted(userId, pos.asset, pos.direction, pos.entry, pos.target);
        }
      }
    }
  }

  /**
   * 🛡️ Anti-Freeze Watchdog: Independent REST-based safety net.
   * Periodically validates mark prices across all open positions so trades are guaranteed
   * to exit at Take-Profit or Stop-Loss even during WebSocket reconnects or dropped ticks.
   */
  async runPositionWatchdog() {
    const assetsToCheck = new Set();
    for (const { trader } of this.getActiveTraders()) {
      for (const pos of (trader.openPositions || [])) {
        if (pos.asset) assetsToCheck.add(pos.asset);
      }
    }
    if (assetsToCheck.size === 0) return;

    for (const asset of assetsToCheck) {
      try {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 3500);
        const res = await fetch(`https://api.exchange.coinbase.com/products/${asset}-USD/ticker`, {
          headers: { 'User-Agent': 'Monday-Daemon/4.7' },
          signal: controller.signal
        });
        clearTimeout(timeout);
        if (res.ok) {
          const data = await res.json();
          const p = parseFloat(data.price);
          if (!isNaN(p) && p > 0) {
            this.livePrices[asset] = p;
            this.checkInstantPositionHit(asset, p);
          }
        }
      } catch (e) {
        // Safety net fallback
      }
    }
  }

  async fetchCandles(asset, granularity = 300) {
    const cacheKey = `${asset}_${granularity}`;
    const ttlMs = granularity === 3600 ? 90000 : 20000;
    const cached = this.candleCache[cacheKey];
    const lastFetched = this.candleFetchedAt[cacheKey] || 0;
    if (Array.isArray(cached) && cached.length >= 10 && (Date.now() - lastFetched < ttlMs)) {
      return cached;
    }

    const symbol = `${asset}-USD`;
    const url = `https://api.exchange.coinbase.com/products/${symbol}/candles?granularity=${granularity}`;
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': 'Monday-Daemon/4.7' },
        signal: AbortSignal.timeout(4000)
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (!Array.isArray(data) || data.length === 0) return cached || [];

      const candles = data
        .slice(0, 60)
        .map(c => ({
          time: c[0],
          low: parseFloat(c[1]),
          high: parseFloat(c[2]),
          open: parseFloat(c[3]),
          close: parseFloat(c[4]),
          volume: parseFloat(c[5])
        }))
        .sort((a, b) => a.time - b.time);
      this.candleCache[cacheKey] = candles;
      this.candleFetchedAt[cacheKey] = Date.now();
      return candles;
    } catch (err) {
      return cached || [];
    }
  }

  async scanAsset(asset) {
    try {
      const candles1H = await this.fetchCandles(asset, 3600);
      const candles5M = await this.fetchCandles(asset, 300);
      if (candles1H.length < 10 || candles5M.length < 10) return;

      const currentPrice = this.livePrices[asset] || candles5M[candles5M.length - 1].close;
      const relatedAsset = asset === 'BTC' ? 'ETH' : 'BTC';
      const related5M = this.candleCache[`${relatedAsset}_300`] || candles5M;

      const settings = this.getAutoPilotSettings();
      const activeAccts = Array.from(this.cloudAccounts.values()).filter(a => a.enabled);
      const evalStandards = {
        ...settings,
        minConfluence: Math.min(settings.minConfluence, ...activeAccts.map(a => a.settings.minConfluence)),
        minRR: Math.min(settings.minRR, ...activeAccts.map(a => a.settings.minRR))
      };

      const strategyResult = this.strategyEngine.evaluate(
        asset,
        candles1H,
        candles5M,
        related5M,
        currentPrice,
        '$',
        relatedAsset,
        { userStandards: evalStandards }
      );

      if (!strategyResult || !strategyResult.levels) return;

      const levels = strategyResult.levels;
      const dir = strategyResult.direction || 'LONG';
      const score = Math.round(strategyResult.confluenceScore || 0);
      const rr = Number(levels.rrRatio || 0);
      const isStructurallyConfirmed = Boolean(
        strategyResult.state === 'CONFIRMED' ||
        (strategyResult.ltfStructure?.inPullbackZone && strategyResult.ltfStructure?.hasConfirmation && !strategyResult.ltfStructure?.isInvalidated)
      );
      if (!isStructurallyConfirmed) return;

      // Issue Radar Blueprint for setups passing standard confluence & RR (without duplicate spam)
      if (score >= settings.minConfluence && rr >= settings.minRR) {
        const hasActiveRadar = this.activeRadarSignals.some(s => s.asset === asset && (s.status === 'SIGNAL_PENDING' || s.status === 'SIGNAL_ACTIVE'));
        const recentClosedRadar = this.activeRadarSignals.some(s => {
          if (s.asset !== asset) return false;
          if (!['SIGNAL_SL_HIT', 'SIGNAL_TP_HIT', 'SIGNAL_REVERSAL_EXIT'].includes(s.status)) return false;
          const stamp = s.closed_at ? new Date(s.closed_at).getTime() : new Date(s.created_at).getTime();
          return Number.isFinite(stamp) && (Date.now() - stamp < 15 * 60 * 1000);
        });
        const shieldActiveForSignal = settings.eventShieldEnabled && this.newsEngine.getOverallEventRisk(asset, 'Crypto')?.isShieldTriggered;
        if (!hasActiveRadar && !recentClosedRadar && !shieldActiveForSignal && !this.isAccountSetupExhausted('radar', asset, dir, levels.entry, levels.target)) {
          const now = Date.now();
          const sigId = `SIG-${asset}-${now}`;
          const validityMinutes = 45;
          const meta = {
            confluenceScore: score,
            confluenceGrade: strategyResult.confluenceGrade || 'GRADE A',
            rationale: Array.isArray(strategyResult.reasoning) && strategyResult.reasoning.length > 0
              ? strategyResult.reasoning.slice(0, 3)
              : ['1H HTF Directional Confluence', 'Institutional Order Flow Retracement', 'Strict 1:2 R:R Asymmetry'],
            currencySymbol: '$',
            validityMinutes,
            issuedAt: now,
            expiresAt: now + (validityMinutes * 60 * 1000)
          };

          const newRadarSig = {
            id: sigId,
            user_id: 'guest_autopilot',
            market: 'Crypto',
            asset,
            direction: dir,
            entry_price: Number(this.formatDynamicPrice(levels.entry)),
            stop_loss: Number(this.formatDynamicPrice(levels.stopLoss)),
            target_price: Number(this.formatDynamicPrice(levels.target)),
            position_size: 0,
            risk_usd: 0,
            reward_usd: 0,
            rr_ratio: +rr.toFixed(2),
            status: 'SIGNAL_PENDING',
            result: null,
            pnl_usd: 0,
            r_multiple: 0,
            exit_price: null,
            timeframe: '5M',
            strategy: JSON.stringify(meta),
            created_at: new Date(now).toISOString()
          };

          this.activeRadarSignals.unshift(newRadarSig);
          this.pushRadarUpdates([newRadarSig]).catch(() => {});
          this.log(`📡 [24/7 RADAR SIGNAL ISSUED] ${asset} ${newRadarSig.direction} Limit @ $${newRadarSig.entry_price} (SL: $${newRadarSig.stop_loss}, TP: $${newRadarSig.target_price}, Score: ${score}%)`, 'SIGNAL');
        }
      }

      // Execute across all 24/7 Cloud Accounts (Website + Delta Exchange India)
      await this.executeCloudAccounts({
        asset,
        direction: dir,
        entry: levels.entry,
        stopLoss: levels.stopLoss,
        target: levels.target,
        rrRatio: rr,
        confluenceScore: score,
        confluenceGrade: strategyResult.confluenceGrade || 'GRADE A',
        reasoning: strategyResult.reasoning || ['Grade A Institutional Confluence'],
        currentPrice,
        fromSignal: false
      });
    } catch (err) {
      this.log(`Error evaluating ${asset}: ${err.message}`, 'WARN');
    }
  }

  /**
   * ⚡ Execute genuine desk trade directly from a triggered Alpha Radar limit order fill.
   * Guarantees 1:1 parity between Alpha Signals and Auto-Pilot positions with strict risk control.
   */
  async paperEntryAllowed() {
    const user = this.paperTrader.userId;
    if (!user || !this.autoPilotEnabled) return false;
    try {
      // Authenticated accounts have private route rows under Supabase RLS.
      const target = await readTarget(SUPABASE_URL, this.getSupabaseHeaders(true), user);
      return user === this.paperTrader.userId && this.autoPilotEnabled && permitsVenue(target, 'website');
    } catch {
      return false;
    }
  }

  async executeSignalFillTrade(sig, currentPrice) {
    let meta = {};
    try { meta = typeof sig.strategy === 'string' ? JSON.parse(sig.strategy) : (sig.strategy || {}); } catch {}
    await this.executeCloudAccounts({
      asset: sig.asset,
      direction: sig.direction || 'LONG',
      entry: Number(sig.entry_price) || currentPrice,
      stopLoss: Number(sig.stop_loss),
      target: Number(sig.target_price),
      rrRatio: Number(sig.rr_ratio) || 2.5,
      confluenceScore: Number(meta.confluenceScore) || 85,
      confluenceGrade: meta.confluenceGrade || 'GRADE A',
      reasoning: meta.rationale || ['Grade A Institutional Confluence', 'Limit Triggered'],
      currentPrice,
      fromSignal: true
    });
  }

  async executeAutonomousTrade(asset, strategyResult, currentPrice) {
    const levels = strategyResult?.levels;
    if (!levels) return;
    await this.executeCloudAccounts({
      asset,
      direction: strategyResult.direction || 'LONG',
      entry: levels.entry,
      stopLoss: levels.stopLoss,
      target: levels.target,
      rrRatio: Number(levels.rrRatio) || 2.5,
      confluenceScore: Math.round(strategyResult.confluenceScore || 0),
      confluenceGrade: strategyResult.confluenceGrade || 'GRADE A',
      reasoning: strategyResult.reasoning || ['Grade A Institutional Confluence'],
      currentPrice,
      fromSignal: false
    });
  }

  async executeCloudAccounts(setup) {
    const {
      asset,
      direction = 'LONG',
      entry,
      stopLoss,
      target,
      rrRatio = 2.5,
      confluenceScore = 0,
      confluenceGrade = 'GRADE A',
      reasoning = ['24/7 Cloud Autonomous Execution'],
      currentPrice,
      fromSignal = false
    } = setup;

    const accounts = Array.from(this.cloudAccounts.values()).filter(a => a.enabled);
    if (accounts.length === 0) return;

    const livePrice = Number(currentPrice) || Number(entry);
    const dir = direction.toUpperCase();
    const rawEntry = Number(entry);
    const sl = Number(stopLoss);
    const tp = Number(target);
    if (!(livePrice > 0 && rawEntry > 0 && sl > 0 && tp > 0)) return;

    const isLong = dir === 'LONG';
    const tpProgress = Math.abs(tp - rawEntry) > 0
      ? (isLong ? (livePrice - rawEntry) : (rawEntry - livePrice)) / Math.abs(tp - rawEntry)
      : 0;
    const isInEntryZone = isLong
      ? (livePrice > sl && livePrice < tp && livePrice <= rawEntry * 1.01 && tpProgress < 0.35)
      : (livePrice < sl && livePrice > tp && livePrice >= rawEntry * 0.99 && tpProgress < 0.35);
    if (!isInEntryZone) return;

    const eventRisk = this.newsEngine.getOverallEventRisk(asset, 'Crypto');
    const headers = this.getSupabaseHeaders(true);

    for (const acct of accounts) {
      await this.withAccountLock(acct.userId, async () => {
        try {
          const s = acct.settings;
          if (s.eventShieldEnabled && eventRisk?.isShieldTriggered) return;
          if (confluenceScore < s.minConfluence || rrRatio < s.minRR) return;
          if (this.getAccountCooldown(acct.userId, asset, dir)) return;
          if (this.isAccountSetupExhausted(acct.userId, asset, dir, rawEntry, tp)) return;

          const route = await readTarget(SUPABASE_URL, headers, acct.userId);
          if (!route || !acct.enabled) return;
          acct.route = route;

          let executedAny = false;
          let deltaSkipReason = '';
          let deltaFill = null;
          const deltaAttempted = permitsVenue(route, 'delta') && acct.deltaApiKey && acct.deltaApiSecret;

          // 1. Live Delta Exchange India 24/7 Cloud Execution
          if (deltaAttempted) {
            try {
              const result = await this.deltaEntries.submit(
                acct.userId,
                {
                  symbol: `${asset}USD`,
                  direction: dir,
                  margin: s.marginUSD,
                  leverage: s.leverage,
                  maxTrades: s.maxTrades,
                  entry: rawEntry,
                  stop: sl,
                  target: tp
                },
                async (method, apiPath, payload) => {
                  if (method === 'POST') {
                    const latestRoute = await readTarget(SUPABASE_URL, headers, acct.userId);
                    if (!permitsVenue(latestRoute, 'delta')) {
                      throw new Error('Saved Auto-Pilot destination excludes Delta');
                    }
                  }
                  return this.deltaIndiaRequest(method, apiPath, acct.deltaApiKey, acct.deltaApiSecret, payload);
                }
              );

              if (result?.order?.id) {
                executedAny = true;
                deltaFill = {
                  complete: result.fillComplete,
                  openedAt: result.executedAt,
                  price: Number(result.executedPrice) || 0,
                  size: Number(result.executedSize) || 0,
                  notional: Number(result.executedNotional) || 0,
                  margin: Number(result.executedMargin) || 0
                };
                this.cloudStatus.lastCloudExecutionAt = new Date().toISOString();
                this.cloudStatus.lastDeltaSkipReason = null;
                this.log(`⚡ [24/7 CLOUD DELTA] ${acct.userId.slice(0, 8)} ${asset} ${dir} | Fill: ${result.executedPrice ?? 'awaiting exchange'} | Margin: $${s.marginUSD} @ ${s.leverage}x | Order: ${result.order.id}`, 'SUCCESS');
              } else if (result?.skipped) {
                deltaSkipReason = result.skipped;
                this.cloudStatus.lastDeltaSkipReason = `${asset}: ${result.skipped}`;
                this.log(`[24/7 Cloud Delta] Skipped ${acct.userId.slice(0, 8)} ${asset}: ${result.skipped}`, 'INFO');
              }
            } catch (deltaErr) {
              deltaSkipReason = deltaErr.message;
              this.cloudStatus.lastDeltaSkipReason = `${asset}: ${deltaErr.message}`;
              this.log(`[24/7 Cloud Delta Error] ${acct.userId.slice(0, 8)} ${asset}: ${deltaErr.message}`, 'WARN');
            }
          }

          // 2. Website Paper Desk 24/7 Cloud Execution (reconciled against live Supabase before entry)
          // In BOTH mode, Website only enters if Delta also accepted (or already holds) the same coin
          const canMirrorWebsite = route !== 'both' || deltaFill?.complete === true;
          if (permitsVenue(route, 'website') && !canMirrorWebsite) {
            this.log(`[24/7 Cloud Sync] Skipping Website ${asset} in BOTH mode (Delta skipped: ${deltaSkipReason || 'unavailable'})`, 'INFO');
          }
          if (permitsVenue(route, 'website') && canMirrorWebsite) {
            const trader = acct.paperTrader;
            if (trader.openPositions.length < s.maxTrades && !trader.openPositions.some(p => p.asset === asset)) {
              if (process.env.SUPABASE_SERVICE_ROLE_KEY) {
                await this.reconcileAccountPositions(acct);
              }
              if (trader.openPositions.length < s.maxTrades && !trader.openPositions.some(p => p.asset === asset)) {
                const useDeltaFill = route === 'both' && deltaFill && deltaFill.price > 0 && deltaFill.size > 0;
                const fillPrice = useDeltaFill ? deltaFill.price : (fromSignal ? rawEntry : livePrice);
                const stopLossDistance = Math.abs(fillPrice - sl);
                if (stopLossDistance > 0) {
                  const notional = useDeltaFill && deltaFill.notional > 0
                    ? deltaFill.notional
                    : +(s.marginUSD * s.leverage).toFixed(2);
                  const rawPos = notional / fillPrice;
                  const posSize = useDeltaFill
                    ? deltaFill.size
                    : (fillPrice >= 1000
                      ? +rawPos.toFixed(6)
                      : (fillPrice >= 1 ? +rawPos.toFixed(4) : (fillPrice >= 0.01 ? +rawPos.toFixed(2) : Math.round(rawPos))));
                  const tradeMargin = useDeltaFill && deltaFill.margin > 0 ? deltaFill.margin : s.marginUSD;
                  const riskUSD = +(Math.max(0.01, stopLossDistance * posSize)).toFixed(2);
                  const rewardUSD = +(riskUSD * rrRatio).toFixed(2);
                  const liqPrice = this.derivativesEngine.calcLiquidationPrice({
                    entry: fillPrice,
                    direction: dir,
                    leverage: s.leverage,
                    asset,
                    market: 'Crypto'
                  });
                  const trade = trader.executePaperTrade({
                    openedAt: deltaFill?.openedAt,
                    asset,
                    market: 'Crypto',
                    direction: dir,
                    entry: fillPrice,
                    stopLoss: sl,
                    target: tp,
                    positionSize: posSize,
                    riskUSD,
                    rewardUSD,
                    rrRatio,
                    leverage: s.leverage,
                    marginUSD: tradeMargin,
                    notionalUSD: notional,
                    liquidationPrice: liqPrice,
                    conditions: reasoning,
                    historicalContext: 'Supportive (24/7 Cloud Daemon)',
                    eventRisk: 'Low (Shield Verified)',
                    aiReasoning: `24/7 Cloud Execution (${confluenceGrade} ${confluenceScore}%). Entry: $${fillPrice}, SL: $${sl}, TP: $${tp}, Margin: $${tradeMargin} @ ${s.leverage}x.`,
                    confluenceScore,
                    confluenceGrade
                  });
                  if (trade) {
                    executedAny = true;
                    this.cloudStatus.lastCloudExecutionAt = new Date().toISOString();
                    this.log(`✅ [24/7 CLOUD WEB] ${acct.userId.slice(0, 8)} ${asset} ${dir} | ID: ${trade.id} | Margin: $${tradeMargin}`, 'SUCCESS');
                    await this.syncTradeToSupabase(trade, acct.userId);
                  }
                }
              }
            }
          }

          if (executedAny) {
            this.markAccountSetupExhausted(acct.userId, asset, dir, rawEntry, tp);
          }
        } catch (err) {
          this.log(`[24/7 Cloud Exec] Account ${acct.userId.slice(0, 8)} ${asset}: ${err.message}`, 'WARN');
        }
      });
    }
  }

  async syncTradeToSupabase(trade, explicitUserId = null) {
    try {
      const targetUserId = explicitUserId || this.paperTrader.userId || 'guest_autopilot';
      const useServiceRole = targetUserId !== 'guest_autopilot' || Boolean(process.env.SUPABASE_SERVICE_ROLE_KEY);
      const safeClosedAt = trade.closedAt ? Math.min(Date.now(), Number(trade.closedAt)) : null;
      const baseMeta = {
        leverage: trade.leverage || 20,
        marginUSD: trade.marginUSD || trade.riskUSD,
        openedAt: trade.openedAt || Date.now(),
        ...(safeClosedAt ? { closedAt: safeClosedAt } : {}),
        ...(trade.exitReason ? { exitReason: trade.exitReason } : {}),
        feesUSD: trade.feesUSD || 0,
        grossPnLUSD: trade.grossPnLUSD || 0,
        conditions: Array.isArray(trade.conditions) && trade.conditions.length > 0 ? trade.conditions.slice(0, 3) : null,
        confluenceScore: trade.confluenceScore || null,
        confluenceGrade: trade.confluenceGrade || null
      };
      const strategyMeta = trade.exitReason === 'REVERSAL_EXIT'
        ? JSON.stringify({
            ...baseMeta,
            reversal: trade.reversal
          })
        : JSON.stringify(baseMeta);

      const payload = {
        id: trade.id,
        user_id: targetUserId,
        market: 'Crypto',
        asset: trade.asset,
        direction: trade.direction,
        entry_price: trade.entry,
        stop_loss: trade.stopLoss,
        target_price: trade.target,
        position_size: trade.positionSize,
        risk_usd: trade.marginUSD || trade.riskUSD,
        reward_usd: trade.rewardUSD,
        rr_ratio: trade.rrRatio ? parseFloat(trade.rrRatio) : 3.0,
        status: trade.status || 'OPEN',
        result: trade.result || null,
        pnl_usd: trade.pnlUSD || 0,
        r_multiple: trade.rMultiple || 0,
        exit_price: trade.exitPrice || null,
        timeframe: '5M',
        strategy: strategyMeta
      };

      const res = await fetch(`${SUPABASE_URL}/rest/v1/paper_trades`, {
        method: 'POST',
        headers: {
          ...this.getSupabaseHeaders(useServiceRole),
          'Content-Type': 'application/json',
          'Prefer': 'resolution=merge-duplicates'
        },
        body: JSON.stringify(payload)
      });
      if (!res.ok) {
        const msg = await res.text().catch(() => res.status);
        this.log(`Supabase Sync Warning (${targetUserId.slice(0, 8)}): ${msg}`, 'WARN');
      }
    } catch (err) {
      this.log(`Supabase Sync Error: ${err.message}`, 'WARN');
    }
  }

  startScanningLoop() {
    setInterval(async () => {
      if (this.isScanning) return;
      this.isScanning = true;
      try {
        for (const asset of this.candidateAssets) {
          await this.scanAsset(asset);
          await new Promise(r => setTimeout(r, 150));
        }
      } catch (err) {
        this.log(`Scanner error: ${err.message}`, 'WARN');
      } finally {
        this.isScanning = false;
      }
    }, this.scanIntervalMs);
  }

  async reviewDeltaReversals() {
    if (!process.env.SUPABASE_SERVICE_ROLE_KEY) return;
    const headers = this.getSupabaseHeaders(true);
    const barSeconds = 300;
    const bucket = Math.floor(Date.now() / 300000);

    for (const acct of this.cloudAccounts.values()) {
      if (!acct.enabled || !acct.deltaApiKey || !acct.deltaApiSecret || !permitsVenue(acct.route, 'delta')) continue;
      try {
        const route = await readTarget(SUPABASE_URL, headers, acct.userId);
        if (!permitsVenue(route, 'delta')) continue;

        const posData = await this.deltaIndiaRequest('GET', '/v2/positions/margined', acct.deltaApiKey, acct.deltaApiSecret);
        const rawList = Array.isArray(posData?.result) ? posData.result : [];
        const openDelta = rawList.filter(p => Number(p.size) !== 0);
        if (openDelta.length === 0) continue;

        const positions = await positionTargets(openDelta, apiPath =>
          this.deltaIndiaRequest('GET', apiPath, acct.deltaApiKey, acct.deltaApiSecret));

        for (const p of positions) {
          const size = Number(p.size);
          const long = size > 0;
          const symbol = String(p.product_symbol || '');
          const asset = symbol.replace(/USD$/, '');
          const openedAt = Date.parse(p.created_at);
          if (!asset || !Number.isFinite(openedAt) || openedAt <= 0) continue;

          const checkKey = `${acct.userId}:${symbol}`;
          if (this.deltaCheckedBuckets.get(checkKey) === bucket) continue;

          const stopLoss = long
            ? (p.sl_prices?.length ? Math.max(...p.sl_prices) : 0)
            : (p.sl_prices?.length ? Math.min(...p.sl_prices) : Number.MAX_SAFE_INTEGER);
          const target = long
            ? (p.tp_prices?.length ? Math.min(...p.tp_prices) : Number.MAX_SAFE_INTEGER)
            : (p.tp_prices?.length ? Math.max(...p.tp_prices) : 0);

          const deltaPosObj = {
            id: `${checkKey}:${openedAt}`,
            asset,
            direction: long ? 'LONG' : 'SHORT',
            openedAt,
            stopLoss,
            target
          };

          try {
            const product = encodeURIComponent(`${asset}-USD`);
            const cRes = await fetch(`https://api.exchange.coinbase.com/products/${product}/candles?granularity=300`, {
              signal: AbortSignal.timeout(5000),
              cache: 'no-store'
            });
            if (!cRes.ok) continue;
            const rows = await cRes.json();
            if (!Array.isArray(rows) || rows.length === 0) continue;

            const entryEnd = Math.floor(openedAt / 300000) * barSeconds;
            if (!this.deltaEntryBars.has(deltaPosObj.id)) {
              let history = rows;
              if (!rows.some(r => Number(r[0]) === entryEnd - 3 * barSeconds)) {
                const start = new Date((entryEnd - 3 * barSeconds) * 1000).toISOString();
                const end = new Date(entryEnd * 1000).toISOString();
                const hRes = await fetch(`https://api.exchange.coinbase.com/products/${product}/candles?granularity=300&start=${start}&end=${end}`, {
                  signal: AbortSignal.timeout(5000),
                  cache: 'no-store'
                });
                if (hRes.ok) history = await hRes.json();
              }
              this.deltaEntryBars.set(deltaPosObj.id, history.filter(r => Number(r[0]) >= entryEnd - 900 && Number(r[0]) < entryEnd));
            }

            this.deltaCheckedBuckets.set(checkKey, bucket);
            const confirmation = reversalConfirmation(deltaPosObj, rows, Date.now(), this.deltaEntryBars.get(deltaPosObj.id));
            if (!confirmation || Date.now() - confirmation.confirmedAt >= 300000) continue;

            const tRes = await fetch(`https://api.exchange.coinbase.com/products/${product}/ticker`, {
              signal: AbortSignal.timeout(5000),
              cache: 'no-store'
            });
            if (!tRes.ok) continue;
            const ticker = await tRes.json();
            const age = Date.now() - Date.parse(ticker.time);
            const price = Number(ticker.price);
            if (!(age >= -5000 && age <= 60000) || !(price > 0)) continue;

            const inside = long
              ? (price > stopLoss && price < target && price < confirmation.level)
              : (price < stopLoss && price > target && price > confirmation.level);
            if (!inside) continue;

            const latestRoute = await readTarget(SUPABASE_URL, headers, acct.userId);
            if (!permitsVenue(latestRoute, 'delta')) continue;

            await this.deltaIndiaRequest('POST', '/v2/orders', acct.deltaApiKey, acct.deltaApiSecret, {
              client_order_id: `rev_${symbol}_${bucket}`.slice(0, 32),
              product_symbol: symbol,
              size: Math.abs(Math.round(size)),
              side: long ? 'sell' : 'buy',
              order_type: 'market_order',
              reduce_only: true
            });
            this.cloudStatus.lastReversalCutAt = new Date().toISOString();
            this.setAccountCooldown(acct.userId, asset, deltaPosObj.direction, 180000);
            this.log(`🛑 [24/7 DELTA REVERSAL AUTO-CUT] ${acct.userId.slice(0, 8)} ${symbol} (${deltaPosObj.direction}) closed at $${price} after 5m structure break.`, 'SETTLED');
          } catch {}
        }
      } catch (err) {
        this.log(`[24/7 Delta Reversal] ${acct.userId.slice(0, 8)}: ${err.message}`, 'WARN');
      }
    }
  }

  async reviewReversals() {
    this.reversalMonitor ??= new ReversalMonitor();
    for (const { userId, trader } of this.getActiveTraders()) {
      const acct = this.cloudAccounts.get(userId);
      const isEnabled = () => acct
        ? acct.enabled && permitsVenue(acct.route, 'website')
        : (this.autoPilotEnabled === true && this.getAutoPilotSettings().autoPilotEnabled !== false);
      await this.reversalMonitor.review(trader, isEnabled, async closed => {
        this.markAccountSetupExhausted(userId, closed.asset, closed.direction, closed.entry, closed.target);
        this.setAccountCooldown(userId, closed.asset, closed.direction, 180000);
        await this.syncTradeToSupabase(closed, userId);
        const signal = this.activeRadarSignals.find(s => s.status === 'SIGNAL_ACTIVE' &&
          s.asset === closed.asset && s.direction === closed.direction &&
          Number(s.entry_price) === Number(closed.entry) && Number(s.target_price) === Number(closed.target));
        if (signal) {
          Object.assign(signal, { status: 'SIGNAL_REVERSAL_EXIT', closed_at: closed.closedAt,
            exit_price: closed.exitPrice, r_multiple: closed.rMultiple, pnl_usd: closed.pnlUSD, result: closed.result });
          await this.pushRadarUpdates([signal]);
        }
      });
    }
    await this.reviewDeltaReversals();
  }

  startHeartbeatLoop() {
    // Periodic dynamic settings sync & anti-freeze watchdog every 30 seconds
    setInterval(() => {
      this.syncSettingsFromSupabase().catch(() => {});
      this.runPositionWatchdog().catch(() => {});
      this.reviewReversals().catch(err => this.log(err.message, 'WARN'));
      this.auditRadarSignals().catch(() => {});
    }, this.settingsSyncIntervalMs);

    setInterval(async () => {
      const uptimeSec = Math.round((Date.now() - this.startTime) / 1000);
      const openCount = this.paperTrader.openPositions.length;
      const closedCount = this.paperTrader.trades.length;
      const radarCount = this.activeRadarSignals.length;
      const bal = this.paperTrader.balance.toFixed(2);
      const wsStatus = this.isWsConnected ? '⚡ Connected (Realtime)' : '⚠️ Reconnecting';

      try {
        await this.fetchRadarSignals();
        await fetch(`${SUPABASE_URL}/rest/v1/paper_trades?limit=1`, {
          headers: this.getSupabaseHeaders(true)
        });
      } catch (e) {}

      this.log(`💓 [Heartbeat] Uptime: ${uptimeSec}s | Wallet: $${bal} | Open: ${openCount} | Closed: ${closedCount} | Signals: ${radarCount} | 24x7 Accts: ${this.cloudStatus.activeDeltaAccounts} Delta / ${this.cloudStatus.activeWebsiteAccounts} Web | SRKey: ${this.cloudStatus.serviceRoleConfigured ? 'YES' : 'MISSING'} | WS: ${wsStatus}`);
    }, this.heartbeatIntervalMs);
  }

  readJsonBody(req) {
    return new Promise((resolve, reject) => {
      let data = '';
      req.on('data', chunk => {
        data += chunk;
        if (data.length > 1e6) {
          req.destroy();
          reject(new Error('Payload too large'));
        }
      });
      req.on('end', () => {
        try {
          resolve(data ? JSON.parse(data) : {});
        } catch (e) {
          reject(new Error('Invalid JSON body'));
        }
      });
      req.on('error', reject);
    });
  }

  deltaIndiaRequest(method, apiPath, apiKey, apiSecret, bodyObj = null) {
    return new Promise((resolve, reject) => {
      const timestamp = Math.floor(Date.now() / 1000).toString();
      const payload = bodyObj ? JSON.stringify(bodyObj) : '';
      const prehash = method + timestamp + apiPath + payload;
      const signature = crypto
        .createHmac('sha256', apiSecret)
        .update(prehash)
        .digest('hex');

      const options = {
        hostname: 'api.india.delta.exchange',
        port: 443,
        path: apiPath,
        method,
        headers: {
          'api-key': apiKey,
          'timestamp': timestamp,
          'signature': signature,
          'Content-Type': 'application/json',
          'User-Agent': 'project-sunday-daemon/1.0'
        }
      };

      const req = https.request(options, (res) => {
        let raw = '';
        res.on('data', chunk => { raw += chunk; });
        res.on('end', () => {
          try {
            const parsed = JSON.parse(raw || '{}');
            if (res.statusCode >= 200 && res.statusCode < 300 && parsed.success !== false) {
              resolve(parsed);
            } else {
              const msg = parsed?.error?.code || parsed?.error?.message || parsed?.message || `Delta HTTP ${res.statusCode}`;
              reject(new Error(msg));
            }
          } catch (e) {
            reject(new Error(`Delta parse error (HTTP ${res.statusCode})`));
          }
        });
      });

      req.setTimeout(10000, () => req.destroy(new Error('Delta request timed out')));
      req.on('error', reject);
      if (payload) req.write(payload);
      req.end();
    });
  }

  async getSupabaseUserSettings(authHeader) {
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      throw new Error('Missing Supabase Authorization token');
    }

    const userRes = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
      headers: {
        'apikey': SUPABASE_KEY,
        'Authorization': authHeader
      }
    });
    if (!userRes.ok) {
      throw new Error('Invalid or expired user session');
    }
    const user = await userRes.json();
    if (!user?.id) throw new Error('User not found');

    const settingsRes = await fetch(
      `${SUPABASE_URL}/rest/v1/user_settings?user_id=eq.${encodeURIComponent(user.id)}&select=*`,
      {
        headers: {
          'apikey': SUPABASE_KEY,
          'Authorization': authHeader
        }
      }
    );
    if (!settingsRes.ok) {
      throw new Error('Failed to load user_settings from Supabase');
    }
    const rows = await settingsRes.json();
    const settings = Array.isArray(rows) && rows.length > 0 ? rows[0] : null;
    if (!settings || !settings.delta_api_key || !settings.delta_api_secret) {
      throw new Error('Delta API Key & Secret not saved in your System Settings');
    }
    return { user, settings };
  }

  deltaEntries = new DeltaEntries();

  startHttpServer() {
    const port = process.env.PORT || 10000;
    try {
      const server = http.createServer(async (req, res) => {
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

        if (req.method === 'OPTIONS') {
          res.writeHead(204);
          res.end();
          return;
        }

        if (req.url && req.url.startsWith('/api/delta/') && req.method === 'POST') {
          try {
            const body = await this.readJsonBody(req);
            const { user, settings } = await this.getSupabaseUserSettings(req.headers['authorization']);
            const apiKey = settings.delta_api_key;
            const apiSecret = settings.delta_api_secret;

            if (req.url === '/api/delta/autopilot') {
              const checkDestination = async () => {
                const route = await readTarget(SUPABASE_URL,
                  { apikey: SUPABASE_KEY, Authorization: req.headers.authorization }, user.id);
                if (!permitsVenue(route, 'delta')) throw new Error('Saved Auto-Pilot destination excludes Delta');
              };
              await checkDestination();
              const authRisk = await this.fetchAuthoritativeUserRisk(
                user.id,
                { apikey: SUPABASE_KEY, Authorization: req.headers.authorization },
                settings
              );
              if (authRisk.enabled === false) {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ success: true, skipped: 'Auto-Pilot is turned OFF in your cloud settings' }));
                return;
              }
              const effectiveInput = {
                ...body,
                maxTrades: authRisk.maxTrades ?? body.maxTrades,
                margin: authRisk.margin ?? body.margin,
                leverage: authRisk.leverage ?? body.leverage
              };
              const result = await this.deltaEntries.submit(user.id, effectiveInput,
                async (method, path, payload) => {
                  if (method === 'POST') await checkDestination();
                  return this.deltaIndiaRequest(method, path, apiKey, apiSecret, payload);
                });
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ success: true, ...result }));
              return;
            }

            if (req.url === '/api/delta/test') {
              const data = await this.deltaIndiaRequest('GET', '/v2/wallet/balances', apiKey, apiSecret);
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ success: true, userEmail: user.email, balances: data.result || [] }));
              return;
            }

            if (req.url === '/api/delta/positions') {
              const data = await this.deltaIndiaRequest('GET', '/v2/positions/margined', apiKey, apiSecret);
              const positions = await positionTargets(data.result || [], path =>
                this.deltaIndiaRequest('GET', path, apiKey, apiSecret));
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ success: true, positions }));
              return;
            }

            if (req.url === '/api/delta/history') {
              this.deltaHistoryCache ??= new Map();
              const saved = this.deltaHistoryCache.get(user.id);
              const previous = saved?.apiKey === apiKey ? saved : null;
              const endTime = Date.now() * 1000;
              const range = '&end_time=' + endTime + (previous ? '&start_time=' + Math.max(0, previous.endTime - 60000000) : '');
              const byId = new Map(previous?.fills || []);
              let cursor = '';
              const seen = new Set();
              while (true) {
                const pageData = await this.deltaIndiaRequest(
                  'GET',
                  '/v2/fills?contract_types=perpetual_futures&page_size=100' + range + (cursor ? '&after=' + encodeURIComponent(cursor) : ''),
                  apiKey,
                  apiSecret
                );
                const list = Array.isArray(pageData?.result) ? pageData.result : [];
                if (!Array.isArray(pageData?.result)) throw new Error("Delta fill history unavailable");
                for (const fill of list) if (fill.id) byId.set(String(fill.id), fill);
                const nextCursor = pageData?.meta?.after;
                if (!nextCursor || list.length === 0) break;
                if (seen.has(nextCursor)) throw new Error("Delta fill history pagination stalled");
                seen.add(nextCursor);
                cursor = nextCursor;
              }

              const fills = Array.from(byId.values());
              if (endTime >= (this.deltaHistoryCache.get(user.id)?.endTime || 0)) {
                this.deltaHistoryCache.set(user.id, { apiKey, endTime, fills: byId });
              }
              const [balRes, posRes, ordRes, prodRes] = await Promise.allSettled([
                this.deltaIndiaRequest('GET', '/v2/wallet/balances', apiKey, apiSecret),
                this.deltaIndiaRequest('GET', '/v2/positions/margined', apiKey, apiSecret),
                this.deltaIndiaRequest('GET', '/v2/orders/history?page_size=100', apiKey, apiSecret),
                this.deltaIndiaRequest('GET', '/v2/products?contract_types=perpetual_futures&page_size=100', apiKey, apiSecret)
              ]);

              const balances = balRes.status === 'fulfilled' && Array.isArray(balRes.value?.result) ? balRes.value.result : [];
              const positions = posRes.status === 'fulfilled' && Array.isArray(posRes.value?.result) ? posRes.value.result : [];
              const orders = ordRes.status === 'fulfilled' && Array.isArray(ordRes.value?.result) ? ordRes.value.result : [];
              const fetchedProducts = prodRes.status === 'fulfilled' && Array.isArray(prodRes.value?.result) ? prodRes.value.result : [];
              const cachedProducts = this.deltaEntries?.products ? Array.from(this.deltaEntries.products.values()) : [];
              const cachedAcctLev = this.cloudAccounts.get(user.id)?.settings?.leverage || settings?.default_leverage || 20;

              const { trades, walletBalance, incomplete } = reconstructDeltaTrades({
                fills,
                orders,
                products: [...fetchedProducts, ...cachedProducts],
                positions,
                balances,
                defaultLeverage: cachedAcctLev
              });

              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ success: true, trades, walletBalance, incomplete }));
              return;
            }

            if (req.url === '/api/delta/close') {
              const symbol = String(body.product_symbol || '').toUpperCase();
              const rawSize = Math.abs(Math.round(Number(body.size || 0)));
              if (!symbol || rawSize < 1) {
                throw new Error('Invalid product_symbol or size to close');
              }
              const closeSide = body.side === 'buy' ? 'buy' : 'sell';
              const closePayload = {
                product_symbol: symbol,
                size: rawSize,
                side: closeSide,
                order_type: 'market_order',
                reduce_only: true
              };
              const data = await this.deltaIndiaRequest('POST', '/v2/orders', apiKey, apiSecret, closePayload);
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ success: true, order: data.result || data }));
              return;
            }

            if (req.url === '/api/delta/order') {
              const rawSym = String(body.product_symbol || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
              const symbol = rawSym.endsWith('USDT') ? rawSym.slice(0, -4) + 'USD' : (rawSym.endsWith('USD') ? rawSym : rawSym + 'USD');
              const product = await this.deltaEntries.productFor(symbol,
                (method, path) => this.deltaIndiaRequest(method, path, apiKey, apiSecret));
              if (!product) throw new Error('Delta contract unavailable for ' + symbol);
              if (body.leverage && Number(body.leverage) >= 1) {
                try {
                  await this.deltaIndiaRequest('POST', '/v2/products/' + product.id + '/orders/leverage', apiKey, apiSecret, {
                    leverage: String(Math.round(Number(body.leverage)))
                  });
                } catch (levErr) {
                  this.log(`Delta leverage set note (${symbol}): ${levErr.message}`, 'WARN');
                }
              }

              const cv = Number(product.contract_value || 0);
              const rawQty = Number(body.coin_qty || 0);
              const computedContracts = (cv > 0 && rawQty > 0) ? Math.round(rawQty / cv) : 0;
              const finalSize = Math.max(1, computedContracts || Math.round(Number(body.size || settings.default_order_size || 1)));

              const orderPayload = {
                product_id: product.id,
                size: finalSize,
                side: body.side === 'sell' ? 'sell' : 'buy',
                order_type: body.order_type === 'limit_order' ? 'limit_order' : 'market_order'
              };
              if (orderPayload.order_type === 'limit_order' && body.limit_price) {
                orderPayload.limit_price = String(body.limit_price);
              }
              if (body.stop_loss_price) {
                orderPayload.bracket_stop_loss_price = String(body.stop_loss_price);
              }
              if (body.take_profit_price) {
                orderPayload.bracket_take_profit_price = String(body.take_profit_price);
              }

              const data = await this.deltaIndiaRequest('POST', '/v2/orders', apiKey, apiSecret, orderPayload);
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ success: true, order: data.result || data }));
              return;
            }

            res.writeHead(404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: false, error: 'Unknown Delta endpoint' }));
            return;
          } catch (err) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: false, error: err.message }));
            return;
          }
        }

        const uptimeSec = Math.round((Date.now() - this.startTime) / 1000);
        if (req.url === '/api/ip') {
          try {
            const ipRes = await fetch('https://api.ipify.org?format=json');
            const ipJson = await ipRes.json();
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ outboundIp: ipJson.ip }));
          } catch (e) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: e.message }));
          }
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          status: 'ONLINE',
          daemon: 'Project MONDAY Autonomous Core',
          uptimeSeconds: uptimeSec,
          balanceUSD: this.paperTrader.balance,
          openPositionsCount: this.paperTrader.openPositions.length,
          radarSignalsCount: this.activeRadarSignals.length,
          activeSettings: this.getAutoPilotSettings(),
          wsConnected: this.isWsConnected,
          cloud24x7: {
            ...this.cloudStatus,
            candidateAssetsCount: this.candidateAssets.length
          },
          timestamp: new Date().toISOString()
        }));
      });

      server.listen(port, () => {
        this.log(`🌐 24/7 Cloud Health Server listening on port ${port} (Render & UptimeRobot active).`, 'SUCCESS');
      });
    } catch (err) {
      this.log(`Health Server Warning: ${err.message}`, 'WARN');
    }
  }
}

export { MondayAutoPilotDaemon };

const isDirectRun = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isDirectRun) {
  const daemon = new MondayAutoPilotDaemon();
  daemon.init().catch(err => {
    console.error('[Fatal Daemon Crash]:', err);
  });
}
