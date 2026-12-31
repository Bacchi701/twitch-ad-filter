/**
 * El filtro del worker (`src/worker/filter.js`, incrementos 7 a 9): el núcleo
 * en producción detrás del hook de `fetch`, con la señal alternativa real
 * (`alt-source` + `alt-provider`) sobre una red falsa.
 *
 *  - Cada maestra de site abre una sesión (`onMaster`) y confirma su login.
 *  - Cada lista de medios pasa por `processMedia` con la URL exacta de la
 *    maestra; con `original: true`, o ante cualquier fallo, sale la Response
 *    original (el mismo objeto).
 *  - P2 sin temporizadores; al cambiar de canal, el anterior deja de pedir.
 */

import { createWorkerFilter, variantsOfMaster } from '../../src/worker/filter.js';
import { createCore } from '../../src/core/core.js';
import { parseMediaPlaylist } from '../../src/core/m3u8.js';
import { markAdSegments } from '../../src/core/ad-detect.js';
import { MSG } from '../../src/core/constants.js';
import { sanitizeEvent } from '../../src/core/diag.js';
import { createClock, flush } from './helpers/virtual-clock.mjs';

const SITE_HOST = 'https://pop00.playlist.ttvnw.net';
const ALT_HOST = 'https://alt00.playlist.ttvnw.net';
const VARIANTS = [
  { id: '1080p60', res: '1920x1080', fps: '60.000', bw: 6000000 },
  { id: '720p60', res: '1280x720', fps: '60.000', bw: 3000000 },
];
const SEG_S = 2;

const siteMasterUrl = (login) => `https://usher.ttvnw.net/api/channel/hls/${login}.m3u8?allow_source=true`;
const siteListUrl = (login, id) => `${SITE_HOST}/v1/playlist/site-${login}-${id}.m3u8`;
const altListUrl = (login, id) => `${ALT_HOST}/v1/playlist/alt-${login}-${id}.m3u8`;

function master(login, urlOf) {
  const lines = ['#EXTM3U'];
  for (const v of VARIANTS) {
    lines.push(
      `#EXT-X-STREAM-INF:BANDWIDTH=${v.bw},CODECS="avc1.64002A,mp4a.40.2",RESOLUTION=${v.res},FRAME-RATE=${v.fps},STABLE-VARIANT-ID="${v.id}",IVS-NAME="${v.id}"`,
      urlOf(login, v.id),
    );
  }
  return `${lines.join('\n')}\n`;
}

const pdt = (g) => new Date(Date.UTC(2026, 9, 4, 21, 0, 0) + g * SEG_S * 1000).toISOString();

/** Lista de site: `ads` segmentos de pre-roll y después directo desde `g`. */
function siteList({ local, g, ads = 0, live = 6, host = SITE_HOST, extraHeader = [] }) {
  const lines = ['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-TARGETDURATION:2', `#EXT-X-MEDIA-SEQUENCE:${local}`, ...extraHeader];
  if (ads === 0) lines.push(`#EXT-X-TWITCH-LIVE-SEQUENCE:${g}`);
  for (let i = 0; i < ads; i++) {
    if (i === 0) {
      lines.push(
        '#EXT-X-DISCONTINUITY',
        `#EXT-X-DATERANGE:ID="stitched-ad-1",CLASS="twitch-stitched-ad",START-DATE="${pdt(g - ads)}",DURATION=${ads * SEG_S}.000,X-TV-TWITCH-AD-ROLL-TYPE="PREROLL",X-TV-TWITCH-AD-POD-LENGTH="1"`,
      );
    }
    lines.push(`#EXT-X-PROGRAM-DATE-TIME:${pdt(g - ads + i)}`, '#EXTINF:2.000,Amazon|000001', `${host}/v1/segment/ad-${local + i}.ts`);
  }
  for (let i = 0; i < live; i++) {
    if (i === 0 && ads > 0) lines.push('#EXT-X-DISCONTINUITY', `#EXT-X-TWITCH-LIVE-SEQUENCE:${g}`);
    lines.push(`#EXT-X-PROGRAM-DATE-TIME:${pdt(g + i)}`, '#EXTINF:2.000,live', `${host}/v1/segment/live-${g + i}.ts`);
  }
  return `${lines.join('\n')}\n`;
}

/** Lista alternativa limpia: g = MEDIA-SEQUENCE + índice. */
function altList(g, n = 6) {
  const lines = ['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-TARGETDURATION:2', `#EXT-X-MEDIA-SEQUENCE:${g}`];
  for (let i = 0; i < n; i++) lines.push(`#EXT-X-PROGRAM-DATE-TIME:${pdt(g + i)}`, '#EXTINF:2.000,live', `${ALT_HOST}/v1/segment/alt-${g + i}.ts`);
  return `${lines.join('\n')}\n`;
}

/**
 * Red falsa. `site[url]` y `altG` mandan en lo que se sirve; `log` guarda cada
 * petición con lo que interesa (nunca el token).
 */
