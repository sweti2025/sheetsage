// SheetSage tools: deterministic data analysis. No dependencies, no network.
// Every number the agent reports comes out of one of these functions.

const NUM_RE = /^-?\d+(\.\d+)?$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}([T ].*)?$/;

export function toNumber(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (v == null) return null;
  const s = String(v).replace(/[,\s₹$%]/g, '');
  if (s === '' || !NUM_RE.test(s)) return null;
  const n = parseFloat(s);
  return Number.isFinite(n) ? n : null;
}

function splitLine(line, sep = ',') {
  const out = [];
  let cur = '';
  let q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) {
      if (c === '"' && line[i + 1] === '"') { cur += '"'; i++; }
      else if (c === '"') q = false;
      else cur += c;
    } else if (c === '"') q = true;
    else if (c === sep) { out.push(cur); cur = ''; }
    else cur += c;
  }
  out.push(cur);
  return out.map((s) => s.trim());
}

function detectSeparator(headerLine) {
  const candidates = [',', ';', '\t', '|'];
  let best = ',';
  let bestCount = -1;
  for (const sep of candidates) {
    const count = splitLine(headerLine, sep).length;
    if (count > bestCount) { best = sep; bestCount = count; }
  }
  return bestCount > 1 ? best : ',';
}

export function parseCSV(text) {
  const clean = String(text || '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim();
  if (!clean) throw new Error('The file is empty.');
  const lines = clean.split('\n').filter((l) => l.trim() !== '');
  if (lines.length < 2) throw new Error('Need a header row and at least one data row.');
  const sep = detectSeparator(lines[0]);
  const header = splitLine(lines[0], sep).map((h, i) => h || `column_${i + 1}`);
  const rows = lines.slice(1).map((l) => splitLine(l, sep));
  const width = header.length;
  const clean_rows = rows.filter((r) => r.length >= 2).map((r) => {
    const row = r.slice(0, width);
    while (row.length < width) row.push('');
    return row;
  });
  if (!clean_rows.length) throw new Error('No usable data rows found.');
  const columns = header.map((name, i) => {
    const raw = clean_rows.map((r) => r[i]).filter((v) => v !== '');
    const numeric = raw.length > 0 && raw.every((v) => toNumber(v) !== null);
    const dates = !numeric && raw.length > 0 && raw.every((v) => DATE_RE.test(v));
    const uniq = new Set(raw);
    return {
      index: i,
      name,
      type: numeric ? 'number' : dates ? 'date' : 'text',
      missing: clean_rows.length - raw.length,
      unique: uniq.size,
      sample: raw.slice(0, 3),
    };
  });
  return { columns, rows: clean_rows, rowCount: clean_rows.length };
}

export function columnIndex(dataset, name) {
  const c = dataset.columns.find((x) => x.name === name);
  return c ? c.index : -1;
}

function fmt(n, d = 0) {
  if (n == null || !Number.isFinite(n)) return '-';
  return n.toLocaleString('en-IN', { maximumFractionDigits: d, minimumFractionDigits: 0 });
}

export function profile(dataset) {
  const cols = dataset.columns.map((c) => {
    const vals = dataset.rows.map((r) => r[c.index]).filter((v) => v !== '');
    if (c.type === 'number') {
      const nums = vals.map(toNumber).filter((v) => v !== null);
      const sum = nums.reduce((a, b) => a + b, 0);
      return {
        name: c.name, type: 'number', missing: c.missing, unique: c.unique,
        min: Math.min(...nums), max: Math.max(...nums),
        mean: sum / (nums.length || 1), sum,
      };
    }
    if (c.type === 'date') {
      const sorted = [...vals].sort();
      return { name: c.name, type: 'date', missing: c.missing, unique: c.unique, min: sorted[0], max: sorted[sorted.length - 1] };
    }
    const counts = new Map();
    vals.forEach((v) => counts.set(v, (counts.get(v) || 0) + 1));
    const top = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5)
      .map(([value, count]) => ({ value, count }));
    return { name: c.name, type: 'text', missing: c.missing, unique: c.unique, top };
  });
  return {
    rowCount: dataset.rowCount,
    columnCount: dataset.columns.length,
    columns: cols,
    summary: `${dataset.rowCount} rows, ${dataset.columns.length} columns: ` +
      cols.map((c) => `${c.name} (${c.type}${c.missing ? `, ${c.missing} blank` : ''})`).join(', '),
  };
}

function periodKey(dateStr, grain) {
  const d = String(dateStr).slice(0, 10);
  if (grain === 'day') return d;
  if (grain === 'week') {
    const dt = new Date(d + 'T00:00:00Z');
    const day = (dt.getUTCDay() + 6) % 7;
    dt.setUTCDate(dt.getUTCDate() - day);
    return dt.toISOString().slice(0, 10);
  }
  return d.slice(0, 7);
}

