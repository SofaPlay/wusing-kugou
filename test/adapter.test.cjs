'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { createAdapter } = require('../server/adapter.cjs');
const { createProvider } = require('../server/provider.cjs');
const { HttpError, MAX_BYTES, singerWindow } = require('../server/common.cjs');

async function fixture(t, provider) {
  const server = createAdapter(provider, { publicBaseUrl: 'https://adapter.test' });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  t.after(() => { server.closeAllConnections(); server.close(); });
  async function call(method, input = {}, bearer) {
    const response = await fetch(origin + '/v1/call', { method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}) },
      body: JSON.stringify({ method, input }) });
    const bytes = Buffer.from(await response.arrayBuffer());
    assert.ok(bytes.length <= MAX_BYTES);
    return { status: response.status, retryAfter: response.headers.get('retry-after'), body: JSON.parse(bytes) };
  }
  const session = async () => (await call('session', { deviceId: 'tv-1', accessPath: 'direct' })).body.handle;
  return { call, session, origin };
}

const audio = (id, trackId) => ({ id, trackId, title: trackId, mediaType: 'audio', playability: 'unknown', offline: false });

test('只有本地失效句柄的 401 带会话过期标记', async t => {
  const { call, session } = await fixture(t, { charts() { throw new HttpError(401, '上游访问受限', undefined, 401); } });
  const expired = await call('charts', {}, 'x'.repeat(32));
  const denied = await call('charts', {}, await session());
  assert.deepEqual([expired.status, expired.body.providerCode, denied.status, denied.body.providerCode], [401, 'adapter_session_expired', 401, 401]);
});

test('49223 跨会话共享批次，限流后原游标重试，截短分组补查并保留两支 MV', async t => {
  const records = [
    [17, 32238249, '明明就', '周杰伦', 596504, 756641, '花絮版'],
    [95, 855779725, '人生路漫漫', '白小白', 14887202, 16269044, '2026如乐而至校园音乐会现场']
  ];
  const songs = records.map(([rank, album_audio_id, songname, singer, first]) => ({ album_audio_id, songname, singer,
    business: { sort: rank }, mvdata: [{ id: first }] }));
  const groups = records.map(([, album_audio_id, mv_name, singer, first, second, remark]) => [first, second].map((video_id, i) => ({
    album_audio_id, video_id, mv_name, singer, is_ugc: 0, is_short: 0, remark: i ? remark : '' })));
  let mode = 'rate-limited', requests = 0;
  const provider = createProvider(async (method, input) => {
    if (method === 'rank_vol') return { data: { rank_cid: 201740 } };
    if (method === 'rank_audio') return { data: { total: 40, songlist: input.page === 1 ? [{ album_audio_id: 100, songname: '第一页锚点' }] : songs } };
    assert.equal(method, 'kmr_audio_mv');
    if (input.album_audio_id === '100') return { status: 1, data: [{}] };
    assert.equal(input.album_audio_id, '32238249,855779725');
    requests++;
    await new Promise(resolve => setTimeout(resolve, 40));
    if (mode === 'rate-limited') throw new HttpError(429, '限流', '3');
    if (mode === 'truncated') { mode = 'complete'; return { status: 1, data: [groups[0]] }; }
    return { status: 1, data: groups };
  });
  const { call } = await fixture(t, provider);
  const clients = await Promise.all(['direct', 'aggregate'].map(async accessPath => {
    const handle = (await call('session', { deviceId: 'tv', accessPath })).body.handle;
    const input = { chartId: '49223', limit: 20 };
    const first = await call('chartSongs', input, handle);
    return () => call('chartSongs', { ...input, cursor: first.body.nextCursor }, handle);
  }));
  const read = () => Promise.all(clients.map(client => client()));
  for (const r of await read()) assert.deepEqual([r.status, r.retryAfter], [429, '3']);
  assert.equal(requests, 1);
  mode = 'truncated';
  for (const r of await read()) {
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.songs.map(song => [song.rank, song.relatedMvs.map(mv => [mv.id, mv.title])]),
      records.map(([rank, , title, , first, second, remark]) => [rank, [[`kugou:mv:${first}`, title], [`kugou:mv:${second}`, `${title}（${remark}）`]]]));
  }
  await read();
  assert.equal(requests, 3);
});

test('直装与聚合会话读到相同的媒体 ID，原榜重复录音跨游标仍保留名次', async t => {
  const mv = { id: 'kugou:mv:200', trackId: 'mv:200', title: '现场', mediaType: 'mv' };
  const recording = { ...audio('kugou:audio:100', 'audio:100'), relatedMvs: [mv] };
  const { call } = await fixture(t, { chartSongs: (_input, _session, position) => position ?
    { rows: [{ ...recording, rank: 5 }] } : { rows: [1, 3].map(rank => ({ ...recording, rank })), next: 1 } });
  for (const accessPath of ['org.wusing.kugou', 'aggregate']) {
    const bearer = (await call('session', { deviceId: 'tv', accessPath })).body.handle;
    let cursor = null;
    for (const rank of [1, 3, 5]) {
      const page = (await call('chartSongs', { chartId: '8888', limit: 1, cursor }, bearer)).body;
      assert.deepEqual(page.songs, [{ ...recording, rank }]);
      assert.equal(page.hasMore, rank !== 5);
      cursor = page.nextCursor;
    }
  }
});

