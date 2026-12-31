'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const { deflateSync } = require('node:zlib');
const { createProvider } = require('../server/provider.cjs');
const { HttpError, TimedMap } = require('../server/common.cjs');

const audioHash = 'B3A52A7A958BF0AED0EBFBA2E9A818B7';
const backingHash = 'E8B9ACDAA9F62838FFB1B6D0AA01C7DB';
const qhd = '92B86DA2E11C3C84DE3A944ED12D97F1';
const fhd = '44D0039D26D24F34C9898185C62EE575';
const albumAudioId = '32100650';
const audio = { MixSongID: albumAudioId, SongName: '晴天', SingerName: '周杰伦', SingerId: [3520],
  FileName: '周杰伦 - 晴天', Duration: 269, FileHash: audioHash, MvHash: qhd, AlbumID: '966846' };
const video = { MvID: 117613, MixSongID: albumAudioId, MvHash: fhd, MvName: '晴天', SingerName: '周杰伦', SingerID: [3520], IsOfficial: 1, Duration: 317 };
const metadata = { video_id: 117613, album_audio_id: albumAudioId, mv_name: '晴天', singer: '周杰伦',
  authors: [{ author_id: 3520, author_name: '周杰伦' }], is_short: 0, is_ugc: 0,
  h264: { fhd_hash: fhd, fhd_width: 1920, fhd_height: 1080, fhd_filesize: 900, qhd_hash: qhd, qhd_width: 960, qhd_height: 540, qhd_filesize: 600 } };

test('酷狗优先解码 KRC，保留整行及逐字的绝对时间', async () => {
  const key = Buffer.from([64, 71, 97, 119, 94, 50, 116, 71, 81, 54, 49, 45, 206, 210, 110, 105]);
  const bytes = deflateSync('[offset:-50]\n[1000,500]<0,200,0>谁<200,300,0>明');
  const content = Buffer.concat([Buffer.from('krc1'), bytes.map((byte, index) => byte ^ key[index % key.length])]).toString('base64');
  const provider = createProvider(async (route, input) => {
    if (route === 'search_lyric') return { candidates: [{ id: '1', accesskey: 'test-key' }] };
    if (route === 'lyric') {
      assert.equal(input.fmt, 'krc');
      return { content };
    }
    throw new Error('Unexpected call ' + route);
  });
  assert.deepEqual(await provider.lyrics({ trackId: `audio:-:${audioHash}` }, {}), [{ startMs: 950, text: '谁明', words: [
    { startMs: 950, durationMs: 200, text: '谁' }, { startMs: 1150, durationMs: 300, text: '明' }
  ] }]);
});

test('账号取址绑定原录音，先区分游客试听与账号的完整标准音质', async () => {
  const provider = createProvider(async (route, input, session) => {
    if (route === 'krm_audio') return { data: [{ base: { album_audio_id: albumAudioId, album_id: 966846,
      songname: '晴天' }, audio_info: { hash: audioHash, timelength: 269000 } }] };
    assert.equal(route, 'song_url');
    assert.equal(input.album_audio_id, albumAudioId);
    assert.equal(input.album_id, '966846');
    assert.equal(input.hash, audioHash);
    assert.equal(input.quality, '128');
    return { status: 1, album_audio_id: albumAudioId, isAudition: !session.auth, timeLength: 269, fileHead: 100, fileSize: 4304000,
      bitRate: 128000, extName: 'mp3', url: ['https://media.example/recording.mp3'] };
  });
  const input = { trackId: `audio:${albumAudioId}`, supportedFormats: ['mp3'], excludedQualities: ['320k'] };
  const guest = { guest: { dfid: 'registered-device' } };
  assert.deepEqual((await provider.prepare(input, guest)).candidates, []);
  assert.deepEqual((await provider.prepare(input, { ...guest, auth: { cookie: {} } })).candidates, [
    { quality: '128k', format: 'mp3', urls: ['https://media.example/recording.mp3'], offline: false, accountScoped: true }
  ]);
});

