'use strict';

const { createServer } = require('node:http');
const { MAX_BYTES, token, text, count, offsetOf, HttpError, requireValue, TimedMap, webUrl } = require('./common.cjs');

const QR_TTL = 120000;
const SESSION_TTL = 24 * 60 * 60 * 1000;
const METHODS = new Set(['search', 'versions', 'singers', 'singerSongs', 'charts', 'chartSongs', 'trackDetails', 'lyrics', 'prepare']);
const DIRECTORY = new Map([['search', 'songs'], ['versions', 'songs'], ['singerSongs', 'songs'], ['chartSongs', 'songs'], ['charts', 'charts']]);

async function jsonInput(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > 64 * 1024) {
      req.resume();
      throw new HttpError(413, '请求过大');
    }
    chunks.push(chunk);
  }
  let message;
  try { message = JSON.parse(Buffer.concat(chunks)); } catch { throw new HttpError(400, '请求必须是 JSON'); }
  requireValue(message && typeof message.method === 'string' && message.input && typeof message.input === 'object' &&
    !Array.isArray(message.input), '调用必须包含 method 和 input');
  return message;
}

function sortKey(method, input) {
  const keys = Object.keys(input).filter(key => key !== 'offset' && key !== 'cursor' && key !== 'limit').sort();
  return JSON.stringify([method, keys.map(key => [key, input[key]])]);
}

function pageItems(rows, limit) {
  let size = 512;
  let end = 0;
  for (const row of rows) {
    if (end === limit) break;
    size += Buffer.byteLength(JSON.stringify(row)) + 1;
    if (size > MAX_BYTES) break;
    end++;
  }
  if (rows.length && !end) throw new HttpError(502, '上游单条记录超出响应大小限制');
  return [rows.slice(0, end), rows.slice(end)];
}

