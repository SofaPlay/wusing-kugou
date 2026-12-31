/* Shared by the four standalone signed TV packages. Rhino is synchronous. */
function text(value, limit) {
  return String(value == null ? '' : value)
    .trim()
    .slice(0, limit || 200);
}
function array(value) {
  return Array.isArray(value) ? value : [];
}
function numberId(value) {
  return /^[1-9]\d{0,19}$/.test(String(value)) ? String(value) : '';
}
function fail(status, message, userMessage) {
  var error = new Error(message);
  error.httpError = status;
  error.userMessage = userMessage;
  throw error;
}
function parameters(values) {
  return Object.keys(values || {})
    .filter(function (key) {
      return values[key] != null;
    })
    .map(function (key) {
      return encodeURIComponent(key) + '=' + encodeURIComponent(values[key]);
    })
    .join('&');
}
function request(api, url, params, options) {
  options = options || {};
  var query = parameters(params);
  var input = {
    url: url + (query ? '?' + query : ''),
    httpsOnly: url.indexOf('https://') === 0,
    headers: options.headers || {},
    followRedirects: false,
    reportTransientErrors: true
  };
  if (options.maxBytes) input.maxResponseBytes = options.maxBytes;
  if (options.responseEncoding) input.responseEncoding = options.responseEncoding;
  if (options.rawBody != null) {
    input.method = 'POST';
    input.bodyFormat = 'form';
    input.body = options.rawBody;
  } else if (options.body) {
    input.method = 'POST';
    input.bodyFormat = 'json';
    input.body = JSON.stringify(options.body);
  }
  var reply = JSON.parse(api.request(JSON.stringify(input)));
  if (reply.transientError) {
    var error = new Error('上游连接中断');
    error.transientError = true;
    throw error;
  }
  if (reply.status !== 200) {
    var http = new Error('上游返回 HTTP ' + reply.status);
    http.httpError = reply.status >= 400 && reply.status < 600 ? reply.status : 502;
    http.retryAfter = reply.retryAfter;
    throw http;
  }
  return reply;
}
function json(api, url, params, options) {
  return JSON.parse(request(api, url, params, options).body);
}
function guarded(operation) {
  try {
    return operation();
  } catch (e) {
    if (e.transientError) return { transientError: true };
    if (e.httpError) return { httpError: e.httpError, retryAfter: e.retryAfter, message: text(e.message), userMessage: e.userMessage };
    throw e;
  }
}
function web(value) {
  return typeof value === 'string' &&
    /^https?:\/\/[a-z0-9.-]+(?::\d+)?\//i.test(value) &&
    value.length <= 2048
    ? value
    : undefined;
}
function unique(rows, key) {
  var seen = {};
  return rows.filter(function (row) {
    if (!row) return false;
    var id = row[key];
    if (!id) return true;
    if (seen['_' + id]) return false;
    seen['_' + id] = true;
    return true;
  });
}
function names(list) {
  return array(list)
    .map(function (item) {
      return item.name;
    })
    .filter(Boolean)
    .join('、');
}
function cursor(input) {
  if (input.cursor == null) return [0, 0];
  var m = /^(\d{1,7}):(\d{1,4})(?::([A-Za-z0-9_.%~-]{1,180}))?$/.exec(input.cursor);
  if (!m) fail(400, '无效分页位置');
  return [Number(m[1]), Number(m[2]), m[3] || ''];
}
function windowPage(rows, offset, limit, key) {
  var result = { total: rows.length };
  result[key] = rows.slice(offset, offset + limit);
  return result;
}
function page(input, key, load) {
  var pos = cursor(input),
    limit = Math.max(1, Math.min(Number(input.limit) || 20, 128));
  var upstream = load(pos[0]),
    rows = upstream.rows,
    end = pos[1] + limit;
  var next = end < rows.length ? pos[0] + ':' + end : upstream.more ? pos[0] + 1 + ':0' : null;
  var period = upstream.period ? encodeURIComponent(text(upstream.period, 40)) : '';
  if (pos[2] && period !== pos[2]) fail(409, '榜单期次已更新，请重新打开');
  if (next && period) next += ':' + period;
  var result = { hasMore: next !== null, nextCursor: next };
  result[key] = rows.slice(pos[1], end);
  return result;
}
function singerWindow(input, batchSize, load) {
  var start = Math.max(0, Number(input.offset) || 0),
    limit = Math.max(0, Math.min(Number(input.limit) || 0, 128));
  var pos = Math.floor(start / batchSize),
    skip = start % batchSize,
    batch = load(pos),
    total = batch.total;
  if (start >= total) return { singers: [], total: total };
  var rows = batch.rows.slice(skip, skip + limit);
  while (rows.length < Math.min(limit, total - start)) {
    batch = load(++pos);
    if (!batch.rows.length) fail(502, '歌手目录返回不完整');
    rows = rows.concat(batch.rows.slice(0, limit - rows.length));
  }
  return { singers: rows, total: total };
}
function track(kind, id, locator, title, singer) {
  return {
    id: id ? source.namespace + ':' + kind + ':' + id : null,
    trackId: locator,
    mediaType: kind,
    title: text(title),
    singer: text(singer, 160),
    playability: 'unknown',
    offline: false
  };
}
function trackPage(method, input, api) {
  return guarded(function () {
    return page(input, 'songs', function (p) {
      var raw = source.records(method, input, p, api),
        rows = [];
      raw.rows.forEach(function (item, i) {
        var t = source.map(item);
        if (!t || !t.title) return;
        var title = text(t.matchingTitle || t.title).toLowerCase(),
          singer = t.singer.toLowerCase();
        if (input.exactTitle && title !== text(input.text).toLowerCase()) return;
        if (input.singerOnly && singer.indexOf(text(input.text).toLowerCase()) < 0) return;
        if (input.language && t.language && input.language !== t.language) return;
        if (method === 'chartSongs') t.rank = raw.start + i + 1;
        rows.push(t);
        if (method === 'search' || method === 'versions') rows = rows.concat(array(t.relatedMvs));
      });
      return {
        rows: method === 'chartSongs' ? rows : unique(rows, 'trackId'),
        more: raw.more,
        period: raw.period
      };
    });
  });
}
function search(i, a) {
  return trackPage('search', i, a);
}
function versions(i, a) {
  return trackPage('versions', i, a);
}
function singerSongs(i, a) {
  return guarded(function () {
    if (!i.singerId) {
      var matched = source
        .singers({ purpose: 'searchCards', query: i.name, offset: 0, limit: 20 }, a)
        .singers.filter(function (row) {
          return row.name === i.name;
        });
      if (matched.length !== 1)
        return { songs: [], singerChoices: matched, nextCursor: null, hasMore: false };
      i.singerId = matched[0].singerId;
    }
    return trackPage('singerSongs', i, a);
  });
}
function chartSongs(i, a) {
  return trackPage('chartSongs', i, a);
}
function singers(i, a) {
  return guarded(function () {
    return source.singers(i, a);
  });
}
function charts(i, a) {
  return guarded(function () {
    return page(i, 'charts', function () {
      return { rows: source.charts(a), more: false };
    });
  });
}
function trackDetails(i, a) {
  return guarded(function () {
    return source.details(i.trackId, a, i);
  });
}
function lyrics(i, a) {
  return guarded(function () {
    return { lines: i.cursor ? [] : source.lyrics(i.trackId, a), nextCursor: null };
  });
}
function prepare(i, a) {
  return guarded(function () {
    var accepted = array(i.supportedFormats),
      excluded = array(i.excludedQualities);
    var rows = source.media(i.trackId, a, i).filter(function (c) {
      return (
        c &&
        c.urls.length &&
        (!accepted.length || accepted.indexOf(c.format) >= 0) &&
        excluded.indexOf(c.quality) < 0
      );
    });
    if (!rows.length) fail(403, '当前账号或游客未获此媒体的完整播放地址');
    return { candidates: unique(rows, 'quality') };
  });
}
function candidate(quality, format, urls) {
  return {
    quality: String(quality),
    format: String(format).toLowerCase(),
    urls: array(urls).map(web).filter(Boolean).slice(0, 8),
    offline: false
  };
}
var backingSuffix =
  /\s*[(（\[【-]?\s*(?:KTV\s*版|官方版?|原版)?\s*(?:伴奏|伴唱|instrumental|off[ -]?vocal|karaoke)\s*[)）\]】]?\s*$/i;