function source(failMv = false) {
  const requests = [];
  const provider = createProvider(async (route, input) => {
    requests.push({ route, input });
    if (route === 'search') {
      if (input.type === 'mv' && failMv) {
        failMv = false;
        throw new HttpError(429, '冷却', '70');
      }
      return { data: { total: 1, lists: input.type === 'mv' ? [video] : [audio] } };
    }
    if (route === 'audio_accompany_matching') return { data: { accompanySongId: '25139961', duration: 269000, songname: '晴天', singername: '周杰伦', remark: '打分伴奏', hash: backingHash, extname: 'mp3' } };
    if (route === 'kmr_audio_mv') return { data: [[metadata, { ...metadata, video_id: 1234, is_ugc: 1 }]] };
    if (route === 'search_lyric') return { candidates: [{ id: 'lyric-1', accesskey: 'server-only', duration: 269000, singer: '周杰伦', song: '晴天' }] };
    if (route === 'lyric') return { decodeContent: '[00:01.2]Demo\n[00:04.62]Sample' };
    if (route === 'register_dev') return { data: { dfid: 'test-device' } };
    if (route === 'song_url') return { status: 1, is_free_part: 1, extName: 'mp3', bitrate: 128, url: 'https://preview.example.test/music' };
    if (route === 'video_privilege') return { data: [{ hash: fhd, status: 1, privilege: 0 }, { hash: qhd, status: 1, privilege: 10 }] };
    if (route === 'video_url') return { status: 1, data: { [input.hash.toLowerCase()]: { downurl: 'https://a.example.test/v.mp4',
      backupdownurl: ['https://b.example.test/v.mp4'], filesize: '900' } } };
    throw new Error('Unexpected route ' + route);
  });
  return { provider, requests, session: { guest: {}, auth: null, observations: new TimedMap(10, 10000) } };
}

test('酷狗独立歌曲和 MV 通道保留状态、伴奏和歌词按实际 Hash 取两步', async () => {
  const { provider, requests, session } = source(true);
  const input = { text: '晴天' };
  const first = await provider.search(input, session);
  assert.deepEqual(first.rows.map(row => row.id), ['kugou:audio:32100650']);
  assert.deepEqual(first.next, { audio: null, mv: 1 });
  const second = await provider.search(input, session, first.next);
  assert.deepEqual(second.rows.map(row => row.id), ['kugou:mv:117613']);
  assert.equal(second.next, null);
  assert.deepEqual(requests.map(row => row.route), ['search', 'search', 'kmr_audio_mv', 'search']);
  const details = await provider.trackDetails({ trackId: first.rows[0].trackId }, session);
  assert.equal(details.durationSeconds, 269);
  assert.equal(details.playability, 'unknown');
  assert.equal(details.accompaniment.id, null);
  assert.equal(details.accompaniment.playability, 'unknown');
  assert.equal(details.accompaniment.offline, false);
  assert.equal(details.accompaniment.durationSeconds, 269);
  assert.deepEqual(details.relatedMvs.map(row => row.id), ['kugou:mv:117613']);
  assert.ok(!requests.some(row => row.route === 'video_url'));
  const lyrics = await provider.lyrics({ trackId: details.accompaniment.trackId }, session);
  assert.deepEqual(lyrics.map(row => row.startMs), [1200, 4620]);
  assert.equal(requests.at(-3).input.hash, backingHash);
  assert.deepEqual(requests.slice(-2).map(request => request.input.fmt), ['krc', 'lrc']);
  assert.equal(requests.at(-1).input.id, 'lyric-1');
  assert.equal(requests.at(-1).input.accesskey, 'server-only');
  const music = await provider.prepare({ trackId: details.accompaniment.trackId, supportedFormats: ['mp3'] }, session);
  assert.deepEqual(music.candidates, []);
  assert.equal(requests.at(-1).input.hash, backingHash);
  assert.equal(requests.at(-1).input.album_audio_id, undefined);
  assert.equal(requests.at(-1).input.free_part, undefined);
  const mv = await provider.prepare({ trackId: second.rows[0].trackId, supportedFormats: ['mp4'] }, session);
  assert.deepEqual(mv.candidates.map(row => [row.quality, row.urls.length, row.offline]), [['mv-fhd', 2, false]]);
  assert.equal(requests.at(-1).input.hash, fhd);
});

test('酷狗同名现场版本即使歌手相同也不挂到录音室伴奏', async () => {
  const live = { ...audio, SongName: '晴天 (Live)', FileName: '周杰伦 - 晴天 (Live)', Suffix: '(Live)' };
  const provider = createProvider(async (route) => {
    if (route === 'search') return { data: { total: 1, lists: [live] } };
    if (route === 'audio_accompany_matching') return { data: { accompanySongId: '25139961', duration: 269000, songname: '晴天', singername: '周杰伦', remark: '打分伴奏', hash: backingHash } };
    return { data: [] };
  });
  const session = { observations: new TimedMap(10, 10000) };
  const first = await provider.search({ text: '晴天' }, session);
  const details = await provider.trackDetails({ trackId: first.rows[0].trackId }, session);
  assert.equal(details.accompaniment, null);
  assert.equal(details.accompanimentPending, false);
});