function createNet(clock) {
  const net = {
    log: [],
    gqlDown: false,
    gqlHang: false,
    altG: 100,
    site: new Map(),
    responses: [],
    /** Maestras que sustituyen a las de `master()` (null: la de siempre). */
    siteMaster: null,
    altMaster: null,
  };
  net.fetch = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : input.url;
    const u = new URL(url);
    const entry = { url, at: clock.now(), credentials: init.credentials, method: init.method || 'GET' };
    net.log.push(entry);
    let res;
    if (u.hostname === 'gql.twitch.tv') {
      // GQL colgado: la petición no acaba nunca (la corta el plazo de la cadena).
      if (net.gqlHang) return new Promise(() => {});
      const body = JSON.parse(init.body);
      entry.login = body.variables.login;
      entry.playerType = body.variables.playerType;
      res = net.gqlDown
        ? new Response('caído', { status: 503 })
        : new Response(
            JSON.stringify({
              data: {
                streamPlaybackAccessToken: {
                  value: JSON.stringify({ channel: body.variables.login, expires: Math.floor(clock.now() / 1000) + 600 }),
                  signature: 'ab'.repeat(20),
                },
              },
            }),
            { status: 200 },
          );
    } else if (u.hostname === 'usher.ttvnw.net') {
      const login = u.pathname.split('/').pop().replace('.m3u8', '');
      const alt = u.searchParams.has('sig');
      entry.kind = alt ? 'alt-master' : 'site-master';
      const text = alt ? (net.altMaster ?? master(login, altListUrl)) : (net.siteMaster ?? master(login, siteListUrl));
      res = new Response(text, { status: 200 });
    } else if (u.hostname.startsWith('alt')) {
      entry.kind = 'alt-list';
      res = new Response(altList(net.altG), { status: 200 });
    } else if (net.site.has(url)) {
      entry.kind = 'site-list';
      res = new Response(net.site.get(url), { status: 200, headers: { 'content-type': 'application/vnd.apple.mpegurl' } });
    } else {
      entry.kind = 'other';
      res = new Response('x', { status: 200 });
    }
    net.responses.push(res);
    return res;
  };
  return net;
}

function setup() {
  const clock = createClock();
  const net = createNet(clock);
  const filter = createWorkerFilter({
    nativeFetch: net.fetch,
    now: clock.now,
    wallNow: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
  });
  return { clock, net, filter };
}

/** Espera una promesa dejando correr el reloj virtual (como mucho `maxMs`). */
async function settle(clock, promise, maxMs = 6000) {
  let done = false;
  let value;
  let error;
  promise.then(
    (v) => {
      done = true;
      value = v;
    },
    (e) => {
      done = true;
      error = e;
    },
  );
  for (let t = 0; t <= maxMs && !done; t += 50) await clock.advance(50);
  await flush();
  if (!done) throw new Error('la respuesta no llegó');
  if (error) throw error;
  return value;
}

const kinds = (net, kind) => net.log.filter((e) => e.kind === kind);

describe('variantes para P2', () => {
  test('se describen igual que las que el núcleo pasa al proveedor', async () => {
    const seen = [];
    const core = createCore({
      now: () => 0,
      setTimeout: () => 0,
      clearTimeout: () => {},
      alternative: {
        latest: (v) => {
          seen.push(v);
          return null;
        },
        next: async () => null,
      },
    });
    const masterUrl = siteMasterUrl('canal');
    const text = master('canal', siteListUrl);
    core.onMaster(masterUrl, text);
    const mine = variantsOfMaster(masterUrl, text);
    expect([...mine.keys()]).toEqual(VARIANTS.map((v) => siteListUrl('canal', v.id)));
    for (const [url, v] of mine) {
      seen.length = 0;
      await core.processMedia(url, siteList({ local: 0, g: 100, ads: 6, live: 0 }));
      expect(seen.length).toBeGreaterThan(0);
      expect(seen[0]).toEqual(v);
    }
  });
});

describe('maestra de site', () => {
  test('se devuelve tal cual (el mismo objeto) y arranca la cadena alternativa', async () => {
    const { clock, net, filter } = setup();
    const res = await settle(clock, filter.fetch(siteMasterUrl('canal')));
    expect(res).toBe(net.responses[0]);
    expect(await res.text()).toContain('STABLE-VARIANT-ID');
    await clock.advance(100);
    const gql = net.log.filter((e) => e.url.includes('gql.twitch.tv'));
    expect(gql.length).toBeGreaterThan(0);
    expect(gql[0]).toMatchObject({ login: 'canal', playerType: 'embed', credentials: 'omit' });
    // Ráfaga de frío: las listas de todas las variantes, una vez.
    expect(kinds(net, 'alt-list')).toHaveLength(VARIANTS.length);
    for (const e of net.log.slice(1)) expect(e.credentials).toBe('omit');
  });

  /** La maestra de siempre con una calidad 2K HEVC delante, que la alternativa no tiene. */
  const with2k = () =>
    master('canal', siteListUrl).replace(
      '#EXTM3U\n',
      `#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=9000000,CODECS="hev1.1.6.L150.90,mp4a.40.2",RESOLUTION=2560x1440,FRAME-RATE=60.000,STABLE-VARIANT-ID="1440p60"\n${siteListUrl('canal', '1440p60')}\n`,
    );

  test('sin las calidades que la señal limpia no tiene: el pre-roll se sustituye en la que queda', async () => {
    const { clock, net, filter } = setup();
    net.siteMaster = with2k();
    const res = await settle(clock, filter.fetch(siteMasterUrl('canal')));
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toBe(master('canal', siteListUrl));
    // Un reproductor abre la primera calidad que ve: tiene pareja y no hay anuncio.
    const first = text.split('\n').find((l) => l.startsWith('https://'));
    net.site.set(first, siteList({ local: 0, g: 100, ads: 6, live: 0 }));
    const out = await (await settle(clock, filter.fetch(first))).text();
    expect(markAdSegments(parseMediaPlaylist(out)).hasAd).toBe(false);
    expect(filter.takeMetrics()).toMatchObject({ failOpen: 0, adsBlocked: 1 });
  });

  test('con el filtro apagado, la maestra sale con todas sus calidades', async () => {
    const { clock, net, filter } = setup();
    net.siteMaster = with2k();
    filter.configure({ enabled: false });
    const res = await settle(clock, filter.fetch(siteMasterUrl('canal')));
    expect(res).toBe(net.responses[0]);
  });

  test('si la maestra no abre sesión (URL demasiado larga), sale entera', async () => {
    const { clock, net, filter } = setup();
    net.siteMaster = with2k();
    const res = await settle(clock, filter.fetch(`${siteMasterUrl('canal')}&x=${'a'.repeat(5000)}`));
    expect(res).toBe(net.responses[0]);
  });

  test('una maestra que no es 200 no abre sesión ni pide nada', async () => {
    const { clock, net, filter } = setup();
    const failing = async () => new Response('no', { status: 403 });
    const f = createWorkerFilter({ nativeFetch: failing, now: clock.now, wallNow: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout });
    const res = await settle(clock, f.fetch(siteMasterUrl('canal')));
    expect(res.status).toBe(403);
    expect(net.log).toHaveLength(0);
    void filter;
  });
});