function setBackingCandidates(track, rows, api, input) {
  if (input.accompanimentMode === 'candidates') {
    track.accompanimentCandidates = unique(rows.filter(function (row) {
      return row && row.trackId !== track.trackId && row.artistIds && row.artistIds === track.artistIds &&
        /伴奏|伴唱|instrumental|karaoke|off[ -]?vocal/i.test(row.title + ' ' + (row.version || ''));
    }), 'trackId').slice(0, 24);
  } else {
    track.accompaniment = paired(track, rows, api);
  }
}
function paired(original, choices, api) {
  if (!original.artistIds || !original.durationSeconds || backingSuffix.test(original.title)) return null;
  var variants = /acoustic|\blive\b|\bdj\b|现场|演唱会|翻唱|升调|降调|片段|串烧|remix/i;
  var matches = unique(
    choices.filter(function (row) {
      return (
        row &&
        original.trackId !== row.trackId &&
        backingSuffix.test(row.title) &&
        !variants.test(original.title + row.title) &&
        original.artistIds === row.artistIds &&
        row.title.replace(backingSuffix, '').toLowerCase() === original.title.toLowerCase() &&
        Math.abs(row.durationSeconds - original.durationSeconds) <= 2
      );
    }),
    'trackId'
  );
  if (matches.length !== 1) return null;
  function times(lines) {
    var result = {};
    lines.forEach(function (line) {
      var k = '_' + line.text.replace(/[\s，。！？、,.!?]/g, '').toLowerCase();
      if (k.length >= 4) result[k] = Object.prototype.hasOwnProperty.call(result, k) ? -1 : line.startMs;
    });
    return result;
  }
  var left = times(source.lyrics(original.trackId, api)),
    right = times(source.lyrics(matches[0].trackId, api));
  var shared = Object.keys(left).filter(function (k) {
    return left[k] >= 0 && right[k] >= 0;
  });
  var stamps = shared
    .map(function (k) {
      return left[k];
    })
    .sort(function (a, b) {
      return a - b;
    });
  var duration = original.durationSeconds * 1000;
  return shared.length >= 5 &&
    stamps[0] <= duration * 0.42 &&
    stamps[stamps.length - 1] >= duration * 0.6 &&
    stamps[stamps.length - 1] - stamps[0] >= duration * 0.4 &&
    shared.every(function (k) {
      return Math.abs(left[k] - right[k]) <= 750;
    })
    ? matches[0]
    : null;
}
function lrc(raw, api, encoding) {
  if (api && typeof api.parseLrc === 'function') return api.parseLrc(String(raw || ''), encoding || 'utf8');
  if (encoding === 'base64') raw = fromBase64(raw);
  var lines = [];
  String(raw || '')
    .split(/\r?\n/)
    .forEach(function (line) {
      var words = text(line.replace(/^(?:\[\d+:\d+(?:[.:]\d+)?\])+/, ''), 512),
        match;
      var times = /\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/g;
      while (words && (match = times.exec(line)) && lines.length < 1500)
        lines.push({
          startMs:
            (Number(match[1]) * 60 + Number(match[2])) * 1000 +
            Number(((match[3] || '') + '000').slice(0, 3)),
          text: words
        });
    });
  return lines.sort(function (a, b) {
    return a.startMs - b.startMs;
  });
}
var alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
function fromBase64(value) {
  var encoded = String(value || '').replace(/[^A-Za-z0-9+/]/g, '');
  if (encoded.length % 4 === 1) encoded = encoded.slice(0, -1);
  if (!encoded) return '';
  var digits = {}, escaped = [], hex = '0123456789abcdef';
  for (var i = 0; i < alphabet.length; i++) digits[alphabet[i]] = i;
  for (var j = 0; j < 256; j++) escaped[j] = '%' + hex[j >> 4] + hex[j & 15];

  // Decode three bytes at a time to keep lyrics within Rhino's instruction budget.
  var bytes = encoded.replace(/(.)(.)(.?)(.?)/g, function (_, first, second, third, fourth) {
    var block = (digits[first] << 18) | (digits[second] << 12) | (digits[third] << 6) | digits[fourth];
    var high = escaped[block >> 16];
    if (!third) return high;
    var middle = escaped[(block >> 8) & 255];
    return fourth ? high + middle + escaped[block & 255] : high + middle;
  });
  try {
    return decodeURIComponent(bytes);
  } catch (e) {
    return '';
  }
}
function toBase64Ascii(raw) {
  var out = '',
    i;
  for (i = 0; i < raw.length; i += 3) {
    var n = (raw.charCodeAt(i) << 16) | ((raw.charCodeAt(i + 1) || 0) << 8) | (raw.charCodeAt(i + 2) || 0);
    out +=
      alphabet[n >>> 18] +
      alphabet[(n >>> 12) & 63] +
      (i + 1 < raw.length ? alphabet[(n >>> 6) & 63] : '=') +
      (i + 2 < raw.length ? alphabet[n & 63] : '=');
  }
  return out;
}
function readState(api) {
  var state;
  try {
    state = JSON.parse(api.getSession() || 'null');
  } catch (ignored) {}
  return state && state.source === source.namespace ? state : { source: source.namespace };
}
function device(api) {
  var value = api.get('directDevice');
  if (!value) {
    value =
      Date.now().toString(16) + Math.random().toString(16).slice(2) + Math.random().toString(16).slice(2);
    api.set('directDevice', value);
  }
  return value;
}
function accountButton(action, label) {
  return { type: 'button', key: action, action: action, text: label };
}
function loginQr(method, value) {
  var caption = method + (/[A-Za-z0-9]$/.test(method) ? ' 扫码' : '扫码');
  return { type: 'qr', text: caption, caption: caption, value: value };
}
function accountName(value) {
  return typeof value === 'string' ? text(value.replace(/[\x00-\x1f\x7f-\x9f]/g, ''), 48) : '';
}
function getAccount(input, api) {
  var auth = readState(api).auth;
  if (!auth) return { account: null };
  var name = accountName(auth.name);
  if (!name && source.lookupAccountName) {
    try { name = source.lookupAccountName(api, auth); }
    catch (error) { if (error.httpError === 401) return { account: null }; }
  }
  return { account: { name: name } };
}
function settings(i, api) {
  if (source.accountSettings) return source.accountSettings(i, api);
  var state = readState(api),
    event = i.event || '',
    feedback = '',
    outcome, pollAction, closeAction = '',
    changed = false;
  if (state.pending && state.pending.until <= Date.now()) {
    delete state.pending;
    changed = true;
    feedback = '二维码已过期，请重新生成';
  }
  try {
    if (event === 'start' && source.start && !state.pending) {
      var pending = source.start(api);
      pending.until = Date.now() + 120000;
      pending.attempt = Math.random().toString(36).slice(2, 14);
      state.pending = pending;
      changed = true;
    } else if (state.pending && event === 'poll-' + state.pending.attempt) {
      var polled = source.poll(api, state.pending);
      if (polled.auth) {
        state.auth = polled.auth;
        delete state.pending;
        feedback = '已登录';
      } else if (polled.expired) {
        delete state.pending;
        feedback = '二维码已过期，请重新生成';
      }
      changed = true;
    } else if (state.pending && event === 'cancel-' + state.pending.attempt) {
      delete state.pending;
      changed = true;
      if (!i.closing) feedback = '已取消扫码';
    } else if (state.auth && !state.pending && event === 'logout') {
      delete state.auth;
      delete state.pending;
      changed = true;
      feedback = '本机已退出账号';
    }
  } catch (err) {
    outcome = { status: 'failed', message: text(err.httpError ? err.message : '暂时无法联系平台，请重试') };
  }
  if (changed) {
    var next = state.auth || state.pending ? JSON.stringify(state) : null;
    if (api.getSession() !== next) api.setSession(next);
  }
  var controls = [], method = source.name + ' App';
  if (state.pending) {
    controls.push(loginQr(method, state.pending.url));
    if (outcome) controls.push({ type: 'label', text: outcome.message });
    pollAction = 'poll-' + state.pending.attempt;
    controls.push(accountButton(pollAction, '检查扫码结果'));
    closeAction = 'cancel-' + state.pending.attempt;
    controls.push(accountButton(closeAction, '取消扫码'));
  } else {
    var name = state.auth && accountName(state.auth.name);
    controls.push({ type: 'label', text: state.auth ? (name ? '已登录 · ' + name : '已登录') : '游客 · 未登录' });
    if (state.auth && source.signedInNotice) controls.push({ type: 'label',
      text: typeof source.signedInNotice === 'function' ? source.signedInNotice(api) : source.signedInNotice });
    if (source.start) controls.push(accountButton('start', method + (state.auth ? '扫码换号' : '扫码')));
    else controls.push({ type: 'label', text: source.accountNotice });
    if (state.auth) controls.push(accountButton('logout', '退出登录'));
  }
  if (outcome && !state.pending) feedback = outcome.message;
  if (feedback) controls.push({ type: 'label', text: feedback });
  var result = { type: 'column', children: controls };
  if (pollAction) result.pollAction = pollAction;
  else if (!event && !state.auth && source.start) result.openAction = 'start';
  if (source.start) result.closeAction = closeAction;
  if (outcome) result.actionResult = outcome;
  return result;
}

