import { parseDeltaTimestamp } from './deltaLedger.js';
import { createHash } from 'node:crypto';

export class DeltaEntries {
  busy = new Set();

  async productFor(symbol, request) {
    if (!this.products || Date.now() >= this.productsUntil) {
      this.loadingProducts ??= (async () => {
        const products = new Map();
        let cursor = '';
        const seen = new Set();
        do {
          const page = await request('GET', '/v2/products?contract_types=perpetual_futures&states=live&page_size=100' +
            (cursor ? '&after=' + encodeURIComponent(cursor) : ''));
          if (!Array.isArray(page.result)) throw new Error('Delta contract list unavailable');
          for (const p of page.result) {
            if (p.id && p.contract_type === 'perpetual_futures' && p.state === 'live' &&
                p.notional_type === 'vanilla' && p.settling_asset?.symbol === 'USD' &&
                !p.product_specs?.only_reduce_only_orders_allowed) products.set(p.symbol, p);
          }
          cursor = page.meta?.after;
          if (cursor && seen.has(cursor)) throw new Error('Incomplete Delta contract list');
          seen.add(cursor);
        } while (cursor);
        this.products = products;
        this.productsUntil = Date.now() + 60000;
      })().finally(() => { this.loadingProducts = null; });
      await this.loadingProducts;
    }
    return this.products.get(symbol);
  }
  reservations = new Map();

  async submit(user, input, request) {
    if (this.busy.has(user)) return { skipped: 'Another entry is settling' };
    this.busy.add(user);
    try {
      return await this.place(user, input, request);
    } catch (err) {
      if (err.message === 'invalid_contract' || /invalid_contract|contract.*not.*found|product.*not.*found/i.test(err.message)) {
        this.products?.delete(input.symbol);
        this.reservations.delete(user + ':' + input.symbol);
        return { skipped: 'Delta contract unavailable for ' + input.symbol };
      }
      throw err;
    } finally {
      this.busy.delete(user);
    }
  }

