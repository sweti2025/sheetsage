// SheetSage agent endpoint.
// One request in, one decision brief out: profile -> the model plans tool calls ->
// the tools compute every number -> the model writes the brief, citing tool results.

import { parseCSV, profile, runTool, TOOL_CATALOGUE } from '../lib/tools.js';

const MODEL = process.env.GEMINI_MODEL || 'gemini-flash-lite-latest';
// Free-tier models occasionally answer 503 (high demand). Try the next name before giving up.
const MODEL_CHAIN = [...new Set([MODEL, 'gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-3.5-flash'])];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const BASE = process.env.GEMINI_BASE_URL || 'https://generativelanguage.googleapis.com/v1beta';
const key = () => process.env.GEMINI_API_KEY || '';

export const config = { maxDuration: 60 };

async function callModelOnce(model, prompt, { temperature = 0.2, timeoutMs = 20000 } = {}) {
  if (!key()) throw new Error('no_api_key');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${BASE}/models/${model}:generateContent?key=${key()}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        generationConfig: { temperature, responseMimeType: 'application/json', maxOutputTokens: 1600 },
      }),
      signal: controller.signal,
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      throw new Error(`model_http_${res.status}: ${detail.slice(0, 200)}`);
    }
    const json = await res.json();
    const text = json?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('') || '';
    if (!text) throw new Error('empty_model_response');
    return text;
  } finally {
    clearTimeout(timer);
  }
}

function retryable(err) {
  const m = String(err && err.message);
  return /model_http_(429|500|502|503|504)/.test(m) || /abort|timeout|fetch failed|network/i.test(m);
}

async function callModel(prompt, opts = {}) {
  const deadline = opts.deadline || Date.now() + 50000;
  let lastErr = null;
  for (const model of MODEL_CHAIN) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const remaining = deadline - Date.now();
      if (remaining < 4000) throw lastErr || new Error('model_deadline_exceeded');
      try {
        const text = await callModelOnce(model, prompt, { ...opts, timeoutMs: Math.min(opts.timeoutMs || 20000, remaining) });
        return { text, model };
      } catch (err) {
        lastErr = err;
        if (!retryable(err)) break;
        await sleep(300 * (attempt + 1));
      }
    }
  }
  throw lastErr || new Error('model_unavailable');
}

function parseJSONLoose(text) {
  const cleaned = String(text).replace(/```json/gi, '').replace(/```/g, '').trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('no_json');
  return JSON.parse(cleaned.slice(start, end + 1));
}

function planPrompt(prof, question) {
  return [
    'You are SheetSage, a data analyst agent. You decide which analyses to run on a spreadsheet before writing anything.',
    `The user${question ? ` asked: "${question}"` : ' uploaded a spreadsheet and asked for a decision brief.'}`,
    '',
    'DATASET PROFILE (computed by code, trust it):',
    JSON.stringify(prof).slice(0, 3500),
    '',
    'TOOLS YOU CAN CALL:',
    JSON.stringify(TOOL_CATALOGUE, null, 1),
    '',
    'Choose at most 4 tool calls that would actually change what the user should do. Use exact column names from the profile.',
    'Do not invent columns. Prefer tools that answer the most decision-relevant question first.',
    'Reply with JSON only: {"reasoning": "one or two sentences on what you want to find out", "tool_calls": [{"tool": "trend", "args": {"date_column": "...", "value_column": "...", "grain": "month"}}]}',
  ].join('\n');
}