var kgPassport = 'https://login-user.kugou.com/v2/';
var kgQrPage = 'https://h5.kugou.com/apps/loginQRCode/html/index.html';
var kgQrKey = /^[A-Za-z0-9_-]{1,320}$/;

// The H5 Passport takes the unsigned MD5 value as a decimal string. Rhino's
// Number cannot represent the full digest as an integer.
function kgDecimalDigest(hex) {
  var digits = [0];
  for (var i = 0; i < hex.length; i++) {
    var carry = parseInt(hex.charAt(i), 16);
    for (var j = 0; j < digits.length; j++) {
      carry += digits[j] * 16;
      digits[j] = carry % 10;
      carry = Math.floor(carry / 10);
    }
    while (carry) {
      digits.push(carry % 10);
      carry = Math.floor(carry / 10);
    }
  }
  return digits.reverse().join('');
}

// Uses the H5 request format already used by the standalone adapter.
function kgPassportRequest(api, route, pending) {
  var install = device(api);
  var params = {
    dfid: '-', mid: kgDecimalDigest(api.md5(api.md5(install))), uuid: '-',
    appid: pending ? 1005 : 1001, clientver: 20489, clienttime: Math.floor(Date.now() / 1000),
    plat: 4, srcappid: 2919
  };
  if (pending) {
    params.qrcode = pending.key;
    params.dev = api.md5(install + ':kugou-passport').slice(0, 10).toUpperCase();
  } else {
    params.type = 1;
    params.qrcode_txt = kgQrPage + '?appid=1005&';
  }
  var salt = 'NVPh5oo715z5DIWAeQlhMDsWXXQV4hwt';
  params.signature = api.md5(salt + Object.keys(params).sort().map(function (name) {
    return name + '=' + params[name];
  }).join('') + salt);
  var response = json(api, kgPassport + route, params, { maxBytes: 64 * 1024 });
  if (Number(response.status) !== 1 || Number(response.error_code || 0) !== 0 || !response.data)
    fail(502, '酷狗未完成扫码请求，请稍后重试');
  return response.data;
}

