'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startUpstream } = require('../server/upstream.cjs');

const base = process.env.WUSING_KUGOU_URL || 'http://192.168.1.154:18782';
const aggregate = process.argv[2] || 'http://127.0.0.1:8790';
const chartId = '49223';
const ids = tracks => tracks.map(row => row.id);

async function client(origin, aggregated) {
  const directory = origin + (aggregated ? '/v2' : '/v1');
  let handle;
  async function post(suffix, body) {
    const r = await fetch(directory + suffix, { method: 'POST', headers: { 'Content-Type': 'application/json',
      ...(handle ? { Authorization: 'Bearer ' + handle } : {}) }, body: JSON.stringify(body), signal: AbortSignal.timeout(16000) });
    assert.equal(r.status, 200, directory + suffix);
    return r.json();
  }
  handle = (await (aggregated ? post('/session', {}) : post('/call', { method: 'session', input: { deviceId: 'chart-relationships', accessPath: 'direct' } }))).handle;
  return (method, input) => post('/call', { method, input });
}

async function collect(call, method, input, field) {
  const rows = [], pages = [];
  let cursor = null;
  do {
    const page = await call(method, { ...input, cursor });
    rows.push(...page[field]);
    pages.push(page[field].length);
    assert.equal(page.hasMore, Boolean(page.nextCursor));
    cursor = page.nextCursor;
  } while (cursor);
  return { rows, pages };
}

async function upstreamRanks() {
  const api = await startUpstream();
  const guest = { guest: api.createGuest() };
  const call = (method, input) => api.call(method, input, guest);
  const { data } = await call('rank_vol', { rankid: chartId });
  const period = data.rank_cid || data.info[0].vols[0].volid;
  const rows = [];
  for (let p = 1; ; p++) {
    const page = (await call('rank_audio', { rankid: chartId, rank_cid: period, page: p, pagesize: 20 })).data;
    const entries = page.songlist;
    const relationships = (await call('kmr_audio_mv', { album_audio_id: entries.map(row => row.album_audio_id).join(','), fields: 'h264,h265,authors' })).data;
    assert.equal(relationships.length, entries.length);
    for (const [index, row] of entries.entries()) {
      const group = Array.isArray(relationships[index]) ? relationships[index] : [];
      const distinct = new Set();
      for (const ref of [...(row.mvdata || []), row.video_info || {}]) {
        let id = Number(ref.id || ref.video_id);
        const hash = String(ref.hash || ref.video_hash || '').toUpperCase();
        if (!id && hash) id = group.find(video => [video.video_hash, ...Object.values(video.h264 || {}), ...Object.values(video.h265 || {})]
          .some(value => typeof value === 'string' && value.toUpperCase() === hash))?.video_id;
        if (id) distinct.add(Number(id));
      }
      const artistIds = authors => (authors || []).map(person => String((person.base || person).author_id)).sort().join(',');
      for (const video of group) if (Number(video.album_audio_id) === Number(row.album_audio_id) && video.is_ugc === 0 && !video.is_short &&
        artistIds(row.authors) && artistIds(row.authors) === artistIds(video.authors)) distinct.add(Number(video.video_id));
      rows.push({ rank: row.business.sort, id: 'kugou:audio:' + row.album_audio_id, title: row.audio_name || row.songname,
        relatedMvs: [...distinct].map(id => 'kugou:mv:' + id) });
    }
    if (rows.length >= page.total) break;
    assert.ok(entries.length);
  }
  return { period, rows };
}

async function main() {
  const [direct, library] = await Promise.all([client(base, false), client(aggregate, true)]);
  const directory = await collect(library, 'charts', { limit: 64 }, 'charts');
  const key = directory.rows.find(row => row.id === 'kugou:chart:' + chartId).chartId;
  const [native, a, b] = await Promise.all([upstreamRanks(), collect(direct, 'chartSongs', { chartId, limit: 17 }, 'songs'),
    collect(library, 'chartSongs', { chartId: key, limit: 20 }, 'songs')]);
  const brief = rows => rows.map(({ rank, id, title, relatedMvs }) => ({ rank, id, title, relatedMvs: ids(relatedMvs) }));
  const plain = brief(a.rows), grouped = brief(b.rows);
  const differences = native.rows.flatMap((row, index) => JSON.stringify(row) === JSON.stringify(plain[index]) &&
    JSON.stringify(row) === JSON.stringify(grouped[index]) ? [] : [{ native: row, direct: plain[index], aggregate: grouped[index] }]);
  const count = rows => rows.reduce((sum, row) => sum + row.relatedMvs.length, 0);
  const report = { observedAt: new Date().toISOString(), chartId, period: String(native.period), direct: base, aggregate,
    directPages: a.pages, aggregatePages: b.pages, rawRows: native.rows.length, directRows: plain.length, aggregateRows: grouped.length,
    nativeReferences: count(native.rows), directReferences: count(plain), aggregateReferences: count(grouped), differences,
    checkedRows: native.rows.filter(row => ['kugou:audio:32238249', 'kugou:audio:855779725'].includes(row.id)), rows: native.rows };
  fs.writeFileSync(path.join(__dirname, '../dist/chart-media-qa/49223-related.json'), JSON.stringify(report, null, 2) + '\n');
  console.log(report.nativeReferences, report.directReferences, report.aggregateReferences, JSON.stringify(differences.slice(0, 2)));
  assert.equal(native.rows.length, plain.length);
  assert.equal(native.rows.length, grouped.length);
  assert.deepEqual(differences, []);
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