function briefPrompt(prof, results, question) {
  const compact = results.map((r, i) => ({
    id: `r${i + 1}`,
    tool: r.tool,
    args: r.args,
    result: r.summary,
    facts: r.data,
  }));
  return [
    'You are SheetSage, a data analyst agent writing a decision brief for a busy non-technical owner.',
    `The user${question ? ` asked: "${question}"` : ' asked for a decision brief.'}`,
    '',
    'DATASET PROFILE:',
    JSON.stringify(prof).slice(0, 2500),
    '',
    'RESULTS OF THE TOOLS YOU RAN (the only numbers you may use):',
    JSON.stringify(compact).slice(0, 6000),
    '',
    'Write the brief. Rules:',
    '- Every number you state must appear in the tool results. Never compute a new number yourself.',
    '- Each finding must cite the tool result ids that support it in "evidence".',
    '- 3 or 4 findings, most decision-relevant first. Plain language, no jargon, no hype.',
    '- caveats: what the data cannot tell you (missing values, small groups, correlation is not causation).',
    '- next_questions: 2 or 3 questions the owner should ask next.',
    'Reply with JSON only: {"headline": "...", "findings": [{"title": "...", "detail": "...", "evidence": ["r1"]}], "caveats": ["..."], "next_questions": ["..."]}',
  ].join('\n');
}

function chooseFallbackPlan(prof) {
  const nums = prof.columns.filter((c) => c.type === 'number' && c.name !== 'returned');
  const dates = prof.columns.filter((c) => c.type === 'date');
  const texts = prof.columns.filter((c) => c.type === 'text' && c.unique > 1 && c.unique <= 25)
    .sort((a, b) => a.unique - b.unique);
  const mainNum = nums.slice().sort((a, b) => (b.sum || 0) - (a.sum || 0))[0];
  const calls = [];
  if (dates.length && mainNum) calls.push({ tool: 'trend', args: { date_column: dates[0].name, value_column: mainNum.name, grain: 'month' } });
  if (texts.length && mainNum) calls.push({ tool: 'group_compare', args: { group_column: texts[0].name, value_column: mainNum.name } });
  if (texts.length > 1) calls.push({ tool: 'group_compare', args: { group_column: texts[1].name, value_column: mainNum.name } });
  if (mainNum) calls.push({ tool: 'outliers', args: { column: mainNum.name } });
  return calls.slice(0, 4);
}

function executePlan(dataset, calls, trace, warnings) {
  const results = [];
  for (const call of calls) {
    if (!call || typeof call.tool !== 'string') { warnings.push('Dropped a malformed tool call.'); continue; }
    try {
      const out = runTool(call.tool, dataset, call.args || {});
      results.push(out);
      trace.push({ id: `r${results.length}`, tool: out.tool, args: out.args, summary: out.summary, ms: out.ms });
    } catch (err) {
      warnings.push(`${call.tool}: ${err.message}`);
      trace.push({ id: null, tool: call.tool, args: call.args || {}, summary: `skipped - ${err.message}`, ms: 0, skipped: true });
    }
  }
  return results;
}

function chartsFrom(results) {
  const charts = [];
  for (const r of results) {
    if (r.tool === 'trend' && r.data.series?.length > 1) {
      charts.push({ type: 'line', title: `${r.data.valueColumn} by ${r.data.grain}`, points: r.data.series.map((p) => ({ label: p.period, value: p.value })), evidence: true });
    }
    if (r.tool === 'group_compare' && r.data.groups?.length) {
      const g = r.data.groups.slice(0, 6);
      charts.push({ type: 'bar', title: `${r.data.valueColumn || 'rows'} by ${r.data.groupColumn}`, points: g.map((x) => ({ label: x.group, value: r.data.valueColumn ? x.sum : x.count })) });
    }
  }
  return charts.slice(0, 3);
}

function fallbackBrief(prof, results) {
  const findings = results.slice(0, 4).map((r, i) => ({
    title: r.tool.replace('_', ' '),
    detail: r.summary,
    evidence: [`r${i + 1}`],
  }));
  return {
    headline: `Computed brief for ${prof.rowCount} rows across ${prof.columnCount} columns`,
    findings: findings.length ? findings : [{ title: 'Profile', detail: prof.summary, evidence: [] }],
    caveats: ['The language model was unavailable, so this brief states the computed results without interpretation.'],
    next_questions: ['Which of these results should drive the next decision?'],
  };
}