describe('pre-roll en frío', () => {
  test('con alternativa limpia, el reproductor recibe directo sin anuncio desde la primera lista', async () => {
    const { clock, net, filter } = setup();
    await settle(clock, filter.fetch(siteMasterUrl('canal')));
    const url = siteListUrl('canal', '720p60');
    net.site.set(url, siteList({ local: 0, g: 100, ads: 6, live: 0 }));
    const res = await settle(clock, filter.fetch(url));
    const text = await res.text();
    const pl = parseMediaPlaylist(text);
    expect(markAdSegments(pl).hasAd).toBe(false);
    expect(pl.segments.length).toBeGreaterThanOrEqual(3);
    expect(pl.segments.every((s) => s.uri.startsWith(ALT_HOST))).toBe(true);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/vnd.apple.mpegurl');

    // La reproducción avanza: con el pre-roll todavía en site, las listas
    // siguientes traen el directo nuevo de la alternativa (P2 la refresca) y
    // la numeración no retrocede.
    let prev = pl;
    for (let i = 1; i <= 3; i++) {
      await clock.advance(2000);
      net.altG = 100 + i;
      net.site.set(url, siteList({ local: i, g: 100 + i, ads: 6, live: 0 }));
      const next = parseMediaPlaylist(await (await settle(clock, filter.fetch(url))).text());
      expect(markAdSegments(next).hasAd).toBe(false);
      expect(next.mediaSequence).toBeGreaterThanOrEqual(prev.mediaSequence);
      prev = next;
    }
    const lastUri = (p) => p.segments[p.segments.length - 1].uri;
    // El borde avanza (la ventana crece hasta 15 posiciones antes de deslizarse).
    expect(lastUri(pl)).toBe(`${ALT_HOST}/v1/segment/alt-105.ts`);
    expect(lastUri(prev)).toBe(`${ALT_HOST}/v1/segment/alt-107.ts`);

    const m = filter.takeMetrics();
    expect(m).toMatchObject({ playlists: 4, adsBlocked: 1, failOpen: 0, mode: 'backup' });
    expect(m.backupHits).toBe(4);
  });

  test('con la alternativa caída, se ve el anuncio (fail-open) y el directo arranca', async () => {
    const { clock, net, filter } = setup();
    net.gqlDown = true;
    await settle(clock, filter.fetch(siteMasterUrl('canal')));
    const url = siteListUrl('canal', '720p60');
    net.site.set(url, siteList({ local: 0, g: 100, ads: 6, live: 0 }));
    const startedAt = clock.now();
    const first = await settle(clock, filter.fetch(url));
    // Sin esperar más que el presupuesto de la pausa (1,5 s).
    expect(clock.now() - startedAt).toBeLessThanOrEqual(1600);
    const pl = parseMediaPlaylist(await first.text());
    expect(markAdSegments(pl).hasAd).toBe(true);
    expect(pl.segments.length).toBe(6);

    // Termina el pre-roll: llega el directo, con la numeración hacia delante.
    await clock.advance(2000);
    net.site.set(url, siteList({ local: 5, g: 106, ads: 1, live: 5 }));
    const after = parseMediaPlaylist(await (await settle(clock, filter.fetch(url))).text());
    expect(after.mediaSequence).toBeGreaterThanOrEqual(pl.mediaSequence);
    expect(after.segments.some((s) => s.uri.includes('/live-'))).toBe(true);
    expect(filter.takeMetrics()).toMatchObject({ failOpen: 1, adsBlocked: 0 });
  });
});

describe('fallo seguro', () => {
  test('una lista sin anuncio ni cambios sale como la Response original', async () => {
    const { clock, net, filter } = setup();
    await settle(clock, filter.fetch(siteMasterUrl('canal')));
    const url = siteListUrl('canal', '720p60');
    net.site.set(url, siteList({ local: 100, g: 100 }));
    const res = await settle(clock, filter.fetch(url));
    expect(res).toBe(net.responses[net.responses.length - 1]);
    expect(await res.text()).toBe(net.site.get(url));
  });

  test('una URL de lista que no está en ninguna maestra no se toca', async () => {
    const { clock, net, filter } = setup();
    await settle(clock, filter.fetch(siteMasterUrl('canal')));
    const url = `${siteListUrl('canal', '720p60')}?extra=1`;
    net.site.set(url, siteList({ local: 0, g: 100, ads: 6, live: 0 }));
    const res = await settle(clock, filter.fetch(url));
    expect(res).toBe(net.responses[net.responses.length - 1]);
    // Y se cuenta, para verlo en la prueba con anuncios forzados.
    expect(filter.takeMetrics()).toMatchObject({ playlists: 1, unknownVariant: 1 });
  });

  test('un cuerpo que no se puede leer devuelve la Response original', async () => {
    const { clock, filter } = setup();
    await settle(clock, filter.fetch(siteMasterUrl('canal')));
    const broken = { ok: true, status: 200, statusText: 'OK', headers: new Headers(), clone: () => ({ text: () => Promise.reject(new Error('x')) }) };
    const f = createWorkerFilter({
      nativeFetch: async (u) => (String(u).includes('/v1/playlist/') ? broken : new Response(master('canal', siteListUrl))),
      now: clock.now,
      wallNow: clock.now,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
    });
    await settle(clock, f.fetch(siteMasterUrl('canal')));
    await expect(settle(clock, f.fetch(siteListUrl('canal', '720p60')))).resolves.toBe(broken);
  });

  test('lo que no es lista ni maestra va al fetch nativo con los mismos argumentos', async () => {
    const calls = [];
    const sentinel = new Response('seg');
    const f = createWorkerFilter({
      nativeFetch: (...args) => {
        calls.push(args);
        return Promise.resolve(sentinel);
      },
      now: () => 0,
      wallNow: () => 0,
      setTimeout: () => 0,
      clearTimeout: () => {},
    });
    const init = { method: 'GET' };
    await expect(f.fetch(`${SITE_HOST}/v1/segment/x.ts`, init)).resolves.toBe(sentinel);
    expect(calls).toEqual([[`${SITE_HOST}/v1/segment/x.ts`, init]]);
    await expect(f.fetch(undefined)).resolves.toBe(sentinel);
  });

  test('un error de red de la página llega igual que sin la extensión', async () => {
    const f = createWorkerFilter({
      nativeFetch: () => Promise.reject(new TypeError('Failed to fetch')),
      now: () => 0,
      wallNow: () => 0,
      setTimeout: () => 0,
      clearTimeout: () => {},
    });
    await expect(f.fetch(siteListUrl('canal', '720p60'))).rejects.toThrow('Failed to fetch');
    await expect(f.fetch(siteMasterUrl('canal'))).rejects.toThrow('Failed to fetch');
  });
});