test('搜索和版本查询保留 MV 通道中没有对应录音的独立视频', async () => {
  const provider = createProvider(async (route, input) => {
    assert.equal(route, 'search');
    const lists = input.type === 'mv' ? [{ ...video, MixSongID: null }] : [];
    return { data: { lists, total: lists.length } };
  });
  for (const method of ['search', 'versions']) {
    const result = await provider[method]({ title: '晴天', singer: '周杰伦' }, { observations: new Map() });
    assert.deepEqual(result.rows.map(row => [row.id, row.trackId, row.mediaType]), [['kugou:mv:117613', `mv:117613:${fhd}`, 'mv']]);
    assert.equal(result.next, null);
  }
});

test('酷狗已获完整 MP3 返回标出的 128 kbps、整曲时长和同档备址', async () => {
  let partial = false;
  const provider = createProvider(async (route, input) => {
    if (route === 'search') return { data: { total: 1, lists: input.type === 'mv' ? [] : [audio] } };
    if (route === 'register_dev') return { data: { dfid: 'registered' } };
    if (route === 'song_url') return { fileHead: partial ? 1 : 0, status: 1, bitRate: 128000, timeLength: 269, extName: 'mp3',
      url: ['https://a.example.test/full'], backupUrl: ['https://b.example.test/full'] };
    throw new Error(route);
  });
  const session = { guest: {}, observations: new TimedMap(10, 10000) };
  const original = (await provider.search({ text: '晴天' }, session)).rows[0];
  const input = { trackId: original.trackId, supportedFormats: ['mp3'] };
  const result = await provider.prepare(input, session);
  assert.deepEqual(result.candidates, [{ quality: '128k', format: 'mp3', offline: false,
    urls: ['https://a.example.test/full', 'https://b.example.test/full'] }]);
  partial = true;
  assert.deepEqual((await provider.prepare(input, session)).candidates, []);
});

test('酷狗音质降级校验实际档位的录音哈希，并识别取址业务错误', async () => {
  const hqHash = 'A3219F5BE053A5F9CA90BC946BF28663';
  const standard = { status: 1, bitRate: 128000, timeLength: 269, extName: 'mp3', url: 'https://media.example/full' };
  let response = { ...standard, hash: audioHash };
  const provider = createProvider(async (route, input) => {
    if (route === 'krm_audio') return { data: [{ base: { album_audio_id: albumAudioId, songname: '晴天' },
      audio_info: { hash: audioHash, timelength: 269000, hash_320: hqHash } }] };
    assert.equal(route, 'song_url');
    if (input.quality === '128') return { status: 0 };
    if (response instanceof Error) throw response;
    return response;
  });
  const input = { trackId: `audio:${albumAudioId}`, supportedFormats: ['mp3'] };
  const session = { guest: { dfid: 'registered' }, auth: { cookie: {} } };
  assert.equal((await provider.prepare(input, session)).candidates[0]?.quality, '128k');
  response = { ...standard, bitRate: 320000, hash: hqHash };
  assert.equal((await provider.prepare(input, session)).candidates[0]?.quality, '320k');
  response = { ...standard, hash: backingHash };
  assert.deepEqual((await provider.prepare(input, session)).candidates, []);
  response = { ...standard, bitRate: 320000, hash: backingHash };
  assert.deepEqual((await provider.prepare(input, session)).candidates, []);
  response = { status: 1, data: { ...standard, error_code: '0', errcode: 20017 } };
  await assert.rejects(provider.prepare(input, session), { status: 401, providerCode: 20017, message: '酷狗登录已过期，请重新扫码' });
  response = new HttpError(502, 'upstream', undefined, 403);
  assert.deepEqual((await provider.prepare(input, session)).candidates, []);
  response = { ...standard, errcode: 17 };
  await assert.rejects(provider.prepare(input, session), { status: 502, providerCode: 17 });
});

