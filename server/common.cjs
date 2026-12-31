'use strict';

const { randomBytes } = require('node:crypto');
const { inflateSync } = require('node:zlib');
const MAX_BYTES = 128 * 1024;
const token = () => randomBytes(24).toString('base64url');
const array = value => Array.isArray(value) ? value : [];
const text = (value, max = 180) => typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max) : '';
const norm = value => text(value).normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
const id = value => typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? String(value) :
  typeof value === 'string' && /^[1-9]\d{0,17}$/.test(value) ? value : '';
const count = (value, fallback, max = 50) => Number.isSafeInteger(value) && value > 0 ? Math.min(value, max) : fallback;
const offsetOf = value => Number.isSafeInteger(value) && value >= 0 && value <= 100000 ? value : 0;

class HttpError extends Error {
  constructor(status, message, retryAfter, providerCode) {
    super(message);
    Object.assign(this, { status, retryAfter, providerCode });
  }
}

function kugouErrorCode(body) {
  return Number(body?.data?.error_code) || Number(body?.data?.errcode) ||
    Number(body?.error_code) || Number(body?.errcode) || 0;
}

const kugouLoginExpired = code => [401, 20017, 20018, 51002].includes(code);

function requireValue(value, message, status = 400) {
  if (!value) throw new HttpError(status, message);
  return value;
}

function webUrl(value) {
  if (typeof value !== 'string' || value.length > 1900 || /\s/.test(value)) return undefined;
  try {
    const url = new URL(value);
    if (/^https?:$/.test(url.protocol) && !url.username && !url.password) return url.href;
  } catch { return undefined; }
}

function uniqueUrls(values) {
  return [...new Set(values.map(webUrl).filter(Boolean))].slice(0, 6);
}

function eligible(input, format, quality) {
  const formats = Array.isArray(input.supportedFormats) ? input.supportedFormats : ['mp3', 'm4a', 'mp4'];
  return (formats.includes(format) || format === 'm4a' && formats.includes('aac')) &&
    !array(input.excludedQualities).includes(quality);
}

function candidate(quality, format, values) {
  const urls = uniqueUrls(values);
  return urls.length ? { quality, format, urls, offline: false } : null;
}

function lrcLines(source) {
  if (typeof source !== 'string') return [];
  const offset = Number(source.match(/\[offset:([+-]?\d+)\]/i)?.[1] ?? 0);
  const lines = [];
  for (const line of source.split(/\r?\n/)) {
    const tags = [...line.matchAll(/\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/g)];
    if (!tags.length || tags[0].index !== 0) continue;
    const last = tags.at(-1);
    const words = text(line.slice(last.index + last[0].length), 1000);
    if (!words) continue;
    for (const [, minutes, seconds, fractional = ''] of tags) {
      const startMs = Math.max(0, Number(minutes) * 60000 + Number(seconds) * 1000 + Number(fractional.padEnd(3, '0')) + offset);
      lines.push({ startMs, text: words });
    }
  }
  return lines.sort((a, b) => a.startMs - b.startMs);
}

function krcLines(content) {
  if (typeof content !== 'string' || content.length > MAX_BYTES) return [];
  const bytes = Buffer.from(content, 'base64');
  if (bytes.length <= 4 || bytes.toString('ascii', 0, 4) !== 'krc1') return [];
  const key = [64, 71, 97, 119, 94, 50, 116, 71, 81, 54, 49, 45, 206, 210, 110, 105];
  const payload = bytes.subarray(4);
  for (let i = 0; i < payload.length; i++) payload[i] ^= key[i % key.length];
  let decoded;
  try { decoded = inflateSync(payload, { maxOutputLength: 256 * 1024 }).toString('utf8'); }
  catch { return []; }
  const offset = Number(decoded.match(/^\[offset:([+-]?\d{1,9})\]$/im)?.[1] ?? 0);
  return decoded.split(/\r?\n/).flatMap(row => {
    const match = /^\[(\d{1,9}),\d{1,9}\](.*)$/.exec(row);
    if (!match) return [];
    const lineStart = Number(match[1]) + offset;
    const words = [...match[2].matchAll(/<(\d{1,9}),(\d{1,9}),\d+>([^<]+)/g)].map(([, relative, duration, value]) => {
      const start = lineStart + Number(relative);
      const startMs = Math.max(0, start);
      return { startMs, durationMs: Math.max(0, start + Number(duration) - startMs), text: value };
    });
    const line = words.map(word => word.text).join('');
    if (!line.trim() || line.length > 1024 || words.length > 256 || words.some(word => word.startMs + word.durationMs > 2147483647)) return [];
    return [{ startMs: Math.max(0, lineStart), text: line, words }];
  }).sort((a, b) => a.startMs - b.startMs);
}