export default async function handler(req, res) {
  if (req.method === 'GET') {
    if (String(req.url || '').includes('models') && key()) {
      try {
        const r = await fetch(`${BASE}/models?key=${key()}&pageSize=50`);
        const j = await r.json();
        const names = (j.models || []).map((m) => (m.name || '').replace('models/', ''))
          .filter((n) => /flash|pro/.test(n));
        return res.status(200).json({ ok: r.ok, models: names });
      } catch (err) {
        return res.status(500).json({ ok: false, error: err.message });
      }
    }
    return res.status(200).json({ ok: true, service: 'sheetsage', model: MODEL, hasKey: Boolean(key()) });
  }
  if (req.method !== 'POST') return res.status(405).json({ error: 'Use POST.' });

  let dataset;
  let prof;
  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : req.body || {};
    const csv = body.csv || '';
    if (!csv || String(csv).length < 20) return res.status(400).json({ error: 'Send a CSV with a header row and some data.' });
    if (String(csv).length > 3_000_000) return res.status(413).json({ error: 'That file is too large for the demo (3 MB limit).' });
    dataset = parseCSV(csv);
    prof = profile(dataset);
    var question = typeof body.question === 'string' ? body.question.slice(0, 400) : '';
  } catch (err) {
    return res.status(400).json({ error: `Could not read that CSV: ${err.message}` });
  }

  const trace = [];
  const warnings = [];
  let mode = 'agent';
  let reasoning = '';
  let results = [];
  let brief = null;
  let modelError = null;
  let usedModel = null;
  const deadline = Date.now() + 50000;

  try {
    const planCall = await callModel(planPrompt(prof, question), { deadline });
    usedModel = planCall.model;
    const plan = parseJSONLoose(planCall.text);
    reasoning = typeof plan.reasoning === 'string' ? plan.reasoning.slice(0, 400) : '';
    const calls = Array.isArray(plan.tool_calls) ? plan.tool_calls.slice(0, 4) : [];
    if (!calls.length) throw new Error('model_chose_no_tools');
    results = executePlan(dataset, calls, trace, warnings);
    if (!results.length) throw new Error('no_tool_results');
    const briefCall = await callModel(briefPrompt(prof, results, question), { temperature: 0.3, deadline });
    usedModel = briefCall.model;
    const parsed = parseJSONLoose(briefCall.text);
    const ids = new Set(results.map((_, i) => `r${i + 1}`));
    const findings = (Array.isArray(parsed.findings) ? parsed.findings : [])
      .map((f) => ({
        title: String(f.title || '').slice(0, 120),
        detail: String(f.detail || '').slice(0, 600),
        evidence: (Array.isArray(f.evidence) ? f.evidence : []).filter((e) => ids.has(e)),
      }))
      .filter((f) => f.title && f.detail && f.evidence.length)
      .slice(0, 5);
    if (!findings.length) throw new Error('no_verifiable_findings');
    brief = {
      headline: String(parsed.headline || 'Decision brief').slice(0, 200),
      findings,
      caveats: (Array.isArray(parsed.caveats) ? parsed.caveats : []).map((c) => String(c).slice(0, 240)).slice(0, 4),
      next_questions: (Array.isArray(parsed.next_questions) ? parsed.next_questions : []).map((q) => String(q).slice(0, 200)).slice(0, 3),
    };
  } catch (err) {
    modelError = err.message;
    mode = 'fallback';
    trace.length = 0;
    warnings.length = 0;
    const calls = chooseFallbackPlan(prof);
    results = executePlan(dataset, calls, trace, warnings);
    brief = fallbackBrief(prof, results);
  }

  return res.status(200).json({
    mode,
    model: mode === 'agent' ? (usedModel || MODEL) : null,
    modelError,
    reasoning,
    profile: { rowCount: prof.rowCount, columnCount: prof.columnCount, columns: prof.columns },
    trace,
    brief,
    charts: chartsFrom(results),
    warnings,
    ranAt: new Date().toISOString(),
  });
}
