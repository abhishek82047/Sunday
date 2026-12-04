import test from 'node:test';
import assert from 'node:assert/strict';
import { reconstructDeltaTrades, parseDeltaTimestamp } from '../js/adapters/deltaLedger.js';

const start = Date.UTC(2026, 0, 1);
function fill(n, side, price, size, extra = {}) {
  return { id: String(n), side, price, size, created_at: start + n * 1000,
    product_symbol: 'BTCUSD', product: { contract_value: 0.1 }, ...extra };
}

test('partial exits keep their own fill time, price, PnL and allocated entry costs', () => {
  const buy = fill(1, 'buy', 90, 2, { commission: '0.2' });
  const add = fill(2, 'buy', 110, 2);
  const first = fill(3, 'sell', 120, 1, { commission: '0.01' });
  const last = fill(4, 'sell', 80, 3);
  const partial = reconstructDeltaTrades({ fills: [first, add, buy] }).trades[0];
  assert.equal(partial.exitPrice, 120);
  assert.equal(partial.closedAt, first.created_at);
  assert.equal(partial.entry, 100);
  assert.deepEqual(partial.entryFills.map(f => f.price), [90, 110]);
  assert.equal(partial.pnlUSD, 1.94);
  const all = reconstructDeltaTrades({ fills: [last, first, first, add, buy] }).trades;
  assert.equal(all.length, 2);
  assert.equal(all[0].exitPrice, 80);
  assert.equal(all[0].closedAt, last.created_at);
  assert.equal(all[0].pnlUSD, -6.15);
});

test('flip retains actual entry time and an explicit zero realized PnL', () => {
  const fills = [fill(1, 'buy', 100, 2), fill(2, 'sell', 104, 3, { realized_pnl: '0' }), fill(3, 'buy', 90, 1)];
  const [short, long] = reconstructDeltaTrades({ fills }).trades;
  assert.equal(long.grossPnlUSD, 0);
  assert.equal(short.openedAt, fills[1].created_at);
  assert.equal(short.entry, 104);
  assert.equal(short.contracts, 1);
});

test('incomplete history never invents an opening fill or shifts a fill to the next candle', () => {
  const orphan = fill(1, 'sell', 100, 1, { realized_pnl: 5, meta_data: { new_position: { size: 0 } } });
  const ledger = reconstructDeltaTrades({ fills: [orphan] });
  assert.equal(ledger.incomplete, true);
  assert.deepEqual(ledger.trades, []);
  assert.equal(parseDeltaTimestamp('1704067259999999'), 1704067259999);
});
