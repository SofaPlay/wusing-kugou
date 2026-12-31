'use strict';

const { setTimeout: wait } = require('node:timers/promises');
const { array, text, norm, id, HttpError, kugouErrorCode, kugouLoginExpired, requireValue, webUrl, eligible, candidate, lrcLines, krcLines, singerWindow, TimedMap,
  backingPattern, baseTitle, versionOf, matchArtists, matchTitle } = require('./common.cjs');

const SIZE = 20;
const HASH = /^[a-f0-9]{32}$/i;
const DEVICE_ID_MISSING = 'kugou_device_id_missing';
const AUDIO = [
  { request: 'high', quality: 'hires', format: 'flac' },
  { request: 'flac', quality: 'flac', format: 'flac' },
  { request: '320', quality: '320k', format: 'mp3' },
  { request: '128', quality: '128k', format: 'mp3' }
];
const VIDEO = ['fhd', 'hd', 'qhd', 'sd', 'ld'];
const areaFilter = { 华语: 1, 欧美: 2, 日本: 3, 韩国: 4, 其他: 5 };
const sexFilter = { 男: 1, 女: 2, 组合: 3 };
const hashOf = value => typeof value === 'string' && HASH.test(value) && !/^0+$/.test(value) ? value.toUpperCase() : '';
const image = value => webUrl(text(value, 1900).replace(/\{size\}/g, '400'));
const itemsOf = (root, key) => requireValue(Array.isArray(root?.[key]) && root[key], '酷狗目录格式异常', 502);
const unique = values => [...new Set(values.filter(Boolean))];
const seconds = value => Math.max(0, Math.round(Number(value) || 0));
const durationMs = value => seconds(Number(value) / 1000);
const artistNames = value => text(value, 160).split(/\s*(?:、|&|\/|;|；)\s*/).map(norm).filter(Boolean);
const previewAudio = body => body.is_free_part || body.free_part || body.is_trial || body.preview ||
  body.isAudition || body.freeTrialInfo || Number(body.isFileHead) > 0;

function person(raw, input) {
  const singerId = id(raw.singerid || raw.AuthorId);
  const name = text(raw.singername || raw.AuthorName, 110);
  if (!singerId || !name) return null;
  return { singerId, name, image: String(raw.imgurl || raw.Avatar || '').length <= 450 ? image(raw.imgurl || raw.Avatar) : undefined, area: text(input.area, 32) || undefined,
    type: text(input.type, 32) || undefined };
}

function artistFields(raw) {
  const authors = array(raw.Singers || raw.authors || raw.author_info).map(row => row.base || row);
  const singerIds = unique([...array(raw.SingerId || raw.SingerID).map(id), ...authors.map(row => id(row.author_id || row.id)), id(raw.author_id)]);
  const artist = text(authors.map(row => text(row.author_name || row.name, 80)).filter(Boolean).join(' / ') || raw.SingerName || raw.author_name || raw.singer, 160);
  return { singerIds, artist, singerImage: image(authors[0]?.avatar || authors[0]?.sizable_avatar) };
}

function audioMetadata(raw) {
  const info = raw.audio_info || {};
  const audioId = id(raw.MixSongID || raw.album_audio_id);
  const hash = hashOf(raw.FileHash || info.hash || info.hash_128 || raw.hash);
  const title = text(raw.SongName || raw.audio_name || raw.songname || raw.name);
  if (!(audioId || hash) || !title) return null;
  const base = baseTitle(raw.OriSongName || raw.extra?.ori_audio_name || raw.songname || raw.SongName || raw.audio_name || title);
  const fileName = text(raw.FileName || raw.filename || raw.file_name);
  const suffix = text(raw.Suffix || raw.trans_param?.songname_suffix || raw.copyright?.trans_param_departed?.songname_suffix || raw.extra?.suffix_audio_name || raw.business?.album_audio_remark, 100);
  const version = suffix || text(title.startsWith(base) ? title.slice(base.length) : '', 100);
  const artists = artistFields(raw);
  const duration = raw.Duration ? seconds(raw.Duration) : durationMs(info.timelength || info.duration_128 || raw.duration);
  const references = [...array(raw.mvdata), ...(raw.video_info ? [raw.video_info] : [])].map(row => ({
    videoId: id(row.id || row.video_id), hash: hashOf(row.hash || row.video_hash),
    title: text(row.mv_name || row.video_name || row.title), version: text(row.remark, 100)
  })).filter(row => row.videoId || row.hash);
  const mvHash = hashOf(raw.MvHash || raw.mvhash);
  if (mvHash && !references.some(row => row.hash === mvHash)) references.push({ videoId: '', hash: mvHash });
  return { ...artists, audioId, hash, title, base, fileName: fileName || `${artists.artist} - ${title}${version && !title.includes(version) ? ' ' + version : ''}`,
    version, duration, trackId: ['audio', audioId || '-', hash].filter(Boolean).join(':'),
    albumId: id(raw.AlbumID || raw.album_id), album: text(raw.AlbumName || raw.album_info?.album_name, 160),
    cover: image(raw.Image || raw.album_info?.sizable_cover || raw.album_info?.cover || raw.trans_param?.union_cover),
    language: text(raw.trans_param?.language || raw.copyright?.trans_param_departed?.language || raw.language, 32), references,
    hashes: { high: hashOf(raw.ResFileHash || info.hash_high), flac: hashOf(raw.SQFileHash || info.hash_flac),
      320: hashOf(raw.HQFileHash || info.hash_320), 128: hash }, extension: text(raw.ExtName || info.extname || 'mp3', 8) };
}

