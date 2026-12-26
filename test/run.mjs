// Local harness: exercises the real handler and tools with a stubbed model,
// so the agent loop and the fallback path can be tested without an API key.
import fs from 'node:fs';
import path from 'node:path';
import handler from '../api/agent.js';

const csv = fs.readFileSync(path.join(import.meta.dirname, '..', 'data', 'cafe_orders.csv'), 'utf8');

function fakeRes() {
  return {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; },
  };
}

const planReply = {
  reasoning: 'Check whether revenue is trending, which channel is weakest, and whether discounts are driving returns.',
  tool_calls: [
    { tool: 'trend', args: { date_column: 'order_date', value_column: 'revenue', grain: 'month' } },
    { tool: 'group_compare', args: { group_column: 'channel', value_column: 'returned' } },
    { tool: 'correlation', args: { column_a: 'discount_pct', column_b: 'returned' } },
    { tool: 'outliers', args: { column: 'units' } },
  ],
};

const briefReply = {
  headline: 'Instagram is where the returns are',
  findings: [
    { title: 'Returns concentrate on Instagram', detail: '27 of 53 returned orders came from Instagram, the highest of four channels.', evidence: ['r2'] },
    { title: 'Discounting looks tied to returns', detail: 'Discount percentage and returns move together weakly but positively (r = 0.167 over 481 rows).', evidence: ['r3'] },
    { title: 'One bulk order distorts the totals', detail: 'A single 60-unit order sits outside the normal range and inflates the city and product totals.', evidence: ['r4'] },
  ],
  caveats: ['Weak correlation is not proof that discounts cause returns.', 'November includes a festive spike, so month-over-month comparisons are uneven.'],
  next_questions: ['Do Instagram returns come from a specific product?', 'What is the margin after discounts on Instagram?'],
};

let calls = 0;
globalThis.fetch = async () => {
  calls += 1;
  const payload = calls === 1 ? planReply : briefReply;
  return {
    ok: true,
    status: 200,
    json: async () => ({ candidates: [{ content: { parts: [{ text: JSON.stringify(payload) }] } }] }),
    text: async () => '',
  };
};

process.env.GEMINI_API_KEY = 'test-key';

const res1 = fakeRes();
await handler({ method: 'POST', body: { csv } }, res1);
const out = res1.body;
console.log('mode:', out.mode, '| trace steps:', out.trace.length, '| findings:', out.brief.findings.length, '| charts:', out.charts.length);
console.log('headline:', out.brief.headline);
out.trace.forEach((t) => console.log('  ', t.id, t.tool, '-', t.summary.slice(0, 110)));
out.brief.findings.forEach((f) => console.log('  *', f.title, '->', f.evidence.join(',')));

// fallback path: no key
delete process.env.GEMINI_API_KEY;
const mod = await import('../api/agent.js?fallback=1');
const res2 = fakeRes();
await mod.default({ method: 'POST', body: { csv } }, res2);
console.log('fallback mode:', res2.body.mode, '| trace:', res2.body.trace.length, '| findings:', res2.body.brief.findings.length, '| modelError:', res2.body.modelError);

// bad input
const res3 = fakeRes();
await mod.default({ method: 'POST', body: { csv: 'nope' } }, res3);
console.log('bad csv status:', res3.statusCode, '|', res3.body.error);