function createAdapter(provider, { publicBaseUrl, developmentAddress, qaPackage } = {}) {
  if (publicBaseUrl && (!webUrl(publicBaseUrl) || /[?#]/.test(publicBaseUrl))) throw new Error('PUBLIC_BASE_URL 必须是 HTTP(S) 基础地址');
  const sessions = new TimedMap(5000, SESSION_TTL);
  const cursors = new TimedMap(2000, 15 * 60 * 1000);
  const images = new TimedMap(500, QR_TTL);

  function newSession(binding, auth = null, guest = provider.createGuest?.()) {
    const handle = token();
    return sessions.set(handle, { handle, binding, auth, guest, login: null, observations: new TimedMap(150, 5 * 60 * 1000) });
  }

  function getSession(req) {
    const handle = /^Bearer ([\w-]{32})$/.exec(req.headers.authorization || '')?.[1];
    const session = sessions.get(handle);
    if (!session) throw new HttpError(401, '适配会话过期，请重新连接', undefined, 'adapter_session_expired');
    return session;
  }

  async function cancelLogin(session) {
    const qr = session.login;
    session.login = null;
    if (!qr) return;
    images.delete(qr.requestId);
    try { await provider.cancelLogin?.(qr.upstream, session); } catch { /* Upstream QR will expire. */ }
  }

  function lookupCursor(session, cursor, key) {
    const state = cursors.get(cursor);
    requireValue(state && state.owner === session.handle && state.key === key, '分页已失效，请从第一页重试', 409);
    return state;
  }

  function putCursor(session, key, state) {
    const cursor = token();
    cursors.set(cursor, { ...state, key, owner: session.handle });
    return cursor;
  }

  async function directory(session, method, input) {
    const key = sortKey(method, input);
    const state = input.cursor ? lookupCursor(session, input.cursor, key) : { seen: new Set(), stash: [], upstream: null };
    if (state.result) return state.result;
    if (!state.active) state.active = nextPage().finally(() => { state.active = null; });
    return state.active;

    async function nextPage() {
      const seen = new Set(state.seen);
      let stash = state.stash;
      let upstream = state.upstream;
      let singerChoices;
      if (!stash.length) {
        const batch = await provider[method](input, session, upstream);
        upstream = batch.next ?? null;
        singerChoices = batch.singerChoices;
        stash = method === 'chartSongs' ? batch.rows : batch.rows.filter(row => {
          const publicId = typeof row.id === 'string' ? row.id.trim() : '';
          if (!publicId) return true;
          if (seen.has(publicId)) return false;
          seen.add(publicId);
          return true;
        });
      }
      const [rows, remaining] = pageItems(stash, count(input.limit, 20));
      const hasMore = remaining.length > 0 || upstream !== null;
      const nextCursor = hasMore ? putCursor(session, key, { seen, stash: remaining, upstream }) : null;
      state.result = { [DIRECTORY.get(method)]: rows, nextCursor, hasMore, ...(singerChoices?.length ? { singerChoices } : {}) };
      return state.result;
    }
  }

  async function lyrics(session, input) {
    const key = sortKey('lyrics', input);
    const limit = count(input.limit, 100, 150);
    const state = input.cursor ? lookupCursor(session, input.cursor, key) : null;
    if (state?.result) return state.result;
    if (state) {
      if (!state.active) state.active = Promise.resolve().then(() => nextPage(state.lines)).then(result => state.result = result).finally(() => { state.active = null; });
      return state.active;
    }
    return nextPage(await provider.lyrics(input, session));

    function nextPage(lines) {
      const [page, remaining] = pageItems(lines, limit);
      const nextCursor = remaining.length ? putCursor(session, key, { lines: remaining }) : null;
      return { lines: page, nextCursor };
    }
  }

  async function dispatch(method, input, req) {
    if (method === 'session') {
      requireValue(!req.headers.authorization, '创建游客会话不需要旧会话');
      const deviceId = requireValue(text(input.deviceId, 128), '缺少 deviceId');
      const accessPath = requireValue(text(input.accessPath, 128), '缺少 accessPath');
      return { handle: newSession({ deviceId, accessPath }).handle };
    }
    const session = getSession(req);
    if (method === 'sessionStatus') return provider.sessionStatus?.(session) ?? { authenticated: Boolean(session.auth) };
    if (method === 'loginChannels') return { channels: await provider.loginChannels(session) };
    if (method === 'loginStart') {
      await cancelLogin(session);
      const requestId = token();
      const pending = { requestId, expires: Date.now() + QR_TTL };
      session.login = pending;
      const qr = await provider.loginStart(text(input.channelId, 40), session);
      if (session.login !== pending || !sessions.get(session.handle)) {
        await provider.cancelLogin?.(qr.upstream, session);
        throw new HttpError(409, '登录二维码已被替换');
      }
      pending.upstream = qr.upstream;
      let value = qr.value;
      if (qr.type === 'image') {
        images.set(requestId, qr.image);
        const base = requireValue(publicBaseUrl || developmentAddress, '请为 QQ 登录图片配置 PUBLIC_BASE_URL', 503);
        value = base.replace(/\/$/, '') + '/v1/qr/' + requestId;
      }
      return { requestId, qr: { type: qr.type, value }, expiresAtMillis: pending.expires };
    }
    if (method === 'loginPoll') {
      const qr = session.login;
      if (!qr || qr.requestId !== input.requestId || qr.expires < Date.now()) return { state: 'expired' };
      if (!qr.upstream || qr.polling) return { state: 'waiting' };
      qr.polling = true;
      try {
        const result = await provider.loginPoll(qr.upstream, session);
        if (session.login !== qr || !sessions.get(session.handle)) return { state: 'expired' };
        if (result.state === 'expired') {
          await cancelLogin(session);
        }
        if (result.state !== 'confirmed') return { state: result.state };
        requireValue(result.auth, '上游未返回登录会话', 502);
        sessions.delete(session.handle);
        images.delete(qr.requestId);
        return { state: 'confirmed', handle: newSession(session.binding, result.auth, session.guest).handle };
      } finally { qr.polling = false; }
    }
    if (method === 'logout') {
      sessions.delete(session.handle);
      await cancelLogin(session);
      try { await provider.logout?.(session); } catch { /* The previous adapter handle is already revoked. */ }
      return { handle: newSession(session.binding).handle };
    }
    if (method === 'loginCancel') {
      if (session.login?.requestId === input.requestId) await cancelLogin(session);
      return { state: 'expired' };
    }
    requireValue(METHODS.has(method) && typeof provider[method] === 'function', '不支持该调用', 404);
    let result;
    if (DIRECTORY.has(method)) result = await directory(session, method, input);
    else if (method === 'lyrics') result = await lyrics(session, input);
    else if (method === 'singers') result = await provider.singers({ ...input,
      limit: input.limit === 0 ? 0 : count(input.limit, 20, 128), offset: offsetOf(input.offset) }, session);
    else result = await provider[method](input, session);
    requireValue(sessions.get(session.handle), '适配会话已更改', 401);
    return result;
  }

  return createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    try {
      if (qaPackage && req.url === qaPackage.path && (req.method === 'GET' || req.method === 'HEAD')) {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': qaPackage.bytes.length });
        return res.end(req.method === 'GET' ? qaPackage.bytes : undefined);
      }
      if (req.method === 'GET' && req.url === '/healthz') return sendJson(200, { ok: true });
      const imageKey = req.method === 'GET' && /^\/v1\/qr\/([\w-]{32})$/.exec(req.url)?.[1];
      if (imageKey) {
        const image = requireValue(images.get(imageKey), '二维码已过期', 404);
        res.writeHead(200, { 'Content-Type': image.type, 'Content-Length': image.bytes.length });
        return res.end(image.bytes);
      }
      requireValue(req.url === '/v1/call', '找不到接口', 404);
      requireValue(req.method === 'POST', '请使用 POST', 405);
      const { method, input } = await jsonInput(req);
      return sendJson(200, await dispatch(method, input, req));
    } catch (error) {
      const status = error instanceof HttpError ? error.status : 502;
      if (error instanceof HttpError && typeof error.retryAfter === 'string' && /^[\x20-\x7e]{1,128}$/.test(error.retryAfter)) {
        res.setHeader('Retry-After', error.retryAfter);
      }
      return sendJson(status, {
        message: error instanceof HttpError ? error.message : '上游请求失败',
        ...(error instanceof HttpError && error.providerCode !== undefined ? { providerCode: error.providerCode } : {})
      });
    }
    function sendJson(status, result) {
      const bytes = Buffer.from(JSON.stringify(result));
      requireValue(bytes.length <= MAX_BYTES, '响应超出大小限制', 502);
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': bytes.length });
      res.end(bytes);
    }
  });
}

module.exports = { createAdapter };
