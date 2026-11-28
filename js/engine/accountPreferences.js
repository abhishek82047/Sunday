const names = ['enabled', 'risk', 'manual'];
export function preferenceId(user, name) { return 'AP_PREF_' + name + '_' + user; }

export async function syncPreferences(url, headers, user, defaults, changes = {}) {
  const base = url + '/rest/v1/paper_trades';
  const legacy = user === 'guest_autopilot' ? 'CONFIG_AUTOPILOT_GUEST' : 'CONFIG_AUTOPILOT_' + user;
  const ids = names.map(key => preferenceId(user, key));
  const query = '?user_id=eq.' + encodeURIComponent(user) + '&id=in.(' +
    [...ids, legacy].map(encodeURIComponent).join(',') + ')&select=id,strategy';
  async function read() {
    const res = await fetch(base + query, { headers, cache: 'no-store' });
    if (!res.ok) throw new Error('Account settings could not be loaded');
    return new Map((await res.json()).map(row => [row.id, JSON.parse(row.strategy)]));
  }
  async function save(keys, values, resolution) {
    if (!keys.length) return;
    const rows = keys.map(key => ({ id: preferenceId(user, key), user_id: user,
      asset: 'SETTINGS', direction: 'CONFIG', status: 'CONFIG', entry_price: 0, stop_loss: 0,
      target_price: 0, strategy: JSON.stringify(values[key]) }));
    const res = await fetch(base, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json',
      Prefer: 'resolution=' + resolution + '-duplicates' }, body: JSON.stringify(rows) });
    if (!res.ok) throw new Error('Account settings could not be saved');
  }
  let rows = await read();
  const old = rows.get(legacy) || {};
  const initial = { enabled: old.autoPilotEnabled ?? defaults.enabled,
    risk: old.autopilotSettings ?? defaults.risk, manual: defaults.manual };
  const missing = names.filter(key => !rows.has(preferenceId(user, key)) && !(key in changes));
  await save(missing, initial, 'ignore');
  const edited = names.filter(key => key in changes);
  await save(edited, changes, 'merge');
  if (missing.length || edited.length) rows = await read();
  const result = Object.fromEntries(names.map(key => [key, rows.get(preferenceId(user, key))]));
  if (typeof result.enabled !== 'boolean' || !result.risk || !['website','delta','both'].includes(result.manual))
    throw new Error('Incomplete account settings');
  return result;
}