function kgBeginLogin(api) {
  var key = kgPassportRequest(api, 'qrcode').qrcode;
  if (typeof key !== 'string' || !kgQrKey.test(key)) fail(502, '酷狗未签发有效二维码');
  return { key: key, url: kgQrPage + '?qrcode=' + encodeURIComponent(key) };
}

function kgPollLogin(api, pending) {
  if (typeof pending.key !== 'string' || !kgQrKey.test(pending.key)) return { expired: true };
  var data = kgPassportRequest(api, 'get_userinfo_qrcode', pending);
  switch (String(data.status)) {
    case '0': return { expired: true };
    case '1': return { scanned: false };
    case '2': return { scanned: true };
    case '4':
      var userId = numberId(data.userid), token = data.token;
      if ((typeof data.userid === 'number' && data.userid > 9007199254740991) || !userId ||
          typeof token !== 'string' || !/^[\x21-\x7e]{1,1500}$/.test(token))
        fail(502, '酷狗未返回有效的账号凭据');
      return { auth: { userId: userId, token: token, name: accountName(data.nickname) || accountName(data.username) } };
    default:
      fail(502, '酷狗返回未知扫码状态，请重试');
  }
}

var kgDirectory = 'http://mobilecdn.kugou.com/api/v3/';
function kgDir(api, route, args) {
  var d = json(api, kgDirectory + route, args);
  if (d.status !== 1) fail(502, '酷狗目录返回 ' + (d.errcode || d.error_code));
  return d.data;
}
function kgHash(v) {
  return /^[a-f0-9]{32}$/i.test(String(v || '')) && !/^0+$/.test(v) ? String(v).toUpperCase() : '';
}
function kgCover(v) {
  return web(String(v || '').replace('{size}', '240'));
}
var kgPortraitCacheKey = 'singerPortraits';
function kgCachedPortraits(api) {
  try {
    var now = Date.now();
    return array(JSON.parse(api.get(kgPortraitCacheKey))).filter(function (row) {
      return row && row.expires > now && numberId(row.singerId) && web(row.image);
    });
  } catch (_) {
    return [];
  }
}
function kgRememberPortraits(api, rows) {
  var expires = Date.now() + 24 * 60 * 60 * 1000;
  var portraits = rows.filter(function (row) {
    return numberId(row.singerId) && row.image && row.image.length <= 300;
  }).map(function (row) {
    return { singerId: row.singerId, image: row.image, expires: expires };
  });
  if (!portraits.length) return;
  var value = JSON.stringify(unique(portraits.concat(kgCachedPortraits(api)), 'singerId').slice(0, 64));
  try {
    api.set(kgPortraitCacheKey, value);
  } catch (_) {
    // Keep serving portraits when plugin storage is unavailable or full.
  }
}
function kgSingerNameKey(value) {
  var name = String(value || '');
  if (typeof name.normalize === 'function') name = name.normalize('NFKC');
  return name.replace(/\s+/g, ' ').trim().toLowerCase();
}
function kgFillSingerPortrait(api, singer) {
  var cached = kgCachedPortraits(api).filter(function (row) {
    return row.singerId === singer.singerId;
  })[0];
  if (cached) {
    singer.image = cached.image;
    return;
  }
  try {
    var detail = kgDir(api, 'singer/info', { singerid: singer.singerId });
    if (detail && numberId(detail.singerid) === singer.singerId) {
      singer.image = kgCover(detail.imgurl);
      kgRememberPortraits(api, [singer]);
    }
  } catch (_) {
    // An unavailable portrait does not prevent selecting the singer.
  }
}
function kgSong(r) {
  var hash = kgHash(r.FileHash || r.hash),
    id = numberId(r.MixSongID || r.album_audio_id || r.ID);
  var title = r.SongName || r.songname || r.songName || text(r.filename).split(' - ').slice(1).join(' - ');
  if (!hash || !title) return null;
  var performers =
    r.SingerName ||
    r.singername ||
    r.singerName ||
    array(r.authors)
      .map(function (a) {
        return a.author_name || a.name;
      })
      .filter(Boolean)
      .join('、') ||
    text(r.filename).split(' - ')[0];
  var t = track('audio', id, 'audio:' + (id || '-') + ':' + hash, title, performers);
  var artistIds = array(r.SingerId).concat(
    array(r.authors).map(function (a) {
      return a.author_id || a.id;
    })
  );
  t.artistIds = artistIds.map(numberId).filter(Boolean).sort().join(',') || numberId(r.singerId);
  t.matchingTitle = text(r.OriSongName || title);
  t.version = text(r.Suffix || (r.trans_param || {}).songname_suffix, 100);
  t.accompanimentPending =
    !!t.artistIds && !backingSuffix.test(title) &&
    (r.trans_param || {}).language !== '纯音乐';
  t.durationSeconds = Number(r.Duration || r.duration || r.timeLength) || 0;
  t.album = text(r.AlbumName || r.album_name, 160);
  t.albumId = numberId(r.AlbumID || r.album_id);
  t.cover = kgCover(r.album_sizable_cover || (r.trans_param || {}).union_cover || r.album_img);
  var refs = array(r.mvdata).slice(),
    firstHash = kgHash(r.MvHash || r.mvhash);
  if (
    firstHash &&
    !refs.some(function (v) {
      return kgHash(v.hash) === firstHash;
    })
  )
    refs.push({ hash: firstHash });
  t.relatedMvs = unique(
    refs.map(function (v) {
      var h = kgHash(v.hash || v.video_hash),
        vid = numberId(v.id || v.video_id);
      if (!h) return null;
      return track(
        'mv',
        vid,
        'mv:' + (vid || '-') + ':' + h + (id ? ':' + id : ''),
        v.mv_name || title,
        t.singer
      );
    }),
    'trackId'
  );
  return t;
}
function kgParts(locator) {
  var p = String(locator).split(':');
  if (p[0] === 'accomp' && numberId(p[1]) && numberId(p[2]) && kgHash(p[3]))
    return { kind: 'accomp', hash: kgHash(p[3]), id: p[2] };
  if ((p[0] === 'audio' || p[0] === 'mv') && (p[1] === '-' || numberId(p[1])) && kgHash(p[2]))
    return { kind: p[0], id: numberId(p[1]), hash: kgHash(p[2]) };
  fail(404, '此旧曲目缺少平台文件标识，请重新搜索');
}
var kgAudioUnavailable = '酷狗暂未向游客提供这首歌的完整音频，可登录酷狗后重试。';
var kgAccountAudioUnavailable = '暂未取得这首歌的完整音频，可在「歌源」选择其他版本。';
var kgLoginExpired = '酷狗登录已过期，请重新扫码。';
var kgDeviceUnavailable = '酷狗设备注册未完成，请稍后重试。';
var kgDeviceKey = 'kugouPlaybackDevice';
var kgRegistrationKey = 'MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQDIAG7QOELSYoIJvTFJhMpe1s/gbjDJX51HBNnEl5HXqTW6lQ7LC8jr9fWZTwusknp+sVGzwd40MwP6U5yDE27M/X1+UR4tvOGOqp94TJtQ1EPnWGWXngpeIW5GxoQGao1rmYWAu6oi1z9XkChrsUdC6DJE5E221wf/4WLFxwAtRQIDAQAB';