test('并发音频取址共用游客注册，成功回包缺少设备标识时在同一会话补查一次', async () => {
  const session = { guest: {}, observations: new Map() };
  let registrations = 0;
  const provider = createProvider(async (route, input, boundSession) => {
    assert.equal(boundSession, session);
    if (route === 'register_dev') {
      registrations++;
      return { status: 1, error_code: 0, data: registrations === 1 ? {} : { dfid: 'same-device' } };
    }
    assert.equal(route, 'song_url');
    assert.equal(session.guest.dfid, 'same-device');
    assert.equal(input.hash, audioHash);
    return { status: 1, fileHead: 0, bitRate: 128000, extName: 'mp3', url: ['https://media.example/full'] };
  });
  const input = { trackId: `audio:${albumAudioId}:${audioHash}`, supportedFormats: ['mp3'], excludedQualities: ['320k'] };
  const results = await Promise.all([provider.prepare(input, session), provider.prepare(input, session)]);
  assert.ok(results.every(result => result.candidates[0]?.quality === '128k'));
  await provider.prepare(input, session);
  assert.equal(registrations, 2);
});

test('持续缺少设备标识、注册拒绝和限流不触发音频取址', async () => {
  const input = { trackId: `audio:${albumAudioId}:${audioHash}`, supportedFormats: ['mp3'] };
  const limited = new HttpError(429, 'limited', '60');
  for (const [reply, count, expected] of [
    [{ status: 1, error_code: 0, data: null }, 2, { status: 502 }],
    [{ status: 0, error_code: 123, data: {} }, 1, { status: 502, providerCode: 123 }],
    [limited, 1, { status: 429, retryAfter: '60' }],
  ]) {
    let calls = 0;
    const provider = createProvider(async route => {
      assert.equal(route, 'register_dev');
      calls++;
      if (reply instanceof Error) throw reply;
      return reply;
    });
    await assert.rejects(provider.prepare(input, { guest: {}, observations: new Map() }), expected);
    assert.equal(calls, count);
  }
});

test('游客注册未返回标识时，仅交付公开接口确认的同录音完整音频', async () => {
  const otherAudioId = '32100651';
  const deniedAudioId = '32100652';
  const partialAudioId = '32100653';
  const requests = [];
  const provider = createProvider(async (route, input) => {
    if (route === 'krm_audio') return { data: [{ base: { album_audio_id: input.album_audio_id, songname: '晴天' },
      audio_info: { hash: audioHash, timelength: 269000 } }] };
    assert.equal(route, 'register_dev');
    return { status: 1, error_code: 0, data: {} };
  }, undefined, async (audioId, hash) => {
    requests.push(audioId);
    assert.equal(hash, audioHash);
    return { status: 1, errcode: 0, privilege: 0, pay_type: Number(audioId === deniedAudioId), fail_process: 0,
      hash: audioId === otherAudioId ? backingHash : hash, album_audio_id: audioId, timeLength: audioId === partialAudioId ? 30 : 269,
      fileSize: 4304000, fileHead: 100, bitRate: 128, extName: 'mp3', url: 'https://media.example/full' };
  });
  const input = audioId => ({ trackId: `audio:${audioId}`, supportedFormats: ['mp3'] });
  const guest = { guest: {}, observations: new Map() };
  const account = { guest: {}, auth: { cookie: {} }, observations: new Map() };
  const missingDevice = { status: 502, providerCode: 'kugou_device_id_missing' };
  await Promise.all([
    provider.prepare(input(albumAudioId), guest).then(result => assert.deepEqual(result, {
      candidates: [{ quality: '128k', format: 'mp3', urls: ['https://media.example/full'], offline: false }]
    })),
    ...[otherAudioId, deniedAudioId, partialAudioId].map(audioId => assert.rejects(provider.prepare(input(audioId), guest), missingDevice)),
    assert.rejects(provider.prepare(input(albumAudioId), account), missingDevice),
  ]);
  assert.deepEqual(requests.sort(), [albumAudioId, otherAudioId, deniedAudioId, partialAudioId].sort());
});

