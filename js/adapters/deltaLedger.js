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
  return Number.isFinite(ms) && ms > 0 ? Math.round(ms) : 0;
}

export function splitDeltaFillFee(fill, notional = 0) {
  const rawComm = Math.abs(Number(fill?.commission ?? fill?.fee ?? 0)) || 0;
  const role = String(fill?.role || fill?.meta_data?.role || 'taker').toLowerCase();
  const isMaker = role === 'maker' || fill?.order_type === 'limit_order';

  if (fill?.meta_data?.gst !== undefined && Number.isFinite(Number(fill.meta_data.gst))) {
    const gst = Math.abs(Number(fill.meta_data.gst));
    return { brokerage: rawComm, gst, totalFee: +(rawComm + gst).toFixed(6), isMaker };
  }

  const effRate = Math.abs(Number(fill?.meta_data?.effective_commission_rate || 0));
  const rateFromNotional = notional > 0 && rawComm > 0 ? (rawComm / notional) : 0;
  const checkRate = effRate || rateFromNotional;

  // Delta India embeds 18% GST into effective commission rate (0.059% taker / 0.0236% maker vs base 0.05% / 0.02%)
  const includesGst = checkRate > 0 && (
    checkRate >= 0.000545 ||
    (checkRate >= 0.00022 && checkRate <= 0.00026)
  );

  if (includesGst) {
    const brokerage = rawComm / 1.18;
    const gst = rawComm - brokerage;
    return { brokerage, gst, totalFee: rawComm, isMaker };
  }

  const gst = rawComm * 0.18;
  return { brokerage: rawComm, gst, totalFee: rawComm + gst, isMaker };
}