function kgSupportsAccountAudio(api) {
  return typeof api.aesCbc === 'function' && typeof api.randomHex === 'function' &&
    typeof api.rsaEncrypt === 'function' && typeof api.md5 === 'function';
}
function kgAuthExpired(code) {
  return [20017, 20018, 51002].indexOf(Number(code)) >= 0;
}
function kgAndroidParams(auth, mid, dfid, clientver) {
  var params = { appid: 1005, clientver: clientver, clienttime: Math.floor(Date.now() / 1000), mid: mid, uuid: '-', dfid: dfid };
  if (auth) {
    params.userid = auth.userId;
    params.token = auth.token;
  }
  return params;
}
function kgAccountHeaders(params) {
  return { mid: params.mid, dfid: params.dfid, clienttime: String(params.clienttime) };
}
function kgAndroidSignature(api, params, payload) {
  var salt = 'OIlwieks28dk2k092lksi2UIkp';
  return api.md5(salt + Object.keys(params).sort().map(function (name) {
    return name + '=' + params[name];
  }).join('') + (payload || '') + salt);
}
function kgAccountDevice(api, auth, guid, mid) {
  var stored;
  try { stored = JSON.parse(api.get(kgDeviceKey) || 'null'); } catch (ignored) {}
  if (stored && stored.userId === auth.userId && /^[a-zA-Z0-9_-]{8,80}$/.test(stored.dfid)) return stored.dfid;

  var dfid = kgRegisterDevice(api, auth, guid, mid) || kgRegisterDevice(api, auth, guid, mid);
  if (!dfid) fail(502, '酷狗未返回有效的设备标识', kgDeviceUnavailable);
  api.set(kgDeviceKey, JSON.stringify({ userId: auth.userId, dfid: dfid }));
  return dfid;
}

