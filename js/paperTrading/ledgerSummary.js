/**
 * Shared Financial Ledger & Statement Period Aggregator
 * Used identically by both Website Paper Passbook and Delta Exchange India Passbook.
 */

export function buildFinancialLedger(closedTrades = [], filterMonth = 'ALL') {
  const closed = Array.isArray(closedTrades) ? closedTrades : [];
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const currentMonthKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;

  const filtered = closed.filter(t => {
    if (filterMonth === 'ALL') return true;
    const cTime = t.closedAt ? new Date(t.closedAt).getTime() : 0;
    if (filterMonth === 'TODAY') return cTime >= startOfToday;
    const d = new Date(t.closedAt || Date.now());
    const monthKey = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
    if (filterMonth === 'THIS_MONTH') return monthKey === currentMonthKey;
    if (typeof filterMonth === 'string' && filterMonth.startsWith('DATE:')) {
      const targetDate = filterMonth.replace('DATE:', '');
      const dateKey = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      return dateKey === targetDate;
    }
    return monthKey === filterMonth;
  }).sort((a, b) => (new Date(b.closedAt || b.openedAt || 0).getTime() || 0) - (new Date(a.closedAt || a.openedAt || 0).getTime() || 0));

  const totalTrades = filtered.length;
  const wins = filtered.filter(t => t.result === 'WIN' || (Number(t.pnlUSD || 0) > 0));
  const losses = filtered.filter(t => t.result === 'LOSS' || t.result === 'LIQUIDATED' || (Number(t.pnlUSD || 0) < 0));
  const breakevens = filtered.filter(t => t.result === 'BREAKEVEN' || (Number(t.pnlUSD || 0) === 0 && t.result !== 'LIQUIDATED'));

  const totalBrokerage = +filtered.reduce((acc, t) => {
    const raw = t.brokerageFeeUSD !== undefined
      ? Number(t.brokerageFeeUSD)
      : (t.totalFeesUSD ? Number(t.totalFeesUSD) / 1.18 : (t.feesUSD ? Number(t.feesUSD) / 1.18 : 0));
    return acc + (Number.isFinite(raw) ? raw : 0);
  }, 0).toFixed(2);

  const totalGST = +filtered.reduce((acc, t) => {
    const raw = t.gstUSD !== undefined
      ? Number(t.gstUSD)
      : (t.totalFeesUSD ? (Number(t.totalFeesUSD) - Number(t.totalFeesUSD) / 1.18) : (t.feesUSD ? (Number(t.feesUSD) - Number(t.feesUSD) / 1.18) : 0));
    return acc + (Number.isFinite(raw) ? raw : 0);
  }, 0).toFixed(2);

  const totalCharges = +(totalBrokerage + totalGST).toFixed(2);
  const netSettledPnl = +filtered.reduce((acc, t) => acc + (Number(t.pnlUSD) || 0), 0).toFixed(2);
  const totalGrossPnl = +(netSettledPnl + totalCharges).toFixed(2);
  const winRate = totalTrades > 0 ? +((wins.length / totalTrades) * 100).toFixed(1) : 0;

  const monthsSet = new Set();
  closed.forEach(t => {
    const d = new Date(t.closedAt || Date.now());
    const monthKey = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
    monthsSet.add(monthKey);
  });

  const availableMonths = Array.from(monthsSet).sort().reverse().map(key => {
    const [year, month] = key.split('-');
    const dateObj = new Date(Number(year), Number(month) - 1, 1);
    const label = dateObj.toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
    return { key, label, isCurrent: key === currentMonthKey };
  });

  return {
    filterMonth,
    availableMonths,
    totalTrades,
    winCount: wins.length,
    lossCount: losses.length,
    breakevenCount: breakevens.length,
    winRate,
    totalGrossPnl,
    totalBrokerage,
    totalGST,
    totalCharges,
    netSettledPnl,
    trades: filtered,
    allTrades: closed
  };
}