function classifyExitReason(fill, orderMeta, grossPnl, totalCharges) {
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
  const net = grossPnl - totalCharges;
  return { exitReason: net >= 0 ? 'TAKE_PROFIT' : 'STOP_LOSS' };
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

  // Chronological order (oldest -> newest) for deterministic FIFO lot matching
  const sortedFills = [...(Array.isArray(fills) ? fills : [])]
    .map(f => ({ fill: f, ts: parseDeltaTimestamp(f?.created_at) }))
    .sort((a, b) => (a.ts - b.ts) || String(a.fill?.id || '').localeCompare(String(b.fill?.id || '')));

  const book = new Map(); // symbol -> active lot accumulator
  const settled = [];
  let seq = 1;

  const finalizeLot = (symbol, asset, lot, fill, orderMeta, ts, contractValue) => {
    const totalClosedQty = Math.max(lot.totalQtyClosed, 0);
    const avgExit = lot.exitWeightedPriceSum > 0 && totalClosedQty > 0
      ? lot.exitWeightedPriceSum / totalClosedQty
      : Number(fill?.price || lot.avgEntry);

    const entryFeeUSD = +lot.entryBrokerageSum.toFixed(4);
    const exitFeeUSD = +lot.exitBrokerageSum.toFixed(4);
    const brokerageFeeUSD = +(entryFeeUSD + exitFeeUSD).toFixed(4);
    const gstUSD = +(lot.entryGstSum + lot.exitGstSum).toFixed(4);
    const totalFeesUSD = +(brokerageFeeUSD + gstUSD).toFixed(4);
    const grossPnlUSD = +lot.grossPnlSum.toFixed(4);
    const pnlUSD = +(grossPnlUSD - totalFeesUSD).toFixed(4);

    const lev = leverageBySym.get(symbol) || Math.max(1, Number(defaultLeverage) || 20);
    const notional = lot.avgEntry * (lot.initialQty || totalClosedQty) * contractValue;
    const marginUSD = notional > 0 ? +(notional / lev).toFixed(4) : 0;
    const rMultiple = marginUSD > 0 ? +(pnlUSD / marginUSD).toFixed(2) : 0;

    const { exitReason, forceResult } = classifyExitReason(fill, orderMeta, grossPnlUSD, totalFeesUSD);
    const result = forceResult || (pnlUSD > 0 ? 'WIN' : pnlUSD < 0 ? 'LOSS' : 'BREAKEVEN');

    settled.push({
      id: `DLT-${String(fill?.id || fill?.order_id || seq++).slice(0, 12)}-${seq}`,
      source: 'delta',
      market: 'Crypto',
      symbol,
      asset,
      direction: lot.direction,
      entry: Number(lot.avgEntry),
      exitPrice: Number(avgExit),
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
    const contractValue = Number(fill.product?.contract_value || prod.contract_value || 1) || 1;
    const price = Number(fill.price || 0);
    const qty = Math.abs(Number(fill.size || 0));
    if (!(price > 0 && qty > 0)) continue;

    const signedQty = side === 'buy' ? qty : -qty;
    const notional = qty * price * contractValue;
    const { brokerage, gst, isMaker } = splitDeltaFillFee(fill, notional);
    const orderMeta = ordersById.get(String(fill.order_id || '')) || null;

    let pos = book.get(symbol);
    if (!pos || pos.netQty === 0) {
      // Check if an orphan close happened beyond lookback window with explicit realized_pnl
      const explicitRealized = fill.realized_pnl != null && Number.isFinite(Number(fill.realized_pnl))
        ? Number(fill.realized_pnl) : null;
      if (orderMeta?.reduce_only && explicitRealized !== null) {
        const impliedDir = side === 'sell' ? 'LONG' : 'SHORT';
        const impliedEntry = impliedDir === 'LONG'
          ? Math.max(1e-8, price - explicitRealized / (qty * contractValue))
          : Math.max(1e-8, price + explicitRealized / (qty * contractValue));
        const orphanLot = {
          direction: impliedDir,
          netQty: 0,
          avgEntry: impliedEntry,
          initialQty: qty,
          openedAt: ts,
          entryMaker: false,
          entryBrokerageSum: 0,
          entryGstSum: 0,
          exitBrokerageSum: brokerage,
          exitGstSum: gst,
          exitWeightedPriceSum: price * qty,
          totalQtyClosed: qty,
          grossPnlSum: explicitRealized
        };
        finalizeLot(symbol, asset, orphanLot, fill, orderMeta, ts, contractValue);
        continue;
      }

      book.set(symbol, {
        direction: signedQty > 0 ? 'LONG' : 'SHORT',
        netQty: signedQty,
        avgEntry: price,
        initialQty: qty,
        openedAt: ts,
        entryMaker: isMaker,
        entryBrokerage: brokerage,
        entryGst: gst,
        entryBrokerageSum: 0,
        entryGstSum: 0,
        exitBrokerageSum: 0,
        exitGstSum: 0,
        exitWeightedPriceSum: 0,
        totalQtyClosed: 0,
        grossPnlSum: 0
      });
      continue;
    }

    const sameDir = (pos.netQty > 0 && signedQty > 0) || (pos.netQty < 0 && signedQty < 0);
    if (sameDir) {
      const prevAbs = Math.abs(pos.netQty);
      const nextAbs = prevAbs + qty;
      pos.avgEntry = (prevAbs * pos.avgEntry + qty * price) / nextAbs;
      pos.netQty += signedQty;
      pos.initialQty += qty;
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
    const rawFillPnl = fill.realized_pnl != null && Number.isFinite(Number(fill.realized_pnl)) && Number(fill.realized_pnl) !== 0
      ? Number(fill.realized_pnl) * fillCloseFrac
      : (isLong ? (price - pos.avgEntry) : (pos.avgEntry - price)) * closedQty * contractValue;

    pos.entryBrokerageSum += entryBrkSlice;
    pos.entryGstSum += entryGstSlice;
    pos.exitBrokerageSum += closeBrkSlice;
    pos.exitGstSum += closeGstSlice;
    pos.exitWeightedPriceSum += price * closedQty;
    pos.totalQtyClosed += closedQty;
    pos.grossPnlSum += rawFillPnl;

    const remOld = prevAbs - closedQty;
    if (remOld <= 1e-9) {
      finalizeLot(symbol, asset, pos, fill, orderMeta, ts, contractValue);
      const excessQty = qty - closedQty;
      if (excessQty > 1e-9) {
        const flipFrac = excessQty / qty;
        book.set(symbol, {
          direction: signedQty > 0 ? 'LONG' : 'SHORT',
          netQty: signedQty > 0 ? excessQty : -excessQty,
          avgEntry: price,
          initialQty: excessQty,
          openedAt: ts,
          entryMaker: isMaker,
          entryBrokerage: brokerage * flipFrac,
          entryGst: gst * flipFrac,
          entryBrokerageSum: 0,
          entryGstSum: 0,
          exitBrokerageSum: 0,
          exitGstSum: 0,
          exitWeightedPriceSum: 0,
          totalQtyClosed: 0,
          grossPnlSum: 0
        });
      } else {
        book.delete(symbol);
      }
    } else {
      pos.netQty = isLong ? remOld : -remOld;
    }
  }

  // Reverse chronologically (newest first) & attach real Delta running balance
  settled.sort((a, b) => (b.closedAt - a.closedAt));

  const usdWallet = (Array.isArray(balances) ? balances : []).find(
    b => b?.asset_symbol === 'USD' || b?.asset_symbol === 'USDT'
  );
  const walletBalance = usdWallet && Number.isFinite(Number(usdWallet.balance))
    ? Number(usdWallet.balance)
    : null;

  if (walletBalance !== null) {
    let running = walletBalance;
    for (const trade of settled) {
      trade.postTradeBalance = +running.toFixed(2);
      running = +(running - Number(trade.pnlUSD || 0)).toFixed(2);
    }
  }

  return {
    trades: settled,
    walletBalance
  };
}
