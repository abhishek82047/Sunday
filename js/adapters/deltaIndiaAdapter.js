/**
 * Per-User Delta Exchange India Adapter
 * Stores each user's API credentials & settings in Supabase `user_settings` (RLS isolated),
 * and executes live Delta India requests via the Render daemon using the user's Supabase JWT.
 */

const DEFAULT_DAEMON_URL = 'https://sunday-3uwi.onrender.com';

export class DeltaIndiaAdapter {
  constructor() {
    this.daemonUrl = localStorage.getItem('sunday_delta_backend_url') || DEFAULT_DAEMON_URL;
  }

  getClient() {
    const auth = (window.__AI_COPILOT_APP__ || window.mondayApp || window.app)?.authManager || window.app?.auth;
    if (auth?.supabaseClient) return auth.supabaseClient;
    if (window.supabase && window.MONDAY_SUPABASE_CONFIG) {
      if (!this._fallbackClient) {
        this._fallbackClient = window.supabase.createClient(
          window.MONDAY_SUPABASE_CONFIG.url,
          window.MONDAY_SUPABASE_CONFIG.anonKey
        );
      }
      return this._fallbackClient;
    }
    return null;
  }

  async getSessionContext() {
    const client = this.getClient();
    if (!client) throw new Error('Supabase client not initialized.');
    const { data: { session }, error } = await client.auth.getSession();
    if (error || !session || !session.user) {
      throw new Error('Please sign in with Google first to manage per-user API settings.');
    }
    return {
      client,
      user: session.user,
      accessToken: session.access_token
    };
  }

  async loadSettings() {
    const { client, user } = await this.getSessionContext();
    const { data, error } = await client
      .from('user_settings')
      .select('*')
      .eq('user_id', user.id)
      .maybeSingle();

    if (error) throw new Error(error.message);
    return { user, settings: data || null };
  }

  async saveSettings(payload) {
    const { client, user } = await this.getSessionContext();
    const row = {
      user_id: user.id,
      updated_at: new Date().toISOString()
    };

    // Core Delta API credentials (only set if provided)
    if (payload.delta_api_key !== undefined) row.delta_api_key = (payload.delta_api_key || '').trim();
    if (payload.delta_api_secret !== undefined) row.delta_api_secret = (payload.delta_api_secret || '').trim();
    if (payload.execution_mode !== undefined) row.execution_mode = payload.execution_mode === 'delta_india' ? 'delta_india' : 'paper';
    if (payload.risk_per_trade !== undefined) row.risk_per_trade = Number(payload.risk_per_trade) || 2.0;
    if (payload.default_leverage !== undefined) row.default_leverage = Number(payload.default_leverage) || 5;
    if (payload.default_order_size !== undefined) row.default_order_size = Number(payload.default_order_size) || 1;
    if (payload.news_shield_enabled !== undefined) row.news_shield_enabled = payload.news_shield_enabled !== false;

    // Auto-pilot & sync columns
    if (payload.autopilot_enabled !== undefined) row.autopilot_enabled = Boolean(payload.autopilot_enabled);
    if (payload.exec_target !== undefined) row.exec_target = payload.exec_target || 'website';
    if (payload.autopilot_target !== undefined) row.autopilot_target = payload.autopilot_target || 'website';
    if (payload.max_trades !== undefined) row.max_trades = Math.max(1, Math.min(100, Number(payload.max_trades) || 5));
    if (payload.min_confluence !== undefined) row.min_confluence = Math.max(50, Math.min(95, Number(payload.min_confluence) || 75));
    if (payload.min_rr !== undefined) row.min_rr = Math.max(1.5, Math.min(5.0, Number(payload.min_rr) || 2.0));

    const { data, error } = await client
      .from('user_settings')
      .upsert(row, { onConflict: 'user_id' })
      .select()
      .single();

    if (error) throw new Error(error.message);
    return data;
  }

  async callDaemon(endpoint, body = {}) {
    const { accessToken } = await this.getSessionContext();
    const res = await fetch(`${this.daemonUrl}${endpoint}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${accessToken}`
      },
      body: JSON.stringify(body)
    });

    const json = await res.json().catch(() => ({}));
    if (!res.ok || json.success === false) {
      throw new Error(json.error || `Request failed (${res.status})`);
    }
    return json;
  }

  async testConnection() {
    return this.callDaemon('/api/delta/test', {});
  }

  async getPositions() {
    return this.callDaemon('/api/delta/positions', {});
  }

  async getHistory() {
    return this.callDaemon('/api/delta/history', {});
  }

  async closePosition({ product_symbol, size, side }) {
    return this.callDaemon('/api/delta/close', {
      product_symbol,
      size: Math.abs(Math.round(Number(size))),
      side
    });
  }

  getActiveTarget() {
    const val = localStorage.getItem('sunday_exec_target_v1');
    return (val === 'delta' || val === 'both') ? val : 'website';
  }

  setActiveTarget(target) {
    const val = (target === 'delta' || target === 'both') ? target : 'website';
    localStorage.setItem('sunday_exec_target_v1', val);
    return val;
  }

  getAutoPilotTarget() {
    const val = localStorage.getItem('sunday_autopilot_target_v1');
    return (val === 'delta' || val === 'both') ? val : 'website';
  }

  setAutoPilotTarget(target) {
    const val = (target === 'delta' || target === 'both') ? target : 'website';
    localStorage.setItem('sunday_autopilot_target_v1', val);
    return val;
  }

  async placeOrder({ product_symbol, side, size, coin_qty, leverage, order_type = 'market_order', limit_price, stop_loss_price, take_profit_price }) {
    return this.callDaemon('/api/delta/order', {
      product_symbol,
      side,
      size: Math.max(1, Math.round(Number(size || 1))),
      coin_qty: coin_qty ? Number(coin_qty) : undefined,
      leverage: leverage ? Number(leverage) : undefined,
      order_type,
      limit_price,
      stop_loss_price,
      take_profit_price
    });
  }
}

window.deltaIndiaAdapter = new DeltaIndiaAdapter();
