'use strict';

const http = require('node:http');
const https = require('node:https');
const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { safeTitle } = require('./disc.cjs');
const { version, musicbrainzContact = '' } = require('../package.json');

const MAX_BYTES = 2 * 1024 * 1024;
const MAX_TEXT_BYTES = 256 * 1024;
const MAX_CACHED = 40;
const MAX_GNUDB_READS = 5;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const GNUDB_ID = /^gnudb:[a-z0-9_-]{1,32}:[0-9a-f]{8}$/i;
const CDDB_CATEGORY = /^[a-z0-9_-]{1,32}$/i;
const CDDB_DISCID = /^[0-9a-f]{8}$/i;
const clean = value => typeof value === 'string' ? value.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 512) : '';

function recorderTitle(value, fallback = 'Untitled') {
  const converted = clean(value).replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[–—]/g, '-')
    .normalize('NFD').replace(/[^\x20-\x7e]/g, '').replace(/\/{2,}/g, '/').trim().slice(0, 120);
  try { return safeTitle(converted); } catch { return fallback; }
}

// MusicBrainz Disc ID Calculation: SHA-1 of uppercase hex TOC, then modified Base64.
// cdparanoia uses LBA offsets; MusicBrainz includes the 150-sector lead-in.
function discIdentity(cd) {
  const tracks = cd?.tracks;
  if (!Array.isArray(tracks) || !tracks.length || tracks.length > 99 || tracks.some((t, i) =>
    t.number !== i + 1 || !Number.isInteger(t.start) || !Number.isInteger(t.sectors) ||
    t.start < 0 || t.sectors <= 0 || t.start + t.sectors > 600000 ||
    (i && tracks[i - 1].start + tracks[i - 1].sectors !== t.start))) {
    throw new Error('Online lookup is unavailable for this CD layout. You can still add its audio tracks.');
  }
  const offsets = tracks.map(t => t.start + 150);
  const leadout = tracks.at(-1).start + tracks.at(-1).sectors + 150;
  const hex = (number, width) => number.toString(16).toUpperCase().padStart(width, '0');
  const input = '01' + hex(tracks.length, 2) + hex(leadout, 8) +
    Array.from({ length: 99 }, (_, i) => hex(offsets[i] || 0, 8)).join('');
  const id = createHash('sha1').update(input, 'ascii').digest('base64').replace(/\+/g, '.').replace(/\//g, '_').replace(/=/g, '-');
  return { id, toc: [1, tracks.length, leadout, ...offsets].join(' ') };
}

function cddbDigitSum(number) {
  let value = Math.max(0, Math.floor(number)), sum = 0;
  while (value > 0) { sum += value % 10; value = Math.floor(value / 10); }
  return sum;
}

// Standard CDDB1 / FreeDB / GnuDB disc ID calculation using 150-sector lead-in offsets.
function cddbIdentity(cd) {
  discIdentity(cd);
  const tracks = cd.tracks;
  const offsets = tracks.map(t => t.start + 150);
  const leadout = tracks.at(-1).start + tracks.at(-1).sectors + 150;
  const n = offsets.reduce((sum, offset) => sum + cddbDigitSum(Math.floor(offset / 75)), 0);
  const totalSeconds = Math.floor(leadout / 75);
  const durationSeconds = totalSeconds - Math.floor(offsets[0] / 75);
  const id = ((((n % 0xff) << 24) | ((durationSeconds & 0xffff) << 8) | (tracks.length & 0xff)) >>> 0)
    .toString(16).padStart(8, '0');
  return { id, trackCount: tracks.length, offsets, totalSeconds };
}

function parseCddbQuery(text) {
  if (typeof text !== 'string') throw new Error('GnuDB did not return usable data.');
  const lines = text.replace(/\r\n?/g, '\n').split('\n').filter(Boolean);
  if (!lines.length) throw new Error('GnuDB returned an empty response.');
  const header = lines[0].match(/^(\d{3})\s*(.*)$/);
  if (!header) throw new Error('GnuDB returned an unrecognized response.');
  const code = Number(header[1]);
  if (code === 202) return [];
  const parseLine = (line, exact) => {
    const match = line.match(/^([a-z0-9_-]{1,32})\s+([0-9a-f]{8})\s+(.+)$/i);
    if (!match) return null;
    const category = match[1].toLowerCase(), discId = match[2].toLowerCase();
    if (!CDDB_CATEGORY.test(category) || !CDDB_DISCID.test(discId)) return null;
    return { category, discId, summary: clean(match[3]), exact };
  };
  if (code === 200) {
    const entry = parseLine(header[2], true);
    return entry ? [entry] : [];
  }
  if (code === 210 || code === 211) {
    const exact = code === 210;
    const matches = [], seen = new Set();
    for (const line of lines.slice(1)) {
      if (line === '.') break;
      const entry = parseLine(line, exact);
      if (!entry) continue;
      const key = `${entry.category}:${entry.discId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      matches.push(entry);
      if (matches.length >= MAX_GNUDB_READS) break;
    }
    return matches;
  }
  const error = new Error(`GnuDB returned status ${code}.`);
  error.cddbCode = code;
  throw error;
}

function parseCddbEntry(text, cd, match) {
  if (typeof text !== 'string') return null;
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const first = (lines[0] || '').match(/^(\d{3})\b/);
  if (!first || Number(first[1]) !== 210) return null;
  const fields = new Map();
  for (const line of lines.slice(1)) {
    if (line === '.') break;
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const value = line.slice(eq + 1);
    fields.set(key, (fields.get(key) || '') + value);
  }
  const dtitle = clean(fields.get('DTITLE') || '');
  if (!dtitle) return null;
  const split = dtitle.indexOf(' / ');
  const artist = split >= 0 ? clean(dtitle.slice(0, split)) : '';
  const album = split >= 0 ? clean(dtitle.slice(split + 3)) : dtitle;
  if (!album) return null;
  // Reject entries with a different track count than the scanned CD.
  if (fields.has(`TTITLE${cd.tracks.length}`)) return null;
  const rawTracks = [];
  for (let i = 0; i < cd.tracks.length; i++) {
    const title = clean(fields.get(`TTITLE${i}`) || '');
    if (!title) return null;
    rawTracks.push(title);
  }
  const various = /^various(\s+artists)?$/i.test(artist) || rawTracks.every(t => t.includes(' / '));
  const tracks = rawTracks.map((raw, i) => {
    if (various) {
      const idx = raw.indexOf(' / ');
      if (idx > 0 && idx < raw.length - 3) {
        return { number: i + 1, title: clean(raw.slice(idx + 3)), artist: clean(raw.slice(0, idx)) };
      }
    }
    return { number: i + 1, title: raw, artist };
  });
  const releaseId = `gnudb:${match.category}:${match.discId}`;
  const genre = clean(fields.get('DGENRE') || '');
  return {
    id: `${releaseId}:1`,
    releaseId,
    album,
    artist,
    date: clean(fields.get('DYEAR') || ''),
    country: '',
    edition: [genre, 'GnuDB'].filter(Boolean).join(' · '),
    discNumber: 1,
    discTitle: '',
    exact: Boolean(match.exact),
    tracks
  };
}

function artistCredit(credits) {
  if (!Array.isArray(credits)) return '';
  return clean(credits.slice(0, 30).map(c => typeof c === 'string' ? c :
    (clean(c?.name) || clean(c?.artist?.name)) + (typeof c?.joinphrase === 'string' ? c.joinphrase : '')).join(''));
}

function validCached(candidates, count) {
  return Array.isArray(candidates) && candidates.length > 0 && candidates.length <= 60 && candidates.every(c =>
    c && (UUID.test(c.releaseId) || GNUDB_ID.test(c.releaseId)) &&
    Number.isInteger(c.discNumber) && c.discNumber >= 1 && c.discNumber <= 100 &&
    c.id === `${c.releaseId}:${c.discNumber}` && typeof c.exact === 'boolean' &&
    ['album', 'artist', 'date', 'country', 'edition', 'discTitle'].every(k => typeof c[k] === 'string' && c[k].length <= 512) &&
    Array.isArray(c.tracks) && c.tracks.length > 0 && c.tracks.length <= 99 && (!count || c.tracks.length === count) &&
    c.tracks.every((t, i) => t && t.number === i + 1 && typeof t.title === 'string' && t.title.length <= 512 &&
      typeof t.artist === 'string' && t.artist.length <= 512));
}

function parseReleases(data, cd, identity = discIdentity(cd)) {
  if (!data || !Array.isArray(data.releases)) {
    if (data && (data['release-count'] === 0 || data.error)) return [];
    throw new Error('The album service returned an incomplete response. You can add the tracks without names.');
  }
  const results = [], seen = new Set();
  for (const release of data.releases.slice(0, 500)) {
    if (!release || !UUID.test(release.id) || !clean(release.title) || !Array.isArray(release.media)) continue;
    for (const medium of release.media.slice(0, 100)) {
      if (!medium || !Number.isInteger(medium.position) || medium.position < 1 || medium.position > 100 ||
          !Array.isArray(medium.tracks) || medium.tracks.length !== cd.tracks.length) continue;
      const id = `${release.id}:${medium.position}`;
      if (seen.has(id)) continue;
      if (medium.tracks.some(t => !t || !Number.isInteger(t.position))) continue;
      const rawTracks = [...medium.tracks].sort((a, b) => a.position - b.position);
      if (rawTracks.some((t, i) => !t || t.position !== cd.tracks[i].number || !clean(t.title || t.recording?.title))) continue;
      const exact = Array.isArray(medium.discs) && medium.discs.some(d => d?.id === identity.id);
      // Fuzzy matches must have a compatible track list and lengths; users always choose them.
      const differences = rawTracks.map((t, i) => {
        const length = t.length ?? t.recording?.length;
        return typeof length === 'number' && length > 0 ? Math.abs(length / 1000 - cd.tracks[i].sectors / 75) : Infinity;
      });
      if (!exact && (differences.some(d => d > 3) || differences.reduce((a, b) => a + b, 0) > 8)) continue;
      const artist = artistCredit(release['artist-credit']);
      results.push({ id, releaseId: release.id, album: clean(release.title), artist,
        date: clean(release.date), country: clean(release.country), edition: clean(release.disambiguation),
        discNumber: medium.position, discTitle: clean(medium.title), exact,
        tracks: rawTracks.map(t => ({ number: t.position, title: clean(t.title || t.recording?.title),
          artist: artistCredit(t['artist-credit']) || artistCredit(t.recording?.['artist-credit']) || artist })) });
      seen.add(id);
    }
  }
  return results.sort((a, b) => Number(b.exact) - Number(a.exact) ||
    a.album.localeCompare(b.album) || a.date.localeCompare(b.date) || a.country.localeCompare(b.country)).slice(0, 60);
}

function requestJson(url, options = {}) {
  const { userAgent, timeoutMs = 12000, get = https.get } = options;
  return new Promise((resolve, reject) => {
    let request, timer, httpError, settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true; clearTimeout(timer);
      error ? reject(error) : resolve(value);
    };
    request = get(url, { headers: { Accept: 'application/json', 'User-Agent': userAgent } }, response => {
      const status = response.statusCode;
      if (status !== 200) {
        httpError = new Error(status === 404 ? 'No album match was found.' :
          status === 429 || status === 503 ? 'MusicBrainz is busy. Try again in a minute, or add tracks without names.' :
          status === 400 ? 'MusicBrainz rejected this app\'s lookup request (HTTP 400). Please save a diagnostics report. You can still add tracks.' :
          status === 401 || status === 403 ? `MusicBrainz refused access (HTTP ${status}). Please save a diagnostics report. You can still add tracks.` :
            `MusicBrainz returned HTTP ${status}. You can still add tracks; save a diagnostics report if this continues.`);
        httpError.status = status;
      }
      let size = 0; const chunks = [];
      response.on('data', chunk => {
        size += chunk.length;
        if (size > (httpError ? 16384 : MAX_BYTES)) {
          const error = httpError || new Error('The album response was too large. Add tracks without names or try another CD.');
          finish(error); response.destroy(); request?.destroy(); return;
        }
        chunks.push(chunk);
      });
      response.on('error', error => finish(httpError || error));
      response.on('aborted', () => finish(httpError || new Error('The album connection ended early. Try again.')));
      response.on('end', () => {
        if (settled) return;
        if (httpError) {
          // Keep a bounded JSON explanation in Diagnostics, never raw HTML in the UI.
          try { httpError.detail = clean(JSON.parse(Buffer.concat(chunks).toString('utf8'))?.error); }
          catch { /* Some proxies and service errors return HTML instead of JSON. */ }
          finish(httpError); return;
        }
        try { finish(null, JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
        catch { finish(new Error('The album service did not return usable data. Check your connection or try again later.')); }
      });
    });
    request.on('error', cause => {
      const error = httpError || new Error('Could not reach MusicBrainz. Check your connection; recording still works offline.');
      if (typeof cause.code === 'string') error.code = cause.code.slice(0, 80);
      finish(error);
    });
    timer = setTimeout(() => {
      finish(httpError || new Error('Album lookup took too long. You can still add tracks, or try again later.'));
      request.destroy();
    }, timeoutMs);
  });
}

function requestHttpText(url, options = {}) {
  const { userAgent, timeoutMs = 10000, get } = options;
  const transport = get || (url.protocol === 'https:' ? https.get : http.get);
  return new Promise((resolve, reject) => {
    let request, timer, httpError, settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true; clearTimeout(timer);
      error ? reject(error) : resolve(value);
    };
    request = transport(url, { headers: { Accept: 'text/plain', 'User-Agent': userAgent } }, response => {
      const status = response.statusCode;
      if (status !== 200) {
        httpError = new Error(`GnuDB returned HTTP ${status}.`);
        httpError.status = status;
      }
      let size = 0; const chunks = [];
      response.on('data', chunk => {
        size += chunk.length;
        if (size > (httpError ? 16384 : MAX_TEXT_BYTES)) {
          const error = httpError || new Error('The GnuDB response was too large.');
          finish(error); response.destroy(); request?.destroy(); return;
        }
        chunks.push(chunk);
      });
      response.on('error', error => finish(httpError || error));
      response.on('aborted', () => finish(httpError || new Error('The GnuDB connection ended early.')));
      response.on('end', () => {
        if (settled) return;
        if (httpError) { finish(httpError); return; }
        const text = Buffer.concat(chunks).toString('utf8');
        if (/^\s*<!doctype|^\s*<html/i.test(text)) {
          finish(new Error('GnuDB did not return usable CDDB data.'));
          return;
        }
        finish(null, text);
      });
    });
    request.on('error', cause => {
      const error = httpError || new Error('Could not reach GnuDB.');
      if (typeof cause.code === 'string') error.code = cause.code.slice(0, 80);
      finish(error);
    });
    timer = setTimeout(() => {
      finish(httpError || new Error('GnuDB lookup took too long.'));
      request.destroy();
    }, timeoutMs);
  });
}

function isTransientError(error) {
  if (!error) return false;
  if (error.status === undefined) return true;
  return error.status === 502 || error.status === 503 || error.status === 504;
}

class CdMetadata {
  constructor({ cachePath, request = requestJson, requestText, log = () => {}, now = Date.now, sleep = delay,
    contact = musicbrainzContact, retries } = {}) {
    this.cachePath = cachePath; this.request = request;
    this.requestText = requestText !== undefined ? requestText : (request === requestJson ? requestHttpText : null);
    this.retries = Number.isInteger(retries) ? Math.max(0, retries) : (request === requestJson ? 1 : 0);
    this.log = log; this.now = now; this.sleep = sleep;
    // Set a real fork-maintainer URL/email before public release. Do not impersonate upstream.
    this.userAgent = `Platinum-MD-Next/${version} (${contact || 'unpublished local preview'})`;
    this.cddbHello = `platinum-md-next users.noreply.github.com Platinum-MD-Next ${version}`;
    this.cache = new Map(); this.inflight = new Map(); this.chain = Promise.resolve(); this.nextRequest = 0;
    this.loaded = this.loadCache();
  }

  async loadCache() {
    if (!this.cachePath) return;
    try {
      if ((await fs.stat(this.cachePath)).size > 5 * MAX_BYTES) return;
      const data = JSON.parse(await fs.readFile(this.cachePath, 'utf8'));
      if (data.version !== 1 || !Array.isArray(data.entries)) return;
      for (const entry of data.entries.slice(-MAX_CACHED)) {
        if (entry && /^[A-Za-z0-9._-]{28}$/.test(entry.id) && validCached(entry.candidates)) {
          this.cache.set(entry.id, entry.candidates);
        }
      }
    } catch { /* A missing/damaged cache must never block recording or a fresh lookup. */ }
  }

  async saveCache() {
    if (!this.cachePath) return;
    const temporary = this.cachePath + '.new';
    try {
      await fs.mkdir(path.dirname(this.cachePath), { recursive: true });
      const entries = [...this.cache].slice(-MAX_CACHED).map(([id, candidates]) => ({ id, candidates }));
      let content = JSON.stringify({ version: 1, entries });
      while (Buffer.byteLength(content) > 5 * MAX_BYTES && entries.length > 1) {
        entries.shift(); content = JSON.stringify({ version: 1, entries });
      }
      if (Buffer.byteLength(content) > 5 * MAX_BYTES) return;
      await fs.writeFile(temporary, content, { mode: 0o600 });
      await fs.rename(temporary, this.cachePath);
    } catch { this.log('cd-metadata-cache-unavailable'); }
  }

  async storeCache(id, candidates) {
    if (!candidates.length) return;
    this.cache.delete(id); this.cache.set(id, candidates);
    while (this.cache.size > MAX_CACHED) this.cache.delete(this.cache.keys().next().value);
    await this.saveCache();
  }

  async lookupGnuDb(cd) {
    if (!this.requestText) return null;
    const cddb = cddbIdentity(cd);
    const queryUrl = new URL('http://gnudb.gnudb.org/~cddb/cddb.cgi');
    queryUrl.search = new URLSearchParams({
      cmd: ['cddb', 'query', cddb.id, cddb.trackCount, ...cddb.offsets, cddb.totalSeconds].join(' '),
      hello: this.cddbHello,
      proto: '6'
    }).toString();
    this.log('cd-metadata-request', { provider: 'GnuDB', discId: cddb.id });
    try {
      const queryText = await this.requestText(queryUrl, { userAgent: this.userAgent });
      const matches = parseCddbQuery(queryText);
      const candidates = [], seen = new Set();
      for (const match of matches) {
        const readUrl = new URL('http://gnudb.gnudb.org/~cddb/cddb.cgi');
        readUrl.search = new URLSearchParams({
          cmd: `cddb read ${match.category} ${match.discId}`,
          hello: this.cddbHello,
          proto: '6'
        }).toString();
        try {
          const entryText = await this.requestText(readUrl, { userAgent: this.userAgent });
          const parsed = parseCddbEntry(entryText, cd, match);
          if (parsed && !seen.has(parsed.id)) {
            seen.add(parsed.id);
            candidates.push(parsed);
          }
        } catch (readError) {
          this.log('cd-metadata-fallback-read-failed', { provider: 'GnuDB', category: match.category,
            discId: match.discId, message: readError.message, status: readError.status, code: readError.code });
        }
      }
      candidates.sort((a, b) => Number(b.exact) - Number(a.exact) || a.album.localeCompare(b.album));
      this.log('cd-metadata-result', { provider: 'GnuDB', matches: candidates.length });
      return candidates;
    } catch (error) {
      this.log('cd-metadata-fallback-unavailable', { provider: 'GnuDB', message: error.message,
        status: error.status, code: error.code, cddbCode: error.cddbCode });
      return null;
    }
  }

  async lookup(cd, refresh = false) {
    const identity = discIdentity(cd);
    await this.loaded;
    const found = this.cache.get(identity.id);
    const cached = validCached(found, cd.tracks.length) ? found : undefined;
    if (!refresh && cached) return { candidates: cached, cached: true };
    if (this.inflight.has(identity.id)) return this.inflight.get(identity.id);
    const pending = this.chain.catch(() => {}).then(async () => {
      const finishGnuDb = async () => {
        const fallback = await this.lookupGnuDb(cd);
        if (!fallback || !fallback.length) return null;
        await this.storeCache(identity.id, fallback);
        const exact = fallback.filter(r => r.exact);
        const message = exact.length === 1
          ? 'Found via GnuDB (CDDB). Check the album and track names below.'
          : 'Found via GnuDB (CDDB). Choose the edition that matches your CD, or continue without names.';
        return { candidates: fallback, cached: false, provider: 'GnuDB', message };
      };

      const wait = this.nextRequest - this.now();
      if (wait > 2000) {
        const gnudbResult = await finishGnuDb();
        if (gnudbResult) return gnudbResult;
        if (cached) return { candidates: cached, cached: true, message: 'Showing saved album information while MusicBrainz is busy.' };
        throw new Error('MusicBrainz asked us to pause. Try again in a minute; recording still works.');
      }
      if (wait > 0) await this.sleep(wait);
      const url = new URL(`https://musicbrainz.org/ws/2/discid/${identity.id}`);
      // URLSearchParams encodes spaces as '+' separators. Literal '+' values
      // become '%2B' and MusicBrainz rejects the resulting single inc token.
      // DiscID lookups add media/disc IDs automatically. Explicit 'discids' and
      // 'releases' are not accepted by this endpoint (unlike other resources).
      url.search = new URLSearchParams({ fmt: 'json', inc: 'recordings artist-credits',
        toc: identity.toc, cdstubs: 'no' }).toString();

      let lastError = null;
      for (let attempt = 0; attempt <= this.retries; attempt++) {
        if (attempt > 0) await this.sleep(1500);
        this.nextRequest = this.now() + 1100; // MusicBrainz allows at most one request per second.
        this.log('cd-metadata-request', { provider: 'MusicBrainz', discId: identity.id, ...(attempt ? { attempt: attempt + 1 } : {}) });
        try {
          const data = await this.request(url, { userAgent: this.userAgent });
          const candidates = parseReleases(data, cd, identity);
          if (candidates.length) {
            await this.storeCache(identity.id, candidates);
            this.log('cd-metadata-result', { provider: 'MusicBrainz', matches: candidates.length });
            return { candidates, cached: false };
          }
          this.log('cd-metadata-result', { provider: 'MusicBrainz', matches: 0 });
          const gnudbResult = await finishGnuDb();
          if (gnudbResult) return gnudbResult;
          return { candidates: [], cached: false };
        } catch (error) {
          if (error.status === 404) {
            const gnudbResult = await finishGnuDb();
            if (gnudbResult) return gnudbResult;
            return { candidates: [], cached: false };
          }
          lastError = error;
          if (attempt < this.retries && isTransientError(error)) {
            this.log('cd-metadata-retry', { provider: 'MusicBrainz', attempt: attempt + 1,
              message: error.message, status: error.status, code: error.code });
            continue;
          }
          break;
        }
      }
      if (lastError.status === 429) this.nextRequest = this.now() + 60000;
      else if (lastError.status === 503) this.nextRequest = this.now() + 15000;
      this.log('cd-metadata-unavailable', { message: lastError.message, status: lastError.status,
        code: lastError.code, detail: lastError.detail });
      const gnudbResult = await finishGnuDb();
      if (gnudbResult) return gnudbResult;
      if (cached) return { candidates: cached, cached: true, message: 'Showing saved album information; the online service is unavailable.' };
      throw lastError;
    });
    this.chain = pending;
    this.inflight.set(identity.id, pending);
    try { return await pending; } finally { this.inflight.delete(identity.id); }
  }
}

module.exports = {
  CdMetadata,
  discIdentity,
  cddbIdentity,
  parseReleases,
  parseCddbQuery,
  parseCddbEntry,
  recorderTitle,
  requestJson,
  requestHttpText
};
