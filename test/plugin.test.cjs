'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createDecipheriv, createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.join(__dirname, '..');
const manifest = require('../plugin/manifest.json');
const slug = manifest.id.split('.').pop();
const allowed = {
  netease: ['music.163.com', 'interfacepc.music.163.com'],
  mygo: ['bd-api.kuwo.cn'],
  kugou: 'songsearch.kugou.com'
}[slug];
const oldHandle = 'A'.repeat(43);
const md5 = (value) => createHash('md5').update(value).digest('hex');
function runtime(reply, hosts = allowed) {
  let session = oldHandle;
  const scope = vm.createContext({});
  vm.runInContext(fs.readFileSync(path.join(root, 'plugin/index.js'), 'utf8'), scope);
  const values = new Map([
    ['adapterBaseUrl', 'http://127.0.0.1:1'],
    ['adapterDeviceId', 'previous-device']
  ]);
  const requests = [];
  const api = {
    md5,
    get: (key) => values.get(key) || null,
    set: (key, v) => values.set(key, v),
    getSession: () => session,
    setSession: (v) => {
      session = v;
    },
    request: (input) => {
      const spec = JSON.parse(input);
      assert.ok(hosts.includes(new URL(spec.url).hostname));
      assert.ok(!input.includes(oldHandle));
      assert.equal(spec.followRedirects, false);
      requests.push(spec);
      const r = reply(spec);
      return JSON.stringify({
        status: r.status || 200,
        setCookie: r.cookies || [],
        body: r.raw ?? JSON.stringify(r.data || {}),
        retryAfter: r.retryAfter
      });
    }
  };
  const run = (name, input) => JSON.parse(JSON.stringify(scope[name](input, api)));
  return { run, api, values, requests };
}
if (slug === 'kugou') {
  test('KuGou uses the signed-in device, falls back to the same recording and reports account or device failures', () => {
    const { createHash } = require('node:crypto');
    const hash = '1E54C9C01C9DFC5C68F743368F353711';
    const trackId = `audio:32255261:${hash}`;
    const credential = { userId: '1234', token: 'fixture-account' };
    let registration = { status: 1, data: { dfid: 'test-device' } };
    const full = { status: 1, album_audio_id: 32255261, hash, bitRate: 128000, extName: 'mp3',
      fileHead: 100, timeLength: 301, fileSize: 4816000,
      url: ['https://cdn.example.org/full.mp3'] };
    let standard = { ...full };
    let publicInfo = { status: 0, album_audio_id: 32255261, hash, albumid: 983991, timeLength: 0 };
    const { run, api, requests } = runtime(spec => {
      const url = new URL(spec.url);
      if (url.hostname === 'm.kugou.com') {
        assert.equal(url.searchParams.has('token'), false);
        assert.equal(url.searchParams.has('userid'), false);
        return { data: publicInfo };
      }
      if (url.hostname === 'openapi.kugou.com') {
        assert.equal(url.pathname, '/kmr/v2/audio');
        assert.equal(url.searchParams.has('token'), false);
        assert.equal(url.searchParams.has('userid'), false);
        assert.equal(spec.bodyFormat, 'json');
        assert.deepEqual(JSON.parse(spec.body), { data: [{ entity_id: 32255261 }], fields: 'base,audio_info' });
        return { data: { status: 1, error_code: 0, data: [{ album_audio_id: 32255261, base: { album_id: 983991 },
          audio_info: { hash, timelength: 301000 } }] } };
      }
      assert.equal(url.searchParams.get('userid'), credential.userId);
      assert.equal(url.searchParams.get('token'), credential.token);
      assert.equal(spec.headers.mid, url.searchParams.get('mid'));
      if (url.hostname === 'userservice.kugou.com') {
        assert.equal(spec.method, 'POST');
        assert.equal(spec.bodyFormat, 'form');
        assert.equal(spec.responseEncoding, 'base64');
        assert.equal(spec.body, 'encrypted');
        return { raw: 'encoded-registration' };
      }
      assert.equal(url.pathname, '/v5/url');
      assert.equal(url.searchParams.get('IsFreePart'), '0');
      assert.equal(url.searchParams.get('album_audio_id'), '32255261');
      assert.equal(url.searchParams.get('album_id'), '983991');
      assert.equal(url.searchParams.get('hash'), hash.toLowerCase());
      assert.equal(url.searchParams.get('dfid'), 'test-device');
      return { data: url.searchParams.get('quality') === '320' ? { ...standard, fileHead: 1 } : standard };
    }, ['userservice.kugou.com', 'trackercdn.kugou.com', 'm.kugou.com', 'openapi.kugou.com']);
    api.md5 = value => createHash('md5').update(value).digest('hex');
    api.randomHex = () => 'abcdef';
    api.rsaEncrypt = (_key, data, output) => {
      assert.equal(output, 'hex');
      assert.deepEqual(JSON.parse(data), { aes: 'abcdef', uid: credential.userId, token: credential.token });
      return 'encrypted-seed';
    };
    api.aesCbc = (mode, _key, _iv, data) => {
      if (mode === 'encrypt') { assert.ok(JSON.parse(data).uuid); return 'encrypted'; }
      assert.equal(data, 'encoded-registration');
      return JSON.stringify(registration);
    };
    api.setSession(JSON.stringify({ source: 'kugou', auth: credential }));
    const prepare = (excludedQualities = []) => run('prepare', { trackId, supportedFormats: ['mp3'], excludedQualities });
    assert.deepEqual(prepare().candidates, [{ quality: '128k', format: 'mp3', urls: ['https://cdn.example.org/full.mp3'],
      offline: false, accountScoped: true }]);
    assert.deepEqual(requests.map(r => new URL(r.url).searchParams.get('quality')), [null, null, null, '320', '128']);
    standard = { status: 1, fileHead: 1, url: ['https://cdn.example.org/clip.mp3'] };
    assert.match(prepare().userMessage, /完整音频.*其他版本/);
    standard = { ...full, is_free_part: 1 };
    assert.equal(prepare().httpError, 403);
    standard = { ...full, fileSize: 0 };
    assert.equal(prepare().httpError, 403);
    standard = { ...full, timeLength: 30 };
    assert.equal(prepare().httpError, 403);
    standard = { ...full, fileHead: 0, timeLength: 0 };
    assert.equal(prepare().httpError, 403);
    assert.equal(requests.filter(r => new URL(r.url).hostname === 'userservice.kugou.com').length, 1);
    const publicFull = { ...full, albumid: 983991, errcode: 0, privilege: 0, pay_type: 0, fail_process: 0,
      url: 'https://cdn.example.org/public.mp3' };
    const publicCandidate = { quality: '128k', format: 'mp3', urls: [publicFull.url], offline: false };
    publicInfo = publicFull;
    const beforePublicFallback = requests.length;
    assert.deepEqual(prepare().candidates, [publicCandidate]);
    assert.deepEqual(requests.slice(beforePublicFallback).map(r => new URL(r.url).pathname),
      ['/app/i/getSongInfo.php', '/v5/url', '/v5/url']);
    standard = { status: 0, error_code: '0', errcode: '20017' };
    assert.equal(prepare().httpError, 401);
    api.set('kugouPlaybackDevice', null);
    registration = { status: 1, data: {} };
    const beforeFailedRegistration = requests.length;
    assert.deepEqual(prepare().candidates, [publicCandidate]);
    assert.deepEqual(requests.slice(beforeFailedRegistration).map(r => new URL(r.url).hostname),
      ['userservice.kugou.com', 'userservice.kugou.com', 'm.kugou.com']);
    assert.equal(prepare(['128k']).httpError, 502);
    publicInfo = { ...publicFull, fileHead: 1 };
    assert.equal(prepare().httpError, 502);
    publicInfo = { ...publicFull, album_audio_id: 32255262 };
    assert.equal(prepare().httpError, 502);
    assert.match(prepare().userMessage, /设备注册/);
  });

  test('KuGou tries KRC on capable hosts and falls back to LRC', () => {
    const trackId = 'audio:32255261:1E54C9C01C9DFC5C68F743368F353711';
    const { run, api, requests } = runtime(({url}) => {
      const request = new URL(url);
      if (request.pathname === '/search') return { data: { candidates: [{ id: '1', accesskey: 'lyric-fixture' }] } };
      return { data: { content: request.searchParams.get('fmt') === 'krc' ? 'encoded-krc' : 'WzAwOjAxLjAwXURlbW8=' } };
    }, ['lyrics.kugou.com']);
    const words = [{ startMs: 1000, text: 'Demo', durationMs: 400 }];
    api.parseKrc = content => {
      assert.equal(content, 'encoded-krc');
      return [{ startMs: 1000, text: 'Demo', words }];
    };
    assert.deepEqual(run('lyrics', { trackId }).lines[0].words, words);
    api.parseKrc = () => [];
    assert.deepEqual(run('lyrics', { trackId }).lines, [{ startMs: 1000, text: 'Demo' }]);
    assert.deepEqual(requests.map(r => new URL(r.url).searchParams.get('fmt')), [null, 'krc', null, 'krc', 'lrc']);
  });

  test('KuGou allows a public MV, explains denied audio, and preserves directory links when playInfo omits them', () => {
    const hash = '1E54C9C01C9DFC5C68F743368F353711';
    const mvHash = '15F8A92B5A868CA0B087E67ECE9442DC';
    const recordingId = '32255261';
    const title = '谁明浪子心';
    const base = { errcode: 0, hash, album_audio_id: Number(recordingId), songName: title, singerName: '王杰' };
    const denied = { ...base, status: 0, privilege: 10, pay_type: 3, fail_process: 12, timeLength: 0, url: '' };
    const allowedAudio = { ...base, status: 1, privilege: 0, pay_type: 0, fail_process: 0, timeLength: 240, fileHead: 100,
      mvhash: '', url: 'https://cdn.example.org/song.mp3', extName: 'mp3' };
    let audio = denied;
    const { run, requests } = runtime(({url}) => {
      const request = new URL(url);
      if (request.pathname === '/song_search_v2') return { data: { status: 1, data: { total: 1, lists: [{
        FileHash: hash, MixSongID: recordingId, SongName: title, SingerName: '王杰', MvHash: mvHash
      }] } } };
      if (request.pathname === '/app/i/mv.php') {
        assert.equal(request.searchParams.get('hash'), mvHash);
        return { data: { status: 1, errcode: 0, privilege: 0, hash: mvHash,
          mvdata: { sd: { downurl: 'https://cdn.example.org/song.mp4' } } } };
      }
      assert.equal(request.pathname, '/app/i/getSongInfo.php');
      assert.equal(request.searchParams.get('hash'), hash);
      assert.equal(request.searchParams.get('album_audio_id'), recordingId);
      return { data: audio };
    }, [allowed, 'm.kugou.com']);
    const { songs: [recording] } = run('search', { text: title });
    const [mv] = recording.relatedMvs;
    assert.equal(run('prepare', { trackId: mv.trackId, supportedFormats: ['mp4'] }).candidates[0].format, 'mp4');
    const trackId = recording.trackId;
    for (const entry of ['trackDetails', 'prepare']) {
      const result = run(entry, { trackId, supportedFormats: ['mp3'] });
      assert.equal(result.httpError, 403);
      assert.match(result.userMessage, /游客.*完整音频/);
      assert.equal(result.candidates, undefined);
    }
    audio = allowedAudio;
    assert.equal(run('trackDetails', { trackId }).relatedMvs, undefined);
    assert.equal(run('prepare', { trackId, supportedFormats: ['mp3'] }).candidates[0].format, 'mp3');
    audio = { ...allowedAudio, authors: [{ author_id: 2725, author_name: '王杰' }],
      trans_param: { songname_suffix: '(Live)' } };
    const beforeLiveDetails = requests.length;
    const liveDetails = run('trackDetails', { trackId });
    assert.equal(liveDetails.playability, 'full');
    assert.equal(liveDetails.accompanimentPending, false);
    assert.equal(liveDetails.accompaniment, undefined);
    assert.equal(requests.length, beforeLiveDetails + 1);
    audio = { ...allowedAudio, mvhash: mvHash, freeTrialInfo: { end: 30 } };
    assert.equal(run('trackDetails', { trackId }).relatedMvs[0].trackId, mv.trackId);
    assert.match(run('prepare', { trackId }).userMessage, /游客.*完整音频/);
  });

  test('singer directory sends region type and preserves sextype, pagination and name searches', () => {
    const { run, requests } = runtime(({url}) => {
      const params = new URL(url).searchParams;
      const page = Number(params.get('page'));
      const region = params.get('type');
      const sextype = params.get('sextype');
      const row = (singerid, singername) => ({ singerid, singername });
      return { data: { status: 1, data: page ? {
        total: 3177558,
        info: Array.from({ length: 100 }, (_, index) => row((page - 1) * 100 + index, `${region}-${sextype}-${index}`))
      } : [row(1, '周杰伦')] } };
    }, ['mobilecdn.kugou.com']);
    const singers = (input) => run('singers', { offset: 0, limit: 30, ...input });
    for (const [filter, region, sextype] of [
      [{}, '0', '0'], [{ area: '华语' }, '1', '0'], [{ area: '欧美' }, '2', '0'],
      [{ type: '男' }, '0', '1'], [{ type: '女' }, '0', '2'], [{ type: '组合' }, '0', '3'],
      [{ area: '欧美', type: '女' }, '2', '2']
    ]) {
      const result = singers(filter);
      const url = new URL(requests.at(-1).url);
      assert.equal(url.pathname, '/api/v3/singer/list');
      assert.equal(url.searchParams.get('type'), region);
      assert.equal(url.searchParams.get('sextype'), sextype);
      assert.equal(url.searchParams.has('area'), false);
      assert.equal(result.total, 3177558);
      assert.equal(result.singers.length, 30);
      assert.equal(result.singers[0].name, `${region}-${sextype}-0`);
    }
    const later = singers({ area: '欧美', offset: 90 });
    assert.deepEqual(later.singers.map((row) => Number(row.singerId)), Array.from({ length: 30 }, (_, i) => 90 + i));
    assert.equal(new URL(requests.at(-1).url).searchParams.get('page'), '2');
    assert.equal(new URL(requests.at(-1).url).searchParams.get('type'), '2');
    assert.equal(singers({ query: '周杰伦', area: '欧美', type: '女', purpose: 'searchCards' }).singers[0].name, '周杰伦');
    const search = new URL(requests.at(-1).url);
    assert.equal(search.pathname, '/api/v3/search/singer');
    assert.deepEqual([...search.searchParams], [['keyword', '周杰伦']]);
  });

  test('song portraits reuse singer wall photos by ID and look up an exact singer on a cold cache', () => {
    const photo = 'https://imge.kugou.com/stdmusic/{size}/singer.jpg';
    const image = photo.replace('{size}', '240');
    const singer = { singerid: 2725, singername: '王杰' };
    const { run, requests, values } = runtime(({ url }) => {
      const request = new URL(url);
      if (request.pathname.endsWith('/singer/list')) return { data: { status: 1, data: { total: 1, info: [{ ...singer, imgurl: photo }] } } };
      if (request.pathname.endsWith('/search/singer')) return { data: { status: 1, data: [singer] } };
      assert.match(request.pathname, /\/singer\/info$/);
      assert.equal(request.searchParams.get('singerid'), '2725');
      return { data: { status: 1, data: { ...singer, imgurl: photo } } };
    }, ['mobilecdn.kugou.com']);
    assert.equal(run('singers', { offset: 0, limit: 1 }).singers[0].image, image);
    assert.equal(run('singers', { query: '王杰', offset: 0, limit: 1 }).singers[0].image, image);
    assert.equal(requests.length, 2);
    values.delete('singerPortraits');
    assert.equal(run('singers', { query: '王杰', offset: 0, limit: 1 }).singers[0].image, image);
    assert.match(new URL(requests.at(-1).url).pathname, /\/singer\/info$/);
  });

  test('singer portrait lookup leaves singer results usable when photos are ambiguous or unavailable', () => {
    let ambiguous = true;
    const singer = { singerid: 2725, singername: '王杰' };
    const { run, requests } = runtime(({ url }) => {
      if (new URL(url).pathname.endsWith('/search/singer')) return { data: { status: 1,
        data: ambiguous ? [singer, { ...singer, singerid: 2726 }] : [singer] } };
      return { status: 502 };
    }, ['mobilecdn.kugou.com']);
    const lookup = () => run('singers', { query: '王杰', offset: 0, limit: 2 }).singers;
    assert.deepEqual(lookup().map(row => row.singerId), ['2725', '2726']);
    assert.equal(requests.length, 1);
    ambiguous = false;
    assert.deepEqual(lookup(), [{ singerId: '2725', name: '王杰' }]);
    assert.equal(requests.length, 3);
  });
}
test('installed adapter address and server handle cannot route a guest request', () => {
  const { run, requests, api } = runtime(() => ({ status: 429, retryAfter: '9' }));
  const page = run('settings', { event: null, values: {} });
  assert.equal(
    page.children.some((x) => x.type === 'input' || /适配服务|保存服务地址/.test(x.text)),
    false
  );
  assert.equal(requests.length, 0);
  assert.equal(api.getSession(), oldHandle);
  const result = run('search', { text: '晴天', limit: 3, cursor: null });
  assert.equal(result.httpError, 429);
  assert.equal(result.retryAfter, '9');
  assert.equal(requests.length, 1);
  assert.ok(!manifest.capabilities.includes('localNetwork'));
});
if (slug === 'kugou') {
  test('KuGou signs Passport requests and saves only confirmed account state', () => {
    const { createHash } = require('node:crypto');
    const md5 = (value) => createHash('md5').update(value).digest('hex');
    const install = 'sandbox-install';
    const token = 'private-login-fixture';
    let key = 'fixture-1', poll = { status: 1 }, networkStatus = 200;
    const { run, api, values, requests } = runtime((spec) => {
      const url = new URL(spec.url);
      assert.equal(spec.httpsOnly, true);
      assert.equal(spec.maxResponseBytes, 65536);
      assert.deepEqual(spec.headers, {});
      assert.ok(!spec.url.includes(token));
      const params = url.searchParams;
      const signature = params.get('signature');
      params.delete('signature');
      const salt = 'NVPh5oo715z5DIWAeQlhMDsWXXQV4hwt';
      assert.equal(signature, md5(salt + [...params].map(row => row.join('=')).sort().join('') + salt));
      assert.equal(params.get('mid'), BigInt('0x' + md5(md5(install))).toString());
      assert.equal(params.get('srcappid'), '2919');
      if (url.pathname === '/v2/qrcode') {
        assert.equal(params.get('appid'), '1001');
        assert.equal(params.get('qrcode_txt'), 'https://h5.kugou.com/apps/loginQRCode/html/index.html?appid=1005&');
        return { data: { status: 1, data: { qrcode: key } } };
      }
      assert.equal(url.pathname, '/v2/get_userinfo_qrcode');
      assert.equal(params.get('appid'), '1005');
      assert.equal(params.get('qrcode'), key);
      assert.match(params.get('dev'), /^[0-9A-F]{10}$/);
      return { status: networkStatus, data: { status: 1, data: poll } };
    }, ['login-user.kugou.com']);
    api.md5 = md5;
    values.set('directDevice', install);
    const page = event => run('settings', { event });
    const begin = () => page('start').children.find(row => row.action?.startsWith('poll-')).action;
    const guest = page(null);
    assert.deepEqual(run('getAccount', {}), { account: null });
    assert.equal(guest.openAction, 'start');
    assert.ok(guest.children.some(row => row.type === 'button' && row.action === guest.openAction));
    assert.ok(!guest.children.some(row => row.style === 'segments'));
    assert.equal(requests.length, 0);
    assert.ok(manifest.capabilities.includes('secureSession'));
    assert.ok(!manifest.capabilities.includes('webSocket'));
    const first = begin();
    const active = page(null);
    assert.equal(active.children[0].type, 'qr');
    assert.ok(!active.children.some(row => row.style === 'segments'));
    assert.equal(page('start').pollAction, first);
    assert.equal(requests.length, 1);
    assert.equal(page(null).children.find(row => row.type === 'qr').value,
      'https://h5.kugou.com/apps/loginQRCode/html/index.html?qrcode=fixture-1');
    page(first);
    assert.equal(JSON.parse(api.getSession()).auth, undefined);
    poll = { status: 2 };
    const scanned = page(first);
    assert.equal(scanned.pollAction, first);
    assert.equal(scanned.children.find(row => row.type === 'qr').caption, '酷狗音乐 App 扫码');
    assert.ok(!scanned.children.some(row => row.type === 'label'));
    networkStatus = 429;
    assert.equal(page(first).actionResult.status, 'failed');
    assert.equal(JSON.parse(api.getSession()).pending.key, key);
    networkStatus = 200;
    poll = { status: 4, userid: '123' };
    assert.equal(page(first).actionResult.status, 'failed');
    assert.equal(JSON.parse(api.getSession()).auth, undefined);
    poll.token = token;
    poll.nickname = '酷狗昵称';
    assert.ok(!JSON.stringify(page(first)).includes(token));
    assert.deepEqual(JSON.parse(api.getSession()).auth, { userId: '123', token, name: '酷狗昵称' });
    assert.deepEqual(run('getAccount', {}), { account: { name: '酷狗昵称' } });
    assert.equal(JSON.parse(api.getSession()).pending, undefined);
    assert.ok(!JSON.stringify([...values]).includes(token));
    key = 'fixture-2';
    const second = begin();
    const before = requests.length;
    page(first);
    assert.equal(requests.length, before);
    poll = { status: 0 };
    page(second);
    assert.equal(JSON.parse(api.getSession()).pending, undefined);
    assert.equal(JSON.parse(api.getSession()).auth.token, token);
    key = 'fixture-3';
    const third = begin();
    const cancel = page(null).children.find(row => row.action?.startsWith('cancel-')).action;
    assert.ok(!page(null).children.some(row => row.action === 'logout'));
    page(cancel);
    page(third);
    assert.equal(JSON.parse(api.getSession()).auth.token, token);
    key = 'fixture-4';
    const fourth = begin();
    assert.deepEqual(run('getAccount', {}), { account: { name: '酷狗昵称' } });
    poll = { status: 4, userid: '456', token: 'new-private-fixture', nickname: '换号后的酷狗昵称' };
    page(fourth);
    assert.deepEqual(run('getAccount', {}), { account: { name: '换号后的酷狗昵称' } });
    page('logout');
    assert.equal(api.getSession(), null);
    assert.deepEqual(run('getAccount', {}), { account: null });
  });
}
if (slug === 'netease' || slug === 'mygo') {
  test('a rejected QR poll displays the platform error and keeps the guest session', () => {
    const { run, api } = runtime((spec) => {
      const route = new URL(spec.url).pathname;
      if (route.endsWith('unikey')) return { data: { code: 200, unikey: 'test_key_12345' } };
      if (route.endsWith('/qrCode')) return { data: { code: 200, data: { qrCode: 'test_key_12345' } } };
      return slug === 'netease' ? { data: { code: 8821 } } : { status: 429 };
    });
    const issued = run('settings', { event: 'start' });
    const poll = issued.children.find((row) => row.action?.startsWith('poll-'));
    const rejected = run('settings', { event: poll.action });
    assert.ok(rejected.children.some((row) => row.type === 'label' && /8821|429/.test(row.text)));
    const pending = JSON.parse(api.getSession());
    assert.equal(pending.auth, undefined);
    pending.pending.until = Date.now() - 1;
    api.setSession(JSON.stringify(pending));
    const expired = run('settings', { event: poll.action });
    assert.ok(expired.children.some((row) => row.type === 'label' && /已过期/.test(row.text)));
    assert.ok(expired.children.every((row) => row.type !== 'qr'));
    assert.equal(api.getSession(), null);
  });
}
if (slug === 'mygo') {
  test('a recording can have VIP audio, an audition and a separately authorized public MV', () => {
    const md5 = data => require('node:crypto').createHash('md5').update(data).digest('hex');
    const recording = { id: 152958, songName: '谁明浪子心', artist: '王杰', duration: 301, vid: 8246375, mvduration: 289 };
    const trackId = 'mv:8246375:152958';
    const mediaUrl = 'https://media.example.test/wang-jie.mp4';
    let feeType = 0;
    let duration = 289;
    let streamDuration = 0;
    let auditionLength = 29;
    const { run, api, requests } = runtime((spec) => {
      const url = new URL(spec.url);
      if (url.pathname === '/api/search/music/list') {
        return { data: { code: 200, data: { resultList: [recording], total: 1 } } };
      }
      if (url.pathname === '/api/service/music/info') {
        assert.equal(url.searchParams.get('musicId'), '152958');
        if (spec.headers.plat === 'android') {
          assert.equal(spec.headers.token, 'signed-in-test-token');
          return { data: { code: 20012, msg: '歌曲已下线' } };
        }
        assert.equal(spec.headers.plat, 'win');
        assert.equal(spec.headers.ver, '1.1.7');
        assert.equal(spec.headers.channel, 'W1');
        assert.equal(spec.headers.devid, api.get('directDevice'));
        return { data: { code: 200, data: recording } };
      }
      if (url.pathname.startsWith('/api/play/music/v2/')) {
        assert.equal(spec.headers.plat, 'win');
        assert.equal(spec.headers.token, 'signed-in-test-token');
        assert.equal(url.searchParams.get('musicId'), '152958');
        assert.equal(url.searchParams.get('uid'), '123');
        assert.equal(url.searchParams.get('token'), 'signed-in-test-token');
        if (url.pathname.endsWith('/audioUrl')) {
          assert.equal(url.searchParams.get('format'), 'mp3');
          return { data: streamDuration ? { code: 200, data: {
            musicId: 152958, duration: streamDuration, format: 'mp3', bitrate: Number(url.searchParams.get('br')),
            audioHttpsUrl: 'https://media.example.test/wang-jie.mp3'
          } } : { code: 20018, msg: '没有解锁付费歌曲' } };
        }
        assert.equal(url.pathname, '/api/play/music/v2/checkRight');
        const signature = url.searchParams.get('sign');
        url.searchParams.delete('sign');
        const chars = url.searchParams.toString().replace(/[^a-z0-9]/gi, '').split('').sort().join('');
        assert.equal(signature, md5('kuwotest' + chars + url.pathname));
        return { data: { code: 200, data: { status: 3, audition: auditionLength ? {
          id: 152958, start: 0, end: auditionLength, https: 'https://media.example.test/preview.mp3'
        } : null } } };
      }
      assert.deepEqual(spec.headers, {});
      if (url.pathname.endsWith('/payType')) {
        assert.equal(url.searchParams.get('vid'), '8246375');
        return { data: { code: 200, data: { feeType } } };
      }
      assert.equal(url.pathname, '/newh5app/mvplay/7/152958');
      return { raw: `<script>window.__NUXT__=(function(a){return {data:[{VideoInfo:{id:152958,source:a,url:"${mediaUrl}",duration:${duration},mv_pay_info:{vid:8246375,fee_type:0,play:0},mv_is_offline:0}}]}}("7"));</script>` };
    }, [allowed, 'm.kuwo.cn']);
    api.md5 = md5;
    api.setSession(JSON.stringify({ source: 'bodian', auth: { uid: '123', token: 'signed-in-test-token' } }));
    const [audio, video] = run('search', { text: '谁明浪子心 王杰', limit: 10 }).songs;
    assert.equal(audio.relatedMvs[0].trackId, trackId);
    assert.equal(video.trackId, trackId);
    const details = run('trackDetails', { trackId: audio.trackId });
    assert.equal(details.trackId, audio.trackId);
    assert.equal(details.relatedMvs[0].trackId, trackId);
    const prepareAudio = () => run('prepare', { trackId: audio.trackId, supportedFormats: ['mp3'] });
    const beforeAudio = requests.length;
    const audioResult = prepareAudio();
    assert.equal(audioResult.httpError, 403);
    assert.equal(audioResult.userMessage, '完整音频需要波点音乐会员或解锁，平台提供 29 秒试听');
    assert.equal(audioResult.candidates, undefined);
    assert.equal(requests.length - beforeAudio, 4);
    auditionLength = 0;
    assert.equal(prepareAudio().userMessage, '完整音频需要波点音乐会员或解锁');
    streamDuration = 29;
    assert.equal(prepareAudio().httpError, 403);
    streamDuration = 301;
    assert.deepEqual(prepareAudio().candidates.map(result => result.quality), ['320k', '128k']);

    const prepare = (id = trackId) => run('prepare', { trackId: id, supportedFormats: ['mp4'] });
    const beforeVideo = requests.length;
    assert.deepEqual(prepare(), { candidates: [{ quality: 'mp4', format: 'mp4', urls: [mediaUrl], offline: false }] });
    const videoCatalog = requests[beforeVideo + 1];
    assert.equal(new URL(videoCatalog.url).searchParams.get('uid'), '-1');
    assert.equal(videoCatalog.headers.token, undefined);
    assert.equal(prepare('mv:8246376:152958').httpError, 404);
    feeType = 2;
    assert.equal(prepare().httpError, 403);
    assert.ok(requests.at(-1).url.includes('/payType'));
    feeType = 0;
    duration = 222;
    assert.equal(prepare().httpError, 403);
  });
}
if (slug === 'netease') {
  test('uses the PC EAPI QR protocol for issuance and polling, with challenge-scoped cookies', () => {
    const key = 'pc-test_key_12345';
    let deviceId, polls = 0;
    const { run, api, requests } = runtime((spec) => {
      const url = new URL(spec.url);
      assert.equal(url.origin, 'https://interfacepc.music.163.com');
      assert.equal(url.search, '');
      assert.equal(spec.httpsOnly, true);
      assert.equal(spec.method, 'POST');
      assert.equal(spec.bodyFormat, 'form');
      const cipherText = new URLSearchParams(spec.body).get('params');
      assert.match(cipherText, /^(?:[0-9A-F]{32})+$/);
      const decipher = createDecipheriv('aes-128-ecb', 'e82ckenh8dichen8', null);
      const plain = Buffer.concat([decipher.update(cipherText, 'hex'), decipher.final()]).toString('utf8');
      const [uri, json, digest] = plain.split('-36cd479b6b5-');
      assert.equal(url.pathname, uri.replace(/^\/api\//, '/eapi/'));
      assert.equal(digest, md5(`nobody${uri}use${json}md5forencrypt`));
      const payload = JSON.parse(json);
      assert.equal(payload.type, 3);
      assert.equal(payload.e_r, false);
      const header = Object.fromEntries(spec.headers.Cookie.split('; ').map((field) => {
        const [name, value] = field.split('=');
        return [name, decodeURIComponent(value)];
      }));
      assert.deepEqual(header, payload.header);
      assert.equal(header.os, 'pc');
      assert.equal(header.MUSIC_U, undefined);
      if (uri === '/api/login/qrcode/unikey') {
        assert.equal(header.NMTID, undefined);
        assert.match(header.deviceId, /^[a-f0-9]{32}$/);
        assert.equal(payload.key, undefined);
        deviceId = header.deviceId;
        return { data: { code: 200, unikey: key }, cookies: ['NMTID=issued-device; Secure; HttpOnly'] };
      }
      assert.equal(uri, '/api/login/qrcode/client/login');
      assert.equal(payload.key, key);
      assert.equal(header.deviceId, deviceId);
      assert.equal(header.NMTID, polls ? 'updated-device' : 'issued-device');
      polls++;
      if (polls === 1) return { data: { code: 801 }, cookies: ['NMTID=updated-device; Secure; HttpOnly'] };
      if (polls === 2) return { data: { code: 802 } };
      if (polls === 3) return { data: { code: 803 } };
      return { data: { code: 803, profile: { nickname: '新账号' } }, cookies: ['MUSIC_U=new-fixture; Secure'] };
    });
    const previous = { cookie: 'old-fixture', name: '原账号' };
    api.setSession(JSON.stringify({ source: 'netease', auth: previous, pending: { key, until: Date.now() + 60000, attempt: 'legacy' } }));
    const settings = (event) => run('settings', { event });
    assert.ok(settings('poll-legacy').children.some((row) => /已过期/.test(row.text)));
    assert.equal(requests.length, 0);
    const page = settings('start');
    assert.equal(page.children[0].value, `https://music.163.com/login?codekey=${key}`);
    assert.equal(settings(page.pollAction).actionResult, undefined);
    assert.equal(settings(page.pollAction).actionResult, undefined);
    assert.equal(settings(page.pollAction).actionResult.status, 'failed');
    assert.deepEqual(JSON.parse(api.getSession()).auth, previous);
    const confirmed = settings(page.pollAction);
    assert.equal(confirmed.pollAction, undefined);
    assert.ok(!JSON.stringify(confirmed).includes('new-fixture'));
    assert.deepEqual(JSON.parse(api.getSession()).auth, { cookie: 'new-fixture', name: '新账号' });
  });
  test('reports upstream verification consistently in discovery, media and QR polling', () => {
    const { run } = runtime((spec) => {
      const route = new URL(spec.url).pathname;
      if (route.endsWith('/unikey')) return { data: { code: 200, unikey: 'test_key_12345' } };
      if (route.endsWith('/mv/detail')) return { data: { code: 200, data: { brs: [{ br: 720 }] } } };
      return { data: { code: -462, message: '请完成验证操作' } };
    });
    const message = '网易云要求完成验证（-462）';
    const search = run('search', { text: '卡农', cursor: null, limit: 4 });
    assert.equal(search.httpError, 403);
    assert.equal(search.message, message);
    for (const trackId of ['audio:478507889', 'mv:5283176']) {
      const result = run('prepare', { trackId, supportedFormats: ['mp3', 'mp4'], excludedQualities: [] });
      assert.equal(result.httpError, 403);
      assert.equal(result.message, message);
    }
    const page = run('settings', { event: 'start' });
    const poll = page.children.find((row) => row.action?.startsWith('poll-'));
    const rejected = run('settings', { event: poll.action });
    assert.equal(rejected.actionResult.message, message);
    assert.ok(rejected.children.some((row) => row.type === 'label' && row.text === message));
  });
}
test(
  'only a confirmed current platform challenge changes the TV account',
  { skip: !['mygo', 'netease'].includes(slug) },
  () => {
    const ne = slug === 'netease';
    const nickname = ne ? '云音乐昵称' : '波点昵称';
    let polls = 0;
    const { run, api, values, requests } = runtime((spec) => {
      const url = new URL(spec.url);
      if (url.pathname.endsWith('unikey')) return { data: { code: 200, unikey: 'issued_key_12345' } };
      if (url.pathname.endsWith('qrCode'))
        return { data: { code: 200, data: { qrCode: 'issued_key_12345' } } };
      if (url.pathname.endsWith('/users/login'))
        return { data: { code: 200, data: { id: '123', token: 'issued-access', userInfo: { nickname } } } };
      if (url.pathname.endsWith('/nuser/account/get')) {
        assert.equal(spec.headers.Cookie, 'MUSIC_U=issued-access');
        return { data: { code: 200, profile: { nickname } } };
      }
      if (url.pathname.endsWith('/users/pub/123')) return { data: { code: 200, data: { nickname } } };
      polls++;
      return ne
        ? {
            data: { code: polls === 1 ? 801 : 803 },
            cookies: ['MUSIC_U=issued-access; Secure; HttpOnly', 'other=ignore']
          }
        : { data: { code: 200, data: { status: polls === 1 ? 1 : 3 } } };
    });
    function event(action, closing) {
      return run('settings', { event: action, values: {}, closing });
    }
    const guest = event(null);
    assert.deepEqual(run('getAccount', {}), { account: null });
    assert.equal(guest.openAction, 'start');
    assert.ok(guest.children.some(row => row.type === 'button' && row.action === guest.openAction));
    assert.ok(!guest.children.some(row => row.style === 'segments'));
    const first = event('start'),
      old = first.children.find((x) => x.key?.startsWith('poll-')).action;
    assert.equal(first.children[0].type, 'qr');
    assert.equal(first.children[0].caption, (ne ? '网易云音乐' : '波点音乐') + ' App 扫码');
    assert.ok(!first.children.some(row => row.style === 'segments'));
    const closed = event(first.closeAction, true);
    assert.equal(closed.pollAction, undefined);
    assert.equal(api.getSession(), null);
    const reopened = event(null);
    assert.equal(reopened.openAction, 'start');
    const current = event(reopened.openAction),
      action = current.children.find((x) => x.key?.startsWith('poll-')).action;
    assert.notEqual(action, old);
    assert.equal(event(first.closeAction, true).pollAction, action);
    event(old);
    assert.equal(requests.length, 2);
    event(action);
    assert.equal(JSON.parse(api.getSession()).auth, undefined);
    event(action);
    assert.ok(JSON.parse(api.getSession()).auth);
    const before = requests.length;
    assert.deepEqual(run('getAccount', {}), { account: { name: nickname } });
    assert.equal(requests.length, before);
    const legacy = JSON.parse(api.getSession());
    delete legacy.auth.name;
    api.setSession(JSON.stringify(legacy));
    assert.deepEqual(run('getAccount', {}), { account: { name: nickname } });
    assert.deepEqual(JSON.parse(api.getSession()), legacy);
    assert.ok(!JSON.stringify([...values]).includes('issued-access'));
    event('logout');
    assert.equal(api.getSession(), null);
    assert.deepEqual(run('getAccount', {}), { account: null });
  }
);
