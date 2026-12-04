/**
 * Delta Exchange India Settled Trade Reconstructor
 * Converts raw Delta /v2/fills + /v2/orders + /v2/wallet/balances into closed,
 * GST-bifurcated trade settlements compatible with Website Passbook & Yearbook.
 */

export function parseDeltaTimestamp(raw) {
  if (raw == null || raw === '') return 0;
  const str = String(raw).trim();
  let ms = /^\d+$/.test(str) ? Number(str) : Date.parse(str);
  if (/^\d{16,}$/.test(str)) ms /= 1000;
  else if (/^\d{10}$/.test(str)) ms *= 1000;
  return Number.isFinite(ms) && ms > 0 ? Math.floor(ms) : 0;
}

export function splitDeltaFillFee(fill) {
  const meta = fill?.meta_data || {};
  const isMaker = fill?.role === 'maker';
  const commission = Number(fill?.commission ?? fill?.fee ?? 0);
  const gst = Number(meta.gst ?? 0);
  const charged = Number(meta.total_commission_in_settling_asset ?? (commission + gst));
  const liquidation = Number(meta.total_liquidation_fee_in_settling_asset ?? 0);
  return { brokerage: charged - gst + liquidation, gst, totalFee: charged + liquidation, isMaker };
}

function classifyExitReason(fill, orderMeta) {
  const fillType = String(fill?.fill_type || fill?.reason || '').toLowerCase();
  if (fillType === 'liquidation') {
    return { exitReason: 'LIQUIDATION', forceResult: 'LIQUIDATED' };
  }
  const stopType = String(orderMeta?.stop_order_type || fill?.stop_order_type || '').toLowerCase();
  if (stopType === 'take_profit_order') return { exitReason: 'TAKE_PROFIT' };
  if (stopType === 'stop_loss_order') return { exitReason: 'STOP_LOSS' };
  const clientOid = String(orderMeta?.client_order_id || fill?.client_order_id || '');
  if (clientOid.startsWith('rev_') || clientOid.startsWith('rev')) {
    return { exitReason: 'REVERSAL_EXIT' };
  }
  if (orderMeta?.reduce_only) {
    return { exitReason: 'MANUAL' };
  }
  return { exitReason: 'EXCHANGE_CLOSE' };
}

