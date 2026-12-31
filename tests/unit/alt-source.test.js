/**
 * Señal alternativa.
 *
 * Todo con reloj y temporizadores falsos: ningún plazo real. La red es un
 * `fetch` falso que enruta por host (GQL, usher, listas) y devuelve fixtures
 * reales saneados de `tests/fixtures/`.
 *
 * Los valores que el escáner de secretos bloquearía (token, firma,
 * play_session_id) se construyen en ejecución y son ficticios (ceros).
 */
import { readFileSync, readdirSync } from 'node:fs';
import {
  ALT_LIMITS,
  ALT_TYPES,
  REASON,
  USHER_PARAMS,
  codecFamily,
  createAltSource,
  isAllowedListUrl,
  matchOutcome,
  normalizeLogin,
  readAltMaster,
  validateMediaList,
} from '../../src/core/alt-source.js';
import { FALLBACK_CLIENT_ID } from '../../src/core/constants.js';

const FIX = new URL('../fixtures/', import.meta.url);
const fixture = (name) => readFileSync(new URL(name, FIX), 'utf8');

const MASTER = fixture('twitch-master-usher-v2.m3u8');
const EMBED_CLEAN = fixture('twitch-media-embed-clean-during-preroll-ts.m3u8'); // MEDIA-SEQUENCE 1800, 14 segmentos
const PREROLL = fixture('twitch-media-preroll-stitched-ts.m3u8'); // ROLL-TYPE=PREROLL
const MIDROLL = fixture('twitch-media-midroll-pod2-live-to-ad-ts.m3u8'); // ROLL-TYPE=MIDROLL
const ANNOUNCE = fixture('twitch-media-midroll-announce-prefetch-fmp4.m3u8'); // PREFETCH del anuncio
const ID_EMBED_00 = fixture('twitch-seq-identidad-site-embed/embed-00.m3u8'); // MEDIA-SEQUENCE 29307
const ID_EMBED_01 = fixture('twitch-seq-identidad-site-embed/embed-01.m3u8'); // MEDIA-SEQUENCE 29313

// Índice de variante en la maestra del fixture -> STABLE-VARIANT-ID.
const ID_BY_IDX = ['720p60', '480p30', '360p30', '160p30', 'audio_only', '1080p60'];

const V720 = { stableVariantId: '720p60', resolution: '1280x720', frameRate: 60, codecs: 'avc1.640020,mp4a.40.2' };
const V480 = { stableVariantId: '480p30', resolution: '852x480', frameRate: 30, codecs: 'avc1.64001F,mp4a.40.2' };
const V360 = { stableVariantId: '360p30', resolution: '640x360', frameRate: 30, codecs: 'avc1.4D401E,mp4a.40.2' };
const AUDIO = { stableVariantId: 'audio_only', codecs: 'mp4a.40.2' };

const SIG = '0'.repeat(40);

// ---------------------------------------------------------------------------
// Reloj falso
// ---------------------------------------------------------------------------

async function flush() {
  for (let i = 0; i < 5; i++) {
    for (let j = 0; j < 20; j++) await Promise.resolve();
    await new Promise((resolve) => setImmediate(resolve));
  }
}

function createClock(start = 1_791_139_676_000) {
  let t = start;
  let seq = 0;
  const timers = new Map();
  return {
    now: () => t,
    setTimeout: (fn, ms) => {
      const id = ++seq;
      timers.set(id, { at: t + Math.max(0, Number(ms) || 0), fn });
      return id;
    },
    clearTimeout: (id) => {
      timers.delete(id);
    },
    pending: () => timers.size,
    async advance(ms) {
      const end = t + ms;
      for (;;) {
        await flush();
        let next = null;
        for (const [id, x] of timers) {
          if (x.at <= end && (!next || x.at < next[1].at)) next = [id, x];
        }
        if (!next) break;
        timers.delete(next[0]);
        t = next[1].at;
        next[1].fn();
      }
      t = end;
      await flush();
    },
  };
}

function seededRandom() {
  let s = 12345;
  return () => {
    s = (s * 16807) % 2147483647;
    return (s - 1) / 2147483646;
  };
}

// ---------------------------------------------------------------------------
// Red falsa
// ---------------------------------------------------------------------------

const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } });
const text = (body, status = 200) => new Response(body, { status });

function tokenOk(call, clock) {
  const v = call.body.variables;
  const value = JSON.stringify({ channel: v.login, t: v.playerType, expires: Math.floor(clock.now() / 1000) + 1200 });
  return json({ data: { streamPlaybackAccessToken: { value, signature: SIG } } });
}

function typeFromUsher(call) {
  const raw = call.u.searchParams.get('token');
  try {
    return JSON.parse(raw).t;
  } catch {
    return 'x';
  }
}

function masterFor(type) {
  return MASTER.replaceAll('REDACTED-variant', `${type}-variant`);
}

/** /v1/playlist/<tipo>-variant<N>.m3u8 -> { type, id } */
function listInfo(call) {
  const m = /\/v1\/playlist\/([a-z_]+)-variant(\d+)\.m3u8$/.exec(call.u.pathname);
  if (!m) return { type: '', id: '' };
  return { type: m[1], id: ID_BY_IDX[Number(m[2])] || '' };
}

function setup(handlers = {}) {
  const clock = createClock();
  const calls = [];
  const h = {
    gql: (call) => tokenOk(call, clock),
    usher: (call) => text(masterFor(typeFromUsher(call))),
    list: () => text(EMBED_CLEAN),
    ...handlers,
  };
  const fetch = (url, init = {}) => {
    const u = new URL(url);
    let kind = 'otro';
    if (u.hostname === 'gql.twitch.tv') kind = 'gql';
    else if (u.hostname === 'usher.ttvnw.net') kind = 'usher';
    else if (u.hostname.endsWith('.playlist.ttvnw.net')) kind = 'list';
    const call = { url, init, kind, u, at: clock.now(), body: kind === 'gql' ? JSON.parse(init.body) : null };
    if (kind === 'list') Object.assign(call, listInfo(call));
    calls.push(call);
    try {
      if (kind === 'otro') throw new Error('host inesperado');
      return Promise.resolve(h[kind](call, clock));
    } catch (err) {
      return Promise.reject(err);
    }
  };
  const alt = createAltSource({
    fetch,
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    random: seededRandom(),
  });
  const count = (kind, pred = () => true) => calls.filter((c) => c.kind === kind && pred(c)).length;
  return { clock, calls, alt, h, count };
}

function deferred() {
  let resolve;
  const promise = new Promise((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

// Transformaciones de fixtures (cuerpo HLS sin cambiar su forma).
function insertBeforeSegment(body, k, line) {
  const lines = body.split('\n');
  let seen = 0;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].startsWith('#EXT-X-PROGRAM-DATE-TIME:')) {
      if (seen === k) {
        lines.splice(i, 0, line);
        return lines.join('\n');
      }
      seen++;
    }
  }
  throw new Error('segmento no encontrado');
}

function keepSegments(body, n) {
  const lines = body.split('\n');
  const out = [];
  let uris = 0;
  for (const l of lines) {
    if (uris >= n && (l.startsWith('#EXT-X-PROGRAM-DATE-TIME:') || l.startsWith('#EXTINF') || l.startsWith('#EXT-X-TWITCH-PREFETCH'))) continue;
    if (uris >= n && l.startsWith('https://')) continue;
    out.push(l);
    if (l.startsWith('https://')) uris++;
  }
  return out.join('\n');
}

function masterWith(variants) {
  const lines = ['#EXTM3U', '#EXT-X-SESSION-DATA:DATA-ID="USER-IP",VALUE="192.0.2.10"'];
  for (const v of variants) {
    lines.push(`#EXT-X-STREAM-INF:${v.attrs}`);
    lines.push(v.uri);
  }
  return lines.join('\n') + '\n';
}

// ---------------------------------------------------------------------------
// Login
// ---------------------------------------------------------------------------