describe('precalentamiento P2 y cambio de canal', () => {
  test('cada lista de la variante activa refresca su alternativa si la copia tiene más de 1,5 s, sin temporizadores', async () => {
    const { clock, net, filter } = setup();
    await settle(clock, filter.fetch(siteMasterUrl('canal')));
    await clock.advance(100);
    const burst = kinds(net, 'alt-list').length;
    const url = siteListUrl('canal', '720p60');
    for (let i = 0; i < 4; i++) {
      await clock.advance(2000);
      net.site.set(url, siteList({ local: 100 + i, g: 100 + i }));
      await settle(clock, filter.fetch(url));
      await clock.advance(10);
    }
    const p2 = kinds(net, 'alt-list').slice(burst);
    expect(p2).toHaveLength(4);
    expect(p2.every((e) => e.url === altListUrl('canal', '720p60'))).toBe(true);
    // Sin peticiones del reproductor no se pide nada (no hay setInterval).
    const before = net.log.length;
    await clock.advance(60000);
    expect(net.log.length).toBe(before);
  });

  test('en ARMED refresca la variante activa y la inmediatamente superior', async () => {
    // Antes: 5 refrescos de 720p60 y ninguno de 1080p60.
    const { clock, net, filter } = setup();
    await settle(clock, filter.fetch(siteMasterUrl('canal')));
    await clock.advance(100);
    const burst = kinds(net, 'alt-list').length;
    const url = siteListUrl('canal', '720p60');
    for (let i = 0; i < 5; i++) {
      await clock.advance(2000);
      const g = 100 + i;
      // Anuncio anunciado: DATERANGE con START-DATE posterior al último segmento.
      const announce = `#EXT-X-DATERANGE:ID="stitched-ad-9",CLASS="twitch-stitched-ad",START-DATE="${pdt(g + 7)}",DURATION=30.000,X-TV-TWITCH-AD-ROLL-TYPE="MIDROLL"`;
      net.site.set(url, siteList({ local: g, g, extraHeader: [announce] }));
      await settle(clock, filter.fetch(url));
      await clock.advance(10);
    }
    const p2 = kinds(net, 'alt-list').slice(burst);
    const count = (id) => p2.filter((e) => e.url === altListUrl('canal', id)).length;
    expect(count('720p60')).toBe(5);
    expect(count('1080p60')).toBeGreaterThanOrEqual(4);
  });

  test('fuera de ARMED solo refresca la variante activa', async () => {
    const { clock, net, filter } = setup();
    await settle(clock, filter.fetch(siteMasterUrl('canal')));
    await clock.advance(100);
    const burst = kinds(net, 'alt-list').length;
    const url = siteListUrl('canal', '720p60');
    for (let i = 0; i < 3; i++) {
      await clock.advance(2000);
      net.site.set(url, siteList({ local: 100 + i, g: 100 + i }));
      await settle(clock, filter.fetch(url));
      await clock.advance(10);
    }
    expect(kinds(net, 'alt-list').slice(burst).every((e) => e.url === altListUrl('canal', '720p60'))).toBe(true);
  });

  test('al cambiar de canal, el anterior deja de pedir', async () => {
    const { clock, net, filter } = setup();
    await settle(clock, filter.fetch(siteMasterUrl('canala')));
    await clock.advance(100);
    await settle(clock, filter.fetch(siteMasterUrl('canalb')));
    await clock.advance(100);
    const mark = net.log.length;
    for (const login of ['canala', 'canalb']) {
      const url = siteListUrl(login, '720p60');
      net.site.set(url, siteList({ local: 100, g: 100 }));
    }
    for (let i = 0; i < 3; i++) {
      await clock.advance(2000);
      await settle(clock, filter.fetch(siteListUrl('canala', '720p60')));
      await settle(clock, filter.fetch(siteListUrl('canalb', '720p60')));
    }
    const alt = net.log.slice(mark).filter((e) => e.kind === 'alt-list');
    expect(alt.length).toBeGreaterThan(0);
    expect(alt.every((e) => e.url.includes('alt-canalb-'))).toBe(true);
    expect(net.log.slice(mark).some((e) => e.login === 'canala')).toBe(false);
  });
});