function videoLevels(row) {
  const h264 = row?.h264 || row?.H264 || row || {};
  return VIDEO.map(key => ({ key: `mv-${key}`, hash: hashOf(h264[`${key}_hash`]), width: Number(h264[`${key}_width`]) || 0,
    height: Number(h264[`${key}_height`]) || 0, size: Number(h264[`${key}_filesize`]) || 0 })).filter(row => row.hash);
}

function videoPath(videoId, hash, audioId) {
  return ['mv', videoId || '-', hash || '-', audioId || ''].filter(Boolean).join(':');
}

function videoMetadata(raw, fallback = {}) {
  const videoId = id(raw?.MvID || raw?.video_id || fallback.videoId);
  const hash = hashOf(raw?.MvHash || raw?.video_hash || fallback.hash);
  if (!(videoId || hash)) return null;
  const title = text(raw?.MvName || raw?.mv_name || raw?.video_name || fallback.title);
  const artists = artistFields(raw || {});
  const cover = image(raw?.hdpic || raw?.thumb || raw?.Image || (raw?.Pic && `https://imge.kugou.com/mvhdpic/400/${text(raw.Pic)}`)) || fallback.cover;
  const audioId = id(raw?.MixSongID || raw?.album_audio_id || fallback.audioId);
  return { videoId, hash, audioId, title, artist: artists.artist || fallback.artist || '', singerIds: artists.singerIds,
    version: text(raw?.Auxiliary || raw?.Remark || raw?.remark || fallback.version, 100), cover, levels: videoLevels(raw),
    otherHashes: VIDEO.map(key => hashOf(raw?.h265?.[`${key}_hash`] || raw?.[`${key}_hash_265`])).filter(Boolean),
    duration: raw?.Duration ? seconds(raw.Duration) : durationMs(raw?.duration || raw?.timelength),
    trackId: videoPath(videoId, hash, audioId),
    official: raw?.IsOfficial === 1 && !raw.IsUgc || raw?.is_ugc === 0 && !raw.is_short };
}

function ref(track, kind) {
  return { id: kind === 'audio' && track.audioId ? `kugou:audio:${track.audioId}` : kind === 'mv' && track.videoId ? `kugou:mv:${track.videoId}` : null,
    trackId: track.trackId, title: track.title, singer: track.artist || undefined, durationSeconds: track.duration || undefined,
    cover: track.cover, playability: 'unknown', offline: false };
}

function videoRow(track) {
  const title = track.version && !track.title.includes(track.version) ? `${track.title}（${track.version}）` : track.title;
  return { ...ref(track, 'mv'), title: text(title, 200), mediaType: 'mv', extension: 'mp4', matchingTitle: baseTitle(track.title), version: track.version || undefined };
}

function sameVideo(link, video) {
  if (link.videoId && video.videoId) return link.videoId === video.videoId;
  return link.hash && (link.hash === video.hash || video.levels.some(level => level.hash === link.hash) || video.otherHashes.includes(link.hash));
}

function sameRecordingVideo(track, video) {
  if (!video.official || !track.audioId || video.audioId !== track.audioId) return false;
  return track.singerIds.length && video.singerIds.length ? matchArtists(track.singerIds, video.singerIds) :
    matchArtists(artistNames(track.artist), artistNames(video.artist));
}

function listProgress(rows, data, page) {
  const total = Number(data?.total);
  if (!rows.length && Number.isFinite(total) && total > (page - 1) * SIZE) throw new HttpError(502, '酷狗音乐分页无法前进');
  return Number.isFinite(total) ? page * SIZE < total : rows.length >= SIZE;
}