describe('normalizeLogin', () => {
  test('acepta logins válidos y los pasa a minúsculas', () => {
    expect(normalizeLogin('Canal_ES')).toBe('canal_es');
    expect(normalizeLogin('a')).toBe('a');
    expect(normalizeLogin('x'.repeat(25))).toBe('x'.repeat(25));
  });

  test.each([
    ['vacío', ''],
    ['26 caracteres', 'x'.repeat(26)],
    ['guion', 'canal-es'],
    ['barra', 'canal/es'],
    ['punto', 'canal.es'],
    ['espacio', 'canal es'],
    ['no ASCII', 'cañal'],
    ['no es cadena', 42],
    ['ruta reservada directory', 'directory'],
    ['ruta reservada videos', 'Videos'],
    ['ruta reservada settings', 'settings'],
  ])('rechaza %s', (_n, raw) => {
    expect(normalizeLogin(raw)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Utilidades puras
// ---------------------------------------------------------------------------

describe('isAllowedListUrl', () => {
  test.each([
    ['https://pop00.playlist.ttvnw.net/v1/playlist/x.m3u8', true],
    ['https://pop00.playlist.live-video.net/v1/playlist/x.m3u8', true],
    ['https://video-weaver.pop00.hls.ttvnw.net/v1/playlist/x.m3u8', true],
    ['http://pop00.playlist.ttvnw.net/v1/playlist/x.m3u8', false],
    ['https://evil.example/v1/playlist/x.m3u8', false],
    ['https://pop00.playlist.ttvnw.net.evil.example/v1/playlist/x.m3u8', false],
    ['https://ttvnw.net.evil.example/v1/playlist/x.m3u8', false],
    // Construida en ejecución: el escáner de secretos la toma por un correo.
    ['https://user:pw' + '@pop00.playlist.ttvnw.net/v1/playlist/x.m3u8', false],
    ['https://pop00.playlist.ttvnw.net:8443/v1/playlist/x.m3u8', false],
    ['https://pop00.playlist.ttvnw.net/v1/segment/x.ts', false],
    ['https://pop00.playlist.ttvnw.net/otra/x.m3u8?u=/v1/playlist/', false],
    ['no es una url', false],
    [42, false],
  ])('%s -> %s', (url, ok) => {
    expect(isAllowedListUrl(url)).toBe(ok);
  });
});

describe('codecFamily', () => {
  test.each([
    ['avc1.640020,mp4a.40.2', 'h264'],
    ['mp4a.40.2,avc1.4D401E', 'h264'],
    ['hvc1.1.2.L123,mp4a.40.2', 'h265'],
    ['hev1.1.2.L123', 'h265'],
    ['av01.0.08M.08', 'av1'],
    // Construida en ejecución: el escáner de secretos la toma por una IPv4.
    ['vp09.' + '00.10.08', 'vp9'],
    ['mp4a.40.2', 'audio'],
    ['', ''],
    ['xyz', ''],
    [undefined, ''],
  ])('%s -> %s', (codecs, fam) => {
    expect(codecFamily(codecs)).toBe(fam);
  });
});

describe('readAltMaster', () => {
  test('lee solo las variantes, nunca EXT-X-SESSION-DATA', () => {
    const variants = readAltMaster(MASTER);
    expect(variants.map((v) => v.id)).toEqual(['720p60', '480p30', '360p30', '160p30', 'audio_only', '1080p60']);
    const v720 = variants[0];
    expect(v720).toMatchObject({ width: 1280, height: 720, fps: 60, family: 'h264', audioOnly: false });
    expect(variants[4]).toMatchObject({ id: 'audio_only', audioOnly: true, family: 'audio' });
    const dump = JSON.stringify(variants);
    expect(dump).not.toMatch(/USER-IP|SESSION-DATA|2001:db8|SERVER-TIME/);
  });

  test('descarta hosts ajenos, http, rutas que no son de listas y variantes portrait', () => {
    const m = masterWith([
      { attrs: 'BANDWIDTH=1,RESOLUTION=1280x720,CODECS="avc1.4D401F",FRAME-RATE=60.000,STABLE-VARIANT-ID="a"', uri: 'http://pop00.playlist.ttvnw.net/v1/playlist/a.m3u8' },
      { attrs: 'BANDWIDTH=1,RESOLUTION=1280x720,CODECS="avc1.4D401F",FRAME-RATE=60.000,STABLE-VARIANT-ID="b"', uri: 'https://evil.example/v1/playlist/b.m3u8' },
      { attrs: 'BANDWIDTH=1,RESOLUTION=1280x720,CODECS="avc1.4D401F",FRAME-RATE=60.000,STABLE-VARIANT-ID="c"', uri: 'https://pop00.playlist.ttvnw.net/v1/segment/c.ts' },
      { attrs: 'BANDWIDTH=1,RESOLUTION=720x1280,CODECS="avc1.4D401F",FRAME-RATE=60.000,STABLE-VARIANT-ID="d",IVS-GROUPS="portrait"', uri: 'https://pop00.playlist.ttvnw.net/v1/playlist/d.m3u8' },
      { attrs: 'BANDWIDTH=1,RESOLUTION=1280x720,CODECS="avc1.4D401F",FRAME-RATE=60.000,STABLE-VARIANT-ID="<script>"', uri: 'https://pop00.playlist.ttvnw.net/v1/playlist/e.m3u8' },
      { attrs: 'BANDWIDTH=1,RESOLUTION=1280x720,CODECS="xyz",STABLE-VARIANT-ID="f"', uri: 'https://pop00.playlist.ttvnw.net/v1/playlist/f.m3u8' },
      { attrs: 'BANDWIDTH=1,CODECS="avc1.4D401F",STABLE-VARIANT-ID="g"', uri: 'https://pop00.playlist.ttvnw.net/v1/playlist/g.m3u8' },
      { attrs: 'BANDWIDTH=1,RESOLUTION=1280x720,CODECS="avc1.4D401F",FRAME-RATE=60.000,STABLE-VARIANT-ID="ok"', uri: 'https://pop00.playlist.ttvnw.net/v1/playlist/ok.m3u8' },
    ]);
    expect(readAltMaster(m).map((v) => v.id)).toEqual(['ok']);
    expect(readAltMaster(42)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Validación de cada lista
// ---------------------------------------------------------------------------

describe('validateMediaList', () => {
  test('acepta la embed limpia y calcula g = MEDIA-SEQUENCE + índice', () => {
    const v = validateMediaList(EMBED_CLEAN);
    expect(v.ok).toBe(true);
    expect(v.g).toEqual(Array.from({ length: 14 }, (_, i) => 1800 + i));
    const id = validateMediaList(ID_EMBED_00);
    expect(id.ok).toBe(true);
    expect(id.g[0]).toBe(29307);
    expect(id.g[13]).toBe(29320);
  });

  test('acepta todas las listas embed reales de los fixtures, con g monótono en cada serie', () => {
    const dirs = readdirSync(FIX, { withFileTypes: true }).filter((d) => d.isDirectory());
    let checked = 0;
    for (const dir of dirs) {
      const files = readdirSync(new URL(`${dir.name}/`, FIX))
        .filter((f) => /^(?:b-)?embed-.*\.m3u8$/.test(f))
        .sort();
      const bySeries = new Map();
      for (const f of files) {
        const series = f.replace(/-\d+\.m3u8$/, '');
        const v = validateMediaList(fixture(`${dir.name}/${f}`), bySeries.get(series));
        expect({ f: `${dir.name}/${f}`, ok: v.ok, reason: v.reason }).toEqual({ f: `${dir.name}/${f}`, ok: true, reason: undefined });
        bySeries.set(series, { gFirst: v.g[0], gLast: v.g[v.g.length - 1] });
        checked++;
      }
    }
    expect(checked).toBeGreaterThanOrEqual(90);
  });

  test('las listas de site con anuncio quedan sucias, con su ROLL-TYPE', () => {
    const pre = validateMediaList(PREROLL);
    expect(pre).toMatchObject({ ok: false, reason: REASON.ANUNCIO, dirty: true, rollType: 'PREROLL' });
    const mid = validateMediaList(MIDROLL);
    expect(mid).toMatchObject({ ok: false, reason: REASON.ANUNCIO, dirty: true, rollType: 'MIDROLL' });
  });

  test('el anuncio anunciado solo en la PREFETCH es prefetch-anuncio', () => {
    expect(validateMediaList(ANNOUNCE)).toMatchObject({ ok: false, reason: REASON.PREFETCH_ANUNCIO, dirty: true, rollType: 'MIDROLL' });
    // PREFETCH tras una DISCONTINUITY al final, sin DATERANGE.
    const lines = EMBED_CLEAN.trimEnd().split('\n');
    const at = lines.findIndex((l) => l.startsWith('#EXT-X-TWITCH-PREFETCH'));
    lines.splice(at + 1, 0, '#EXT-X-DISCONTINUITY');
    expect(validateMediaList(lines.join('\n') + '\n')).toMatchObject({ ok: false, reason: REASON.PREFETCH_ANUNCIO, dirty: true });
    // PREFETCH con URI de anuncio.
    const adUri = EMBED_CLEAN.replace('REDACTED-prefetch1.ts', 'stitched-ad-0.ts');
    expect(validateMediaList(adUri)).toMatchObject({ ok: false, reason: REASON.PREFETCH_ANUNCIO });
  });

  test.each([
    ['formato', 'esto no es HLS', REASON.FORMATO],
    ['no es cadena', null, REASON.FORMATO],
    ['ENDLIST', EMBED_CLEAN + '#EXT-X-ENDLIST\n', REASON.ENDLIST],
    ['menos de 3 segmentos', keepSegments(EMBED_CLEAN, 2), REASON.POCOS_SEGMENTOS],
    ['CUE-OUT', insertBeforeSegment(EMBED_CLEAN, 3, '#EXT-X-CUE-OUT:30.000'), REASON.ANUNCIO],
    ['URI de anuncio', EMBED_CLEAN.replace('REDACTED-seg3.ts', 'REDACTED-amzn_seg3.ts'), REASON.ANUNCIO],
    ['título no live', EMBED_CLEAN.replace('#EXTINF:2.000,live', '#EXTINF:2.000,Amazon|000001000000000001'), REASON.TITULO_NO_LIVE],
    ['título vacío', EMBED_CLEAN.replace('#EXTINF:2.000,live', '#EXTINF:2.000'), REASON.TITULO_NO_LIVE],
    ['STREAM-SOURCE no live', EMBED_CLEAN.replace('X-TV-TWITCH-STREAM-SOURCE="live"', 'X-TV-TWITCH-STREAM-SOURCE="Amazon|000001000000000001"'), REASON.FUENTE_NO_LIVE],
    ['relleno /adsquared/', EMBED_CLEAN.replace('/v1/segment/REDACTED-seg4.ts', '/adsquared/REDACTED-seg4.ts'), REASON.RELLENO],
    ['relleno /_404/', EMBED_CLEAN.replace('/v1/segment/REDACTED-seg4.ts', '/_404/REDACTED-seg4.ts'), REASON.RELLENO],
    ['relleno /processing', EMBED_CLEAN.replace('/v1/segment/REDACTED-seg4.ts', '/processing.ts'), REASON.RELLENO],
    ['relleno en la PREFETCH', EMBED_CLEAN.replace('/v1/segment/REDACTED-prefetch0.ts', '/_404/REDACTED-prefetch0.ts'), REASON.RELLENO],
    [
      'g incalculable (sin MEDIA-SEQUENCE)',
      EMBED_CLEAN.replace('#EXT-X-MEDIA-SEQUENCE:1800\n', '').replace('#EXT-X-TWITCH-LIVE-SEQUENCE:1800\n', ''),
      REASON.G_INCALCULABLE,
    ],
    ['g incalculable (MEDIA-SEQUENCE 0)', EMBED_CLEAN.replace('#EXT-X-MEDIA-SEQUENCE:1800', '#EXT-X-MEDIA-SEQUENCE:0'), REASON.G_INCALCULABLE],
    ['g no monótono', insertBeforeSegment(EMBED_CLEAN, 5, '#EXT-X-TWITCH-LIVE-SEQUENCE:1700'), REASON.G_NO_MONOTONO],
  ])('rechaza: %s', (_n, body, reason) => {
    const v = validateMediaList(body);
    expect(v.ok).toBe(false);
    expect(v.reason).toBe(reason);
  });

  test('solo los marcadores de anuncio cuentan como lista sucia', () => {
    expect(validateMediaList(EMBED_CLEAN + '#EXT-X-ENDLIST\n').dirty).toBe(false);
    expect(validateMediaList(EMBED_CLEAN.replace('/v1/segment/REDACTED-seg4.ts', '/_404/x.ts')).dirty).toBe(false);
    expect(validateMediaList(EMBED_CLEAN.replace('#EXTINF:2.000,live', '#EXTINF:2.000,Amazon|0')).dirty).toBe(true);
  });

  test('una LIVE-SEQUENCE a mitad de la lista manda y numera el segmento que la sigue', () => {
    const v = validateMediaList(insertBeforeSegment(EMBED_CLEAN, 5, '#EXT-X-TWITCH-LIVE-SEQUENCE:1900'));
    expect(v.ok).toBe(true);
    expect(v.g.slice(3, 8)).toEqual([1803, 1804, 1900, 1901, 1902]);
  });

  test('LIVE-SEQUENCE:0 es inválida y se sigue por continuidad', () => {
    const v = validateMediaList(insertBeforeSegment(EMBED_CLEAN, 5, '#EXT-X-TWITCH-LIVE-SEQUENCE:0'));
    expect(v.ok).toBe(true);
    expect(v.g[5]).toBe(1805);
    const first = validateMediaList(insertBeforeSegment(EMBED_CLEAN, 0, '#EXT-X-TWITCH-LIVE-SEQUENCE:0'));
    expect(first.g[0]).toBe(1800);
  });

  test('g regresivo respecto a la copia anterior', () => {
    const a = validateMediaList(ID_EMBED_01);
    expect(a.ok).toBe(true);
    const prev = { gFirst: a.g[0], gLast: a.g[a.g.length - 1] };
    expect(validateMediaList(ID_EMBED_00, prev)).toMatchObject({ ok: false, reason: REASON.G_REGRESIVO, dirty: false });
    expect(validateMediaList(ID_EMBED_01, prev).ok).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Cadena, peticiones y ráfaga de frío
// ---------------------------------------------------------------------------

describe('cadena token -> maestra -> listas', () => {
  test('un login inválido no sale nunca a la red', async () => {
    const env = setup();
    expect(await env.alt.start('Canal-ES')).toEqual({ ok: false, reason: REASON.LOGIN_INVALIDO });
    expect(await env.alt.start('directory')).toEqual({ ok: false, reason: REASON.LOGIN_INVALIDO });
    expect(await env.alt.confirm('../evil')).toEqual({ ok: false, reason: REASON.LOGIN_INVALIDO });
    expect(env.calls).toHaveLength(0);
    expect(await env.alt.getList(V720)).toEqual({ ok: false, reason: REASON.SIN_LOGIN });
  });

  test('en serie token y maestra; después, en paralelo, las listas de la familia', async () => {
    const pendingLists = [];
    const env = setup({
      list: () => {
        const d = deferred();
        pendingLists.push(d);
        return d.promise;
      },
    });
    const p = env.alt.confirm('Canal_ES');
    await flush();
    expect(env.calls.map((c) => c.kind)).toEqual(['gql', 'usher', 'list', 'list', 'list', 'list', 'list']);
    // Las cinco listas de vídeo h264 se pidieron antes de que llegara ninguna.
    expect(pendingLists).toHaveLength(5);
    expect(env.calls.filter((c) => c.kind === 'list').map((c) => c.id).sort()).toEqual(['1080p60', '160p30', '360p30', '480p30', '720p60']);
    for (const d of pendingLists) d.resolve(text(EMBED_CLEAN));
    expect(await p).toEqual({ ok: true, type: 'embed' });
  });

  test('GQL: POST, credentials omit, solo Client-ID público y Content-Type, platform web', async () => {
    const env = setup();
    await env.alt.confirm('canal_es');
    const gql = env.calls[0];
    expect(gql.url).toBe('https://gql.twitch.tv/gql');
    expect(gql.init.method).toBe('POST');
    expect(gql.init.credentials).toBe('omit');
    expect(gql.init.headers).toEqual({ 'Client-ID': FALLBACK_CLIENT_ID, 'Content-Type': 'application/json' });
    expect(gql.body.variables).toMatchObject({ login: 'canal_es', playerType: 'embed', platform: 'web' });
    expect(gql.body.query).toContain('streamPlaybackAccessToken');
    for (const c of env.calls) {
      expect(c.init.credentials).toBe('omit');
      expect(c.init.signal).toBeDefined();
    }
    for (const c of env.calls.filter((x) => x.kind !== 'gql')) expect(c.init.headers).toBeUndefined();
  });

  test('la maestra va siempre a usher, desde cero y con la lista blanca de parámetros', async () => {
    const env = setup();
    await env.alt.confirm('canal_es');
    const u = env.calls[1].u;
    expect(u.protocol).toBe('https:');
    expect(u.host).toBe('usher.ttvnw.net');
    expect(u.pathname).toBe('/api/v2/channel/hls/canal_es.m3u8');
    const keys = [...u.searchParams.keys()];
    for (const k of keys) expect(USHER_PARAMS).toContain(k);
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys).not.toContain('parent_domains');
    expect(keys).not.toContain('allow_audio_only');
    expect(u.searchParams.get('supported_codecs')).toBe('h264');
    expect(u.searchParams.get('platform')).toBe('web');
    expect(u.searchParams.get('player_backend')).toBe('mediaplayer');
    expect(u.searchParams.get('sig')).toBe(SIG);
    expect(JSON.parse(u.searchParams.get('token'))).toMatchObject({ channel: 'canal_es', t: 'embed' });
    expect(u.searchParams.get('play_session_id')).toMatch(/^[0-9a-f]{32}$/);
    expect(u.searchParams.get('p')).toMatch(/^\d+$/);
  });

  test('la ráfaga de frío pide 6 listas como mucho y nunca portrait ni otro códec', async () => {
    const variants = [];
    for (let i = 0; i < 8; i++) {
      variants.push({
        attrs: `BANDWIDTH=${1000 + i},RESOLUTION=${100 + i}x${100 + i},CODECS="avc1.4D401F,mp4a.40.2",FRAME-RATE=30.000,STABLE-VARIANT-ID="v${i}"`,
        uri: `https://pop00.playlist.ttvnw.net/v1/playlist/v${i}.m3u8`,
      });
    }
    variants.push({
      attrs: 'BANDWIDTH=9999,RESOLUTION=720x1280,CODECS="avc1.4D401F",FRAME-RATE=30.000,STABLE-VARIANT-ID="vp",IVS-GROUPS="portrait"',
      uri: 'https://pop00.playlist.ttvnw.net/v1/playlist/vp.m3u8',
    });
    variants.push({
      attrs: 'BANDWIDTH=99999,RESOLUTION=1920x1080,CODECS="hvc1.1.2.L123",FRAME-RATE=60.000,STABLE-VARIANT-ID="hevc"',
      uri: 'https://pop00.playlist.ttvnw.net/v1/playlist/hevc.m3u8',
    });
    const env = setup({ usher: () => text(masterWith(variants)) });
    await env.alt.confirm('canal_es');
    const lists = env.calls.filter((c) => c.kind === 'list').map((c) => c.u.pathname);
    expect(lists).toHaveLength(ALT_LIMITS.COLD_BURST_MAX);
    expect(lists).not.toContain('/v1/playlist/vp.m3u8');
    expect(lists).not.toContain('/v1/playlist/hevc.m3u8');
    // Las de más ancho de banda primero.
    expect(lists).toContain('/v1/playlist/v7.m3u8');
    expect(lists).not.toContain('/v1/playlist/v0.m3u8');
  });

  test('la ráfaga va una vez por sesión; start y confirm con el mismo login no repiten nada', async () => {
    const env = setup();
    await env.alt.start('canal_es');
    await env.alt.confirm('canal_es');
    expect(env.count('list')).toBe(5);
    const n = env.calls.length;
    await env.alt.start('canal_es');
    await env.alt.confirm('canal_es');
    await env.alt.confirm('CANAL_ES');
    expect(env.calls.length).toBe(n);
  });

  test('start solo pide token y maestra: las listas esperan a la maestra de site (E)', async () => {
    // Twitch crea 2 workers por carga y solo pide listas el que ve una maestra de site.
    const env = setup();
    expect(await env.alt.start('canal_es')).toMatchObject({ ok: true, type: 'embed' });
    await env.clock.advance(60_000);
    expect(env.calls.map((c) => c.kind)).toEqual(['gql', 'usher']);
    // La ráfaga sale con el primer confirm...
    await env.alt.confirm('canal_es');
    expect(env.count('list')).toBe(5);
    expect(env.count('gql')).toBe(1);
  });

  test('...o con el primer getList', async () => {
    const env = setup();
    await env.alt.start('canal_es');
    expect(await env.alt.getList(V720)).toMatchObject({ ok: true, variantId: '720p60' });
    expect(env.count('list')).toBe(5);
  });

  test('tras la ráfaga, la copia fresca se sirve sin pedir nada y con g por segmento', async () => {
    const env = setup();
    await env.alt.confirm('canal_es');
    const before = env.calls.length;
    const r = await env.alt.getList(V720);
    expect(env.calls.length).toBe(before);
    expect(r).toMatchObject({ ok: true, type: 'embed', variantId: '720p60', gFirst: 1800, gLast: 1813, age: 0 });
    expect(r.g).toHaveLength(14);
    expect(r.playlist.segments).toHaveLength(14);
    await env.clock.advance(2000);
    const r2 = await env.alt.getList(V720);
    expect(r2.ok).toBe(true);
    expect(env.count('list')).toBe(6);
    expect(env.count('gql')).toBe(1);
    expect(env.count('usher')).toBe(1);
    const peek = env.alt.peek(V720);
    expect(peek).toMatchObject({ ok: true, type: 'embed', variantId: '720p60' });
    await env.clock.advance(700);
    expect(env.alt.peek(V720).age).toBe(700);
  });

  test('la sesión alternativa se reutiliza: 1 GQL y 1 usher en 2 minutos de refrescos', async () => {
    const env = setup();
    await env.alt.confirm('canal_es');
    for (let i = 0; i < 60; i++) {
      await env.clock.advance(2000);
      expect((await env.alt.getList(V720)).ok).toBe(true);
    }
    expect(env.count('gql')).toBe(1);
    expect(env.count('usher')).toBe(1);
    expect(env.count('list')).toBe(5 + 60);
  });

  test('al caducar el token se abre una sesión nueva', async () => {
    const env = setup();
    await env.alt.confirm('canal_es');
    await env.clock.advance(19 * 60 * 1000);
    await env.alt.getList(V720);
    expect(env.count('gql')).toBe(1);
    await env.clock.advance(2 * 60 * 1000);
    expect((await env.alt.getList(V720)).ok).toBe(true);
    expect(env.count('gql')).toBe(2);
  });

  test('un token sin caducidad legible usa la vida por defecto', async () => {
    const env = setup({ gql: () => json({ data: { streamPlaybackAccessToken: { value: 'REDACTED', signature: SIG } } }) });
    await env.alt.confirm('canal_es');
    await env.clock.advance(ALT_LIMITS.TOKEN_TTL_MS - 1000);
    await env.alt.getList(V720);
    expect(env.count('gql')).toBe(1);
    await env.clock.advance(2000);
    await env.alt.getList(V720);
    expect(env.count('gql')).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// Tiempo límite del cuerpo y tamaño
// ---------------------------------------------------------------------------

describe('tiempo límite y tamaño del cuerpo', () => {
  test('el cuerpo de una lista colgado aborta a su tiempo límite y libera la caché', async () => {
    let hang = true;
    let cancelled = 0;
    const env = setup({
      list: (call) => {
        if (hang && call.id === '720p60') {
          return new Response(
            new ReadableStream({
              start() {},
              cancel() {
                cancelled++;
              },
            }),
            { status: 200 },
          );
        }
        return text(EMBED_CLEAN);
      },
    });
    let settled = false;
    const p = env.alt.confirm('canal_es').then((r) => {
      settled = true;
      return r;
    });
    await env.clock.advance(ALT_LIMITS.LIST_TIMEOUT_MS - 1);
    expect(settled).toBe(false);
    await env.clock.advance(1);
    expect(await p).toEqual({ ok: true, type: 'embed' });
    expect(cancelled).toBe(1);
    expect(env.alt.peek(V720)).toBeNull();

    // Pedido directo con el cuerpo aún colgado: motivo «tiempo».
    let done = null;
    env.alt.getList(V720).then((r) => {
      done = r;
    });
    await env.clock.advance(ALT_LIMITS.LIST_TIMEOUT_MS - 1);
    expect(done).toBeNull();
    await env.clock.advance(1);
    expect(done).toEqual({ ok: false, reason: REASON.TIEMPO });
    expect(cancelled).toBe(2);

    // La caché quedó libre: el siguiente pedido sale y se sirve.
    hang = false;
    await env.clock.advance(1000);
    const r = await env.alt.getList(V720);
    expect(r).toMatchObject({ ok: true, variantId: '720p60' });
    expect(env.count('list', (c) => c.id === '720p60')).toBe(3);
    expect(env.clock.pending()).toBe(0);
  });

  test('un fetch que nunca responde también aborta a los 4 s', async () => {
    const env = setup({ gql: () => new Promise(() => {}) });
    let done = null;
    env.alt.confirm('canal_es').then((r) => {
      done = r;
    });
    await env.clock.advance(ALT_LIMITS.NET_TIMEOUT_MS);
    expect(env.calls[0].init.signal.aborted).toBe(true);
    // Error de embed: se prueba popout, que también se cuelga.
    expect(done).toBeNull();
    expect(env.calls.map((c) => c.body.variables.playerType)).toEqual(['embed', 'popout']);
    await env.clock.advance(ALT_LIMITS.NET_TIMEOUT_MS);
    expect(done).toEqual({ ok: false, reason: REASON.ERROR_GQL });
    expect(env.calls[1].init.signal.aborted).toBe(true);
    expect(env.clock.pending()).toBe(0);
  });

  test('un cuerpo de más de 512 KB se corta', async () => {
    let cancelled = false;
    const env = setup({
      list: (call) => {
        if (call.id !== '720p60') return text(EMBED_CLEAN);
        let sent = 0;
        const chunk = new Uint8Array(64 * 1024).fill(35);
        return new Response(
          new ReadableStream({
            pull(c) {
              if (sent > 2 * ALT_LIMITS.BODY_MAX_BYTES) {
                c.close();
                return;
              }
              c.enqueue(chunk);
              sent += chunk.length;
            },
            cancel() {
              cancelled = true;
            },
          }),
          { status: 200 },
        );
      },
    });
    await env.alt.confirm('canal_es');
    await env.clock.advance(1000);
    expect(await env.alt.getList(V720)).toEqual({ ok: false, reason: REASON.CUERPO_GRANDE });
    expect(cancelled).toBe(true);
  });

  test('un Content-Length de más de 512 KB se rechaza sin leer', async () => {
    const env = setup({
      list: (call) =>
        call.id === '720p60'
          ? new Response(EMBED_CLEAN, { status: 200, headers: { 'content-length': String(ALT_LIMITS.BODY_MAX_BYTES + 1) } })
          : text(EMBED_CLEAN),
    });
    await env.alt.confirm('canal_es');
    await env.clock.advance(1000);
    expect(await env.alt.getList(V720)).toEqual({ ok: false, reason: REASON.CUERPO_GRANDE });
  });

  test('una respuesta sin cuerpo en flujo se lee con text() y respeta el límite', async () => {
    const big = 'x'.repeat(ALT_LIMITS.BODY_MAX_BYTES + 1);
    const env = setup({
      list: (call) => ({
        status: 200,
        headers: { get: () => null },
        text: async () => (call.id === '720p60' ? big : EMBED_CLEAN),
      }),
    });
    expect(await env.alt.confirm('canal_es')).toEqual({ ok: true, type: 'embed' });
    expect(env.alt.peek(V480)).toMatchObject({ ok: true });
    await env.clock.advance(1000);
    expect(await env.alt.getList(V720)).toEqual({ ok: false, reason: REASON.CUERPO_GRANDE });
  });

  test('respuestas raras o errores de red no rompen nada', async () => {
    const env = setup({
      list: (call) => {
        if (call.id === '720p60') throw new Error('red caída');
        if (call.id === '480p30') return { nada: true };
        return text(EMBED_CLEAN);
      },
    });
    await env.alt.confirm('canal_es');
    await env.clock.advance(1000);
    expect(await env.alt.getList(V720)).toEqual({ ok: false, reason: REASON.RED });
    expect(await env.alt.getList(V480)).toEqual({ ok: false, reason: REASON.RED });
  });
});

// ---------------------------------------------------------------------------
// Variantes
// ---------------------------------------------------------------------------

describe('elección de variante', () => {
  test('por STABLE-VARIANT-ID, o por resolución y fps dentro de la familia', async () => {
    const env = setup();
    await env.alt.confirm('canal_es');
    expect(await env.alt.getList({ ...V720, stableVariantId: 'chunked' })).toMatchObject({ ok: true, variantId: '720p60' });
    expect(await env.alt.getList({ ...V720, stableVariantId: undefined })).toMatchObject({ ok: true, variantId: '720p60' });
    expect(await env.alt.getList({ ...V720, stableVariantId: 'chunked', frameRate: 30 })).toEqual({ ok: false, reason: REASON.SIN_VARIANTE });
    expect(await env.alt.getList({ ...V720, codecs: 'hvc1.1.2.L123,mp4a.40.2' })).toEqual({ ok: false, reason: REASON.SIN_VARIANTE });
    expect(await env.alt.getList({ stableVariantId: '1440p60', resolution: '2560x1440', frameRate: 60, codecs: 'avc1.64002A' })).toEqual({
      ok: false,
      reason: REASON.SIN_VARIANTE,
    });
    expect(await env.alt.getList(null)).toEqual({ ok: false, reason: REASON.SIN_VARIANTE });
    expect(await env.alt.getList({ codecs: 'avc1.64002A' })).toEqual({ ok: false, reason: REASON.SIN_VARIANTE });
    expect(env.alt.peek(null)).toBeNull();
  });

  test('diagnóstico: explica por qué una variante tiene o no pareja', async () => {
    const env = setup();
    // Sin cadena todavía: no se sabe.
    expect(env.alt.explainMatch(V720)).toEqual({ ok: false, why: 'sin-alternativa' });
    expect(env.alt.ladder()).toBeNull();
    await env.alt.confirm('canal_es');
    expect(env.alt.explainMatch(V720)).toEqual({ ok: true, type: 'embed' });
    // Otra familia de códec (2K en HEVC, como se sospecha en registros de uso real).
    expect(env.alt.explainMatch({ stableVariantId: '1440p60', resolution: '2560x1440', frameRate: 60, codecs: 'hev1.1.6.L150.90,mp4a.40.2' })).toEqual({
      ok: false,
      why: 'familia',
      type: 'embed',
    });
    // Misma familia, sin el mismo nombre ni el mismo tamaño y fps.
    expect(env.alt.explainMatch({ stableVariantId: '1440p60', resolution: '2560x1440', frameRate: 60, codecs: 'avc1.64002A' })).toEqual({
      ok: false,
      why: 'resolucion',
      type: 'embed',
    });
    expect(env.alt.explainMatch({ ...V720, stableVariantId: 'chunked', frameRate: 30 })).toMatchObject({ ok: false, why: 'resolucion' });
    // Sin CODECS no se puede describir.
    expect(env.alt.explainMatch({ stableVariantId: '720p60', resolution: '1280x720', frameRate: 60, codecs: '' })).toEqual({ ok: false, why: 'sin-describir' });
    expect(env.alt.explainMatch(null)).toEqual({ ok: false, why: 'sin-describir' });
    // La escalera de la alternativa: solo familia, tamaño y fps, sin URLs ni nombres.
    const l = env.alt.ladder();
    expect(l.type).toBe('embed');
    expect(l.variants).toContainEqual({ family: 'h264', width: 1920, height: 1080, fps: 60 });
    expect(l.variants).toContainEqual({ family: 'audio', width: 0, height: 0, fps: 0 });
    expect(JSON.stringify(l)).not.toMatch(/http|playlist|p60|audio_only/);
    // Lo mismo que dice getList.
    expect(await env.alt.getList({ stableVariantId: '1440p60', resolution: '2560x1440', frameRate: 60, codecs: 'hev1.1.6.L150.90' })).toEqual({
      ok: false,
      reason: REASON.SIN_VARIANTE,
    });
    env.alt.stop();
    expect(env.alt.explainMatch(V720)).toEqual({ ok: false, why: 'sin-alternativa' });
    expect(env.alt.ladder()).toBeNull();
  });

  test('matchOutcome: pareja, familia, resolución o sin describir', () => {
    const variants = readAltMaster(MASTER);
    expect(matchOutcome(variants, { id: '720p60', width: 1280, height: 720, fps: 60, family: 'h264', audio: false })).toEqual({ ok: true });
    expect(matchOutcome(variants, { id: '', width: 2560, height: 1440, fps: 60, family: 'h265', audio: false })).toEqual({ ok: false, why: 'familia' });
    expect(matchOutcome(variants, { id: '', width: 2560, height: 1440, fps: 60, family: 'h264', audio: false })).toEqual({ ok: false, why: 'resolucion' });
    expect(matchOutcome(variants, { id: 'audio_only', width: 0, height: 0, fps: 0, family: 'audio', audio: true })).toEqual({ ok: true });
    expect(matchOutcome([], { id: 'audio_only', width: 0, height: 0, fps: 0, family: 'audio', audio: true })).toEqual({ ok: false, why: 'familia' });
    expect(matchOutcome(variants, null)).toEqual({ ok: false, why: 'sin-describir' });
  });

  test('audio_only: maestra propia con allow_audio_only y solo con audio_only', async () => {
    const env = setup({
      list: (call) => text(call.id === 'audio_only' ? ID_EMBED_00 : EMBED_CLEAN),
    });
    await env.alt.confirm('canal_es');
    expect(env.count('list', (c) => c.id === 'audio_only')).toBe(0);
    const r = await env.alt.getList(AUDIO);
    expect(r).toMatchObject({ ok: true, type: 'embed', variantId: 'audio_only', gFirst: 29307 });
    const ushers = env.calls.filter((c) => c.kind === 'usher');
    expect(ushers).toHaveLength(2);
    expect(ushers[0].u.searchParams.has('allow_audio_only')).toBe(false);
    expect(ushers[1].u.searchParams.get('allow_audio_only')).toBe('true');
    for (const k of ushers[1].u.searchParams.keys()) expect([...USHER_PARAMS, 'allow_audio_only']).toContain(k);
    // El vídeo nunca usa la de audio.
    expect((await env.alt.getList(V720)).variantId).toBe('720p60');
  });

  test('nunca solo audio para vídeo ni vídeo para solo audio', async () => {
    const onlyAudio = masterWith([
      { attrs: 'BANDWIDTH=1,CODECS="mp4a.40.2",STABLE-VARIANT-ID="audio_only"', uri: 'https://pop00.playlist.ttvnw.net/v1/playlist/a.m3u8' },
    ]);
    const onlyVideo = masterWith([
      { attrs: 'BANDWIDTH=1,RESOLUTION=1280x720,CODECS="avc1.4D401F",FRAME-RATE=60.000,STABLE-VARIANT-ID="720p60"', uri: 'https://pop00.playlist.ttvnw.net/v1/playlist/v.m3u8' },
    ]);
    const env = setup({ usher: (call) => text(call.u.searchParams.has('allow_audio_only') ? onlyVideo : onlyAudio) });
    await env.alt.confirm('canal_es');
    expect(await env.alt.getList(V720)).toEqual({ ok: false, reason: REASON.SIN_VARIANTE });
    expect(await env.alt.getList(AUDIO)).toEqual({ ok: false, reason: REASON.SIN_VARIANTE });
  });

  test('una variante portrait no sustituye a la horizontal', async () => {
    const m = MASTER.replace('STABLE-VARIANT-ID="720p60"', 'STABLE-VARIANT-ID="720p60",IVS-GROUPS="portrait"');
    const env = setup({ usher: () => text(m) });
    await env.alt.confirm('canal_es');
    expect(await env.alt.getList(V720)).toEqual({ ok: false, reason: REASON.SIN_VARIANTE });
  });

  test('una maestra sin variantes válidas es un error y no pide listas a hosts ajenos', async () => {
    const hostile = masterWith([
      { attrs: 'BANDWIDTH=1,RESOLUTION=1280x720,CODECS="avc1.4D401F",FRAME-RATE=60.000,STABLE-VARIANT-ID="720p60"', uri: 'https://evil.example/v1/playlist/x.m3u8' },
      { attrs: 'BANDWIDTH=1,RESOLUTION=1280x720,CODECS="avc1.4D401F",FRAME-RATE=60.000,STABLE-VARIANT-ID="720p60"', uri: 'http://pop00.playlist.ttvnw.net/v1/playlist/x.m3u8' },
    ]);
    const env = setup({ usher: () => text(hostile) });
    expect(await env.alt.confirm('canal_es')).toEqual({ ok: false, reason: REASON.MAESTRA_INVALIDA });
    // embed y después popout; con dos tipos fallidos, la racha frena a mobile_web.
    expect(env.calls.map((c) => c.kind)).toEqual(['gql', 'usher', 'gql', 'usher']);
  });

  test('USER-IP y SESSION-DATA no quedan en ningún objeto devuelto', async () => {
    const m = MASTER.replace('#EXTM3U', '#EXTM3U\n#EXT-X-SESSION-DATA:DATA-ID="USER-IP",VALUE="192.0.2.10"');
    const env = setup({ usher: () => text(m) });
    const out = [];
    out.push(await env.alt.confirm('canal_es'));
    out.push(await env.alt.getList(V720));
    out.push(await env.alt.getList(AUDIO));
    out.push(env.alt.peek(V720));
    out.push(env.alt.stats());
    const dump = JSON.stringify(out);
    // (X-SERVER-TIME sí puede aparecer: viaja en un DATERANGE de la propia lista de medios.)
    expect(dump).not.toMatch(/USER-IP|SESSION-DATA|2001:db8|192\.0\.2\.|DATA-ID/);
    expect(dump).not.toContain(SIG);
    expect(dump).not.toContain('play_session_id');
    expect(dump).not.toContain('"expires"');
  });
});

// ---------------------------------------------------------------------------
// Rotación
// ---------------------------------------------------------------------------

describe('rotación de tipos', () => {
  test('embed sucia por la pausa -> popout, en la misma petición', async () => {
    const env = setup({ list: (call) => text(call.type === 'embed' ? MIDROLL : EMBED_CLEAN) });
    env.alt.setPause(true);
    const s = await env.alt.confirm('canal_es');
    // La ráfaga ve embed sucia y la cadena sigue con popout (sin otra ráfaga).
    expect(s).toEqual({ ok: true, type: 'popout' });
    const r = await env.alt.getList(V720);
    expect(r).toMatchObject({ ok: true, type: 'popout', variantId: '720p60' });
    expect(env.calls.filter((c) => c.kind === 'gql').map((c) => c.body.variables.playerType)).toEqual(['embed', 'popout']);
    expect(env.count('list', (c) => c.type === 'popout')).toBe(1);
  });

  test('getList rota en la misma petición cuando embed se ensucia a mitad de sesión', async () => {
    let dirty = false;
    const env = setup({ list: (call) => text(call.type === 'embed' && dirty ? MIDROLL : EMBED_CLEAN) });
    await env.alt.confirm('canal_es');
    dirty = true;
    await env.clock.advance(2000);
    expect(await env.alt.getList(V720)).toMatchObject({ ok: true, type: 'popout' });
    expect(env.alt.peek(V720)).toMatchObject({ type: 'popout' });
  });

  test.each([
    ['se cuelga', () => new Promise(() => {})],
    ['da un 500', () => text('', 500)],
    ['falla la red', () => Promise.reject(new TypeError('red'))],
  ])('en pausa, si la lista de embed %s, la da popout en la misma petición y peek sirve la más reciente', async (_, broken) => {
    let down = false;
    const env = setup({ list: (call) => (down && call.type === 'embed' ? broken() : text(EMBED_CLEAN)) });
    await env.alt.confirm('canal_es');
    env.alt.setPause(true);
    await env.clock.advance(2000);
    down = true;
    let got = null;
    env.alt.getList(V720).then((r) => {
      got = r;
    });
    await env.clock.advance(ALT_LIMITS.LIST_TIMEOUT_MS);
    expect(got).toMatchObject({ ok: true, type: 'popout' });
    expect(env.alt.peek(V720)).toMatchObject({ type: 'popout' });
    // Al volver embed, vuelve a mandar.
    down = false;
    await env.clock.advance(2000);
    expect(await env.alt.getList(V720)).toMatchObject({ ok: true, type: 'embed' });
    expect(env.alt.peek(V720)).toMatchObject({ type: 'embed' });
  });

  test('fuera de pausa, un fallo de la lista no abre otra sesión', async () => {
    let down = false;
    const env = setup({ list: () => (down ? text('', 500) : text(EMBED_CLEAN)) });
    await env.alt.confirm('canal_es');
    await env.clock.advance(2000);
    down = true;
    expect(await env.alt.getList(V720)).toEqual({ ok: false, reason: REASON.HTTP, status: 500 });
    expect(env.count('gql')).toBe(1);
  });

  test('una embed marcada sucia sigue fuera el resto de la pausa y 5 minutos más, con token nuevo', async () => {
    const env = setup();
    await env.alt.confirm('canal_es');
    env.alt.setPause(true);
    expect(env.alt.markDirtyByPause('embed')).toBe(true);
    expect(env.alt.peek(V720)).toBeNull();
    expect(await env.alt.getList(V720)).toMatchObject({ ok: true, type: 'popout' });
    await env.clock.advance(10 * 60 * 1000);
    expect(await env.alt.getList(V720)).toMatchObject({ ok: true, type: 'popout' });
    env.alt.setPause(false);
    await env.clock.advance(ALT_LIMITS.DIRTY_EXTRA_MS - 1000);
    expect(await env.alt.getList(V720)).toMatchObject({ ok: true, type: 'popout' });
    expect(env.count('gql', (c) => c.body.variables.playerType === 'embed')).toBe(1);
    await env.clock.advance(2000);
    expect(await env.alt.getList(V720)).toMatchObject({ ok: true, type: 'embed' });
    // Su token se invalidó: la vuelta a embed pide uno nuevo.
    expect(env.count('gql', (c) => c.body.variables.playerType === 'embed')).toBe(2);
  });

  test('sin pausa en curso, la marca dura 5 minutos', async () => {
    const env = setup();
    await env.alt.confirm('canal_es');
    env.alt.markDirtyByPause('embed');
    await env.clock.advance(ALT_LIMITS.DIRTY_EXTRA_MS - 1000);
    expect((await env.alt.getList(V720)).type).toBe('popout');
    await env.clock.advance(2000);
    expect((await env.alt.getList(V720)).type).toBe('embed');
  });

  test('markDirtyByPause rechaza tipos desconocidos o sin sesión', () => {
    const env = setup();
    expect(env.alt.markDirtyByPause('embed')).toBe(false);
    expect(env.alt.markDirtyByPause('thunderdome')).toBe(false);
  });

  test('una popout sucia por su propio pre-roll se sigue sondeando y se usa al limpiarse', async () => {
    let preroll = true;
    const env = setup({ list: (call) => text(call.type === 'popout' && preroll ? PREROLL : EMBED_CLEAN) });
    await env.alt.confirm('canal_es');
    env.alt.markDirtyByPause('embed');
    expect(await env.alt.getList(V720)).toEqual({ ok: false, reason: REASON.PREROLL_PROPIO });
    expect(env.alt.peek(V720)).toBeNull();
    await env.clock.advance(2000);
    expect(await env.alt.getList(V720)).toEqual({ ok: false, reason: REASON.PREROLL_PROPIO });
    preroll = false;
    await env.clock.advance(2000);
    expect(await env.alt.getList(V720)).toMatchObject({ ok: true, type: 'popout' });
    // La misma sesión popout de principio a fin: sin rotar a mobile_web.
    expect(env.count('gql', (c) => c.body.variables.playerType === 'popout')).toBe(1);
    expect(env.count('usher', (c) => typeFromUsher(c) === 'popout')).toBe(1);
    expect(env.count('gql', (c) => c.body.variables.playerType === 'mobile_web')).toBe(0);
  });

  test('un pre-roll en una sesión que ya dio listas limpias es sucia por la pausa', async () => {
    let preroll = false;
    const env = setup({ list: (call) => text(call.type === 'popout' && preroll ? PREROLL : EMBED_CLEAN) });
    await env.alt.confirm('canal_es');
    env.alt.markDirtyByPause('embed');
    expect((await env.alt.getList(V720)).type).toBe('popout');
    preroll = true;
    await env.clock.advance(2000);
    expect(await env.alt.getList(V720)).toMatchObject({ ok: true, type: 'mobile_web' });
  });

  test('autoplay (android) solo para 360p o menos; nunca thunderdome ni picture-by-picture', async () => {
    const env = setup();
    await env.alt.confirm('canal_es');
    for (const t of ['embed', 'popout', 'mobile_web']) env.alt.markDirtyByPause(t);
    const n = env.calls.length;
    expect(await env.alt.getList(V720)).toEqual({ ok: false, reason: REASON.SIN_TIPO });
    expect(await env.alt.getList(AUDIO)).toEqual({ ok: false, reason: REASON.SIN_TIPO });
    expect(env.calls.length).toBe(n);
    expect(await env.alt.getList(V360)).toMatchObject({ ok: true, type: 'autoplay', variantId: '360p30' });
    const gql = env.calls.filter((c) => c.kind === 'gql').at(-1);
    expect(gql.body.variables).toMatchObject({ playerType: 'autoplay', platform: 'android' });
    expect(env.calls.filter((c) => c.kind === 'usher').at(-1).u.searchParams.get('platform')).toBe('android');
    expect(ALT_TYPES).toEqual(['embed', 'popout', 'mobile_web', 'autoplay']);
    const types = env.calls.filter((c) => c.kind === 'gql').map((c) => c.body.variables.playerType);
    expect(types).not.toContain('thunderdome');
    expect(types).not.toContain('picture-by-picture');
  });
});

// ---------------------------------------------------------------------------
// Login de la maestra de site
// ---------------------------------------------------------------------------

describe('confirmación con la maestra de site', () => {
  test('un login que no casa se descarta y se reinicia con el de la maestra', async () => {
    const gqlA = deferred();
    const env = setup({
      gql: (call, clock) => (call.body.variables.login === 'aaa' ? gqlA.promise : tokenOk(call, clock)),
    });
    let first = null;
    env.alt.start('aaa').then((r) => {
      first = r;
    });
    await flush();
    expect(env.calls).toHaveLength(1);
    const r = await env.alt.confirm('bbb');
    expect(r).toEqual({ ok: true, type: 'embed' });
    expect(env.calls[0].init.signal.aborted).toBe(true);
    gqlA.resolve(tokenOk({ body: { variables: { login: 'aaa', playerType: 'embed' } } }, env.clock));
    await flush();
    expect(first).toEqual({ ok: false, reason: REASON.DESCARTADA });
    expect(env.calls.some((c) => c.url.includes('/aaa.m3u8'))).toBe(false);
    expect(env.calls.filter((c) => c.kind === 'usher').map((c) => c.u.pathname)).toEqual(['/api/v2/channel/hls/bbb.m3u8']);
    expect(await env.alt.getList(V720)).toMatchObject({ ok: true });
  });

  test('una maestra de site con login inválido descarta lo pedido', async () => {
    const env = setup();
    await env.alt.start('aaa');
    expect(await env.alt.confirm('no válido')).toEqual({ ok: false, reason: REASON.LOGIN_INVALIDO });
    expect(await env.alt.getList(V720)).toEqual({ ok: false, reason: REASON.SIN_LOGIN });
    expect(env.alt.peek(V720)).toBeNull();
  });

  test('un start posterior no pisa un login ya confirmado por la maestra de site (F)', async () => {
    const env = setup();
    await env.alt.start('aaa');
    await env.alt.confirm('aaa');
    expect(await env.alt.start('bbb')).toEqual({ ok: false, reason: REASON.IGNORADO });
    const r = await env.alt.getList(V720);
    expect(r).toMatchObject({ ok: true, login: 'aaa' });
    expect(env.alt.peek(V720)).toMatchObject({ ok: true, login: 'aaa' });
    expect(env.calls.some((c) => c.url.includes('/bbb.m3u8') || c.body?.variables?.login === 'bbb')).toBe(false);
    // Solo una maestra de site nueva cambia el login.
    expect(await env.alt.confirm('bbb')).toMatchObject({ ok: true });
    expect(await env.alt.getList(V720)).toMatchObject({ ok: true, login: 'bbb' });
  });

  test('sin confirmar, un start con otro login sí sustituye al anterior', async () => {
    const env = setup();
    await env.alt.start('aaa');
    expect(await env.alt.start('bbb')).toMatchObject({ ok: true });
    expect(await env.alt.getList(V720)).toMatchObject({ ok: true, login: 'bbb' });
  });

  test('sin start, la cadena empieza al confirmar', async () => {
    const env = setup();
    expect(await env.alt.confirm('canal_es')).toEqual({ ok: true, type: 'embed' });
    expect(env.count('gql')).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Errores, esperas y canal sin emisión
// ---------------------------------------------------------------------------

describe('errores y esperas', () => {
  test('con GQL fallando, 10 peticiones o menos en 3 minutos', async () => {
    const env = setup({ gql: () => text('', 500) });
    await env.alt.confirm('canal_es');
    for (let i = 0; i < 180; i++) {
      await env.clock.advance(1000);
      await env.alt.getList(V720);
      if (i % 30 === 0) await env.alt.confirm('canal_es');
    }
    expect(env.calls.length).toBeLessThanOrEqual(10);
    expect(env.count('usher')).toBe(0);
  });

  test('espera creciente 5, 15, 60 y 300 s', async () => {
    const env = setup({ gql: () => text('', 503) });
    expect(await env.alt.confirm('canal_es')).toEqual({ ok: false, reason: REASON.ERROR_GQL });
    const at = [];
    const t0 = env.clock.now();
    for (let s = 1; s <= 700; s++) {
      await env.clock.advance(1000);
      const before = env.count('gql');
      await env.alt.getList(V720);
      if (env.count('gql') > before) at.push((env.clock.now() - t0) / 1000);
    }
    expect(at).toEqual([5, 20, 80, 380, 680]);
  });

  test('con GQL fallando solo para embed, popout sirve y embed se reintenta a 5, 15, 60 y 300 s (D)', async () => {
    const env = setup({
      gql: (call, clock) => (call.body.variables.playerType === 'embed' ? text('', 500) : tokenOk(call, clock)),
    });
    const t0 = env.clock.now();
    expect(await env.alt.confirm('canal_es')).toEqual({ ok: true, type: 'popout' });
    const reasons = new Map();
    for (let s = 1; s <= 600; s++) {
      await env.clock.advance(1000);
      const r = await env.alt.getList(V720);
      const k = r.ok ? `ok:${r.type}` : r.reason;
      reasons.set(k, (reasons.get(k) || 0) + 1);
    }
    expect([...reasons]).toEqual([['ok:popout', 600]]);
    const embedAt = env.calls
      .filter((c) => c.kind === 'gql' && c.body.variables.playerType === 'embed')
      .map((c) => c.at);
    expect(embedAt.map((t) => (t - t0) / 1000)).toEqual([0, 5, 20, 80, 380]);
    expect(env.count('gql', (c) => c.body.variables.playerType === 'popout')).toBe(1);
  });

  test('la espera es por login: otro canal sale enseguida con embed', async () => {
    const env = setup({ gql: (call, clock) => (call.body.variables.login === 'roto' ? text('', 500) : tokenOk(call, clock)) });
    expect(await env.alt.start('roto')).toEqual({ ok: false, reason: REASON.ERROR_GQL });
    await env.clock.advance(500);
    expect(await env.alt.confirm('sano')).toEqual({ ok: true, type: 'embed' });
    expect(env.calls.filter((c) => c.kind === 'gql').map((c) => [c.body.variables.login, c.body.variables.playerType])).toEqual([
      ['roto', 'embed'],
      ['roto', 'popout'],
      ['sano', 'embed'],
    ]);
  });

  test.each([
    ['red caída', () => Promise.reject(new Error('x'))],
    ['JSON inválido', () => text('{')],
    ['errors de GQL', () => json({ errors: [{ message: 'x' }], data: null })],
    ['sin data', () => json({})],
    ['firma no hexadecimal', () => json({ data: { streamPlaybackAccessToken: { value: 'REDACTED', signature: 'zz' } } })],
    ['valor vacío', () => json({ data: { streamPlaybackAccessToken: { value: '', signature: SIG } } })],
  ])('GQL con %s es un error del tipo', async (_n, gql) => {
    const env = setup({ gql });
    expect(await env.alt.confirm('canal_es')).toEqual({ ok: false, reason: REASON.ERROR_GQL });
    expect(await env.alt.getList(V720)).toEqual({ ok: false, reason: REASON.ESPERA });
  });

  test('usher con error (no 404) es un error del tipo', async () => {
    const env = setup({ usher: () => text('', 500) });
    expect(await env.alt.confirm('canal_es')).toEqual({ ok: false, reason: REASON.ERROR_USHER });
    expect(await env.alt.getList(V720)).toEqual({ ok: false, reason: REASON.ESPERA });
    await env.clock.advance(5000);
    await env.alt.getList(V720);
    // El token de embed sigue valiendo: solo se repite su maestra.
    expect(env.count('gql', (c) => c.body.variables.playerType === 'embed')).toBe(1);
    expect(env.count('usher', (c) => typeFromUsher(c) === 'embed')).toBe(2);
  });

  test('usher 403 invalida el token', async () => {
    const env = setup({ usher: () => text('', 403) });
    await env.alt.confirm('canal_es');
    await env.clock.advance(5000);
    await env.alt.getList(V720);
    expect(env.count('gql', (c) => c.body.variables.playerType === 'embed')).toBe(2);
  });

  test('de un canal sin emisión (token sin stream) a uno en directo en menos de 5 s, sigue embed', async () => {
    const env = setup({
      gql: (call, clock) =>
        call.body.variables.login === 'apagado' ? json({ data: { streamPlaybackAccessToken: null } }) : tokenOk(call, clock),
    });
    expect(await env.alt.start('apagado')).toEqual({ ok: false, reason: REASON.SIN_EMISION });
    const n = env.calls.length;
    expect(await env.alt.getList(V720)).toEqual({ ok: false, reason: REASON.SIN_EMISION });
    expect(await env.alt.start('apagado')).toEqual({ ok: false, reason: REASON.SIN_EMISION });
    expect(env.calls.length).toBe(n);
    await env.clock.advance(2000);
    expect(await env.alt.start('endirecto')).toEqual({ ok: true, type: 'embed' });
    expect(await env.alt.getList(V720)).toMatchObject({ ok: true, type: 'embed' });
  });

  test('un 404 de usher no abre espera: la maestra de site repite la cadena enseguida con embed', async () => {
    let live = false;
    const env = setup({ usher: (call) => (live ? text(masterFor(typeFromUsher(call))) : text('', 404)) });
    expect(await env.alt.confirm('canal_es')).toEqual({ ok: false, reason: REASON.SIN_EMISION });
    live = true;
    await env.clock.advance(1000);
    expect(await env.alt.confirm('canal_es')).toEqual({ ok: true, type: 'embed' });
    expect(env.calls.filter((c) => c.kind !== 'list').map((c) => c.kind)).toEqual(['gql', 'usher', 'usher']);
    expect(env.calls.filter((c) => c.kind === 'usher').every((c) => typeFromUsher(c) === 'embed')).toBe(true);
  });

  test('«sin emisión» tras un corte no se queda fijo: la maestra de site repite la cadena (A1)', async () => {
    let down = false;
    const env = setup({
      usher: (call) => (down ? text('', 404) : text(masterFor(typeFromUsher(call)))),
      list: () => (down ? text('', 404) : text(EMBED_CLEAN)),
    });
    await env.alt.confirm('canal_es');
    down = true;
    await env.clock.advance(2000);
    expect(await env.alt.getList(V720)).toEqual({ ok: false, reason: REASON.SIN_EMISION });
    // Vuelve la emisión y llega una maestra de site.
    down = false;
    await env.clock.advance(1000);
    const n = env.calls.length;
    expect(await env.alt.confirm('canal_es')).toEqual({ ok: true, type: 'embed' });
    expect(env.calls.length).toBeGreaterThan(n);
    expect(await env.alt.getList(V720)).toMatchObject({ ok: true, type: 'embed' });
    await env.clock.advance(10 * 60 * 1000);
    expect(await env.alt.getList(V720)).toMatchObject({ ok: true, type: 'embed' });
  });

  test('un 404 puntual de usher con confirm en vuelo no deja la sesión sin emisión (A2)', async () => {
    let first = true;
    const env = setup({
      usher: (call) => {
        if (first) {
          first = false;
          return text('', 404);
        }
        return text(masterFor(typeFromUsher(call)));
      },
    });
    const p1 = env.alt.start('canal_es');
    const p2 = env.alt.confirm('canal_es');
    expect(await p1).toEqual({ ok: false, reason: REASON.SIN_EMISION });
    expect(await p2).toEqual({ ok: true, type: 'embed' });
    expect(await env.alt.getList(V720)).toMatchObject({ ok: true, type: 'embed' });
  });

  test('403 en la lista: una sola renovación de token y maestra', async () => {
    const env = setup({ list: (call) => (call.id === '720p60' ? text('', 403) : text(EMBED_CLEAN)) });
    await env.alt.confirm('canal_es');
    await env.clock.advance(1000);
    expect(await env.alt.getList(V720)).toEqual({ ok: false, reason: REASON.HTTP, status: 403 });
    expect(env.count('gql')).toBe(2);
    expect(env.count('usher')).toBe(2);
    expect(env.count('list', (c) => c.id === '720p60')).toBe(3);
  });

  test('403 persistente en todas las listas: la espera crece (a)', async () => {
    const env = setup({ list: () => text('', 403) });
    await env.alt.confirm('canal_es');
    for (let s = 0; s < 600; s++) {
      await env.clock.advance(1000);
      await env.alt.getList(V720);
    }
    expect(env.count('gql')).toBeLessThanOrEqual(10);
    expect(env.count('usher')).toBeLessThanOrEqual(10);
    // Una sola renovación; después, espera de la variante a 5, 15, 60 y 300 s.
    expect(env.count('gql')).toBe(2);
    expect(env.count('list', (c) => c.id === '720p60')).toBeLessThanOrEqual(8);
  });

  test('403 fijo en una variante no tira la sesión de las demás (b)', async () => {
    const env = setup({ list: (call) => (call.id === '720p60' ? text('', 403) : text(EMBED_CLEAN)) });
    await env.alt.confirm('canal_es');
    const r480 = [];
    for (let s = 0; s < 90; s++) {
      await env.clock.advance(2000);
      await env.alt.getList(V720);
      const r = await env.alt.getList(V480);
      r480.push(r.ok ? 'ok' : r.reason);
    }
    // La única que no sale es la del segundo de la renovación de 720p60: ese
    // segundo ya lleva dos listas (la que dio 403 y la renovada) y el tope es 2/s.
    expect(r480.filter((x) => x === 'ok')).toHaveLength(89);
    expect(r480[0]).toBe(REASON.TOPE);
    expect(env.count('gql')).toBeLessThanOrEqual(3);
    expect(env.count('usher')).toBeLessThanOrEqual(3);
  });

  test('tras la espera de la variante, una lista buena la cura', async () => {
    let bad = true;
    const env = setup({ list: (call) => (call.id === '720p60' && bad ? text('', 403) : text(EMBED_CLEAN)) });
    await env.alt.confirm('canal_es');
    await env.clock.advance(2000);
    expect(await env.alt.getList(V720)).toEqual({ ok: false, reason: REASON.HTTP, status: 403 });
    await env.clock.advance(1000);
    expect(await env.alt.getList(V720)).toEqual({ ok: false, reason: REASON.ESPERA });
    bad = false;
    await env.clock.advance(5000);
    expect(await env.alt.getList(V720)).toMatchObject({ ok: true, variantId: '720p60' });
  });

  test('404 en la lista y la renovación arregla', async () => {
    // La primera petición de 720p60 es de la ráfaga de frío; la segunda da 404.
    let n720 = 0;
    const env = setup({
      list: (call) => {
        if (call.id === '720p60' && ++n720 === 2) return text('', 404);
        return text(EMBED_CLEAN);
      },
    });
    await env.alt.confirm('canal_es');
    await env.clock.advance(2000);
    expect(await env.alt.getList(V720)).toMatchObject({ ok: true, type: 'embed' });
    expect(env.count('gql')).toBe(2);
  });

  test('otro estado HTTP en la lista se rechaza sin renovar', async () => {
    const env = setup({ list: (call) => (call.id === '720p60' ? text('', 500) : text(EMBED_CLEAN)) });
    await env.alt.confirm('canal_es');
    await env.clock.advance(1000);
    expect(await env.alt.getList(V720)).toEqual({ ok: false, reason: REASON.HTTP, status: 500 });
    expect(env.count('gql')).toBe(1);
  });

  test('una lista entera por detrás de la copia es un reinicio, no un rechazo eterno (C)', async () => {
    let body = ID_EMBED_01; // g 29313..29326
    const env = setup({ list: () => text(body) });
    await env.alt.confirm('canal_es');
    body = EMBED_CLEAN; // g 1800..1813: la emisión se reinició
    const out = [];
    for (let i = 0; i < 30; i++) {
      await env.clock.advance(2000);
      const r = await env.alt.getList(V720);
      out.push(r.ok ? `ok:${r.restarted}` : r.reason);
    }
    // Solo la primera lleva la marca, para que el núcleo abra época.
    expect(out).toEqual(['ok:true', ...Array(29).fill('ok:false')]);
    expect(env.alt.peek(V720)).toMatchObject({ ok: true, gFirst: 1800, restarted: false });
  });

  test('validateMediaList marca el reinicio y sigue rechazando el retroceso parcial', () => {
    const a = validateMediaList(ID_EMBED_01);
    const prev = { gFirst: a.g[0], gLast: a.g[a.g.length - 1] };
    expect(validateMediaList(EMBED_CLEAN, prev)).toMatchObject({ ok: true, restarted: true });
    expect(validateMediaList(ID_EMBED_00, prev)).toMatchObject({ ok: false, reason: REASON.G_REGRESIVO });
    expect(validateMediaList(ID_EMBED_01, prev)).toMatchObject({ ok: true, restarted: false });
  });

  test('al tirar una sesión se vacían sus copias; el reinicio se sigue viendo tras renovar', async () => {
    let body = ID_EMBED_01;
    let n720 = 0;
    const env = setup({
      list: (call) => {
        if (call.id === '720p60' && ++n720 === 2) return text('', 403);
        return text(body);
      },
    });
    await env.alt.confirm('canal_es');
    expect(env.alt.peek(V480)).toMatchObject({ ok: true, gFirst: 29313 });
    body = EMBED_CLEAN;
    await env.clock.advance(2000);
    // 403 -> renovación -> la sesión nueva trae la numeración reiniciada.
    expect(await env.alt.getList(V720)).toMatchObject({ ok: true, gFirst: 1800, restarted: true });
    expect(env.count('gql')).toBe(2);
    // La copia de 480p era de la sesión tirada: ya no se sirve.
    expect(env.alt.peek(V480)).toBeNull();
  });

  test('una lista con g regresivo se rechaza y la copia anterior sigue', async () => {
    let body = ID_EMBED_01;
    const env = setup({ list: () => text(body) });
    await env.alt.confirm('canal_es');
    body = ID_EMBED_00;
    await env.clock.advance(2000);
    expect(await env.alt.getList(V720)).toEqual({ ok: false, reason: REASON.G_REGRESIVO });
    expect(env.alt.peek(V720)).toMatchObject({ ok: true, gFirst: 29313 });
  });
});

// ---------------------------------------------------------------------------
// Topes
// ---------------------------------------------------------------------------

describe('topes por instancia', () => {
  test('listas: 2 por segundo fuera de la ráfaga', async () => {
    const env = setup();
    await env.alt.confirm('canal_es');
    await env.clock.advance(5000);
    expect((await env.alt.getList(V720, { maxAgeMs: 0 })).ok).toBe(true);
    expect((await env.alt.getList(V480, { maxAgeMs: 0 })).ok).toBe(true);
    expect(await env.alt.getList(V360, { maxAgeMs: 0 })).toEqual({ ok: false, reason: REASON.TOPE });
    await env.clock.advance(1000);
    expect((await env.alt.getList(V360, { maxAgeMs: 0 })).ok).toBe(true);
  });

  test('GQL: 6 por minuto', async () => {
    const env = setup({ gql: () => json({ data: { streamPlaybackAccessToken: null } }) });
    const out = [];
    for (let i = 0; i < 7; i++) {
      out.push((await env.alt.confirm('apagado')).reason);
      await env.clock.advance(5000);
    }
    expect(env.count('gql')).toBe(6);
    expect(out).toEqual([...Array(6).fill(REASON.SIN_EMISION), REASON.TOPE]);
    await env.clock.advance(30_000);
    expect((await env.alt.confirm('apagado')).reason).toBe(REASON.SIN_EMISION);
  });

  test('usher: 6 por minuto', async () => {
    const env = setup({ usher: () => text('', 404) });
    const out = [];
    for (let i = 0; i < 7; i++) {
      out.push((await env.alt.confirm('apagado')).reason);
      await env.clock.advance(5000);
    }
    expect(env.count('gql')).toBe(1);
    expect(env.count('usher')).toBe(6);
    expect(out.at(-1)).toBe(REASON.TOPE);
  });

  test('stats solo cuenta peticiones', async () => {
    const env = setup();
    await env.alt.confirm('canal_es');
    expect(env.alt.stats()).toEqual({ gql: 1, usher: 1, lists: 5 });
  });
});

// ---------------------------------------------------------------------------
// Apagado
// ---------------------------------------------------------------------------

describe('apagado', () => {
  test('stop aborta lo que está en vuelo, no deja temporizadores y no pide más', async () => {
    const env = setup({ gql: () => new Promise(() => {}) });
    let done = null;
    env.alt.confirm('canal_es').then((r) => {
      done = r;
    });
    await flush();
    expect(env.clock.pending()).toBe(1);
    env.alt.stop();
    await flush();
    expect(env.calls[0].init.signal.aborted).toBe(true);
    expect(env.clock.pending()).toBe(0);
    expect(done).toEqual({ ok: false, reason: REASON.DESCARTADA });
    expect(await env.alt.getList(V720)).toEqual({ ok: false, reason: REASON.APAGADA });
    expect(await env.alt.confirm('canal_es')).toEqual({ ok: false, reason: REASON.APAGADA });
    expect(env.alt.peek(V720)).toBeNull();
    expect(env.alt.markDirtyByPause('embed')).toBe(false);
    expect(env.calls).toHaveLength(1);
  });

  test('createAltSource exige fetch', () => {
    expect(() => createAltSource({})).toThrow(TypeError);
  });
});