describe('mensajes del mundo MAIN', () => {
  test('el canal del mensaje heredado arranca la cadena antes de la maestra (P1)', async () => {
    const { clock, net, filter } = setup();
    expect(filter.onMessage({ [MSG.WEAVER_MAP]: { channel: 'Canal', entries: [] } })).toBe(true);
    await clock.advance(100);
    const gql = net.log.filter((e) => e.url.includes('gql.twitch.tv'));
    expect(gql.length).toBe(1);
    expect(gql[0].login).toBe('canal');
    // Sin maestra de site no hay ráfaga de listas.
    expect(kinds(net, 'alt-list')).toHaveLength(0);
  });

  test('un canal inválido no pide nada', async () => {
    const { clock, net, filter } = setup();
    expect(filter.onMessage({ [MSG.WEAVER_MAP]: { channel: '../x', entries: [] } })).toBe(true);
    expect(filter.onMessage({ [MSG.WEAVER_MAP]: { channel: 7 } })).toBe(true);
    await clock.advance(100);
    expect(net.log).toHaveLength(0);
  });

  test('el Client-ID de la página ya no se usa, pero el mensaje se consume', () => {
    const { filter } = setup();
    expect(filter.onMessage({ [MSG.GQL_CONTEXT]: { clientId: 'abcdefghij' } })).toBe(true);
  });

  test('los mensajes que no son nuestros no se tocan', () => {
    const { filter } = setup();
    expect(filter.onMessage(null)).toBe(false);
    expect(filter.onMessage('x')).toBe(false);
    expect(filter.onMessage({ type: 'twitch' })).toBe(false);
  });
});

describe('interruptor', () => {
  test('apagado en caliente: se ve el anuncio, no se pide nada y la numeración no retrocede (DISABLED, H-09)', async () => {
    // Pre-roll en frío sustituido (g de la alternativa 100+, contador local de
    // site 0, 1, 2…), se apaga dos listas y se enciende. Antes las listas
    // apagadas salían nativas: MS 100, 100, 100, 3, 4, 100, 100.
    const { clock, net, filter } = setup();
    await settle(clock, filter.fetch(siteMasterUrl('canal')));
    const url = siteListUrl('canal', '720p60');
    const seen = [];
    let mark = 0;
    for (let i = 0; i < 7; i++) {
      if (i) await clock.advance(2000);
      if (i === 3) {
        filter.configure({ enabled: false });
        mark = net.log.length;
      }
      if (i === 5) {
        expect(net.log.slice(mark).filter((e) => e.kind !== 'site-list')).toEqual([]);
        filter.configure({ enabled: true });
      }
      net.altG = 100 + i;
      net.site.set(url, siteList({ local: i, g: 100 + i, ads: 6, live: 0 }));
      const pl = parseMediaPlaylist(await (await settle(clock, filter.fetch(url))).text());
      seen.push({ ms: pl.mediaSequence, ad: markAdSegments(pl).hasAd, n: pl.segments.length });
    }
    for (let i = 1; i < seen.length; i++) expect(seen[i].ms).toBeGreaterThanOrEqual(seen[i - 1].ms);
    expect(seen.every((x) => x.n > 0)).toBe(true);
    expect(seen.slice(0, 3).map((x) => x.ad)).toEqual([false, false, false]);
    // Apagado: el anuncio se ve.
    expect(seen.slice(3, 5).map((x) => x.ad)).toEqual([true, true]);
  });

  test('apagado antes de ver ningún anuncio: las listas sin cambios salen tal cual', async () => {
    const { clock, net, filter } = setup();
    await settle(clock, filter.fetch(siteMasterUrl('canal')));
    await clock.advance(100);
    filter.configure({ enabled: false });
    const mark = net.log.length;
    const url = siteListUrl('canal', '720p60');
    net.site.set(url, siteList({ local: 100, g: 100 }));
    await clock.advance(5000);
    const res = await settle(clock, filter.fetch(url));
    expect(res).toBe(net.responses[net.responses.length - 1]);
    expect(net.log.slice(mark).filter((e) => e.kind !== 'site-list')).toEqual([]);
    net.site.set(url, siteList({ local: 0, g: 100, ads: 6, live: 0 }));

    // Encendido de nuevo, vuelve a filtrar.
    filter.configure({ enabled: true });
    await clock.advance(100);
    const again = await settle(clock, filter.fetch(url));
    expect(markAdSegments(parseMediaPlaylist(await again.text())).hasAd).toBe(false);
  });

  test('el filtro ya no acepta configuración por mensaje normal', () => {
    const { filter } = setup();
    expect(filter.onMessage({ [MSG.CONFIG]: { enabled: false } })).toBe(false);
    expect(filter.enabled).toBe(true);
  });

  test('una configuración mal formada no cambia nada', () => {
    const { filter } = setup();
    filter.configure({ enabled: 'no' });
    filter.configure(null);
    expect(filter.enabled).toBe(true);
  });
});

describe('métricas', () => {
  test('sin listas, nada que enviar', () => {
    const { filter } = setup();
    expect(filter.takeMetrics()).toBeNull();
  });

  test('dispose para la señal alternativa', async () => {
    const { clock, net, filter } = setup();
    filter.dispose();
    await settle(clock, filter.fetch(siteMasterUrl('canal')));
    await clock.advance(100);
    expect(net.log.filter((e) => e.url.includes('gql.twitch.tv'))).toHaveLength(0);
  });
});