  async place(user, input, request) {
    const { symbol, direction, leverage, maxTrades, margin, entry, stop, target } = input;
    if (!/^[A-Z0-9]+USD$/.test(symbol) || !['LONG', 'SHORT'].includes(direction) ||
        !Number.isInteger(maxTrades) || maxTrades < 1 || maxTrades > 100 ||
        !Number.isInteger(leverage) || leverage < 1 || leverage > 200 ||
        ![margin, entry, stop, target].every(v => Number.isFinite(v) && v > 0) || margin > 10000) {
      throw new Error('Invalid Delta Auto-Pilot settings or entry levels');
    }
    const long = direction === 'LONG';
    if (!(long ? stop < entry && entry < target : target < entry && entry < stop)) throw new Error('Invalid bracket');
    const product = await this.productFor(symbol, request);
    if (!product) return { skipped: 'No active Delta perpetual for ' + symbol };
    const [positions, orders, wallet] = await Promise.all([
      request('GET', '/v2/positions/margined'),
      request('GET', '/v2/orders?states=open,pending&page_size=100'),
      request('GET', '/v2/wallet/balances')
    ]);
    if (![positions, orders, wallet].every(r => Array.isArray(r?.result))) throw new Error('Incomplete Delta account snapshot');
    if (positions.meta?.after || orders.meta?.after) return { skipped: 'Open order snapshot incomplete', capacity: true };
    const occupied = new Set(positions.result.filter(p => Number(p.size) !== 0).map(p => p.product_symbol));
    for (const order of orders.result) {
      if (!order.reduce_only && !order.bracket_order && !order.bracket_order_id) occupied.add(order.product_symbol);
    }
    let reserved = 0;
    for (const [key, hold] of this.reservations) {
      if (hold.until < Date.now()) { this.reservations.delete(key); continue; }
      if (hold.user !== user || occupied.has(hold.symbol)) continue;
      reserved += hold.margin;
      occupied.add(hold.symbol);
    }
    if (occupied.size >= maxTrades) return { skipped: 'Delta position limit reached', capacity: true };
    if (occupied.has(symbol)) return { skipped: 'Existing Delta exposure' };
    const available = Number(wallet.result.find(w => w.asset_symbol === 'USD')?.available_balance);
    if (!(available - reserved >= margin)) {
      const availStr = Number.isFinite(available) ? `$${available.toFixed(2)}` : '$0.00';
      return { skipped: `Insufficient USD margin on Delta (${availStr} avail, need $${margin})`, capacity: true };
    }

    const quote = await request('GET', '/v2/tickers/' + product.symbol);
    const price = Number(long ? quote.result?.quotes?.best_ask : quote.result?.quotes?.best_bid);
    const unit = Number(product.contract_value);
    const tick = Number(product.tick_size);
    const commission = Number(product.taker_commission_rate);
    if (!(price > 0 && unit > 0 && tick > 0 && commission >= 0)) return { skipped: 'Missing executable quote or contract specification' };
    const tickDecimals = Math.min(10, (String(product.tick_size).split('.')[1] || '').length);
    const align = v => Number((Math.round(v / tick) * tick).toFixed(tickDecimals));
    const sl = align(stop), tp = align(target);
    const slStr = sl >= 1e-6 ? String(sl) : sl.toFixed(tickDecimals);
    const tpStr = tp >= 1e-6 ? String(tp) : tp.toFixed(tickDecimals);
    // Allow up to 1.0% cross-exchange basis/spread tolerance while strictly rejecting moves >= 35% to target.
    const maxLongEntry = Math.min(tp, entry * 1.01, entry + (tp - entry) * 0.35);
    const minShortEntry = Math.max(tp, entry * 0.99, entry - (entry - tp) * 0.35);
    if (!(long ? sl < price && price <= maxLongEntry && price < tp : tp < price && price >= minShortEntry && price < sl)) {
      return { skipped: 'Delta quote outside entry zone' };
    }
    const size = Math.floor(margin / (price * unit * (1 / leverage + commission * 1.18)));
    if (!Number.isSafeInteger(size) || size < 1) return { skipped: 'Margin below one contract' };
    const id = 'ap' + createHash('sha256').update(JSON.stringify([user, symbol, direction, entry, sl, tp])).digest('hex').slice(0, 26);
    // Set leverage — some products reject this call; wrap so it never aborts the order
    try {
      await request('POST', '/v2/products/' + product.id + '/orders/leverage', { leverage: String(leverage) });
    } catch (levErr) {
      console.warn('[DeltaEntries] Leverage set skipped for', symbol, '—', levErr.message);
    }
    // A delayed response or a timeout can follow an accepted market order.
    this.reservations.set(user + ':' + symbol, { user, symbol, margin, until: Date.now() + 60000 });
    const placed = await request('POST', '/v2/orders', { client_order_id: id, product_id: product.id,
      side: long ? 'buy' : 'sell', size, order_type: 'market_order',
      bracket_stop_loss_price: slStr, bracket_take_profit_price: tpStr });
    if (!placed.result?.id) throw new Error('Delta order acknowledgement unavailable');
    // Acceptance can precede matching. A failed read must never retry the order.
    let fills = [];
    try {
      const history = await request('GET', '/v2/fills?product_ids=' + product.id + '&page_size=100');
      const seen = new Set();
      fills = (history.result || []).filter(f => {
        if (String(f.order_id) !== String(placed.result.id) || String(f.product_id) !== String(product.id) ||
            !f.id || seen.has(f.id) || !(Number(f.price) > 0 && Number(f.size) > 0 && parseDeltaTimestamp(f.created_at))) return false;
        seen.add(f.id);
        return true;
      });
    } catch (error) {
      console.warn('[DeltaEntries] Accepted order awaiting fill history:', placed.result.id);
    }
    const contracts = fills.reduce((sum, f) => sum + Number(f.size), 0);
    const executedPrice = contracts ? fills.reduce((sum, f) => sum + Number(f.price) * Number(f.size), 0) / contracts : null;
    const executedSize = contracts * unit;
    const executedNotional = +(executedSize * executedPrice).toFixed(2);
    const executedMargin = +(executedNotional / leverage).toFixed(2);
    return {
      order: placed.result,
      usedSlots: occupied.size + 1,
      fillComplete: contracts === size,
      executedAt: fills.length ? Math.min(...fills.map(f => parseDeltaTimestamp(f.created_at))) : null,
      executedSize,
      executedPrice,
      executedNotional,
      executedMargin
    };
  }
}