test('TOP500 脱敏快照的 20 个录音及 21 支明示视频逐条对齐，游标按榜期跨页', async () => {
  const snapshot = require('./fixtures/top500-201587-page1.json');
  const requests = [];
  const provider = createProvider(async (route, input) => {
    requests.push([route, input]);
    if (route === 'rank_vol') return { data: { rank_cid: snapshot[0].rank_cid } };
    if (route === 'rank_audio') return { data: { total: 21, songlist: input.page === 1 ? snapshot :
      [{ ...snapshot[0], business: { sort: 25 } }] } };
    if (route === 'kmr_audio_mv') return { data: input.album_audio_id.split(',').map(() => []) };
    if (route === 'video_detail') return { data: [] };
    throw Error(route);
  });
  const session = { observations: new Map() };
  const first = await provider.chartSongs({ chartId: '8888' }, session);
  assert.deepEqual(first.rows.map(row => [row.rank, row.id, row.title, row.mediaType]), snapshot.map(raw =>
    [raw.business.sort, `kugou:audio:${raw.album_audio_id}`, raw.songname, 'audio']));
  const expectedMvs = snapshot.map(raw => [...new Set([...raw.mvdata.map(mv => mv.id), raw.video_info.video_id].filter(Boolean).map(String))]);
  assert.equal(expectedMvs.flat().length, 21);
  assert.deepEqual(first.rows.map(row => row.relatedMvs.map(video => video.id)), expectedMvs.map(ids => ids.map(id => 'kugou:mv:' + id)));
  const last = await provider.chartSongs({ chartId: '8888' }, session, first.next);
  assert.deepEqual(last.rows.map(row => [row.rank, row.id]), [[25, first.rows[0].id]]);
  assert.equal(last.next, null);
  assert.deepEqual(requests.filter(([route]) => route === 'rank_audio').map(([, input]) => [input.rank_cid, input.page]),
    [['201587', 1], ['201587', 2]]);
});

test('一次返回同录音各支 MV、上游版本标题和独立取址，过滤未证实的翻唱短片', async () => {
  const secondHash = '112233445566778899AABBCCDDEEFF00';
  const next = { ...metadata, video_id: 10901746, remark: '2023鼓浪屿元宇宙比特LIVE秀', h264: { hd_hash: secondHash } };
  const calls = [];
  const provider = createProvider(async (route, input) => {
    calls.push([route, input]);
    if (route === 'rank_vol') return { data: { rank_cid: 20 } };
    if (route === 'rank_audio') return { data: { total: 1, songlist: [{ ...audio, mvdata: [{ id: 117613, hash: fhd }, { id: 117613, hash: qhd }] }] } };
    if (route === 'artist_audios_new') return { data: { total: 1, songs: [audio] } };
    if (route === 'kmr_audio_mv') return { data: [[metadata, next, { ...metadata, video_id: 990, is_ugc: 1 },
      { ...metadata, video_id: 991, authors: [{ author_id: 100, author_name: '另一位歌手' }] }, { ...metadata, video_id: 992, album_audio_id: '999' }]] };
    if (route === 'audio_accompany_matching') return { data: {} };
    if (route === 'song_url') return { status: 1, is_trial: 1 };
    if (route === 'video_privilege') return { data: input.hash.split(',').map(hash => ({ hash, status: 1, privilege: 0 })) };
    if (route === 'video_url') return { status: 1, data: { [input.hash]: { downurl: `https://media.test/${input.hash}.mp4`, filesize: input.hash === qhd ? 600 : 900 } } };
    throw Error(route);
  });
  const session = { observations: new Map() };
  const { rows } = await provider.chartSongs({ chartId: '8888' }, session);
  assert.equal(rows.length, 1);
  const [recording] = rows;
  assert.deepEqual(recording.relatedMvs.map(row => [row.id, row.title]), [['kugou:mv:117613', '晴天'], ['kugou:mv:10901746', `晴天（${next.remark}）`]]);
  const details = await provider.trackDetails({ trackId: recording.trackId }, session);
  assert.deepEqual(details.relatedMvs, recording.relatedMvs);
  const singer = await provider.singerSongs({ singerId: '3520' }, session);
  assert.deepEqual(singer.rows.map(row => [row.id, row.mediaType, row.rank]), [[recording.id, 'audio', undefined]]);
  assert.deepEqual(singer.rows[0].relatedMvs.map(mv => [mv.id, mv.trackId]), [
    ['kugou:mv:117613', `mv:117613:${qhd}:${albumAudioId}`], ['kugou:mv:10901746', `mv:10901746:-:${albumAudioId}`]
  ]);
  assert.ok(!calls.some(([route]) => route.includes('url') || route === 'video_privilege'));
  assert.deepEqual((await provider.prepare({ trackId: recording.trackId, supportedFormats: ['mp3'] }, session)).candidates, []);
  for (const [index, mv] of singer.rows[0].relatedMvs.entries()) {
    const result = await provider.prepare({ trackId: mv.trackId, supportedFormats: ['mp4'] }, session);
    assert.deepEqual(result.candidates.map(candidate => candidate.urls[0]), (index === 0 ? [fhd, qhd] : [secondHash]).map(hash => `https://media.test/${hash}.mp4`));
  }
});