describe('diagnóstico', () => {
  /** Pre-roll de 6 segmentos y vuelta al directo; devuelve los eventos. */
  async function preroll({ diag, gqlDown = false }) {
    const { clock, net, filter } = setup();
    net.gqlDown = gqlDown;
    if (diag) filter.configure({ enabled: true, diag: true });
    await settle(clock, filter.fetch(siteMasterUrl('canal')));
    const url = siteListUrl('canal', '720p60');
    net.site.set(url, siteList({ local: 0, g: 100, ads: 6, live: 0 }));
    await settle(clock, filter.fetch(url));
    // Vuelve el directo. La pausa acaba tras 30 s de directo (SAME_PAUSE_S)
    // y unas listas de histéresis.
    for (let i = 0; i < 25; i++) {
      await clock.advance(2000);
      net.altG = 106 + i;
      net.site.set(url, siteList({ local: 6 + i, g: 106 + i, ads: 0, live: 6 }));
      await settle(clock, filter.fetch(url));
    }
    return { filter, out: filter.takeDiag() };
  }

  test('apagado (por defecto) no construye nada', async () => {
    const { out } = await preroll({ diag: false });
    expect(out).toBeNull();
  });

  test('encendido: sesión, transiciones, la pausa con su duración y los contadores', async () => {
    const { out } = await preroll({ diag: true });
    expect(out.now).toBeGreaterThan(0);
    const kinds = out.events.map((e) => e.e);
    expect(kinds).toContain('ms');
    expect(out.events.find((e) => e.e === 'ms')).toMatchObject({ s: 1, n: VARIANTS.length });
    const states = out.events.filter((e) => e.e === 'st').map((e) => e.to);
    expect(states).toEqual(['SUBSTITUTE', 'RECOVER', 'IDLE']);
    const ps = out.events.filter((e) => e.e === 'ps');
    expect(ps).toHaveLength(1);
    expect(ps[0]).toMatchObject({ s: 1, p: 1, fo: false, ex: false });
    // Dura lo que tarda en volver a RECOVER: al menos los 30 s de directo.
    expect(ps[0].lists).toBeGreaterThan(10);
    expect(ps[0].dur).toBeGreaterThanOrEqual(30000);
    const counters = Object.assign({}, ...out.events.filter((e) => e.e === 'c').map((e) => e.k));
    expect(counters.pauses).toBe(1);
    expect(counters.altGql).toBeGreaterThanOrEqual(1);
    // Todo pasa por el esquema y no lleva URLs, el canal ni nada de la red.
    for (const ev of out.events) expect(sanitizeEvent(ev)).toEqual(ev);
    const text = JSON.stringify(out);
    for (const bad of ['http', 'canal', 'ttvnw', 'm3u8', 'sig']) expect(text).not.toContain(bad);
  });

  test('con la alternativa caída, la pausa acaba en fallo abierto con el presupuesto agotado', async () => {
    const { out } = await preroll({ diag: true, gqlDown: true });
    expect(out.events.filter((e) => e.e === 'st').map((e) => e.to)).toContain('FAILOPEN');
    const ps = out.events.find((e) => e.e === 'ps');
    // Motivo: la cadena respondió que no hay alternativa.
    expect(ps).toMatchObject({ fo: true, ex: true, why: 'sin-alternativa' });
    const counters = Object.assign({}, ...out.events.filter((e) => e.e === 'c').map((e) => e.k));
    expect(counters.budgetExhausted).toBe(1);
    expect(Object.keys(counters).some((k) => k.startsWith('alt:'))).toBe(true);
  });

  test('con la alternativa colgada, el motivo del fallo abierto es la espera', async () => {
    const { clock, net, filter } = setup();
    net.gqlHang = true;
    filter.configure({ enabled: true, diag: true });
    await settle(clock, filter.fetch(siteMasterUrl('canal')));
    const url = siteListUrl('canal', '720p60');
    for (let i = 0; i < 3; i++) {
      await clock.advance(2000);
      net.site.set(url, siteList({ local: i, g: 100 + i, ads: 6, live: 0 }));
      await settle(clock, filter.fetch(url));
    }
    await clock.advance(60000);
    const ps = filter.takeDiag().events.filter((e) => e.e === 'ps');
    expect(ps).toEqual([expect.objectContaining({ fo: true, ex: true, why: 'espera' })]);
  });

  test('con la alternativa parada a mitad de pausa, el motivo es la parada', async () => {
    const { clock, net, filter } = setup();
    filter.configure({ enabled: true, diag: true });
    await settle(clock, filter.fetch(siteMasterUrl('canal')));
    const url = siteListUrl('canal', '720p60');
    // Mid-roll largo: la alternativa avanza al principio y después se queda quieta.
    for (let i = 0; i < 12; i++) {
      await clock.advance(2000);
      if (i < 3) net.altG = 100 + i;
      net.site.set(url, siteList({ local: i, g: 106 + i, ads: 6, live: 0 }));
      await settle(clock, filter.fetch(url));
    }
    await clock.advance(60000);
    const events = filter.takeDiag().events;
    expect(events.filter((e) => e.e === 'st').map((e) => e.to)).toContain('FAILOPEN');
    expect(events.filter((e) => e.e === 'ps')).toEqual([expect.objectContaining({ fo: true, why: 'parada' })]);
  });

  test('una vez vaciado, no repite eventos; al apagarlo se descarta lo pendiente', async () => {
    const { filter, out } = await preroll({ diag: true });
    expect(out.events.length).toBeGreaterThan(0);
    expect(filter.takeDiag()).toBeNull();
    filter.configure({ enabled: true, diag: false });
    expect(filter.takeDiag()).toBeNull();
  });

  test('un valor de diag que no es booleano no cambia nada', () => {
    const { filter } = setup();
    filter.configure({ enabled: true, diag: 'sí' });
    filter.setDiag('sí');
    expect(filter.takeDiag()).toBeNull();
  });
});