test('deduplicates stable IDs, preserves blank IDs and idempotent empty continuation', async t => {
  let loads = 0;
  const { call, session } = await fixture(t, { async search(input, scope, position) {
    loads++;
    if (!position) return { rows: [audio('test:audio:a', 'a'), audio('test:audio:a', 'a2'), audio(null, 'old'), audio(' ', 'old')], next: 1 };
    if (position === 1) return { rows: [audio('test:audio:a', 'a3')], next: 2 };
    return { rows: [audio(null, 'old')] };
  } });
  const bearer = await session();
  const first = (await call('search', { limit: 2, cursor: null, text: 'x' }, bearer)).body;
  const stash = (await call('search', { limit: 1, cursor: first.nextCursor, text: 'x' }, bearer)).body;
  assert.deepEqual(first.songs.map(row => row.trackId), ['a', 'old']);
  assert.deepEqual(stash.songs.map(row => row.trackId), ['old']);
  const input = { limit: 5, cursor: stash.nextCursor, text: 'x' };
  const [empty, retry] = await Promise.all([call('search', input, bearer), call('search', input, bearer)]);
  assert.deepEqual(empty, retry);
  assert.deepEqual(empty.body.songs, []);
  assert.ok(empty.body.hasMore && empty.body.nextCursor !== stash.nextCursor);
  assert.equal(loads, 2);
  const last = (await call('search', { ...input, cursor: empty.body.nextCursor }, bearer)).body;
  assert.deepEqual(last, { songs: [audio(null, 'old')], hasMore: false, nextCursor: null });
  assert.equal((await call('search', { ...input, text: 'changed' }, bearer)).status, 409);
  assert.equal((await call('search', input, await session())).status, 409);
});

test('binds QR and cursors to the initiating session and discards stale playback on logout', async t => {
  let finish;
  let start;
  const started = new Promise(resolve => start = resolve);
  const { call, session, origin } = await fixture(t, {
    loginChannels: () => [{ id: 'app', title: 'App' }],
    loginStart: () => ({ type: 'image', image: { type: 'image/png', bytes: Buffer.from([1]) }, upstream: 'private-key' }),
    loginPoll: () => ({ state: 'confirmed', auth: { cookie: 'private-cookie' } }),
    prepare: () => new Promise(resolve => { finish = resolve; start(); })
  });
  const first = await session();
  const other = await session();
  assert.notEqual(first, other);
  assert.equal((await call('session', { deviceId: 'tv-1', accessPath: 'direct' }, first)).status, 400);
  const qr = (await call('loginStart', { channelId: 'app' }, first)).body;
  assert.ok(qr.qr.value.startsWith('https://adapter.test/v1/qr/'));
  const image = await fetch(origin + new URL(qr.qr.value).pathname);
  assert.equal(image.headers.get('content-type'), 'image/png');
  assert.equal((await call('loginPoll', { requestId: qr.requestId }, other)).body.state, 'expired');
  const authenticated = (await call('loginPoll', { requestId: qr.requestId }, first)).body;
  assert.equal(authenticated.state, 'confirmed');
  assert.deepEqual(Object.keys(authenticated).sort(), ['handle', 'state']);
  assert.equal((await call('sessionStatus', {}, first)).status, 401);
  assert.equal((await call('sessionStatus', {}, other)).body.authenticated, false);
  assert.equal((await call('sessionStatus', {}, authenticated.handle)).body.authenticated, true);
  assert.equal((await fetch(origin + new URL(qr.qr.value).pathname)).status, 404);
  const playback = call('prepare', { trackId: 'video' }, authenticated.handle);
  await started;
  const guest = (await call('logout', {}, authenticated.handle)).body.handle;
  finish({ candidates: [{ url: 'https://example.test/media' }] });
  assert.equal((await playback).status, 401);
  assert.equal((await call('sessionStatus', {}, guest)).body.authenticated, false);
});

test('keeps explicit 429 Retry-After and bounds JSON pages and lyrics', async t => {
  const { call, session } = await fixture(t, {
    prepare: () => { throw new HttpError(429, '稍后重试', '73', 17); },
    search: () => ({ rows: Array.from({ length: 50 }, (_, index) => ({ title: '詞'.repeat(2500), trackId: String(index) })) }),
    lyrics: () => Array.from({ length: 7 }, (_, startMs) => ({ startMs, text: 'line' }))
  });
  const bearer = await session();
  const failed = await call('prepare', {}, bearer);
  assert.deepEqual(failed, { status: 429, retryAfter: '73', body: { message: '稍后重试', providerCode: 17 } });
  const tracks = (await call('search', { limit: 50, cursor: null }, bearer)).body;
  assert.ok(tracks.songs.length < 50 && tracks.songs.length > 0 && tracks.nextCursor);
  const lyrics = (await call('lyrics', { limit: 2, cursor: null }, bearer)).body;
  const input = { limit: 2, cursor: lyrics.nextCursor };
  const [first, retry] = await Promise.all([call('lyrics', input, bearer), call('lyrics', input, bearer)]);
  assert.deepEqual(first, retry);
  assert.deepEqual(first.body.lines.map(line => line.startMs), [2, 3]);
});

test('returns exact 128-singer window, offset cards and end-of-list total', async t => {
  const people = Array.from({ length: 149 }, (_, index) => ({ singerId: String(index + 1), name: `Artist ${index + 1}` }));
  const { call, session } = await fixture(t, { singers: input => singerWindow({ ...input, pageSize: 20,
    map: row => row, load: offset => ({ rows: people.slice(offset * 20, offset * 20 + 20), total: people.length }) }) });
  const bearer = await session();
  const wall = await call('singers', { limit: 128, offset: 0 }, bearer);
  assert.equal(wall.body.singers.length, 128);
  assert.equal(wall.body.total, 149);
  const cards = await call('singers', { query: 'artist', purpose: 'searchCards', limit: 20, offset: 130 }, bearer);
  assert.equal(cards.body.singers.length, 19);
  assert.equal(cards.body.singers[0].singerId, '131');
  assert.deepEqual((await call('singers', { limit: 10, offset: 300 }, bearer)).body, { singers: [], total: 149 });
});