function parseAudioPath(trackId) {
  const [kind, a, b, c, extra] = trackId.split(':');
  if (kind === 'accomp' && id(a) && id(b) && hashOf(c) && !extra) return { trackId, parent: id(a), backingId: id(b), hash: hashOf(c) };
  if (kind === 'audio' && !c && (id(a) || a === '-' && hashOf(b)) && (!b || hashOf(b))) return { trackId, audioId: id(a), hash: hashOf(b) };
  throw new HttpError(400, '无效的酷狗音频 trackId');
}

function parseVideoPath(trackId) {
  const [kind, a, b, c, extra] = trackId.split(':');
  if (kind === 'mv' && (id(a) || a === '-' && hashOf(b)) && (!b || b === '-' || hashOf(b)) && (!c || id(c)) && !extra) {
    return { trackId, videoId: id(a), hash: hashOf(b), audioId: id(c), levels: [] };
  }
  throw new HttpError(400, '无效的酷狗视频 trackId');
}

function createProvider(call, createGuest, publicAudioInfo) {
  const directoryCache = new TimedMap(50, 60 * 1000);
  const tracks = new TimedMap(12000, 30 * 60 * 1000);
  const videos = new TimedMap(10000, 30 * 60 * 1000);
  const videoIds = new TimedMap(10000, 30 * 60 * 1000);
  const relatedCache = new TimedMap(2000, 5 * 60 * 1000);
  const relatedRequests = new Map();

  function storeVideo(video) {
    if (!video) return null;
    const previous = videoIds.get(video.videoId);
    if (previous?.levels.length && !video.levels.length) video.levels = previous.levels;
    if (video.videoId) videoIds.set(video.videoId, video);
    videos.set(video.trackId, video);
    return video;
  }

  function relatedForTrack(track, catalog = []) {
    const matches = [...catalog, ...array(track.searchVideos)];
    const selected = new Map();
    function append(video) {
      const key = video.videoId || video.hash;
      if (!selected.has(key)) selected.set(key, videoRow(storeVideo(video)));
    }
    const declared = array(track.references);
    for (const reference of declared) {
      const link = !reference.videoId && declared.find(other => other.videoId && other.hash === reference.hash) || reference;
      const found = matches.find(video => sameVideo(link, video)) || videoIds.get(link.videoId);
      if (found) {
        const hash = found.hash || link.hash;
        append({ ...found, title: found.title || link.title || track.title, version: found.version || link.version,
          hash, audioId: track.audioId, trackId: videoPath(found.videoId, hash, track.audioId) });
      } else {
        append(videoMetadata(null, { ...link, audioId: track.audioId, title: link.title || track.title, artist: track.artist, cover: track.cover }));
      }
    }
    for (const video of matches) if (sameRecordingVideo(track, video)) append(video);
    return [...selected.values()];
  }

  function audioRow(track, session, catalog, searchVideos) {
    if (searchVideos) track.searchVideos = searchVideos.filter(video => track.references.some(link => sameVideo(link, video)) ||
      sameRecordingVideo(track, video) && norm(baseTitle(video.title)) === norm(track.base));
    tracks.set(track.trackId, track);
    const observation = session.observations.get(track.trackId);
    return { ...ref(track, 'audio'), mediaType: 'audio', matchingTitle: track.base, version: track.version || undefined,
      language: track.language || undefined, album: track.album || undefined, singerImage: track.singerImage, extension: track.extension,
      accompanimentPending: observation?.accompanimentPending ?? !backingPattern.test(track.title + track.version),
      playability: observation?.playability || 'unknown', accompaniment: observation?.accompaniment || null, relatedMvs: relatedForTrack(track, catalog) };
  }

  async function searchLane(type, keywords, page, session) {
    const result = await call('search', { type, keywords, page, pagesize: SIZE }, session);
    const items = itemsOf(result.data, 'lists');
    return { items, next: listProgress(items, result.data, page) ? page + 1 : null, total: Number(result.data.total) || 0 };
  }

  async function search(input, session, state) {
    const title = text(input.text ?? input.title, 140);
    if (!title) return { rows: [] };
    const keywords = text([title, input.singer].filter(Boolean).join(' '), 165);
    const progress = state || { audio: 1, mv: 1 };
    const lanes = [['audio', 'song'], ['mv', 'mv']].filter(([lane]) => progress[lane] !== null);
    const results = await Promise.allSettled(lanes.map(([lane, type]) => searchLane(type, keywords, progress[lane], session)));
    if (results.every(result => result.status === 'rejected')) throw results[0].reason;
    const next = { ...progress };
    let audio = [];
    let video = [];
    results.forEach((result, index) => {
      if (result.status === 'rejected') return;
      const [lane] = lanes[index];
      next[lane] = result.value.next;
      if (lane === 'audio') audio = result.value.items.map(audioMetadata).filter(Boolean);
      else video = result.value.items.map(row => storeVideo(videoMetadata(row))).filter(row => row?.title);
    });
    const catalog = await loadRelated(audio, session);
    const rows = [...audio.map(track => audioRow(track, session, catalog.get(track.audioId), video)), ...video.map(videoRow)].filter(row => matchTitle(input, row));
    return { rows, next: next.audio === null && next.mv === null ? null : next };
  }

  async function singers(input, session) {
    const query = text(input.query, 140);
    if (query) {
      return singerWindow({ pageSize: SIZE, offset: input.offset, limit: input.limit, map: row => person(row, input), async load(page) {
        const result = await searchLane('author', query, page + 1, session);
        return { rows: result.items, total: result.total };
      } });
    }
    const type = Object.hasOwn(areaFilter, input.area) ? areaFilter[input.area] : 0;
    const sextype = Object.hasOwn(sexFilter, input.type) ? sexFilter[input.type] : 0;
    const key = `singers:${type}:${sextype}`;
    let rows = directoryCache.get(key);
    if (!rows) {
      const result = await call('singer_list', { type, sextype, hotsize: 200 }, session);
      const byId = new Map();
      for (const group of itemsOf(result.data, 'info')) for (const row of array(group.singer)) {
        const artist = person(row, input);
        if (artist && !byId.has(artist.singerId)) byId.set(artist.singerId, artist);
      }
      rows = directoryCache.set(key, [...byId.values()]);
    }
    return { singers: rows.slice(input.offset, input.offset + input.limit), total: rows.length };
  }

  async function catalogRows(raws, session, firstRank) {
    const recordings = raws.map(audioMetadata);
    const catalog = await loadRelated(recordings.filter(Boolean), session, firstRank !== undefined);
    return recordings.flatMap((track, index) => {
      if (!track) return [];
      const row = audioRow(track, session, catalog.get(track.audioId));
      if (firstRank !== undefined) {
        const raw = raws[index];
        row.rank = Number(id(raw.rank) || id(raw.business?.sort) || id(raw.business?.original_index)) || firstRank + index;
      }
      return [row];
    });
  }

  async function singerSongs(input, session, state) {
    let singerId = state?.singerId ?? id(input.singerId);
    if (!singerId) {
      requireValue(!input.singerId, '无效的酷狗歌手 ID');
      const name = text(input.name, 140);
      if (!name) return { rows: [] };
      const result = await singers({ query: name, offset: 0, limit: 40 }, session);
      const exact = new Map(result.singers.filter(row => norm(row.name) === norm(name)).map(row => [row.singerId, row]));
      if (exact.size !== 1) return { rows: [], singerChoices: [...exact.values()] };
      singerId = exact.keys().next().value;
    }
    const page = state?.page ?? 1;
    const result = await call('artist_audios_new', { id: singerId, page, pagesize: SIZE, sort: 'hot' }, session);
    const rows = itemsOf(result.data, 'songs');
    return { rows: await catalogRows(rows, session), next: listProgress(rows, result.data, page) ? { page: page + 1, singerId } : null };
  }

  async function charts(input, session) {
    let rows = directoryCache.get('charts');
    if (!rows) {
      const result = await call('rank_list', {}, session);
      const byId = new Map();
      function append(group) {
        for (const row of group) {
          const chartId = id(row.rankid);
          const children = array(row.children);
          if (chartId && !row.haschildren && !children.length) byId.set(chartId, { id: `kugou:chart:${chartId}`, chartId,
            visibilityId: chartId, title: text(row.rankname || row.jump_title), cover: image(row.img_cover || row.imgurl || row.img_9),
            period: id(row.rank_cid) || undefined, hot: chartId === '8888' });
          append(children);
        }
      }
      append(itemsOf(result.data, 'info'));
      rows = directoryCache.set('charts', [...byId.values()]);
    }
    return { rows };
  }

  async function chartSongs(input, session, state) {
    const rankid = requireValue(id(input.chartId), '无效的酷狗榜单 ID');
    const page = state?.page ?? 1;
    let period = state?.period;
    if (period === undefined) {
      const result = await call('rank_vol', { rankid }, session);
      period = id(result.data?.rank_cid) || id(result.data?.info?.[0]?.vols?.[0]?.volid) || '0';
    }
    const result = await call('rank_audio', { rankid, rank_cid: period, page, pagesize: SIZE }, session);
    const rows = itemsOf(result.data, 'songlist');
    const actual = id(rows[0]?.rank_cid);
    if (state?.period && state.period !== '0' && actual && actual !== state.period) throw new HttpError(409, '榜单已换期，请刷新');
    return { rows: await catalogRows(rows, session, (page - 1) * SIZE + 1),
      next: listProgress(rows, result.data, page) ? { page: page + 1, period: actual || period } : null };
  }

  async function getTrack(trackId, session) {
    const stored = tracks.get(trackId);
    if (stored) return stored;
    const parsed = parseAudioPath(trackId);
    if (parsed.audioId) {
      try {
        const result = await call('krm_audio', { album_audio_id: parsed.audioId, fields: 'base,authors.base,audio_info,extra' }, session);
        const list = array(result.data);
        for (const row of list) {
          const raw = { ...row, ...row.base, album_audio_id: row.album_audio_id || row.entity_id || row.base?.album_audio_id };
          const found = audioMetadata(raw);
          if (found?.audioId === parsed.audioId && (!parsed.hash || parsed.hash === found.hash)) {
            const track = { ...found, trackId };
            tracks.set(trackId, track);
            return track;
          }
        }
      } catch (error) { if (!parsed.hash) throw error; }
    }
    requireValue(parsed.hash, '找不到酷狗录音', 404);
    return { ...parsed, singerIds: [], references: [], hashes: { 128: parsed.hash } };
  }

  async function readRelatedBatch(audioIds, session) {
    const started = Date.now();
    for (let attempt = 0; ; attempt++) {
      try {
        const response = await call('kmr_audio_mv', { album_audio_id: audioIds.join(','), fields: 'h264,h265,authors' }, session);
        requireValue((response.status == null || Number(response.status) === 1) && !Number(response.error_code || 0), '酷狗录音关联 MV 查询失败', 502);
        const data = itemsOf(response, 'data');
        // Some clients flatten a single recording's video list. The native batch
        // instead returns one array per requested ID, or {} for a real empty group.
        const flat = audioIds.length === 1 && (!data.length || data.every(row => row && (id(row.video_id || row.MvID) || hashOf(row.video_hash || row.MvHash))));
        const groups = flat ? [data] : data;
        requireValue(groups.length === audioIds.length, '酷狗录音关联 MV 批次不完整', 502);
        return groups.map(group => {
          if (group && !Array.isArray(group) && typeof group === 'object' && !Object.keys(group).length) return [];
          requireValue(Array.isArray(group), '酷狗录音关联 MV 分组无效', 502);
          const videos = group.map(row => videoMetadata(row));
          requireValue(videos.every(Boolean), '酷狗录音关联 MV 缺少媒体标识', 502);
          return videos;
        });
      } catch (error) {
        // Leave the normal request deadline and rate-limit backoff to the caller.
        if (attempt || Date.now() - started > 1000 || error.status && (error.status < 500 || error.status === 504)) throw error;
      }
    }
  }

  async function loadRelated(recordings, session, requireComplete = false) {
    const ids = unique(recordings.map(track => track.audioId));
    const reads = new Map(ids.map(audioId => [audioId, relatedCache.get(audioId) || relatedRequests.get(audioId)]));
    const missingIds = ids.filter(audioId => !reads.get(audioId));
    if (missingIds.length) {
      const batch = readRelatedBatch(missingIds, session);
      missingIds.forEach((audioId, index) => {
        const request = batch.then(groups => {
          const videos = groups[index];
          if (videos.length) relatedCache.set(audioId, videos);
          return videos;
        }).finally(() => relatedRequests.delete(audioId));
        relatedRequests.set(audioId, request);
        reads.set(audioId, request);
      });
    }
    const catalog = new Map();
    await Promise.all(ids.map(async audioId => {
      try { catalog.set(audioId, await reads.get(audioId)); }
      catch (error) { if (requireComplete) throw error; }
    }));
    const missing = new Set();
    for (const track of recordings) {
      const known = catalog.get(track.audioId) || [];
      for (const link of array(track.references)) {
        if (link.videoId && !videoIds.get(link.videoId)?.levels.length && !known.some(video => sameVideo(link, video))) missing.add(link.videoId);
      }
    }
    if (missing.size) {
      try {
        const response = await call('video_detail', { id: [...missing].join(',') }, session);
        for (const raw of itemsOf(response, 'data').flat()) if (missing.has(id(raw?.video_id))) storeVideo(videoMetadata(raw));
      } catch { /* The explicit video ID or hash is still independently routable. */ }
    }
    // Build this page from its own completed read even if another chart evicts
    // the shared entries while video_detail is in flight.
    return catalog;
  }

  async function findBacking(track, session) {
    if (!(track.audioId && track.hash && track.fileName && track.base && track.duration) || backingPattern.test(track.title + track.version)) return null;
    const payload = await call('audio_accompany_matching', { mixId: track.audioId, hash: track.hash, fileName: track.fileName }, session);
    const row = payload.data;
    if (!row || typeof row !== 'object') return null;
    const backingId = id(row.accompanySongId || row.songid);
    const hash = hashOf(row.hash);
    const dur = durationMs(row.duration);
    const singer = text(row.singername || row.view_singername, 160);
    const suffix = text(row.suffix_audio_name || row.remark, 100);
    const title = text(row.songname);
    if (!(backingId && hash && hash !== track.hash && title && dur && Math.abs(track.duration - dur) <= 2 &&
      norm(baseTitle(title)) === norm(track.base) && matchArtists(artistNames(singer), artistNames(track.artist)) &&
      versionOf(suffix) === versionOf(track.version))) return null;
    const backing = { backingId, hash, duration: dur, artist: singer, title: `${title}（${suffix || '伴奏'}）`, base: track.base,
      version: track.version, extension: text(row.extname, 8), trackId: `accomp:${track.audioId}:${backingId}:${hash}`, hashes: { 128: hash } };
    tracks.set(backing.trackId, backing);
    return backing;
  }

  async function trackDetails(input, session) {
    const trackId = text(input.trackId, 128);
    if (trackId.startsWith('mv:')) {
      parseVideoPath(trackId);
      return { trackId, playability: 'unknown', offline: false, accompanimentPending: false, accompaniment: null };
    }
    const cached = session.observations.get(trackId);
    const track = await getTrack(trackId, session);
    const catalog = await loadRelated([track], session);
    const videos = relatedForTrack(track, catalog.get(track.audioId));
    if (cached && !cached.accompanimentPending) return { ...cached, relatedMvs: videos };
    const [match] = await Promise.allSettled([findBacking(track, session)]);
    if (match.reason?.status === 429) throw match.reason;
    const result = { trackId, durationSeconds: track.duration || undefined,
      playability: 'unknown', offline: false, accompanimentPending: match.status === 'rejected',
      accompaniment: match.value ? ref(match.value, 'audio') : null, relatedMvs: videos };
    session.observations.set(trackId, result);
    return result;
  }

  async function registerDevice(session) {
    if (session.guest?.dfid || !session.guest) return;
    if (!session.deviceRegistration) {
      session.deviceRegistration = register().finally(() => { session.deviceRegistration = null; });
    }
    return session.deviceRegistration;

    async function register() {
      let response = await call('register_dev', {}, session);
      // Registration sometimes acknowledges this guest without returning its device ID.
      if (Number(response.status) === 1 && !kugouErrorCode(response) && !text(response.data?.dfid, 100)) {
        await wait(1000);
        response = await call('register_dev', {}, session);
      }
      const code = kugouErrorCode(response);
      if (session.auth && kugouLoginExpired(code)) throw new HttpError(401, '酷狗登录已过期，请重新扫码', undefined, code);
      if (Number(response.status) === 0 || code) {
        throw new HttpError(502, '酷狗设备注册未通过', undefined, Number.isSafeInteger(code) && code !== 0 ? code : undefined);
      }
      const dfid = text(response.data?.dfid, 100);
      if (!dfid) throw new HttpError(502, '酷狗未返回已注册设备标识', undefined, DEVICE_ID_MISSING);
      session.guest.dfid = dfid;
    }
  }

  async function videoCandidates(track, input, session) {
    if (!eligible({ ...input, excludedQualities: [] }, 'mp4', '')) return [];
    let levels = track.levels;
    if (!levels.length && track.audioId) {
      const catalog = await loadRelated([track], session);
      const match = catalog.get(track.audioId)?.find(video => sameVideo(track, video));
      if (match) levels = match.levels;
    }
    if (!levels.length && track.videoId) {
      try {
        const detail = await call('video_detail', { id: track.videoId }, session);
        const exact = array(detail.data).flat().find(row => id(row.video_id) === track.videoId);
        levels = videoLevels(exact);
      } catch (error) { if (!track.hash) throw error; }
    }
    if (!levels.length && track.hash) levels = [{ key: 'mv-original', hash: track.hash }];
    const ordered = levels.slice().sort((a, b) => (b.width || 0) * (b.height || 0) - (a.width || 0) * (a.height || 0));
    const byHash = new Map();
    for (const level of ordered) if (!byHash.has(level.hash)) byHash.set(level.hash, level);
    levels = [...byHash.values()].filter(row => eligible(input, 'mp4', row.key));
    if (!levels.length) return [];
    const rights = await call('video_privilege', { hash: levels.map(row => row.hash).join(',') }, session);
    // The tracker call only carries the Hash. Explicitly entitled public video is the supported path.
    const permitted = new Map(array(rights.data).filter(row => row.status === 1 && row.privilege === 0).map(row => [hashOf(row.hash), row]));
    const results = await Promise.allSettled(levels.filter(row => permitted.has(row.hash)).map(async level => {
      const response = await call('video_url', { hash: level.hash }, session);
      const raw = response.data?.[level.hash.toLowerCase()] || response.data?.[level.hash];
      if (response.status !== 1 || !raw?.downurl || Number(raw.filesize) <= 0 || (level.size && Number(raw.filesize) !== level.size)) return null;
      const rightsForLevel = permitted.get(level.hash);
      if (rightsForLevel.info?.filesize && Number(raw.filesize) !== Number(rightsForLevel.info.filesize)) return null;
      return candidate(level.key, 'mp4', [raw.downurl, ...array(raw.backupdownurl)]);
    }));
    const candidates = results.map(row => row.value).filter(Boolean);
    if (!candidates.length) {
      const error = results.find(row => row.reason?.status === 429) || results.find(row => row.status === 'rejected');
      if (error) throw error.reason;
    }
    return candidates;
  }

  async function publicAudioCandidate(track, input) {
    if (!publicAudioInfo || !track.audioId || !track.duration) return null;
    const body = await publicAudioInfo(track.audioId, track.hash);
    const duration = Number(body?.timeLength);
    const size = Number(body?.fileSize);
    const fileHead = Number(body?.fileHead || 0);
    if (Number(body?.status) !== 1 || Number(body.errcode) !== 0 || Number(body.privilege) !== 0 ||
        Number(body.pay_type) !== 0 || Number(body.fail_process) !== 0 || previewAudio(body) ||
        (fileHead !== 0 && fileHead !== 100) || id(body.album_audio_id) !== track.audioId || hashOf(body.hash) !== track.hash ||
        !(size > 0) || !(duration > 0) || Math.abs(duration - track.duration) > 2) return null;
    const actual = AUDIO.find(level => level.format === body.extName && level.request === String(body.bitRate));
    if (!actual || !eligible(input, actual.format, actual.quality)) return null;
    return candidate(actual.quality, actual.format, [body.url, ...array(body.backup_url)]);
  }

  async function audioCandidates(track, input, session) {
    if (!track.hash) return [];
    const levels = AUDIO.filter(row => eligible(input, row.format, row.quality) && (!track.backingId || row.request === '128'));
    if (!levels.length) return [];
    try {
      await registerDevice(session);
    } catch (error) {
      if (session.auth || error.providerCode !== DEVICE_ID_MISSING) throw error;
      const publicMedia = await publicAudioCandidate(track, input).catch(failure => {
        if (failure.status === 429) throw failure;
        return null;
      });
      if (publicMedia) return [publicMedia];
      throw error;
    }
    const results = await Promise.allSettled(levels.map(async level => {
      let raw;
      try {
        raw = await call('song_url', { hash: track.hash, album_id: track.albumId, album_audio_id: track.audioId, quality: level.request }, session);
      } catch (error) {
        if (error.status === 403 || error.providerCode === 403) return null;
        throw error;
      }
      const body = raw.data || raw;
      const code = kugouErrorCode(raw);
      if (session.auth && kugouLoginExpired(code)) throw new HttpError(401, '酷狗登录已过期，请重新扫码', undefined, code);
      if (code === 403) return null;
      if (code) throw new HttpError(502, '酷狗音频取址失败，请稍后重试', undefined, code);
      const fileHead = Number(body.fileHead || 0);
      const timeLength = Number(body.timeLength || body.timelength);
      // The tracker returns fileHead=100 on complete recordings with a duration and file size.
      if (Number(body.status ?? raw.status) !== 1 || previewAudio(body) ||
          (fileHead > 0 && (fileHead !== 100 || !(timeLength > 0 && Number(body.fileSize || body.filesize) > 0)))) return null;
      if (track.audioId && body.album_audio_id != null && id(body.album_audio_id) !== track.audioId) return null;
      const urls = [body.url, body.play_url, ...array(body.url), ...array(body.backup_url), ...array(body.backupUrl), ...array(body.backupdownurl)];
      const mediaHash = hashOf(body.hash || body.filehash);
      const knownLevel = mediaHash && AUDIO.find(row => track.hashes?.[row.request] === mediaHash);
      const rawBitrate = Number(body.bitRate || body.bitrate);
      const bitrate = rawBitrate > 1000 ? Math.round(rawBitrate / 1000) : rawBitrate;
      const actualFormat = text(body.extName || body.extname || body.ext, 8).toLowerCase() || knownLevel?.format;
      const actual = knownLevel || (actualFormat === 'mp3' ? AUDIO.find(row => row.format === 'mp3' && Number(row.request) === bitrate) :
        actualFormat === 'flac' && AUDIO.find(row => row.request === String(body.quality)));
      if (!actual || actual.format !== actualFormat || !eligible(input, actualFormat, actual.quality)) return null;
      const expectedHash = track.hashes?.[actual.request];
      if (mediaHash && expectedHash && mediaHash !== expectedHash) return null;
      if (track.duration && timeLength > 0 && Math.abs(seconds(timeLength) - track.duration) > 2) return null;
      const media = candidate(actual.quality, actualFormat, urls);
      if (media && session.auth) media.accountScoped = true;
      return media;
    }));
    const candidates = [...new Map(results.map(row => row.value).filter(Boolean).map(row => [row.quality, row])).values()];
    candidates.sort((a, b) => AUDIO.findIndex(row => row.quality === a.quality) - AUDIO.findIndex(row => row.quality === b.quality));
    if (!candidates.length) {
      const error = results.find(row => row.reason?.status === 401) || results.find(row => row.reason?.status === 429) ||
        results.find(row => row.status === 'rejected');
      if (error) throw error.reason;
    }
    return candidates;
  }

  async function prepare(input, session) {
    const trackId = text(input.trackId, 128);
    if (trackId.startsWith('mv:')) {
      const route = parseVideoPath(trackId);
      const cached = videos.get(trackId) || videoIds.get(route.videoId);
      return { candidates: await videoCandidates(cached || route, input, session) };
    }
    return { candidates: await audioCandidates(await getTrack(trackId, session), input, session) };
  }

  async function lyrics(input, session) {
    const trackId = text(input.trackId, 128);
    if (trackId.startsWith('mv:')) return [];
    const track = await getTrack(trackId, session);
    if (!track.hash) return [];
    const search = await call('search_lyric', { hash: track.hash, album_audio_id: track.audioId, duration: track.duration && track.duration * 1000 }, session);
    const candidates = array(search.candidates).filter(row => row.id && row.accesskey &&
      (!track.artist || matchArtists(artistNames(row.singer), artistNames(track.artist))) &&
      (!track.duration || Math.abs(durationMs(row.duration) - track.duration) <= 2) &&
      (!track.base || norm(baseTitle(row.song)) === norm(track.base)) &&
      (!track.version || versionOf(text(row.song).slice(baseTitle(row.song).length)) === versionOf(track.version)));
    if (!candidates.length) return [];
    const lyric = candidates[0];
    const identity = { id: lyric.id, accesskey: lyric.accesskey };
    try {
      const timed = await call('lyric', { ...identity, fmt: 'krc' }, session);
      const lines = krcLines(timed.content);
      if (lines.length) return lines;
    } catch (error) {
      if (error.status === 429) throw error;
    }
    const confirmed = await call('lyric', { ...identity, fmt: 'lrc', decode: true }, session);
    return lrcLines(confirmed.decodeContent);
  }

  async function loginStart(channelId, session) {
    requireValue(channelId === 'kugou', '未知的酷狗登录通道');
    const response = await call('login_qr_key', {}, session);
    const key = requireValue(text(response.data?.qrcode || response.data?.key, 320), '酷狗未签发二维码', 502);
    const created = await call('login_qr_create', { key }, session);
    return { type: 'text', value: requireValue(webUrl(created.data?.url), '酷狗二维码链接无效', 502), upstream: key };
  }

  async function loginPoll(key, session) {
    const response = await call('login_qr_check', { key }, session);
    const data = response.data;
    if (Number(data?.status) === 4) {
      const credential = text(data.token, 1500);
      const user = id(data.userid);
      return { state: 'confirmed', auth: credential && user ? { displayName: text(data.nickname || data.username, 160),
        cookie: { token: credential, userid: user } } : null };
    }
    return { state: ({ 0: 'expired', 1: 'waiting', 2: 'scanned' })[Number(data?.status)] || 'expired' };
  }

  return { createGuest, search, versions: search, singers, singerSongs, charts, chartSongs, trackDetails, lyrics, prepare, loginStart,
    loginPoll, loginChannels: () => [{ id: 'kugou', title: '酷狗音乐 App' }],
    sessionStatus: session => ({ authenticated: Boolean(session.auth), displayName: session.auth?.displayName || undefined }) };
}

module.exports = { createProvider };
