'use strict';
const { performance } = require('node:perf_hooks');
const assert = require('node:assert/strict');
const qq = require('../package.json').name === 'wusing-qqmusic';
const base = process.env.ADAPTER_BASE_URL || `http://127.0.0.1:${qq ? 8781 : 8782}`;
let handle;
async function call(method, input) {
  const started = performance.now();
  const response = await fetch(base + '/v1/call', { method: 'POST', headers: { 'Content-Type': 'application/json',
    ...(handle ? { Authorization: `Bearer ${handle}` } : {}) }, body: JSON.stringify({ method, input }), signal: AbortSignal.timeout(6000) });
  const bytes = Buffer.from(await response.arrayBuffer());
  const data = JSON.parse(bytes);
  assert.equal(response.status, 200, JSON.stringify(data));
  if (method === 'singers') console.log(JSON.stringify({ input, rows: data.singers?.length, distinct: new Set(data.singers?.map(row => row.singerId)).size,
    total: data.total, bytes: bytes.length, ms: Math.round(performance.now() - started) }));
  return data;
}
async function main() {
  handle = (await call('session', { deviceId: 'qa-singer', accessPath: 'qa-offset' })).handle;
  const wall = { limit: 128, query: null };
  const first = await call('singers', { ...wall, offset: 0 });
  const second = await call('singers', { ...wall, offset: 128 });
  assert.equal(first.singers.length, 128);
  assert.equal(second.singers.length, 128);
  assert.equal(second.total, first.total);
  assert.equal(new Set([...first.singers, ...second.singers].map(row => row.singerId)).size, 256);
  const cards = { query: '周杰伦', purpose: 'searchCards', limit: 3 };
  const page = await call('singers', { ...cards, offset: 0 });
  const continued = await call('singers', { ...cards, offset: 23 });
  assert.equal(continued.singers.length, 3);
  assert.equal(continued.total, page.total);
  const beyond = await call('singers', { ...cards, offset: page.total + 4 });
  assert.deepEqual(beyond, { singers: [], total: page.total });
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