async function singerWindow({ load, pageSize, offset, limit, map }) {
  const first = await load(0);
  const total = Number(first.total);
  requireValue(Number.isSafeInteger(total) && total >= 0, '上游未给出准确歌手总数', 502);
  const expected = Math.max(0, Math.min(total - offset, limit));
  if (!expected) return { singers: [], total };
  const firstPage = Math.floor(offset / pageSize);
  const lastPage = Math.floor((offset + expected - 1) / pageSize);
  const pages = await Promise.all(Array.from({ length: lastPage - firstPage + 1 }, (_, index) => {
    const page = firstPage + index;
    return page === 0 ? first : load(page);
  }));
  const singers = [];
  for (let index = 0; index < pages.length; index++) {
    const page = pages[index];
    const start = (firstPage + index) * pageSize;
    const need = Math.min(pageSize, total - start);
    requireValue(page.rows.length >= need && Number(page.total) === total, '上游歌手页发生变化，请刷新', 502);
    const from = Math.max(0, offset - start);
    const end = Math.min(need, offset + expected - start);
    singers.push(...page.rows.slice(from, end).map(map));
  }
  requireValue(singers.length === expected && singers.every(row => row?.singerId) &&
    new Set(singers.map(row => row.singerId)).size === expected, '上游歌手身份不完整，请刷新', 502);
  return { singers, total };
}

class TimedMap {
  constructor(limit, ttl) {
    this.limit = limit;
    this.ttl = ttl;
    this.entries = new Map();
  }
  get(key) {
    const entry = this.entries.get(key);
    if (entry?.expires > Date.now()) return entry.value;
    this.entries.delete(key);
  }
  delete(key) { this.entries.delete(key); }
  set(key, value) {
    this.entries.delete(key);
    this.entries.set(key, { value, expires: Date.now() + this.ttl });
    if (this.entries.size > this.limit) this.entries.delete(this.entries.keys().next().value);
    return value;
  }
}

const backingPattern = /伴奏|伴唱|instrumental|karaoke/i;
function baseTitle(value) {
  return text(value).replace(/\s*[（(\[【].*?[）)\]】]\s*/g, '').trim();
}
function versionOf(value) {
  return norm(text(value).replace(/(?:KTV(?:版)?|打分)?\s*(?:伴奏|伴唱)|instrumental|karaoke/ig, ''));
}
function matchArtists(a, b) {
  return a.length > 0 && a.length === b.length && a.slice().sort().join(',') === b.slice().sort().join(',');
}
function matchTitle(input, row) {
  const query = norm(input.text ?? input.title);
  if (input.language && row.language && norm(input.language) !== norm(row.language)) return false;
  if (input.singerOnly) return norm(row.singer).includes(query);
  if (input.exactTitle || input.title) return norm(row.matchingTitle || row.title) === query &&
    (!input.singer || norm(row.singer) === norm(input.singer));
  return true;
}

module.exports = { MAX_BYTES, token, array, text, norm, id, count, offsetOf, HttpError, kugouErrorCode, kugouLoginExpired, requireValue, webUrl,
  uniqueUrls, eligible, candidate, lrcLines, krcLines, singerWindow, TimedMap, backingPattern, baseTitle, versionOf, matchArtists, matchTitle };
