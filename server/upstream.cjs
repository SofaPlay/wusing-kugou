'use strict';
const { randomBytes, randomUUID } = require('node:crypto');
const { HttpError, kugouErrorCode, kugouLoginExpired } = require('./common.cjs');

async function startUpstream() {
  process.env.platform = 'android';
  const api = require('kugoumusicapi');
  const { calculateMid, cryptoMd5 } = require('kugoumusicapi/util');

  function createGuest() {
    const guid = cryptoMd5(randomUUID());
    return { KUGOU_API_GUID: guid, KUGOU_API_MID: calculateMid(guid), KUGOU_API_DEV: randomBytes(5).toString('hex').toUpperCase() };
  }

  function upstreamError(error, authenticated) {
    const wire = error.response || error.body?.msg?.response;
    const status = Number(wire?.status ?? error.status);
    const body = wire?.data ?? error.body;
    const code = kugouErrorCode(body);
    const retry = wire?.headers?.['retry-after'] ?? error.headers?.['retry-after'];
    const expired = authenticated && (status === 401 || kugouLoginExpired(code));
    return new HttpError(expired ? 401 : status >= 400 && status <= 599 ? status : 502,
      expired ? '酷狗登录已过期，请重新扫码' : '酷狗音乐上游请求失败',
      retry === undefined ? undefined : String(retry), code && /^-?\d{1,10}$/.test(String(code)) ? code : undefined);
  }

  async function call(method, input, session) {
    let timer;
    try {
      const credential = session.auth?.cookie || {};
      const response = await Promise.race([
        api[method]({ ...input, cookie: { ...session.guest, ...credential } }),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new HttpError(504, '酷狗音乐上游超时')), 7200); timer.unref(); })
      ]);
      if (!response || response.status !== 200) throw upstreamError(response || {}, Boolean(session.auth));
      if (!response.body || typeof response.body !== 'object') throw new HttpError(502, '酷狗音乐响应格式异常');
      return response.body;
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw upstreamError(error, Boolean(session.auth));
    } finally { clearTimeout(timer); }
  }

  async function publicAudioInfo(audioId, hash) {
    const url = new URL('https://m.kugou.com/app/i/getSongInfo.php');
    url.search = new URLSearchParams({ cmd: 'playInfo', album_audio_id: audioId, hash });
    const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(7200) });
    if (response.status === 429) throw new HttpError(429, '酷狗音乐请求过于频繁', response.headers.get('retry-after') ?? undefined);
    if (!response.ok) throw new HttpError(502, '酷狗公开音频查询失败');
    return response.json();
  }

  return { call, createGuest, publicAudioInfo };
}

module.exports = { startUpstream };
