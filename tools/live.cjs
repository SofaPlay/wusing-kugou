'use strict';

const { performance } = require('node:perf_hooks');
const { spawn } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const source = require('../package.json').name;
const qq = source === 'wusing-qqmusic';
const address = (process.env.ADAPTER_BASE_URL || `http://127.0.0.1:${qq ? 8781 : 8782}`).replace(/\/$/, '');
let handle;
let maxBytes = 0;

async function call(method, input, summarize = () => ({})) {
  const start = performance.now();
  const response = await fetch(address + '/v1/call', {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...(handle ? { Authorization: `Bearer ${handle}` } : {}) },
    body: JSON.stringify({ method, input }), signal: AbortSignal.timeout(18000)
  });
  const bytes = Buffer.from(await response.arrayBuffer());
  maxBytes = Math.max(maxBytes, bytes.length);
  const data = JSON.parse(bytes);
  const errors = response.ok ? {} : data;
  console.log(JSON.stringify({ method, status: response.status, ms: Math.round(performance.now() - start), bytes: bytes.length,
    ...errors, ...(response.ok ? summarize(data) : {}) }));
  return data;
}

const songs = data => ({ rows: data.songs?.length, more: data.hasMore, distinct: new Set(data.songs?.map(row => row.id).filter(Boolean)).size });
const media = data => ({ candidates: data.candidates?.map(row => ({ quality: row.quality, format: row.format, urls: row.urls.length, offline: row.offline })) });

async function decode(result, kind, expectedDurationMs = null) {
  if (!process.env.FFMPEG_BIN || !result.candidates?.length) return false;
  const highest = result.candidates[0];
  for (let index = 0; index < highest.urls.length; index++) {
    const args = ['-nostdin', '-v', 'error', '-xerror', '-progress', 'pipe:1', '-i', highest.urls[index]];
    if (kind === 'mv') args.push('-map', '0:v:0');
    args.push('-map', '0:a:0', '-f', 'null', '-');
    const verification = await new Promise(resolve => {
      const child = spawn(process.env.FFMPEG_BIN, args, { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
      const deadline = setTimeout(() => child.kill(), 60000);
      let lastMs = 0;
      let pending = '';
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', chunk => {
        pending += chunk;
        const lines = pending.split('\n');
        pending = lines.pop();
        for (const line of lines) {
          const time = /^out_time_(?:us|ms)=(\d+)\s*$/.exec(line);
          if (time) lastMs = Math.max(lastMs, Math.round(Number(time[1]) / 1000));
        }
      });
      child.once('error', () => { clearTimeout(deadline); resolve({ failed: true, lastMs }); });
      child.once('close', code => {
        clearTimeout(deadline);
        const wrongDuration = expectedDurationMs != null && Math.abs(expectedDurationMs - lastMs) > 2000;
        resolve({ failed: code !== 0 || wrongDuration, lastMs });
      });
    });
    console.log(JSON.stringify({ method: 'decode', kind, quality: highest.quality, mirror: index + 1,
      ...(expectedDurationMs != null ? { expectedDurationMs } : {}), ...verification }));
    if (!verification.failed) return true;
  }
  return false;
}

