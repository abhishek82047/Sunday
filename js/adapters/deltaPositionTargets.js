// Read-only projection of working exit orders onto their open position.
export async function positionTargets(positions, readOrders) {
  if (!positions.some(p => Number(p.size))) return positions;
  const orders = [];
  const seen = new Set();
  let complete = false;
  try {
    let cursor = '';
    do {
      const path = '/v2/orders?states=open,pending&page_size=100' +
        (cursor ? '&after=' + encodeURIComponent(cursor) : '');
      const page = await readOrders(path);
      if (!Array.isArray(page.result)) break;
      orders.push(...page.result);
      cursor = page.meta?.after;
      if (!cursor) complete = true;
      if (seen.has(cursor)) break;
      seen.add(cursor);
    } while (cursor);
  } catch {
    // Keep the position and distinguish unavailable orders from a confirmed empty result.
  }
  const positive = value => Number.isFinite(Number(value)) && Number(value) > 0;
  return positions.map(p => {
    const sl = new Set(), tp = new Set();
    if (positive(p.stop_loss_price)) sl.add(Number(p.stop_loss_price));
    if (positive(p.take_profit_price)) tp.add(Number(p.take_profit_price));
    for (const o of orders) {
      const matches = p.product_id && o.product_id ? String(p.product_id) === String(o.product_id) :
        p.product_symbol && p.product_symbol === o.product_symbol;
      if (!matches || !['open', 'pending'].includes(o.state) ||
          o.side !== (Number(p.size) > 0 ? 'sell' : 'buy') ||
          !(o.reduce_only === true || o.bracket_order === true) || !positive(o.stop_price)) continue;
      if (o.stop_order_type === 'stop_loss_order') sl.add(Number(o.stop_price));
      if (o.stop_order_type === 'take_profit_order') tp.add(Number(o.stop_price));
    }
    return { ...p, sl_prices: [...sl].sort((a,b) => a-b), tp_prices: [...tp].sort((a,b) => a-b),
      target_lookup_complete: complete };
  });
}