function kgRegisterDevice(api, auth, guid, mid) {
  var params = kgAndroidParams(auth, mid, '-', 20489);
  var model = typeof api.accountDevice === 'function' ? JSON.parse(api.accountDevice()).model : '';
  var seed = api.randomHex(3), digest = api.md5(seed), key = digest.slice(0, 16), iv = digest.slice(16);
  var payload = api.aesCbc('encrypt', key, iv, JSON.stringify({ uuid: guid, device: text(model, 80) }));
  params.part = 1;
  params.platid = 1;
  try { params.p = api.rsaEncrypt(kgRegistrationKey, JSON.stringify({ aes: seed, uid: auth.userId, token: auth.token }), 'hex'); }
  catch (error) { fail(502, '无法准备酷狗设备注册', kgDeviceUnavailable); }
  params.signature = kgAndroidSignature(api, params, payload);
  var result;
  try {
    var response = request(api, 'https://userservice.kugou.com/risk/v3/r_register_dev', params, {
      rawBody: payload, responseEncoding: 'base64', headers: kgAccountHeaders(params), maxBytes: 4096
    });
    result = JSON.parse(api.aesCbc('decrypt', key, iv, response.body));
  } catch (error) {
    if (error.httpError === 401) fail(401, kgLoginExpired, kgLoginExpired);
    if (error.httpError === 429 || error.transientError) throw error;
    fail(502, '酷狗设备注册失败', kgDeviceUnavailable);
  }
  if (kgAuthExpired(result && (result.error_code || result.errcode))) fail(401, kgLoginExpired, kgLoginExpired);
  var dfid = result && result.data && result.data.dfid;
  if (!result || Number(result.status) !== 1 || Number(result.error_code || result.errcode || 0) !== 0)
    fail(502, '酷狗设备注册未通过', kgDeviceUnavailable);
  return /^[a-zA-Z0-9_-]{8,80}$/.test(String(dfid || '')) ? String(dfid) : '';
}
function kgAudioIsPreview(row) {
  return row.isAudition || row.freeTrialInfo || row.is_free_part || row.free_part || row.is_trial ||
    row.preview;
}
function kgCatalogAudio(api, parts, mid) {
  var params = kgAndroidParams(null, mid, '-', 20489);
  var body = { data: [{ entity_id: Number(parts.id) }], fields: 'base,audio_info' };
  params.signature = kgAndroidSignature(api, params, JSON.stringify(body));
  var result = json(api, 'https://openapi.kugou.com/kmr/v2/audio', params, { headers: kgAccountHeaders(params), body: body });
  if (Number(result.status) !== 1 || Number(result.error_code || 0) !== 0) return null;
  return array(result.data).filter(function (row) {
    var base = row.base || {}, audio = row.audio_info || {};
    return numberId(row.album_audio_id || row.entity_id || base.album_audio_id) === parts.id &&
      kgHash(audio.hash || audio.hash_128) === parts.hash;
  })[0] || null;
}
function kgAccountMedia(api, parts, input, auth) {
  var supported = array(input.supportedFormats), excluded = array(input.excludedQualities);
  var levels = [
    { request: 'flac', quality: 'flac', format: 'flac' },
    { request: '320', quality: '320k', format: 'mp3' },
    { request: '128', quality: '128k', format: 'mp3' }
  ].filter(function (level) {
    return (!supported.length || supported.indexOf(level.format) >= 0) && excluded.indexOf(level.quality) < 0;
  });
  if (!levels.length) return [];
  // Registered playback has one preferred quality and one standard fallback.
  levels = [levels[0]].concat(levels.slice(1).filter(function (level) { return level.request === '128'; }));
  var guid = api.md5(device(api)), mid = kgDecimalDigest(api.md5(guid));
  var dfid, metadata, hash = parts.hash.toLowerCase(), failure, businessError;
  try { dfid = kgAccountDevice(api, auth, guid, mid); }
  catch (error) {
    if (error.userMessage === kgDeviceUnavailable) {
      var publicMedia = kgPublicAudioFallback(api, parts, input);
      if (publicMedia) return [publicMedia];
    }
    throw error;
  }
  var albumId = '', duration = 0, expectedHashes = { '128k': parts.hash };
  if (parts.kind === 'audio' && parts.id) {
    try {
      metadata = kgAudioInfo(api, parts);
      albumId = numberId(metadata.albumid || metadata.album_id || metadata.req_albumid);
      duration = Number(metadata.timeLength) || 0;
    } catch (error) {
      if (error.httpError === 429) throw error;
    }
    // The public playback response reports zero seconds when the recording requires an account.
    if (!duration) {
      try {
        var catalog = kgCatalogAudio(api, parts, mid);
        if (catalog) {
          var audio = catalog.audio_info || {};
          albumId = numberId((catalog.base || {}).album_id) || albumId;
          duration = Number(audio.timelength || audio.duration_128) / 1000 || 0;
          expectedHashes['320k'] = kgHash(audio.hash_320);
          expectedHashes.flac = kgHash(audio.hash_flac);
        }
      } catch (error) {
        if (error.httpError === 429) throw error;
      }
    }
  }
  for (var i = 0; i < levels.length; i++) {
    var params = kgAndroidParams(auth, mid, dfid, 11430);
    params.hash = hash;
    params.album_id = albumId || 0;
    params.album_audio_id = parts.id || 0;
    params.quality = levels[i].request;
    params.area_code = 1;
    params.ssa_flag = 'is_fromtrack';
    params.version = 11430;
    params.behavior = 'play';
    params.pid = 2;
    params.cmd = 26;
    params.pidversion = 3001;
    params.page_id = 151369488;
    params.ppage_id = '463467626,350369493,788954147';
    params.IsFreePart = 0;
    params.cdnBackup = 1;
    params.module = '';
    params.key = api.md5(hash + '57ae12eb6890223e355ccfcb74edf70d' + params.appid + mid + auth.userId);
    params.signature = kgAndroidSignature(api, params);
    var response;
    try { response = json(api, 'https://trackercdn.kugou.com/v5/url', params, { headers: kgAccountHeaders(params) }); }
    catch (error) {
      if (error.httpError === 401) fail(401, kgLoginExpired, kgLoginExpired);
      if (error.httpError === 429) throw error;
      if (error.httpError !== 403) failure = error;
      continue;
    }
    var row = response.data || response;
    var code = Number(row.error_code) || Number(row.errcode) || Number(response.error_code) || Number(response.errcode) || 0;
    if (kgAuthExpired(code)) fail(401, kgLoginExpired, kgLoginExpired);
    var fileHead = Number(row.fileHead || 0), timeLength = Number(row.timeLength || row.timelength);
    // The tracker returns fileHead=100 on complete recordings with a duration and file size.
    if (kgAudioIsPreview(row) || Number(row.isFileHead) > 0 ||
        (fileHead > 0 && (fileHead !== 100 || !(timeLength > 0 && Number(row.fileSize || row.filesize) > 0)))) continue;
    if (code || Number(row.status == null ? response.status : row.status) !== 1) {
      if (code && code !== 403) businessError = code;
      continue;
    }
    if (parts.id && row.album_audio_id != null && String(row.album_audio_id) !== parts.id) continue;
    if (duration && (!(timeLength > 0) || Math.abs(timeLength - duration) > 2)) continue;
    var format = text(row.extName || row.extname, 8).toLowerCase();
    var rate = Number(row.bitRate || row.bitrate);
    if (rate > 1000) rate = Math.round(rate / 1000);
    var quality = format === 'flac' ? 'flac' : format === 'mp3' && rate > 0 ? rate + 'k' : '';
    if (!quality || (supported.length && supported.indexOf(format) < 0) || excluded.indexOf(quality) >= 0) continue;
    var mediaHash = kgHash(row.hash || row.filehash);
    if (mediaHash && expectedHashes[quality] && mediaHash !== expectedHashes[quality]) continue;
    var media = candidate(quality, format, [row.url, row.play_url].concat(array(row.url), array(row.backup_url),
      array(row.backupUrl), array(row.backupdownurl)));
    if (!media.urls.length) continue;
    media.accountScoped = true;
    return [media];
  }
  if (failure) throw failure;
  if (businessError) fail(502, '酷狗音频取址返回 ' + businessError, '酷狗音频取址失败，请稍后重试。');
  var fallback = kgPublicAudioFallback(api, parts, input, metadata);
  if (fallback) return [fallback];
  fail(403, '平台未授权完整音频', kgAccountAudioUnavailable);
}