async function main() {
  handle = (await call('session', { accessPath: 'live-qa', deviceId: 'visitor-qa' })).handle;
  if (!qq && process.argv.includes('--account-audio')) {
    try { await compareAccountAudio(); }
    finally { await call('logout', {}); }
    return;
  }
  await call('sessionStatus', {}, data => ({ authenticated: data.authenticated }));
  const query = { text: '晴天', cursor: null, limit: 20 };
  const output = await call('search', query, songs);
  const next = output.nextCursor ? await call('search', { ...query, cursor: output.nextCursor }, songs) : {};
  const original = output.songs?.find(row => row.mediaType === 'audio' && row.title === '晴天' && row.singer === '周杰伦' && row.durationSeconds === 269);
  const video = [...(output.songs || []), ...(next.songs || [])].find(row => row.mediaType === 'mv' && row.title === '晴天' && row.singer === '周杰伦');
  const artists = await call('singers', { query: '周杰伦', purpose: 'searchCards', offset: 0, limit: 2 }, data => ({ total: data.total, singer: data.singers?.[0]?.singerId }));
  await call('singers', { query: null, offset: 0, limit: 20 }, data => ({ total: data.total, rows: data.singers?.length }));
  if (artists.singers?.[0]) await call('singerSongs', { singerId: artists.singers[0].singerId, cursor: null, limit: 20 }, songs);
  const charts = await call('charts', { cursor: null, limit: 64 }, data => ({ rows: data.charts?.length, more: data.hasMore }));
  if (charts.charts?.length) {
    const chartId = charts.charts.find(row => row.hot)?.chartId || charts.charts[0].chartId;
    const request = { chartId, cursor: null, limit: 20 };
    const first = await call('chartSongs', request, songs);
    if (first.nextCursor) await call('chartSongs', { ...request, cursor: first.nextCursor }, songs);
  }
  if (original) {
    const details = await call('trackDetails', { trackId: original.trackId }, data => ({ trackId: data.trackId,
      playability: data.playability, accompaniment: data.accompaniment && {
        trackId: data.accompaniment.trackId, durationSeconds: data.accompaniment.durationSeconds,
        playability: data.accompaniment.playability, offline: data.accompaniment.offline
      }, relatedMvs: data.relatedMvs?.map(row => row.id), pending: data.accompanimentPending }));
    const input = { trackId: details.accompaniment?.trackId || original.trackId, supportedFormats: ['flac', 'ape', 'mp3', 'm4a'], excludedQualities: [] };
    await call('lyrics', { trackId: input.trackId, cursor: null }, data => ({ lines: data.lines?.length }));
    await decode(await call('prepare', input, media), 'audio');
    const mvTrack = video?.trackId || details.relatedMvs?.[0]?.trackId;
    if (mvTrack) await decode(await call('prepare', { ...input, trackId: mvTrack, supportedFormats: ['mp4'] }, media), 'mv');
  }
  if (!qq && process.argv.includes('--public-audio')) {
    const list = await call('search', { text: '钢琴曲', cursor: null, limit: 10 }, songs);
    const publicTrack = list.songs?.find(row => row.mediaType === 'audio' && row.title === '卡农');
    if (publicTrack) {
      console.log(JSON.stringify({ method: 'publicAudioSample', title: publicTrack.title, durationSeconds: publicTrack.durationSeconds }));
      const playback = await call('prepare', { trackId: publicTrack.trackId, supportedFormats: ['mp3'], excludedQualities: ['320k'] }, media);
      await decode(playback, 'audio');
    }
  }
  const channels = await call('loginChannels', {}, data => ({ channels: data.channels?.map(row => row.id) }));
  if (channels.channels?.length && process.argv.includes('--qr')) {
    const qr = await call('loginStart', { channelId: channels.channels[0].id }, data => ({ qrType: data.qr?.type }));
    if (qr.qr?.type === 'image') {
      const picture = await fetch(qr.qr.value, { signal: AbortSignal.timeout(8000) });
      console.log(JSON.stringify({ method: 'qrImage', status: picture.status, type: picture.headers.get('content-type'), bytes: (await picture.arrayBuffer()).byteLength }));
    }
    if (qr.requestId) {
      await call('loginPoll', { requestId: qr.requestId }, data => ({ state: data.state }));
      await call('loginCancel', { requestId: qr.requestId });
    }
  }
  await call('logout', {});
  console.log(JSON.stringify({ source, maxBusinessResponseBytes: maxBytes }));
}

async function compareAccountAudio() {
  const input = { trackId: 'audio:32255261', supportedFormats: ['mp3'], excludedQualities: ['320k'] };
  const summarize = data => ({ trackId: input.trackId, ...media(data) });
  console.log('游客取址');
  await call('prepare', input, summarize);
  const qr = await call('loginStart', { channelId: 'kugou' }, data => ({ qrType: data.qr?.type }));
  if (!qr.requestId || qr.qr?.type !== 'text') throw Error('无法生成酷狗扫码链接');
  const qrcode = require('node:module').createRequire(require.resolve('kugoumusicapi'))('qrcode');
  console.log(await qrcode.toString(qr.qr.value, { type: 'terminal', small: true }));
  console.log('请用有王杰原版《谁明浪子心》播放权限的酷狗账号扫码并确认。');
  while (Date.now() < qr.expiresAtMillis) {
    await delay(1600);
    const poll = await call('loginPoll', { requestId: qr.requestId }, data => ({ state: data.state }));
    if (poll.state === 'expired') break;
    if (poll.state !== 'confirmed') continue;
    if (!poll.handle) throw Error('酷狗确认扫码后缺少会话句柄');
    handle = poll.handle;
    console.log('账号取址');
    const playback = await call('prepare', input, summarize);
    if (!playback.candidates?.length) throw Error('当前账号未取得该录音的完整音频');
    if (process.env.FFMPEG_BIN) {
      const details = await call('trackDetails', { trackId: input.trackId }, data => ({ durationSeconds: data.durationSeconds }));
      if (!(Number.isFinite(details.durationSeconds) && details.durationSeconds > 0)) throw Error('曲库未返回该录音的完整时长');
      if (!await decode(playback, 'audio', details.durationSeconds * 1000)) throw Error('所有播放地址均未解码到曲库标记的完整时长');
      console.log('已验证账号取址及原版完整时长。');
    } else console.log('已验证账号取址。设置 FFMPEG_BIN 后可验证完整解码时长。');
    return;
  }
  throw Error('二维码已过期，请重新运行账号取址验证');
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