export function trend(dataset, args = {}) {
  const dateCol = args.date_column;
  const valueCol = args.value_column;
  const grain = args.grain === 'week' || args.grain === 'day' ? args.grain : 'month';
  const di = columnIndex(dataset, dateCol);
  const vi = columnIndex(dataset, valueCol);
  if (di < 0 || vi < 0) throw new Error(`trend needs existing columns; got ${dateCol}, ${valueCol}`);
  const buckets = new Map();
  for (const row of dataset.rows) {
    const k = periodKey(row[di], grain);
    const v = toNumber(row[vi]);
    if (v === null) continue;
    const b = buckets.get(k) || { period: k, sum: 0, n: 0 };
    b.sum += v; b.n += 1;
    buckets.set(k, b);
  }
  const series = [...buckets.values()].sort((a, b) => (a.period < b.period ? -1 : 1))
    .map((b) => ({ period: b.period, value: Math.round(b.sum * 100) / 100, count: b.n }));
  if (series.length < 2) throw new Error('trend needs at least two periods of data');
  const first = series[0];
  const last = series[series.length - 1];
  const peak = series.reduce((a, b) => (b.value > a.value ? b : a));
  const trough = series.reduce((a, b) => (b.value < a.value ? b : a));
  const xs = series.map((_, i) => i);
  const ys = series.map((s) => s.value);
  const mx = xs.reduce((a, b) => a + b, 0) / xs.length;
  const my = ys.reduce((a, b) => a + b, 0) / ys.length;
  let num = 0, den = 0;
  xs.forEach((x, i) => { num += (x - mx) * (ys[i] - my); den += (x - mx) ** 2; });
  const slope = den === 0 ? 0 : num / den;
  const pct = first.value === 0 ? null : ((last.value - first.value) / Math.abs(first.value)) * 100;
  return {
    summary: `${valueCol} by ${grain} from ${first.period} to ${last.period}: ` +
      `${first.value} to ${last.value} (${pct == null ? 'n/a' : (pct >= 0 ? '+' : '') + pct.toFixed(1) + '%'}), ` +
      `peak ${peak.period} at ${fmt(peak.value)}, low ${trough.period} at ${fmt(trough.value)}, ` +
      `trend ${slope > 0 ? 'rising' : slope < 0 ? 'falling' : 'flat'} (${fmt(slope, 1)} per ${grain}).`,
    data: { series, slope, pctChange: pct, first, last, peak, trough, grain, dateColumn: dateCol, valueColumn: valueCol },
  };
}

export function groupCompare(dataset, args = {}) {
  const groupCol = args.group_column;
  const valueCol = args.value_column;
  const gi = columnIndex(dataset, groupCol);
  const vi = valueCol ? columnIndex(dataset, valueCol) : -1;
  if (gi < 0) throw new Error(`group_compare needs an existing group column; got ${groupCol}`);
  const groups = new Map();
  for (const row of dataset.rows) {
    const key = row[gi] === '' ? '(blank)' : row[gi];
    const g = groups.get(key) || { group: key, count: 0, sum: 0, values: [] };
    g.count += 1;
    if (vi >= 0) {
      const v = toNumber(row[vi]);
      if (v !== null) { g.sum += v; g.values.push(v); }
    }
    groups.set(key, g);
  }
  const list = [...groups.values()].map((g) => ({
    group: g.group,
    count: g.count,
    sum: Math.round(g.sum * 100) / 100,
    mean: g.values.length ? Math.round((g.sum / g.values.length) * 100) / 100 : null,
  }));
  const totalSum = list.reduce((a, b) => a + b.sum, 0);
  list.forEach((g) => { g.share = totalSum ? Math.round((g.sum / totalSum) * 1000) / 10 : null; });
  const sorted = [...list].sort((a, b) => (vi >= 0 ? b.sum - a.sum : b.count - a.count));
  const top = sorted[0];
  const bottom = sorted[sorted.length - 1];
  return {
    summary: vi >= 0
      ? `${groupCol} by ${valueCol}: ${sorted.length} groups, total ${fmt(totalSum)}. ` +
        `Top ${top.group} ${fmt(top.sum)} (${top.share}% of total, ${top.count} rows), ` +
        `lowest ${bottom.group} ${fmt(bottom.sum)} (${bottom.share}%).`
      : `${groupCol}: ${sorted.length} groups, largest ${top.group} with ${top.count} rows, smallest ${bottom.group} with ${bottom.count}.`,
    data: { groups: sorted, totalSum, groupColumn: groupCol, valueColumn: valueCol || null },
  };
}