export function reconstructDeltaTrades({
  fills = [],
  orders = [],
  products = [],
  positions = [],
  balances = [],
  defaultLeverage = 20
} = {}) {
  const prodById = new Map();
  const prodBySym = new Map();
  for (const p of (Array.isArray(products) ? products : [])) {
    if (!p) continue;
    if (p.id != null) prodById.set(String(p.id), p);
    if (p.symbol) prodBySym.set(String(p.symbol).toUpperCase(), p);
  }

  const ordersById = new Map();
  for (const o of (Array.isArray(orders) ? orders : [])) {
    if (o?.id != null) ordersById.set(String(o.id), o);
  }

  const leverageBySym = new Map();
  for (const pos of (Array.isArray(positions) ? positions : [])) {
    const sym = String(pos?.product_symbol || '').toUpperCase();
    const lev = Number(pos?.leverage || pos?.margin_mode_leverage || 0);
    if (sym && lev >= 1) leverageBySym.set(sym, lev);
  }
  for (const o of (Array.isArray(orders) ? orders : [])) {
    const sym = String(o?.product_symbol || '').toUpperCase();
    const lev = Number(o?.leverage || 0);
    if (sym && lev >= 1 && !leverageBySym.has(sym)) leverageBySym.set(sym, lev);
  }

  // Chronological order (oldest -> newest) for average-cost position matching
  const seen = new Set();
  const sortedFills = [...(Array.isArray(fills) ? fills : [])]
    .reverse() // Delta returns newest first; preserve exchange order for timestamp ties.
    .filter(f => {
      if (!f?.id) return true;
      if (seen.has(f.id)) return false;
      seen.add(f.id);
      return true;
    })
    .map(f => ({ fill: f, ts: parseDeltaTimestamp(f?.created_at) }))
    .filter(f => f.ts > 0)
    .sort((a, b) => a.ts - b.ts || String(a.fill.created_at).localeCompare(String(b.fill.created_at)));

  const book = new Map(); // symbol -> active lot accumulator
  const settled = [];
  let seq = 1;
  let incomplete = false;

  const finalizeLot = (symbol, asset, lot, fill, orderMeta, ts, contractValue) => {
    const entryFeeUSD = lot.entryBrokerageSum;
    const exitFeeUSD = lot.exitBrokerageSum;
    const brokerageFeeUSD = entryFeeUSD + exitFeeUSD;
    const gstUSD = lot.entryGstSum + lot.exitGstSum;
    const totalFeesUSD = brokerageFeeUSD + gstUSD;
    const grossPnlUSD = lot.grossPnlSum;
    const pnlUSD = grossPnlUSD - totalFeesUSD;

    const lev = leverageBySym.get(symbol) || Math.max(1, Number(defaultLeverage) || 20);
    const notional = lot.avgEntry * lot.initialQty * contractValue;
    const marginUSD = notional > 0 ? +(notional / lev).toFixed(4) : 0;
    const rMultiple = marginUSD > 0 ? +(pnlUSD / marginUSD).toFixed(2) : 0;

    const { exitReason, forceResult } = classifyExitReason(fill, orderMeta);
    const result = forceResult || (pnlUSD > 0 ? 'WIN' : pnlUSD < 0 ? 'LOSS' : 'BREAKEVEN');

    settled.push({
      id: `DLT-${fill.id || seq++}`,
      entryFills: lot.entryFills,
      source: 'delta',
      market: 'Crypto',
      symbol,
      asset,
      direction: lot.direction,
      entry: Number(lot.avgEntry),
      exitPrice: Number(fill.price),
      positionSize: +(lot.initialQty * contractValue).toFixed(6),
      contracts: lot.initialQty,
      leverage: lev,
      marginUSD,
      notionalUSD: +notional.toFixed(2),
      orderType: lot.entryMaker ? 'LIMIT' : 'MARKET',
      entryFeeUSD,
      exitFeeUSD,
      brokerageFeeUSD,
      gstUSD,
      totalFeesUSD,
      totalChargesUSD: totalFeesUSD,
      grossPnlUSD,
      pnlUSD,
      rMultiple,
      status: 'CLOSED',
      result,
      exitReason,
      closeReason: exitReason,
      openedAt: lot.openedAt || ts,
      closedAt: ts
    });
  };

  for (const { fill, ts } of sortedFills) {
    if (!fill) continue;
    const side = String(fill.side || '').toLowerCase();
    if (side !== 'buy' && side !== 'sell') continue;

    const prod = prodById.get(String(fill.product_id || '')) ||
                 prodBySym.get(String(fill.product_symbol || fill.product?.symbol || '').toUpperCase()) ||
                 fill.product || {};
    const symbol = String(fill.product_symbol || prod.symbol || fill.product?.symbol || '').toUpperCase();
    if (!symbol) continue;

    const asset = symbol.endsWith('USDT') ? symbol.slice(0, -4) : (symbol.endsWith('USD') ? symbol.slice(0, -3) : symbol);
    const contractValue = Number(fill.product?.contract_value || prod.contract_value ||
      Number(fill.notional) / (Number(fill.size) * Number(fill.price)));
    if (!(Number.isFinite(contractValue) && contractValue > 0)) {
      incomplete = true;
      book.delete(symbol);
      continue;
    }
    const price = Number(fill.price || 0);
    const qty = Math.abs(Number(fill.size || 0));
    if (!(price > 0 && qty > 0)) continue;

    const signedQty = side === 'buy' ? qty : -qty;
    const { brokerage, gst, isMaker } = splitDeltaFillFee(fill);
    const orderMeta = ordersById.get(String(fill.order_id || '')) || null;

    let pos = book.get(symbol);
    if (!pos || pos.netQty === 0) {
      // A history window can start mid-position. Resume once the exchange
      // reports a flat boundary or the fill opens the entire new position.
      const after = fill.meta_data?.new_position?.size;
      if ((after != null && Number(after) !== signedQty) || orderMeta?.reduce_only) {
        incomplete = true;
        continue;
      }

      book.set(symbol, {
        direction: signedQty > 0 ? 'LONG' : 'SHORT',
        netQty: signedQty,
        entryFills: [{ price, qty, ts }],
        avgEntry: price,
        openedAt: ts,
        entryMaker: isMaker,
        entryBrokerage: brokerage,
        entryGst: gst,
      });
      continue;
    }

    const sameDir = (pos.netQty > 0 && signedQty > 0) || (pos.netQty < 0 && signedQty < 0);
    if (sameDir) {
      const prevAbs = Math.abs(pos.netQty);
      const nextAbs = prevAbs + qty;
      pos.entryFills.push({ price, qty, ts });
      pos.avgEntry = (prevAbs * pos.avgEntry + qty * price) / nextAbs;
      pos.netQty += signedQty;
      pos.entryBrokerage += brokerage;
      pos.entryGst += gst;
      continue;
    }

    // Reducing or flipping position
    const prevAbs = Math.abs(pos.netQty);
    const closedQty = Math.min(prevAbs, qty);
    const fillCloseFrac = closedQty / qty;
    const lotShare = closedQty / prevAbs;

    const entryBrkSlice = pos.entryBrokerage * lotShare;
    const entryGstSlice = pos.entryGst * lotShare;
    pos.entryBrokerage -= entryBrkSlice;
    pos.entryGst -= entryGstSlice;

    const closeBrkSlice = brokerage * fillCloseFrac;
    const closeGstSlice = gst * fillCloseFrac;

    const isLong = pos.direction === 'LONG';
    const rawFillPnl = fill.realized_pnl != null && Number.isFinite(Number(fill.realized_pnl))
      ? Number(fill.realized_pnl)
      : (isLong ? (price - pos.avgEntry) : (pos.avgEntry - price)) * closedQty * contractValue;

    // Each closing execution has its own time, price and realized settlement.
    finalizeLot(symbol, asset, {
      ...pos, initialQty: closedQty,
      entryFills: pos.entryFills.map(f => ({ ...f, qty: f.qty * lotShare })),
      entryBrokerageSum: entryBrkSlice, entryGstSum: entryGstSlice,
      exitBrokerageSum: closeBrkSlice, exitGstSum: closeGstSlice,
      grossPnlSum: rawFillPnl
    }, fill, orderMeta, ts, contractValue);
    const remOld = prevAbs - closedQty;
    if (remOld <= 1e-9) {
      const excessQty = qty - closedQty;
      if (excessQty > 1e-9) {
        const flipFrac = excessQty / qty;
        book.set(symbol, {
          direction: signedQty > 0 ? 'LONG' : 'SHORT',
          netQty: signedQty > 0 ? excessQty : -excessQty,
          entryFills: [{ price, qty: excessQty, ts }],
          avgEntry: price,
          openedAt: ts,
          entryMaker: isMaker,
          entryBrokerage: brokerage * flipFrac,
          entryGst: gst * flipFrac,
        });
      } else {
        book.delete(symbol);
      }
    } else {
      for (const leg of pos.entryFills) leg.qty *= 1 - lotShare;
      pos.netQty = isLong ? remOld : -remOld;
    }
  }

  // The current wallet includes funding and transfers as well as fills.
  settled.sort((a, b) => (b.closedAt - a.closedAt));

  const usdWallet = (Array.isArray(balances) ? balances : []).find(
    b => b?.asset_symbol === 'USD' || b?.asset_symbol === 'USDT'
  );
  const walletBalance = usdWallet && Number.isFinite(Number(usdWallet.balance))
    ? Number(usdWallet.balance)
    : null;

  return {
    trades: settled,
    incomplete,
    walletBalance
  };
}