test('歌手游标按原生录音翻页，同名的两场 Live 和各自的视频均可定位', async () => {
  const ids = ['68426443', '228372093'];
  const pages = [];
  const provider = createProvider(async (route, input) => {
    if (route === 'artist_audios_new') {
      assert.equal(input.id, '3520');
      assert.equal(input.pagesize, 20);
      pages.push(input.page);
      const live = { ...audio, SongName: '晴天 (Live)', MixSongID: ids[input.page - 1], MvHash: '',
        mvdata: [{ id: input.page + 100 }] };
      const filler = Array.from({ length: 19 }, (_, i) => ({ MixSongID: i + 1, SongName: '其他录音' }));
      return { data: { total: 21, songs: input.page === 1 ? [...filler, live] : [live] } };
    }
    if (route === 'kmr_audio_mv') return { data: input.album_audio_id.split(',').map(() => []) };
    assert.equal(route, 'video_detail');
    return { data: [] };
  });
  const session = { observations: new Map() };
  const first = await provider.singerSongs({ singerId: '3520' }, session);
  const last = await provider.singerSongs({}, session, first.next);
  assert.deepEqual(pages, [1, 2]);
  assert.deepEqual([first.rows.length, last.rows.length, last.next], [20, 1, null]);
  assert.deepEqual([first.rows.at(-1), last.rows[0]].map(row => [row.title, row.trackId, row.relatedMvs.map(mv => mv.trackId)]),
    ids.map((id, i) => ['晴天 (Live)', `audio:${id}:${audioHash}`, [`mv:${101 + i}:-:${id}`]]));
});

test('冷启动直接选视频 ID，读取扁平画质字段；同一文件的清晰度别名保留实际最高档', async () => {
  const routes = [];
  const provider = createProvider(async (route, input) => {
    routes.push(route);
    if (route === 'video_detail') return { data: [{ video_id: input.id, video_name: '选中的视频',
      sd_hash: qhd, sd_width: 640, sd_height: 480, ld_hash: qhd, ld_width: 320, ld_height: 240 }] };
    if (route === 'video_privilege') { assert.equal(input.hash, qhd); return { data: [{ hash: qhd, status: 1, privilege: 0 }] }; }
    if (route === 'video_url') return { status: 1, data: { [input.hash]: { filesize: 600, downurl: 'https://media.test/selected.mp4' } } };
    throw Error(route);
  });
  const input = { trackId: 'mv:117613', supportedFormats: ['mp4'], excludedQualities: ['mv-ld'] };
  const result = await provider.prepare(input, {});
  assert.deepEqual(result.candidates.map(row => row.quality), ['mv-sd']);
  assert.deepEqual(routes, ['video_detail', 'video_privilege', 'video_url']);
  assert.deepEqual((await provider.prepare({ ...input, excludedQualities: ['mv-sd'] }, {})).candidates, []);
});

test('并行扫榜淘汰全局缓存时，当前页仍保留刚读到的完整视频关系', async () => {
  let detailStarted, finishDetail;
  const started = new Promise(resolve => { detailStarted = resolve; });
  const finished = new Promise(resolve => { finishDetail = resolve; });
  const provider = createProvider(async (method, input) => {
    if (method === 'rank_audio') {
      const list = input.rankid === '49223' ? [{ album_audio_id: 32238249, songname: '明明就', singer: '周杰伦',
        business: { sort: 17 }, mvdata: [{ id: 596504 }] }] : Array.from({ length: 20 }, (_, i) => ({ album_audio_id: input.page * 20 + i, songname: '其他录音' }));
      return { data: { total: 2020, songlist: list } };
    }
    if (method === 'kmr_audio_mv') return { data: input.album_audio_id.split(',').map(album_audio_id => [{
      album_audio_id, video_id: album_audio_id === '32238249' ? 756641 : album_audio_id, mv_name: '明明就', remark: '花絮版', singer: '周杰伦', is_ugc: 0 }]) };
    assert.equal(method, 'video_detail');
    detailStarted(); await finished;
    return { data: [] };
  });
  const session = { observations: new Map() };
  const target = provider.chartSongs({ chartId: '49223' }, session, { page: 1, period: '201740' });
  await started;
  try {
    for (let page = 1; page <= 101; page++) await provider.chartSongs({ chartId: '8888' }, session, { page, period: '2' });
  } finally { finishDetail(); }
  const [row] = (await target).rows;
  assert.equal(row.rank, 17);
  assert.deepEqual(row.relatedMvs.map(mv => mv.id), ['kugou:mv:596504', 'kugou:mv:756641']);
});