export function correlation(dataset, args = {}) {
  const a = args.column_a;
  const b = args.column_b;
  const ai = columnIndex(dataset, a);
  const bi = columnIndex(dataset, b);
  if (ai < 0 || bi < 0) throw new Error(`correlation needs existing columns; got ${a}, ${b}`);
  const pairs = [];
  for (const row of dataset.rows) {
    const x = toNumber(row[ai]);
    const y = toNumber(row[bi]);
    if (x !== null && y !== null) pairs.push([x, y]);
  }
  if (pairs.length < 3) throw new Error('correlation needs at least 3 paired numeric rows');
  const n = pairs.length;
  const mx = pairs.reduce((s, p) => s + p[0], 0) / n;
  const my = pairs.reduce((s, p) => s + p[1], 0) / n;
  let num = 0, dx = 0, dy = 0;
  for (const [x, y] of pairs) { num += (x - mx) * (y - my); dx += (x - mx) ** 2; dy += (y - my) ** 2; }
  const r = dx === 0 || dy === 0 ? 0 : num / Math.sqrt(dx * dy);
  const strength = Math.abs(r) > 0.7 ? 'strong' : Math.abs(r) > 0.4 ? 'moderate' : Math.abs(r) > 0.2 ? 'weak' : 'very weak';
  return {
    summary: `${a} vs ${b}: r = ${r.toFixed(3)} over ${n} rows (${strength} ${r >= 0 ? 'positive' : 'negative'} relationship).`,
    data: { r: Math.round(r * 1000) / 1000, n, columnA: a, columnB: b, strength },
  };
}

export function outliers(dataset, args = {}) {
  const col = args.column;
  const ci = columnIndex(dataset, col);
  if (ci < 0) throw new Error(`outliers needs an existing column; got ${col}`);
  const vals = dataset.rows.map((r) => toNumber(r[ci])).filter((v) => v !== null).sort((a, b) => a - b);
  if (vals.length < 8) throw new Error('outliers needs at least 8 numeric values');
  const q = (p) => {
    const pos = (vals.length - 1) * p;
    const lo = Math.floor(pos), hi = Math.ceil(pos);
    return vals[lo] + (vals[hi] - vals[lo]) * (pos - lo);
  };
  const q1 = q(0.25), q3 = q(0.75), iqr = q3 - q1;
  const lowFence = q1 - 1.5 * iqr;
  const highFence = q3 + 1.5 * iqr;
  const flagged = vals.filter((v) => v < lowFence || v > highFence);
  return {
    summary: `${col}: median ${fmt(q(0.5), 1)}, IQR ${fmt(iqr, 1)}; ${flagged.length} of ${vals.length} values outside ` +
      `[${fmt(lowFence, 1)}, ${fmt(highFence, 1)}]` +
      (flagged.length ? `, extremes ${fmt(flagged[0], 1)} and ${fmt(flagged[flagged.length - 1], 1)}.` : '.'),
    data: { q1, q3, median: q(0.5), iqr, lowFence, highFence, flagged: flagged.slice(0, 5), flaggedCount: flagged.length, total: vals.length, column: col },
  };
}

export function topN(dataset, args = {}) {
  const groupCol = args.group_column;
  const valueCol = args.value_column || null;
  const n = Math.min(Math.max(parseInt(args.n || 5, 10), 1), 15);
  const gi = columnIndex(dataset, groupCol);
  if (gi < 0) throw new Error(`top_n needs an existing group column; got ${groupCol}`);
  const vi = valueCol ? columnIndex(dataset, valueCol) : -1;
  const map = new Map();
  for (const row of dataset.rows) {
    const key = row[gi] === '' ? '(blank)' : row[gi];
    const cur = map.get(key) || { value: key, count: 0, sum: 0 };
    cur.count += 1;
    if (vi >= 0) { const v = toNumber(row[vi]); if (v !== null) cur.sum += v; }
    map.set(key, cur);
  }
  const list = [...map.values()]
    .sort((a, b) => (vi >= 0 ? b.sum - a.sum : b.count - a.count))
    .slice(0, n)
    .map((x) => ({ ...x, sum: Math.round(x.sum * 100) / 100 }));
  return {
    summary: `Top ${list.length} of ${groupCol}${valueCol ? ` by ${valueCol}` : ' by row count'}: ` +
      list.map((x) => `${x.value} (${valueCol ? fmt(x.sum) : x.count})`).join(', ') + '.',
    data: { items: list, groupColumn: groupCol, valueColumn: valueCol },
  };
}

export const TOOL_CATALOGUE = [
  { name: 'trend', description: 'Change over time for one numeric column, bucketed by day, week or month.', args: { date_column: 'date column name', value_column: 'numeric column name', grain: 'month|week|day (optional, default month)' } },
  { name: 'group_compare', description: 'Compare one numeric column across the values of a text column (sum, mean, share).', args: { group_column: 'text column name', value_column: 'numeric column name (optional)' } },
  { name: 'correlation', description: 'Pearson correlation between two numeric columns.', args: { column_a: 'numeric column name', column_b: 'numeric column name' } },
  { name: 'outliers', description: 'IQR outlier scan on one numeric column.', args: { column: 'numeric column name' } },
  { name: 'top_n', description: 'The biggest values of a text column, by row count or by the sum of a numeric column.', args: { group_column: 'text column name', value_column: 'numeric column name (optional)', n: '1-15 (optional)' } },
];

const IMPL = { trend, group_compare: groupCompare, correlation, outliers, top_n: topN };

export function runTool(name, dataset, args) {
  const fn = IMPL[name];
  if (!fn) throw new Error(`Unknown tool: ${name}`);
  const started = Date.now();
  const out = fn(dataset, args || {});
  return {
    tool: name,
    args: args || {},
    summary: out.summary,
    data: out.data,
    ms: Date.now() - started,
  };
}