function kgAudioInfo(api, parts) {
  var d = json(api, 'https://m.kugou.com/app/i/getSongInfo.php', {
    cmd: 'playInfo',
    hash: parts.hash,
    album_audio_id: parts.kind === 'audio' ? parts.id : null
  });
  if (
    kgHash(d.hash) !== parts.hash ||
    (parts.kind === 'audio' && parts.id && String(d.album_audio_id) !== parts.id)
  )
    fail(403, '平台返回的录音与所选录音不一致');
  return d;
}
function kgPlay(api, parts) {
  var d = kgAudioInfo(api, parts);
  if (d.status !== 1 || Number(d.errcode) !== 0)
    fail(403, '平台未授权此录音', kgAudioUnavailable);
  return d;
}
function kgPublicAudio(row) {
  var fileHead = Number(row.fileHead || 0);
  if (row.status !== 1 || String(row.errcode) !== '0' || String(row.privilege) !== '0' ||
      String(row.pay_type) !== '0' || String(row.fail_process) !== '0' || kgAudioIsPreview(row) ||
      Number(row.isFileHead) > 0 || (fileHead !== 0 && fileHead !== 100) ||
      !web(row.url) || !(Number(row.timeLength) > 0)) return null;
  var rate = Number(row.bitRate) || 128;
  if (rate > 1000) rate = Math.round(rate / 1000);
  return candidate(rate + 'k', row.extName || 'mp3', [row.url].concat(array(row.backup_url)));
}
function kgPublicAudioFallback(api, parts, input, metadata) {
  var row;
  try { row = metadata || kgAudioInfo(api, parts); }
  catch (error) {
    if (error.httpError === 429) throw error;
    return null;
  }
  if (!(Number(row.fileSize) > 0)) return null;
  var media = kgPublicAudio(row), supported = array(input.supportedFormats);
  return media && (!supported.length || supported.indexOf(media.format) >= 0) &&
    array(input.excludedQualities).indexOf(media.quality) < 0 ? media : null;
}
var source = {
  name: '酷狗音乐',
  namespace: 'kugou',
  map: kgSong,
  start: kgBeginLogin,
  poll: kgPollLogin,
  signedInNotice: function (api) {
    return kgSupportsAccountAudio(api) ? '音频按酷狗账号权限播放，MV 按游客权限播放。' : '当前音频和 MV 按游客权限取址。';
  },
  records: function (method, i, p, api) {
    var size = 12,
      d,
      rows,
      total,
      start = p * size;
    if (method === 'singerSongs' || method === 'chartSongs') {
      var sid = numberId(method === 'singerSongs' ? i.singerId : i.chartId);
      if (!sid) return { rows: [], more: false };
      var args = { page: p + 1, pagesize: size };
      args[method === 'singerSongs' ? 'singerid' : 'rankid'] = sid;
      d = kgDir(api, method === 'singerSongs' ? 'singer/song' : 'rank/song', args);
      rows = array(d.info);
      total = Number(d.total);
    } else {
      d = json(api, 'https://songsearch.kugou.com/song_search_v2', {
        keyword: method === 'versions' ? i.title + ' ' + i.singer : i.text,
        page: p + 1,
        pagesize: size
      });
      if (d.status !== 1) fail(502, '酷狗搜索返回 ' + d.error_code);
      rows = array(d.data.lists);
      total = Number(d.data.total);
    }
    return {
      rows: rows,
      start: start,
      more: rows.length > 0 && start + size < total,
      period: method === 'chartSongs' && rows[0] ? rows[0].rank_cid || rows[0].rank_id_publish_date : null
    };
  },
  singers: function (i, api) {
    function card(v) {
      return { singerId: String(v.singerid), name: text(v.singername, 160), image: kgCover(v.imgurl) };
    }
    if (i.query) {
      var rows = unique(array(kgDir(api, 'search/singer', { keyword: i.query })).map(card), 'singerId');
      var results = windowPage(rows, i.offset, i.limit, 'singers');
      if (i.purpose !== 'searchCards') {
        var key = kgSingerNameKey(i.query);
        var matches = rows.filter(function (row) {
          return key && kgSingerNameKey(row.name) === key;
        });
        var singer = matches[0];
        if (matches.length === 1 && numberId(singer.singerId) && !singer.image && results.singers.indexOf(singer) !== -1)
          kgFillSingerPortrait(api, singer);
      }
      return results;
    }
    var page = singerWindow(i, 100, function (p) {
      var d = kgDir(api, 'singer/list', {
        page: p + 1,
        pagesize: 100,
        type: { 华语: 1, 欧美: 2 }[i.area] || 0,
        sextype: { 男: 1, 女: 2, 组合: 3 }[i.type] || 0
      });
      return { rows: array(d.info).map(card), total: Number(d.total) };
    });
    kgRememberPortraits(api, page.singers);
    return page;
  },
  charts: function (api) {
    return array(kgDir(api, 'rank/list', { page: 1, pagesize: 100 }).info).map(function (r) {
      return {
        chartId: String(r.rankid),
        title: text(r.rankname),
        cover: kgCover(r.imgurl || r.img_9),
        hot: /TOP500|热歌/.test(r.rankname)
      };
    });
  },
  details: function (id, api, input) {
    var p = kgParts(id);
    if (p.kind === 'mv') return { trackId: id, offline: false };
    var auth = readState(api).auth, r;
    try { r = kgPlay(api, p); }
    catch (error) {
      if (auth && error.httpError === 403 && error.userMessage)
        return { trackId: id, offline: false, accompanimentPending: false, playability: 'unknown' };
      throw error;
    }
    var t = kgSong(r);
    if (!t) fail(404, '平台未提供录音');
    t.trackId = id;
    // playInfo may omit MV references that are present in the directory.
    if (!t.relatedMvs.length) delete t.relatedMvs;
    t.playability =
      Number(r.privilege) === 0 && Number(r.pay_type) === 0 && Number(r.fail_process) === 0 && web(r.url)
        ? 'full'
        : auth ? 'unknown' : 'unavailable';
    var supportedVersion = input.accompanimentMode === 'candidates' ||
      !/acoustic|\blive\b|\bdj\b|现场|演唱会|翻唱|升调|降调|片段|串烧|remix/i.test(t.title + ' ' + t.version);
    if (t.accompanimentPending && p.kind === 'audio' && input.accompanimentMode !== 'embedded' && supportedVersion) {
      try {
        var title = text(input.accompanimentTitle, 200) || t.title;
        var matches = source.records('search', { text: title + ' ' + t.singer + ' 伴奏' }, 0, api);
        setBackingCandidates(t, matches.rows.map(kgSong), api, input);
      } catch (err) {
        if (err.httpError === 401) throw err;
        if (input.accompanimentMode === 'candidates') return t;
      }
    }
    t.accompanimentPending = false;
    return t;
  },
  lyrics: function (id, api) {
    var p = kgParts(id);
    if (p.kind === 'mv') return [];
    var result = json(api, 'https://lyrics.kugou.com/search', { ver: 1, man: 'yes', hash: p.hash });
    var item = array(result.candidates)[0];
    if (!item || !numberId(item.id) || !item.accesskey) return [];
    var query = {
      ver: 1,
      id: item.id,
      accesskey: item.accesskey,
      fmt: 'lrc',
      charset: 'utf8'
    };
    if (typeof api.parseKrc === 'function') {
      query.fmt = 'krc';
      try {
        var timed = json(api, 'https://lyrics.kugou.com/download', query);
        var lines = api.parseKrc(String(timed.content || ''));
        if (lines.length) return lines;
      } catch (error) {
        if (error.httpError === 429) throw error;
      }
      query.fmt = 'lrc';
    }
    var d = json(api, 'https://lyrics.kugou.com/download', query);
    return lrc(d.content, api, 'base64');
  },
  media: function (id, api, input) {
    var p = kgParts(id);
    if (p.kind === 'mv') {
      var v = json(api, 'https://m.kugou.com/app/i/mv.php', { cmd: 100, hash: p.hash });
      var identified = p.id
        ? String(v.id) === p.id
        : kgHash(v.hash) === p.hash ||
          Object.keys(v.mvdata || {}).some(function (key) {
            return kgHash((v.mvdata[key] || {}).hash) === p.hash;
          });
      if (
        v.status !== 1 ||
        Number(v.errcode) !== 0 ||
        Number(v.privilege) !== 0 ||
        Number(v.fail_process || 0) !== 0 ||
        v.play_limit_tips ||
        !identified
      )
        return [];
      return ['sq', 'rq', 'hd', 'sd'].map(function (quality) {
        var r = (v.mvdata || {})[quality];
        return r && web(r.downurl)
          ? candidate('mv-' + quality, 'mp4', [r.downurl].concat(array(r.backupdownurl)))
          : null;
      });
    }
    var auth = readState(api).auth;
    if (auth && kgSupportsAccountAudio(api)) return kgAccountMedia(api, p, input, auth);
    var media = kgPublicAudio(kgPlay(api, p));
    if (!media) fail(403, '平台未授权完整音频', kgAudioUnavailable);
    return [media];
  }
};