describe('diagnóstico: hallazgos de la revisión', () => {
  /** Lista de site de la variante 720p del canal, con el reloj avanzado 2 s. */
  async function list(ctx, login, opts) {
    await ctx.clock.advance(2000);
    const url = siteListUrl(login, '720p60');
    ctx.net.site.set(url, siteList(opts));
    await settle(ctx.clock, ctx.filter.fetch(url));
  }
  function diagSetup() {
    const ctx = setup();
    /** Reloj del worker al encender el diagnóstico: los `t` de los eventos cuentan desde aquí. */
    ctx.t0 = ctx.clock.now();
    ctx.filter.configure({ enabled: true, diag: true });
    ctx.all = [];
    ctx.take = () => {
      const d = ctx.filter.takeDiag();
      if (d) ctx.all.push(...d.events);
    };
    return ctx;
  }

  test('cada maestra abre un ordinal nuevo y cierra la pausa que quedó abierta (revisión, medio 1)', async () => {
    const ctx = diagSetup();
    // Canal A: pre-roll en fallo abierto y el usuario se va a B a mitad del anuncio.
    ctx.net.gqlDown = true;
    await settle(ctx.clock, ctx.filter.fetch(`${siteMasterUrl('canala')}&p=1`));
    for (let i = 0; i < 4; i++) await list(ctx, 'canala', { local: i, g: 100 + i, ads: 6, live: 0 });
    ctx.net.gqlDown = false;
    await settle(ctx.clock, ctx.filter.fetch(`${siteMasterUrl('canalb')}&p=2`));
    ctx.take();
    const abandoned = ctx.all.filter((e) => e.e === 'ps');
    expect(abandoned).toHaveLength(1);
    expect(abandoned[0]).toMatchObject({ s: 1, fo: true });
    // Diez minutos después, vuelta a A (misma ruta, otra query) con un pre-roll limpio.
    await ctx.clock.advance(600000);
    await settle(ctx.clock, ctx.filter.fetch(`${siteMasterUrl('canala')}&p=3`));
    ctx.net.altG = 700;
    await list(ctx, 'canala', { local: 0, g: 700, ads: 6, live: 0 });
    for (let i = 0; i < 25; i++) {
      ctx.net.altG = 706 + i;
      await list(ctx, 'canala', { local: 6 + i, g: 706 + i, ads: 0, live: 6 });
    }
    ctx.take();
    expect(ctx.all.filter((e) => e.e === 'ms').map((e) => e.s)).toEqual([1, 2, 3]);
    const last = ctx.all.filter((e) => e.e === 'ps').at(-1);
    expect(last).toMatchObject({ s: 3, fo: false, ex: false });
    expect(last.dur).toBeLessThan(120000);
  });

  test('dos sesiones del mismo canal vivas a la vez tienen ordinal propio: una pausa, un solo resumen', async () => {
    // Como en registros de uso real: a mitad de un
    // anuncio en fallo abierto llega otra maestra del mismo canal (otra query)
    // y el reproductor sigue pidiendo las listas de la primera.
    const ctx = diagSetup();
    ctx.net.gqlDown = true;
    await settle(ctx.clock, ctx.filter.fetch(`${siteMasterUrl('canal')}&p=1`));
    let local = 0;
    let g = 100;
    for (let i = 0; i < 3; i++) await list(ctx, 'canal', { local: local++, g: g++, ads: 6, live: 0 });
    // La segunda maestra (dos variantes, otras URLs de lista) abre su propia sesión.
    ctx.net.siteMaster = master('canal', (login, id) => `${SITE_HOST}/v1/playlist/otra-${login}-${id}.m3u8`);
    await settle(ctx.clock, ctx.filter.fetch(`${siteMasterUrl('canal')}&p=2`));
    for (let i = 0; i < 6; i++) await list(ctx, 'canal', { local: local++, g: g++, ads: 6, live: 0 });
    for (let i = 0; i < 25; i++) await list(ctx, 'canal', { local: local++, g: g++, ads: 0, live: 6 });
    ctx.take();
    const ms = ctx.all.filter((e) => e.e === 'ms');
    expect(ms.map((e) => e.s)).toEqual([1, 2]);
    // Las listas siguen siendo de la primera sesión: sus estados y su única
    // pausa van con el ordinal 1, no con el de la maestra nueva.
    expect(ctx.all.filter((e) => e.e === 'st').every((e) => e.s === 1)).toBe(true);
    const ps = ctx.all.filter((e) => e.e === 'ps');
    expect(ps).toHaveLength(1);
    // Las 9 listas con anuncio (3 antes de la maestra nueva y 6 después).
    expect(ps[0]).toMatchObject({ s: 1, p: 1, fo: true, lists: 9 });
  });

  test('maestra con una calidad sin pareja (2K HEVC): variantes, escalera alternativa y emparejamiento', async () => {
    const ctx = diagSetup();
    const url1440 = `${SITE_HOST}/v1/playlist/site-canal-1440p60.m3u8`;
    ctx.net.siteMaster = master('canal', siteListUrl).replace(
      '#EXTM3U\n',
      `#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=9000000,CODECS="hev1.1.6.L150.90,mp4a.40.2",RESOLUTION=2560x1440,FRAME-RATE=60.000,STABLE-VARIANT-ID="1440p60",IVS-NAME="1440p60"\n${url1440}\n`,
    );
    await settle(ctx.clock, ctx.filter.fetch(siteMasterUrl('canal')));
    // El reproductor está en 2K y llega un pre-roll.
    const at = async (url, opts) => {
      await ctx.clock.advance(2000);
      ctx.net.site.set(url, siteList(opts));
      await settle(ctx.clock, ctx.filter.fetch(url));
    };
    for (let i = 0; i < 3; i++) await at(url1440, { local: i, g: 100 + i, ads: 6, live: 0 });
    // Y después baja a 720p (esa sí tiene pareja).
    const url720 = siteListUrl('canal', '720p60');
    await at(url720, { local: 3, g: 103, ads: 6, live: 0 });
    ctx.take();

    const ms = ctx.all.find((e) => e.e === 'ms');
    expect(ms).toMatchObject({ s: 1, n: 3 });
    expect(ms.v).toEqual([
      { f: 'h265', w: 2560, h: 1440, r: 60 },
      { f: 'h264', w: 1920, h: 1080, r: 60 },
      { f: 'h264', w: 1280, h: 720, r: 60 },
    ]);
    const al = ctx.all.filter((e) => e.e === 'al');
    expect(al).toHaveLength(1);
    expect(al[0]).toMatchObject({ ty: 'embed', v: [{ f: 'h264', w: 1920, h: 1080, r: 60 }, { f: 'h264', w: 1280, h: 720, r: 60 }] });
    const vm = ctx.all.filter((e) => e.e === 'vm');
    // Uno por variante pedida (y otro si cambia la respuesta), no uno por lista.
    expect(vm).toEqual([
      expect.objectContaining({ s: 1, v: { f: 'h265', w: 2560, h: 1440, r: 60 }, ok: false, why: 'familia', ty: 'embed' }),
      expect.objectContaining({ s: 1, v: { f: 'h264', w: 1280, h: 720, r: 60 }, ok: true, ty: 'embed' }),
    ]);
    const counters = Object.assign({}, ...ctx.all.filter((e) => e.e === 'c').map((e) => e.k));
    expect(counters['alt:sin-variante']).toBeGreaterThan(0);
    for (const ev of ctx.all) expect(sanitizeEvent(ev)).toEqual(ev);
    const text = JSON.stringify(ctx.all);
    for (const bad of ['http', 'canal', 'ttvnw', 'm3u8', '1440p60', '720p60']) expect(text).not.toContain(bad);
  });

  test('una pausa en RECOVER con el anuncio aún en la ventana sigue abierta aunque se vuelque cada 5 s (revisión 11b, medio)', async () => {
    const ctx = diagSetup();
    ctx.net.gqlDown = true;
    await settle(ctx.clock, ctx.filter.fetch(siteMasterUrl('canal')));
    let local = 0;
    let g = 100;
    let since = 0;
    const step = async (ads, live) => {
      await list(ctx, 'canal', { local: local++, g: g++, ads, live });
      since += 2000;
      if (since >= 5000) {
        since -= 5000;
        ctx.take();
      }
    };
    for (let i = 0; i < 3; i++) await step(6, 0);
    // Vuelve el directo, pero el anuncio sigue en la ventana durante ~40 s (RECOVER).
    for (let i = 0; i < 20; i++) await step(6, 6);
    for (let i = 0; i < 10; i++) await step(0, 6);
    ctx.take();
    const states = ctx.all.filter((e) => e.e === 'st');
    expect(states.map((e) => e.to)).toEqual(['FAILOPEN', 'RECOVER', 'IDLE']);
    const ps = ctx.all.filter((e) => e.e === 'ps');
    expect(ps).toHaveLength(1);
    expect(ps[0].t).toBeGreaterThanOrEqual(states.at(-1).t);
    expect(ps[0].dur).toBeGreaterThanOrEqual(40000);
  });

  test('una pausa cerrada por inactividad no se reabre con otro resumen si su sesión vuelve (revisión 11b, bajo)', async () => {
    const ctx = diagSetup();
    ctx.net.gqlDown = true;
    await settle(ctx.clock, ctx.filter.fetch(siteMasterUrl('canal')));
    for (let i = 0; i < 3; i++) await list(ctx, 'canal', { local: i, g: 100 + i, ads: 6, live: 0 });
    const lastList = ctx.clock.now();
    await ctx.clock.advance(40000);
    ctx.take();
    for (let i = 3; i < 6; i++) await list(ctx, 'canal', { local: i, g: 100 + i, ads: 6, live: 0 });
    await ctx.clock.advance(40000);
    ctx.take();
    const ps = ctx.all.filter((e) => e.e === 'ps');
    expect(ps).toHaveLength(1);
    // Fechado en su última lista, no en el volcado: t − dur es el inicio de la pausa.
    // (`settle` avanza el reloj unos ms tras servir la lista.)
    expect(ps[0].t).toBeLessThanOrEqual(lastList - ctx.t0);
    expect(ps[0].t).toBeGreaterThan(lastList - ctx.t0 - 1000);
  });

  test('la pausa de una sesión que deja de pedir listas se cierra sola, con la duración hasta su última lista', async () => {
    const ctx = diagSetup();
    ctx.net.gqlDown = true;
    await settle(ctx.clock, ctx.filter.fetch(siteMasterUrl('canal')));
    for (let i = 0; i < 5; i++) await list(ctx, 'canal', { local: i, g: 100 + i, ads: 6, live: 0 });
    ctx.take();
    expect(ctx.all.filter((e) => e.e === 'ps')).toHaveLength(0);
    // El reproductor deja de pedir (pestaña cerrada a medias, recarga…).
    await ctx.clock.advance(60000);
    ctx.take();
    const ps = ctx.all.filter((e) => e.e === 'ps');
    expect(ps).toHaveLength(1);
    expect(ps[0]).toMatchObject({ s: 1, fo: true, lists: 5 });
    expect(ps[0].dur).toBeLessThan(15000);
  });

  test('en directo sin anuncios, los contadores salen como mucho una vez por minuto (revisión, medio 2)', async () => {
    const ctx = diagSetup();
    await settle(ctx.clock, ctx.filter.fetch(siteMasterUrl('canal')));
    let since = 0;
    // Diez minutos: una lista cada 2 s y un volcado cada 5 s, como payload.js.
    for (let i = 0; i < 300; i++) {
      ctx.net.altG = 100 + i;
      await list(ctx, 'canal', { local: i, g: 100 + i, ads: 0, live: 6 });
      since += 2000;
      if (since >= 5000) {
        since -= 5000;
        ctx.take();
      }
    }
    const c = ctx.all.filter((e) => e.e === 'c');
    expect(c.length).toBeGreaterThan(0);
    expect(c.length).toBeLessThanOrEqual(11);
  });

  test('una pausa que vuelve antes de 30 s de directo es la misma: un solo resumen (revisión, bajo 1)', async () => {
    const ctx = diagSetup();
    ctx.net.gqlDown = true;
    await settle(ctx.clock, ctx.filter.fetch(siteMasterUrl('canal')));
    let local = 0;
    let g = 100;
    const step = async (ads, live) => {
      await list(ctx, 'canal', { local: local++, g: g++, ads, live });
    };
    for (let i = 0; i < 3; i++) await step(6, 0);
    await step(0, 6);
    for (let i = 0; i < 3; i++) await step(6, 0);
    for (let i = 0; i < 30; i++) await step(0, 6);
    ctx.take();
    const counters = ctx.all.filter((e) => e.e === 'c').reduce((n, e) => n + (e.k.pauses || 0), 0);
    expect(counters).toBe(1);
    expect(ctx.all.filter((e) => e.e === 'ps')).toHaveLength(1);
  });
});
