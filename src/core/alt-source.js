/**
 * Señal alternativa sin anuncios.
 *
 * Sustituye a `backup-source.js` (que se retira en los incrementos 6, 8 y 9).
 * Módulo puro e inyectable: el reloj, `fetch` y los temporizadores llegan como
 * dependencias, no hay `setInterval` ni tareas en segundo plano y nada se pide
 * si nadie lo pide. Lo que devuelve son datos ya validados (lista parseada, *g*
 * por segmento y tipo usado) o un motivo de rechazo de `REASON`.
 *
 * Cadena, en serie: token (GQL) -> maestra (usher) -> listas. Al tener la
 * primera maestra de vídeo de la sesión, una sola vez y en paralelo, las listas
 * de todas sus variantes h264 (como mucho 6): la ráfaga de frío.
 *
 * Seguridad:
 *  - todas las peticiones con `credentials: 'omit'` y solo a Twitch: GQL y usher
 *    son constantes y las listas pasan la lista blanca de hosts;
 *  - la URL de la maestra se construye desde cero con una lista blanca de
 *    parámetros, sin `parent_domains` ni nada que venga de la página;
 *  - de la maestra solo se leen las variantes: `EXT-X-SESSION-DATA` (lleva
 *    `USER-IP`) ni se parsea ni se guarda;
 *  - el token y la firma se guardan solo hasta obtener la maestra; el módulo no
 *    registra nada (no tiene logger).
 */

import { FALLBACK_CLIENT_ID, GQL_ENDPOINT, USHER_ORIGIN } from './constants.js';
import { parseAttributes, parseMediaPlaylist } from './m3u8.js';
import { isMediaPlaylistUrl } from './twitch-urls.js';

// ---------------------------------------------------------------------------
// Constantes exportadas
// ---------------------------------------------------------------------------

/**
 * Tipos por orden de preferencia. `thunderdome` y `picture-by-picture` quedan
 * fuera: traen el mismo pre-roll que site y se quedan en 480p y 360p.
 */
export const ALT_TYPES = Object.freeze(['embed', 'popout', 'mobile_web', 'autoplay']);

/** Tipos con los que arranca la cadena (autoplay solo sirve para ≤ 360p). */
const BOOT_TYPES = ['embed', 'popout', 'mobile_web'];

const PLATFORM = Object.freeze({ embed: 'web', popout: 'web', mobile_web: 'web', autoplay: 'android' });

export const ALT_LIMITS = Object.freeze({
  /** Tope del cuerpo de cualquier respuesta (GQL, maestra o lista). */
  BODY_MAX_BYTES: 512 * 1024,
  /** Tiempo límite de una petición completa, cuerpo incluido (H-05). */
  NET_TIMEOUT_MS: 4000,
  /** El de una lista: tardan unos 70-270 ms (máximo medido, 542). Colgada, se prueba otra fuente. */
  LIST_TIMEOUT_MS: 2000,
  /** Espera creciente tras errores de GQL o usher, por tipo y login. */
  BACKOFF_MS: Object.freeze([5000, 15_000, 60_000, 300_000]),
  /** Lo que sigue marcado un tipo sucio por la pausa una vez terminada. */
  DIRTY_EXTRA_MS: 5 * 60 * 1000,
  GQL_PER_MIN: 6,
  USHER_PER_MIN: 6,
  LISTS_PER_SEC: 2,
  COLD_BURST_MAX: 6,
  MIN_SEGMENTS: 3,
  /** Edad por debajo de la cual una copia se sirve sin pedir otra (P2, §4.7). */
  FRESH_MS: 1500,
  /** Una sesión «recién abierta» a efectos de su propio pre-roll. */
  OWN_PREROLL_WINDOW_MS: 3 * 60 * 1000,
  /** Vida del token si no se puede leer su caducidad. */
  TOKEN_TTL_MS: 10 * 60 * 1000,
  /** Margen antes de la caducidad declarada del token. */
  TOKEN_MARGIN_MS: 30_000,
  /** Caducidad declarada máxima que se acepta (más allá, se usa TOKEN_TTL_MS). */
  TOKEN_MAX_LIFE_MS: 60 * 60 * 1000,
  TOKEN_MAX_CHARS: 16_384,
  AUTOPLAY_MAX_HEIGHT: 360,
  MAX_VARIANTS: 32,
  /** Estados por login (esperas y marcas de suciedad) que se recuerdan. */
  LOGIN_STATES_MAX: 8,
});

/** Motivos de rechazo. Son las únicas cadenas que salen como `reason`. */
export const REASON = Object.freeze({
  LOGIN_INVALIDO: 'login-invalido',
  SIN_LOGIN: 'sin-login',
  APAGADA: 'apagada',
  DESCARTADA: 'descartada',
  /** start con otro login cuando una maestra de site ya confirmó el actual. */
  IGNORADO: 'ignorado',
  INTERNO: 'interno',
  SIN_EMISION: 'sin-emision',
  ESPERA: 'espera',
  TOPE: 'tope',
  SIN_TIPO: 'sin-tipo',
  SIN_VARIANTE: 'sin-variante',
  ERROR_GQL: 'error-gql',
  ERROR_USHER: 'error-usher',
  MAESTRA_INVALIDA: 'maestra-invalida',
  HTTP: 'http',
  TIEMPO: 'tiempo',
  RED: 'red',
  CUERPO_GRANDE: 'cuerpo-grande',
  FORMATO: 'formato',
  ENDLIST: 'endlist',
  POCOS_SEGMENTOS: 'pocos-segmentos',
  ANUNCIO: 'anuncio',
  TITULO_NO_LIVE: 'titulo-no-live',
  FUENTE_NO_LIVE: 'fuente-no-live',
  PREFETCH_ANUNCIO: 'prefetch-anuncio',
  RELLENO: 'relleno',
  G_INCALCULABLE: 'g-incalculable',
  G_NO_MONOTONO: 'g-no-monotono',
  G_REGRESIVO: 'g-regresivo',
  PREROLL_PROPIO: 'preroll-propio',
  SUCIA_PAUSA: 'sucia-pausa',
});

/**
 * Parámetros que puede llevar la maestra alternativa. `allow_audio_only` solo
 * se añade a la de quien escucha en solo audio. Nunca `parent_domains`.
 */
export const USHER_PARAMS = Object.freeze([
  'token',
  'sig',
  'p',
  'play_session_id',
  'allow_source',
  'fast_bread',
  'playlist_include_framerate',
  'reassignments_supported',
  'player_backend',
  'platform',
  'supported_codecs',
]);

/** Primeros segmentos de ruta de twitch.tv que no son canales. */
export const RESERVED_ROUTES = Object.freeze([
  'activate', 'bits', 'broadcast', 'checkout', 'clip', 'clips', 'collections', 'communities',
  'creatorcamp', 'dashboard', 'directory', 'downloads', 'drops', 'embed', 'emotes', 'event',
  'following', 'friends', 'inventory', 'jobs', 'legal', 'login', 'logout', 'manager', 'messages',
  'moderator', 'p', 'partner', 'payments', 'popout', 'prime', 'privacy', 'products', 'redeem',
  'search', 'security', 'settings', 'signup', 'store', 'subs', 'subscriptions', 'team', 'turbo',
  'u', 'user', 'videos', 'wallet',
]);

// ---------------------------------------------------------------------------
// Utilidades puras
// ---------------------------------------------------------------------------

const RESERVED = new Set(RESERVED_ROUTES);
const LOGIN_RE = /^[a-z0-9_]{1,25}$/;
const VARIANT_ID_RE = /^[A-Za-z0-9_.-]{1,32}$/;
const SIG_RE = /^[0-9a-f]{16,128}$/i;
const RESOLUTION_RE = /^(\d{1,5})x(\d{1,5})$/;
const LIST_HOST_SUFFIXES = ['.ttvnw.net', '.live-video.net'];
/* global __E2E_LIST_ORIGIN__ */
/**
 * Origen del servidor simulado que se admite para las listas, solo en el
 * build E2E (`rollup.config.mjs` lo fija; en producción queda vacío y el
 * minificador quita la rama). Nunca es configurable en ejecución.
 */
const E2E_LIST_ORIGIN = typeof __E2E_LIST_ORIGIN__ !== 'undefined' ? __E2E_LIST_ORIGIN__ : '';
const FILLER_HINTS = ['/adsquared/', '/_404/', '/processing'];
// Las mismas pistas de URI que `ad-detect.js` (incremento 2 la puede cambiar;
// la copia evita depender de su API mientras tanto).
const URI_AD_HINTS = ['-amzn_', 'stitched-ad', '/ads/', 'amazon-adsystem'];
const ENDLIST_RE = /^#EXT-X-ENDLIST/m;
const LIVE_SEQ_TAG = '#EXT-X-TWITCH-LIVE-SEQUENCE:';
const PREFETCH_TAG = '#EXT-X-TWITCH-PREFETCH:';
/** Errores que son del tipo: ante ellos se prueba el tipo siguiente. */
const TYPE_ERRORS = new Set([REASON.ERROR_GQL, REASON.ERROR_USHER, REASON.MAESTRA_INVALIDA]);
/** Fallos de una lista ante los que, en plena pausa, se prueba otra fuente. */
const LIST_ERRORS = new Set([REASON.TIEMPO, REASON.RED, REASON.HTTP]);
const DIRTY_REASONS = new Set([REASON.ANUNCIO, REASON.TITULO_NO_LIVE, REASON.FUENTE_NO_LIVE, REASON.PREFETCH_ANUNCIO]);
// Si una lista tiene varios problemas, se informa del más grave.
const AD_RANK = [REASON.ANUNCIO, REASON.TITULO_NO_LIVE, REASON.FUENTE_NO_LIVE, REASON.PREFETCH_ANUNCIO, REASON.RELLENO];

const TOKEN_QUERY =
  'query PlaybackAccessToken($login: String!, $playerType: String!, $platform: String!) {' +
  ' streamPlaybackAccessToken(channelName: $login,' +
  ' params: {platform: $platform, playerBackend: "mediaplayer", playerType: $playerType}) { value signature } }';

const noop = () => {};

/**
 * Login de canal validado y en minúsculas, o `null`.
 * @param {unknown} raw
 * @returns {string|null}
 */
export function normalizeLogin(raw) {
  if (typeof raw !== 'string' || raw.length > 25) return null;
  const login = raw.toLowerCase();
  if (!LOGIN_RE.test(login) || RESERVED.has(login)) return null;
  return login;
}

/**
 * ¿Es la URL de una lista de medios de Twitch a la que se puede pedir? Solo
 * https, sin credenciales ni puerto, host de Twitch y ruta de lista.
 * @param {unknown} raw
 * @returns {boolean}
 */
export function isAllowedListUrl(raw) {
  if (typeof raw !== 'string' || raw.length > 4096) return false;
  let url;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (E2E_LIST_ORIGIN && url.origin === E2E_LIST_ORIGIN && !url.username && !url.password) {
    return isMediaPlaylistUrl(url.origin + url.pathname);
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return false;
  const host = url.hostname;
  if (!LIST_HOST_SUFFIXES.some((s) => host.endsWith(s))) return false;
  // Solo la ruta: una consulta con «/v1/playlist/» no convierte nada en lista.
  return isMediaPlaylistUrl(url.origin + url.pathname);
}

/**
 * Familia de códec de una variante: `h264`, `h265`, `av1`, `vp9`, `audio`
 * (solo audio) o vacío si no se reconoce.
 * @param {unknown} codecs
 * @returns {string}
 */
export function codecFamily(codecs) {
  if (typeof codecs !== 'string' || codecs.length > 256) return '';
  let audio = false;
  const parts = codecs.split(',');
  for (let i = 0; i < parts.length; i++) {
    const c = parts[i].trim().toLowerCase();
    if (c.startsWith('avc1') || c.startsWith('avc3')) return 'h264';
    if (c.startsWith('hvc1') || c.startsWith('hev1')) return 'h265';
    if (c.startsWith('av01')) return 'av1';
    if (c.startsWith('vp09')) return 'vp9';
    if (c.startsWith('mp4a') || c.startsWith('opus') || c.startsWith('ac-3') || c.startsWith('ec-3')) audio = true;
  }
  return audio ? 'audio' : '';
}

function parseResolution(raw) {
  const m = typeof raw === 'string' ? RESOLUTION_RE.exec(raw) : null;
  return m ? { width: Number(m[1]), height: Number(m[2]) } : { width: 0, height: 0 };
}

/**
 * @typedef {Object} AltVariant
 * @property {string}  id         STABLE-VARIANT-ID (o IVS-NAME).
 * @property {string}  uri        URL de la lista, ya validada.
 * @property {number}  width
 * @property {number}  height
 * @property {number}  fps
 * @property {string}  family     Familia de códec.
 * @property {boolean} audioOnly
 * @property {number}  bandwidth
 */

/**
 * Variantes de una maestra alternativa. Solo se leen las `EXT-X-STREAM-INF` y
 * su URI; todo lo demás (incluida `EXT-X-SESSION-DATA`) se salta sin parsear.
 * Fuera las URIs que no pasan la lista blanca y las variantes `portrait`.
 *
 * Lector propio porque `parseMasterPlaylist` no expone `IVS-GROUPS`.
 *
 * @param {unknown} text
 * @returns {AltVariant[]}
 */
export function readAltMaster(text) {
  /** @type {AltVariant[]} */
  const out = [];
  if (typeof text !== 'string') return out;
  const lines = text.split('\n');
  let attrs = null;
  for (let i = 0; i < lines.length && out.length < ALT_LIMITS.MAX_VARIANTS; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    if (line.startsWith('#EXT-X-STREAM-INF:')) {
      attrs = parseAttributes(line.slice(18));
      continue;
    }
    if (line.charCodeAt(0) === 35 /* # */) continue;
    if (!attrs) continue;
    const variant = toAltVariant(attrs, line);
    attrs = null;
    if (variant) out.push(variant);
  }
  return out;
}

function toAltVariant(a, uri) {
  if (!isAllowedListUrl(uri)) return null;
  if (/portrait/i.test(a['IVS-GROUPS'] || '')) return null;
  const id = a['STABLE-VARIANT-ID'] || a['IVS-NAME'] || '';
  if (!VARIANT_ID_RE.test(id)) return null;
  const family = codecFamily(a.CODECS || '');
  if (!family) return null;
  const { width, height } = parseResolution(a.RESOLUTION);
  const audioOnly = id === 'audio_only' || family === 'audio';
  if (!audioOnly && !height) return null;
  const fps = parseFloat(a['FRAME-RATE']);
  return {
    id,
    uri,
    width,
    height,
    fps: Number.isFinite(fps) && fps > 0 ? fps : 0,
    family,
    audioOnly,
    bandwidth: parseInt(a.BANDWIDTH, 10) || 0,
  };
}

/**
 * Descripción validada de la variante de site que pide el llamador.
 * @param {unknown} v `{ stableVariantId?, resolution?, frameRate?, codecs }`
 */
function describeVariant(v) {
  if (!v || typeof v !== 'object') return null;
  const id = typeof v.stableVariantId === 'string' && VARIANT_ID_RE.test(v.stableVariantId) ? v.stableVariantId : '';
  const family = codecFamily(v.codecs);
  if (!family) return null;
  const { width, height } = parseResolution(v.resolution);
  const fps = typeof v.frameRate === 'number' && v.frameRate > 0 && v.frameRate < 1000 ? v.frameRate : 0;
  const audio = id === 'audio_only' || family === 'audio';
  if (!audio && !id && !height) return null;
  return { id, width, height, fps, family, audio };
}

/**
 * Variante alternativa equivalente: misma STABLE-VARIANT-ID, o misma resolución
 * y fps, siempre dentro de la familia de códec. Solo audio solo con solo audio.
 * @param {AltVariant[]} variants
 */
function matchVariant(variants, d) {
  if (d.audio) return variants.find((v) => v.audioOnly) || null;
  let byResolution = null;
  for (let i = 0; i < variants.length; i++) {
    const v = variants[i];
    if (v.audioOnly || v.family !== d.family) continue;
    if (d.id && v.id === d.id) return v;
    if (!byResolution && d.height && v.width === d.width && v.height === d.height && Math.abs(v.fps - d.fps) < 1) {
      byResolution = v;
    }
  }
  return byResolution;
}

/**
 * Por qué una variante de site tiene o no pareja entre las de una maestra
 * alternativa (diagnóstico, incremento 11b). Sin pareja, `why` distingue los
 * tres caminos de `sin-variante`: `sin-describir` (falta la familia de códec o
 * el tamaño), `familia` (ninguna variante de su familia de códec, p. ej. 2K en
 * HEVC frente a una alternativa solo H.264) y `resolucion` (las hay, pero
 * ninguna con el mismo nombre ni el mismo tamaño y fps).
 *
 * @param {AltVariant[]} variants
 * @param {ReturnType<typeof describeVariant>} d
 * @returns {{ok:true}|{ok:false, why:'sin-describir'|'familia'|'resolucion'}}
 */
export function matchOutcome(variants, d) {
  if (!d) return { ok: false, why: 'sin-describir' };
  if (matchVariant(variants, d)) return { ok: true };
  const sameFamily = d.audio ? variants.some((v) => v.audioOnly) : variants.some((v) => !v.audioOnly && v.family === d.family);
  return { ok: false, why: sameFamily ? 'resolucion' : 'familia' };
}

function isAdDateRange(a) {
  const cls = (a.CLASS || '').toLowerCase();
  const id = (a.ID || '').toLowerCase();
  if (cls.includes('stitched-ad') || cls.includes('twitch-ad') || id.includes('stitched-ad')) return true;
  for (const key in a) {
    if (key.startsWith('X-TV-TWITCH-AD-')) return true;
  }
  return false;
}

const hasHint = (uri, hints) => hints.some((h) => uri.includes(h));

/**
 * Busca marcadores de anuncio, títulos y fuentes que no son `live`, PREFETCH
 * de anuncio y URIs de relleno.
 * @returns {{reason:string, rollType:string}}
 */
function scanAds(pl) {
  let rank = AD_RANK.length;
  let rollType = '';
  const note = (reason) => {
    const r = AD_RANK.indexOf(reason);
    if (r < rank) rank = r;
  };
  const checkTag = (tag, tail) => {
    if (tag.startsWith('#EXT-X-DATERANGE:')) {
      const a = parseAttributes(tag.slice(17));
      if (isAdDateRange(a)) {
        const rt = a['X-TV-TWITCH-AD-ROLL-TYPE'];
        if (rt && !rollType) rollType = String(rt).toUpperCase();
        note(tail ? REASON.PREFETCH_ANUNCIO : REASON.ANUNCIO);
      } else if (a.CLASS === 'twitch-stream-source' && a['X-TV-TWITCH-STREAM-SOURCE'] !== 'live') {
        note(tail ? REASON.PREFETCH_ANUNCIO : REASON.FUENTE_NO_LIVE);
      }
    } else if (tag.startsWith('#EXT-X-CUE-OUT') || tag.startsWith('#EXT-X-CUE-IN') || tag.startsWith('#EXT-X-SCTE35')) {
      note(tail ? REASON.PREFETCH_ANUNCIO : REASON.ANUNCIO);
    } else if (tag.startsWith('#EXTINF:')) {
      const comma = tag.indexOf(',');
      if ((comma === -1 ? '' : tag.slice(comma + 1).trim()) !== 'live') note(REASON.TITULO_NO_LIVE);
    }
  };
  const checkUri = (uri, prefetch) => {
    if (hasHint(uri, FILLER_HINTS)) note(REASON.RELLENO);
    else if (hasHint(uri, URI_AD_HINTS)) note(prefetch ? REASON.PREFETCH_ANUNCIO : REASON.ANUNCIO);
  };

  for (let i = 0; i < pl.header.length; i++) checkTag(pl.header[i], false);
  for (let i = 0; i < pl.segments.length; i++) {
    const seg = pl.segments[i];
    for (let t = 0; t < seg.tags.length; t++) {
      const tag = seg.tags[t];
      if (tag.startsWith(PREFETCH_TAG)) checkUri(tag.slice(PREFETCH_TAG.length).trim(), true);
      else checkTag(tag, false);
    }
    checkUri(seg.uri, false);
  }
  // Cola (PREFETCH): una PREFETCH tras una DISCONTINUITY, o con un marcador
  // de anuncio en la cola, es del anuncio que llega.
  let sawDiscontinuity = false;
  for (let i = 0; i < pl.dangling.length; i++) {
    const tag = pl.dangling[i];
    if (tag.startsWith(PREFETCH_TAG)) {
      if (sawDiscontinuity) note(REASON.PREFETCH_ANUNCIO);
      checkUri(tag.slice(PREFETCH_TAG.length).trim(), true);
    } else if (tag.startsWith('#EXT-X-DISCONTINUITY') && !tag.startsWith('#EXT-X-DISCONTINUITY-SEQUENCE')) {
      sawDiscontinuity = true;
    } else {
      checkTag(tag, true);
    }
  }
  return { reason: rank < AD_RANK.length ? AD_RANK[rank] : '', rollType };
}

function liveSequenceIn(tags) {
  let value = 0;
  for (let t = 0; t < tags.length; t++) {
    const tag = tags[t];
    if (!tag.startsWith(LIVE_SEQ_TAG)) continue;
    const raw = tag.slice(LIVE_SEQ_TAG.length).trim();
    // 0 es inválido (anuncio -> directo -> anuncio, §4.4).
    if (/^\d{1,15}$/.test(raw) && Number(raw) > 0) value = Number(raw);
  }
  return value;
}

/**
 * Identidad *g* de cada segmento de la alternativa: `MEDIA-SEQUENCE` +
 * índice; una `EXT-X-TWITCH-LIVE-SEQUENCE` entre las etiquetas de un segmento
 * lo numera a él y a los siguientes. El incremento 3 la sustituye por
 * `identity.js`.
 * @returns {number[]|string} Los *g*, o el motivo de rechazo.
 */
function computeG(pl) {
  const hasMediaSequence = pl.header.some((l) => l.startsWith('#EXT-X-MEDIA-SEQUENCE:'));
  const g = new Array(pl.segments.length);
  let prev = 0;
  for (let i = 0; i < pl.segments.length; i++) {
    const tagged = liveSequenceIn(pl.segments[i].tags);
    let value;
    if (tagged > 0) value = tagged;
    else if (i === 0) value = hasMediaSequence ? pl.mediaSequence : 0;
    else value = prev + 1;
    if (!Number.isSafeInteger(value) || value <= 0) return REASON.G_INCALCULABLE;
    if (i > 0 && value <= prev) return REASON.G_NO_MONOTONO;
    g[i] = value;
    prev = value;
  }
  return g;
}

/**
 * Valida una lista de medios alternativa. Pura: no mira el estado HTTP
 * ni el tamaño, que se comprueban al leer la respuesta.
 *
 * @param {unknown} text Cuerpo de la lista.
 * @param {{gFirst:number, gLast:number}} [prev] Copia anterior de la misma variante.
 * @returns {{ok:true, playlist:import('./m3u8.js').MediaPlaylist, g:number[], restarted:boolean} |
 *           {ok:false, reason:string, dirty:boolean, rollType?:string}}
 */
export function validateMediaList(text, prev) {
  const reject = (reason) => ({ ok: false, reason, dirty: false });
  if (typeof text !== 'string' || !text.includes('#EXTM3U')) return reject(REASON.FORMATO);
  if (ENDLIST_RE.test(text)) return reject(REASON.ENDLIST);
  const pl = parseMediaPlaylist(text);
  if (pl.segments.length < ALT_LIMITS.MIN_SEGMENTS) return reject(REASON.POCOS_SEGMENTOS);
  const ads = scanAds(pl);
  if (ads.reason) return { ok: false, reason: ads.reason, dirty: DIRTY_REASONS.has(ads.reason), rollType: ads.rollType };
  const g = computeG(pl);
  if (typeof g === 'string') return reject(g);
  let restarted = false;
  if (prev) {
    const gLast = g[g.length - 1];
    // Entera por detrás de la copia: la emisión se reinició y la numeración
    // empieza de nuevo. Se acepta marcada, para que el núcleo abra época.
    if (gLast < prev.gFirst) restarted = true;
    else if (g[0] < prev.gFirst || gLast < prev.gLast) return reject(REASON.G_REGRESIVO);
  }
  return { ok: true, playlist: pl, g, restarted };
}

function defaultRandom() {
  const c = globalThis.crypto;
  if (c && typeof c.getRandomValues === 'function') return c.getRandomValues(new Uint32Array(1))[0] / 4294967296;
  return Math.random();
}

// ---------------------------------------------------------------------------
// Fábrica
// ---------------------------------------------------------------------------

const TIMEOUT = Symbol('timeout');
const no = (reason) => ({ ok: false, reason });

/**
 * @param {Object} deps
 * @param {typeof fetch} deps.fetch  fetch nativo (capturado antes de cualquier hook).
 * @param {() => number} [deps.now]
 * @param {(fn:() => void, ms:number) => any} [deps.setTimeout]
 * @param {(id:any) => void} [deps.clearTimeout]
 * @param {() => number} [deps.random]  Uniforme en [0, 1).
 */
export function createAltSource(deps = {}) {
  const fetchFn = deps.fetch;
  if (typeof fetchFn !== 'function') throw new TypeError('createAltSource: falta fetch');
  const now = deps.now || Date.now;
  const setTimer = deps.setTimeout || ((fn, ms) => globalThis.setTimeout(fn, ms));
  const clearTimer = deps.clearTimeout || ((id) => globalThis.clearTimeout(id));
  const random = deps.random || defaultRandom;

  const gqlWindow = makeWindow(ALT_LIMITS.GQL_PER_MIN, 60_000);
  const usherWindow = makeWindow(ALT_LIMITS.USHER_PER_MIN, 60_000);
  const listWindow = makeWindow(ALT_LIMITS.LISTS_PER_SEC, 1000);
  const counters = { gql: 0, usher: 0, lists: 0 };
  /** Esperas y marcas por login (LRU acotado). */
  const loginStates = new Map();
  let pauseActive = false;
  let stopped = false;
  /** Sesión de reproducción en curso (una por login). */
  let cur = null;

  function makeWindow(max, spanMs) {
    const stamps = [];
    return {
      take() {
        const t = now();
        while (stamps.length && t - stamps[0] >= spanMs) stamps.shift();
        if (stamps.length >= max) return false;
        stamps.push(t);
        return true;
      },
    };
  }

  function loginState(login) {
    let ls = loginStates.get(login);
    if (ls) {
      loginStates.delete(login);
      loginStates.set(login, ls);
      return ls;
    }
    ls = { backoff: new Map(), failedTypes: new Set(), streak: { level: 0, until: 0 }, dirty: new Map() };
    loginStates.set(login, ls);
    if (loginStates.size > ALT_LIMITS.LOGIN_STATES_MAX) loginStates.delete(loginStates.keys().next().value);
    return ls;
  }

  function hex(n) {
    let out = '';
    for (let i = 0; i < n; i++) out += '0123456789abcdef'[Math.floor(random() * 16) & 15];
    return out;
  }

  function newPlayback(login) {
    return {
      login,
      offline: false,
      burstDone: false,
      /** Login visto en una maestra de site: un start ya no lo cambia. */
      confirmed: false,
      lastBoot: null,
      ready: null,
      playSessionId: hex(32),
      sessions: new Map(),
      tokens: new Map(),
      lists: new Map(),
      /** Último gFirst/gLast aceptado por variante: referencia de monotonía. */
      lastG: new Map(),
      /** Espera por variante tras una renovación que no arregló un 403/404. */
      variantWait: new Map(),
      inflight: new Map(),
      kills: new Set(),
    };
  }

  const alive = (st) => !stopped && cur === st;
  const sessionKey = (type, audio) => `${type}|${audio ? 'a' : 'v'}`;

  function discard() {
    if (!cur) return;
    const st = cur;
    cur = null;
    for (const kill of [...st.kills]) kill();
  }

  // --- Esperas y marcas -----------------------------------------------------

  function step(entry) {
    entry.until = now() + ALT_LIMITS.BACKOFF_MS[Math.min(entry.level, ALT_LIMITS.BACKOFF_MS.length - 1)];
    entry.level++;
  }

  /**
   * Error de GQL o usher: espera del tipo para ese login. Cuando ya han
   * fallado dos tipos distintos, también una racha por login que espacia los
   * intentos con cualquier tipo: con GQL caído del todo no se prueban los
   * cuatro tipos seguidos, y con un solo tipo roto los demás siguen sirviendo.
   */
  function penalize(ls, type) {
    const b = ls.backoff.get(type) || { level: 0, until: 0 };
    step(b);
    ls.backoff.set(type, b);
    ls.failedTypes.add(type);
    if (ls.failedTypes.size >= 2) step(ls.streak);
  }

  function absolve(ls, type) {
    ls.backoff.delete(type);
    ls.failedTypes.clear();
    ls.streak.level = 0;
    ls.streak.until = 0;
  }

  function isBanned(ls, type) {
    const d = ls.dirty.get(type);
    if (!d) return false;
    if ((d.untilPause && pauseActive) || now() < d.until) return true;
    ls.dirty.delete(type);
    return false;
  }

  /**
   * Tira una sesión con sus copias. La referencia de numeración (`lastG`,
   * solo números) se queda, para seguir viendo un reinicio tras renovar.
   */
  function dropSession(st, sk) {
    st.sessions.delete(sk);
    st.tokens.delete(sk);
    for (const key of [...st.lists.keys()]) if (key.startsWith(`${sk}|`)) st.lists.delete(key);
  }

  /** Sucia por la pausa: fuera el resto de la pausa y 5 min más; token invalidado. */
  function markDirty(st, type) {
    loginState(st.login).dirty.set(type, { untilPause: pauseActive, until: now() + ALT_LIMITS.DIRTY_EXTRA_MS });
    for (const audio of [false, true]) dropSession(st, sessionKey(type, audio));
  }

  // --- Red ------------------------------------------------------------------

  /**
   * Una petición con tiempo límite total (cabeceras y cuerpo). Nunca lanza.
   * @returns {Promise<{status?:number, text?:string, reason?:string}>}
   */
  async function request(st, url, init, timeoutMs = ALT_LIMITS.NET_TIMEOUT_MS) {
    const ctrl = new AbortController();
    let timer = null;
    let fire = noop;
    const deadline = new Promise((resolve) => {
      fire = () => resolve(TIMEOUT);
    });
    const kill = () => {
      clearTimer(timer);
      ctrl.abort();
      fire();
    };
    timer = setTimer(kill, timeoutMs);
    st.kills.add(kill);
    try {
      const pending = Promise.resolve().then(() => fetchFn(url, { ...init, credentials: 'omit', signal: ctrl.signal }));
      pending.catch(noop);
      const res = await Promise.race([pending, deadline]);
      if (res === TIMEOUT) return { reason: REASON.TIEMPO };
      if (!res || typeof res.status !== 'number') return { reason: REASON.RED };
      if (res.status !== 200) {
        discardBody(res);
        return { status: res.status };
      }
      const body = await readBody(res, deadline);
      return body.reason ? { status: 200, reason: body.reason } : { status: 200, text: body.text };
    } catch {
      return { reason: ctrl.signal.aborted ? REASON.TIEMPO : REASON.RED };
    } finally {
      clearTimer(timer);
      st.kills.delete(kill);
    }
  }

  async function requestToken(st, type) {
    const body = JSON.stringify({
      operationName: 'PlaybackAccessToken',
      query: TOKEN_QUERY,
      variables: { login: st.login, playerType: type, platform: PLATFORM[type] },
    });
    const r = await request(st, GQL_ENDPOINT, {
      method: 'POST',
      headers: { 'Client-ID': FALLBACK_CLIENT_ID, 'Content-Type': 'application/json' },
      body,
    });
    if (r.status !== 200 || typeof r.text !== 'string') return {};
    let json;
    try {
      json = JSON.parse(r.text);
    } catch {
      return {};
    }
    if (!json || typeof json !== 'object' || (Array.isArray(json.errors) && json.errors.length)) return {};
    const data = json.data;
    if (!data || typeof data !== 'object' || !('streamPlaybackAccessToken' in data)) return {};
    const t = data.streamPlaybackAccessToken;
    // Canal sin emisión (o inexistente): no es un error del tipo.
    if (t === null) return { offline: true };
    if (!t || typeof t.value !== 'string' || typeof t.signature !== 'string') return {};
    if (!t.value || t.value.length > ALT_LIMITS.TOKEN_MAX_CHARS || !SIG_RE.test(t.signature)) return {};
    return { token: { value: t.value, signature: t.signature, expiresAt: tokenExpiry(t.value) } };
  }

  function tokenExpiry(value) {
    const t = now();
    try {
      const expires = JSON.parse(value).expires;
      if (typeof expires === 'number' && Number.isFinite(expires)) {
        const at = expires * 1000 - ALT_LIMITS.TOKEN_MARGIN_MS;
        if (at > t && at <= t + ALT_LIMITS.TOKEN_MAX_LIFE_MS) return at;
      }
    } catch {
      // Sin caducidad legible: vida por defecto.
    }
    return t + ALT_LIMITS.TOKEN_TTL_MS;
  }

  function buildUsherUrl(st, type, token, audio) {
    // `st.login` ya pasó `normalizeLogin`: solo [a-z0-9_].
    const url = new URL(`${USHER_ORIGIN}/api/v2/channel/hls/${st.login}.m3u8`);
    const p = url.searchParams;
    p.set('allow_source', 'true');
    if (audio) p.set('allow_audio_only', 'true');
    p.set('fast_bread', 'true');
    p.set('p', String(Math.floor(random() * 1e7)));
    p.set('platform', PLATFORM[type]);
    p.set('player_backend', 'mediaplayer');
    p.set('playlist_include_framerate', 'true');
    p.set('reassignments_supported', 'true');
    p.set('supported_codecs', 'h264');
    p.set('token', token.value);
    p.set('sig', token.signature);
    p.set('play_session_id', st.playSessionId);
    return url.href;
  }

  async function requestMaster(st, type, token, audio) {
    const r = await request(st, buildUsherUrl(st, type, token, audio), {});
    if (r.status === 404) return { offline: true };
    if (r.status !== 200 || typeof r.text !== 'string') return { reason: REASON.ERROR_USHER, status: r.status };
    const variants = readAltMaster(r.text);
    if (!variants.length) return { reason: REASON.MAESTRA_INVALIDA };
    return { variants };
  }

  function dedupe(st, key, fn) {
    const running = st.inflight.get(key);
    if (running) return running;
    const p = fn().finally(() => {
      if (st.inflight.get(key) === p) st.inflight.delete(key);
    });
    st.inflight.set(key, p);
    return p;
  }

  // --- Sesiones -------------------------------------------------------------

  function ensureSession(st, type, audio) {
    const sk = sessionKey(type, audio);
    const s = st.sessions.get(sk);
    if (s && now() < s.expiresAt) return Promise.resolve({ ok: true, session: s });
    if (s) st.sessions.delete(sk);
    return dedupe(st, `chain:${sk}`, () => openSession(st, type, audio, sk));
  }

  async function openSession(st, type, audio, sk) {
    const ls = loginState(st.login);
    const b = ls.backoff.get(type);
    if (b && now() < b.until) return { ok: false, reason: REASON.ESPERA, typeWait: true };
    if (now() < ls.streak.until) return no(REASON.ESPERA);

    let token = st.tokens.get(sk);
    if (!token || now() >= token.expiresAt) {
      st.tokens.delete(sk);
      if (!gqlWindow.take()) return no(REASON.TOPE);
      counters.gql++;
      const r = await requestToken(st, type);
      if (!alive(st)) return no(REASON.DESCARTADA);
      if (r.offline) {
        st.offline = true;
        return no(REASON.SIN_EMISION);
      }
      if (!r.token) {
        penalize(ls, type);
        return no(REASON.ERROR_GQL);
      }
      token = r.token;
      st.tokens.set(sk, token);
    }

    if (!usherWindow.take()) return no(REASON.TOPE);
    counters.usher++;
    const m = await requestMaster(st, type, token, audio);
    if (!alive(st)) return no(REASON.DESCARTADA);
    if (m.offline) {
      st.offline = true;
      return no(REASON.SIN_EMISION);
    }
    if (!m.variants) {
      if (m.status === 403) st.tokens.delete(sk);
      penalize(ls, type);
      return no(m.reason);
    }
    // El token ya no hace falta: solo se guarda cuándo caduca. La espera del
    // tipo no se perdona aquí, sino con la primera lista válida de la sesión:
    // si no, un 403 persistente en las listas la dejaría siempre a cero.
    st.tokens.delete(sk);
    const session = { type, audio, variants: m.variants, createdAt: now(), expiresAt: token.expiresAt, cleanSeen: false };
    st.sessions.set(sk, session);
    return { ok: true, session };
  }

  function toResult(entry) {
    return {
      ok: true,
      login: entry.login,
      type: entry.type,
      variantId: entry.variantId,
      playlist: entry.playlist,
      g: entry.g.slice(),
      gFirst: entry.gFirst,
      gLast: entry.gLast,
      /** Esta copia reinicia la numeración respecto a la anterior: nueva época. */
      restarted: entry.restarted,
      fetchedAt: entry.fetchedAt,
      age: now() - entry.fetchedAt,
    };
  }

  /** Pide, valida y guarda la lista de una variante. Nunca lanza. */
  function loadList(st, sk, session, alt, burst) {
    const key = `${sk}|${alt.id}`;
    return dedupe(st, `list:${key}`, async () => {
      if (!burst && !listWindow.take()) return no(REASON.TOPE);
      counters.lists++;
      const r = await request(st, alt.uri, {}, ALT_LIMITS.LIST_TIMEOUT_MS);
      if (!alive(st) || st.sessions.get(sk) !== session) return no(REASON.DESCARTADA);
      if (r.reason) return no(r.reason);
      if (r.status !== 200) return { ok: false, reason: REASON.HTTP, status: r.status, renew: r.status === 403 || r.status === 404 };
      const v = validateMediaList(r.text, st.lastG.get(key));
      if (!v.ok) {
        if (!v.dirty) return no(v.reason);
        // Su propio pre-roll: se sigue sondeando la misma sesión sin publicarla.
        if (v.rollType === 'PREROLL' && !session.cleanSeen && now() - session.createdAt <= ALT_LIMITS.OWN_PREROLL_WINDOW_MS) {
          return no(REASON.PREROLL_PROPIO);
        }
        markDirty(st, session.type);
        return no(REASON.SUCIA_PAUSA);
      }
      if (!session.cleanSeen) absolve(loginState(st.login), session.type);
      session.cleanSeen = true;
      st.variantWait.delete(key);
      const entry = {
        login: st.login,
        type: session.type,
        variantId: alt.id,
        playlist: v.playlist,
        g: v.g,
        gFirst: v.g[0],
        gLast: v.g[v.g.length - 1],
        restarted: v.restarted,
        fetchedAt: now(),
      };
      st.lists.set(key, entry);
      st.lastG.set(key, { gFirst: entry.gFirst, gLast: entry.gLast });
      return toResult(entry);
    });
  }

  /** Ráfaga de frío: una vez por sesión de reproducción, solo vídeo h264, 6 como mucho. */
  function maybeBurst(st, session, sk) {
    if (st.burstDone || session.audio) return Promise.resolve();
    st.burstDone = true;
    const targets = session.variants
      .filter((v) => !v.audioOnly && v.family === 'h264')
      .sort((a, b) => b.bandwidth - a.bandwidth)
      .slice(0, ALT_LIMITS.COLD_BURST_MAX);
    const all = Promise.all(targets.map((alt) => loadList(st, sk, session, alt, true)));
    all.catch(noop);
    return all;
  }

  const clean = (r) => (r.reason === REASON.HTTP && r.status ? { ok: false, reason: r.reason, status: r.status } : no(r.reason));

  async function refreshWith(st, type, d, maxAgeMs) {
    const sk = sessionKey(type, d.audio);
    const s = await ensureSession(st, type, d.audio);
    if (!s.ok) return s;
    maybeBurst(st, s.session, sk);
    let alt = matchVariant(s.session.variants, d);
    if (!alt) return no(REASON.SIN_VARIANTE);
    let key = `${sk}|${alt.id}`;
    const cached = st.lists.get(key);
    if (cached && now() - cached.fetchedAt <= maxAgeMs) return toResult(cached);
    const wait = st.variantWait.get(key);
    if (wait && now() < wait.until) return no(REASON.ESPERA);

    let r = await loadList(st, sk, s.session, alt, false);
    if (r.renew && !wait) {
      // 403/404: una sola renovación de token y maestra por episodio.
      dropSession(st, sk);
      const ns = await ensureSession(st, type, d.audio);
      if (!ns.ok) return ns;
      alt = matchVariant(ns.session.variants, d);
      if (!alt) return no(REASON.SIN_VARIANTE);
      key = `${sk}|${alt.id}`;
      r = await loadList(st, sk, ns.session, alt, false);
    }
    if (r.renew) {
      // La renovación no lo arregló: espera creciente solo para esta
      // variante; la sesión sigue sirviendo a las demás.
      const w = st.variantWait.get(key) || { level: 0, until: 0 };
      step(w);
      st.variantWait.set(key, w);
    }
    return r.ok ? r : clean(r);
  }

  const typeAllowed = (type, d) =>
    type !== 'autoplay' || (!d.audio && d.height > 0 && d.height <= ALT_LIMITS.AUTOPLAY_MAX_HEIGHT);

  /**
   * Token y maestra del primer tipo usable. Con `withBurst` (ya se vio una
   * maestra de site), también la ráfaga de frío: Twitch crea 2 workers por
   * carga y solo pide listas el que ve una maestra de site.
   */
  async function boot(st, withBurst) {
    const ls = loginState(st.login);
    let waited = false;
    let lastError = null;
    let res = null;
    for (const type of BOOT_TYPES) {
      if (isBanned(ls, type)) continue;
      const s = await ensureSession(st, type, false);
      if (!alive(st)) return no(REASON.DESCARTADA);
      if (s.ok) {
        if (!withBurst) {
          res = { ok: true, type };
          break;
        }
        await maybeBurst(st, s.session, sessionKey(type, false));
        if (!alive(st)) return no(REASON.DESCARTADA);
        // La ráfaga pudo ver el tipo sucio por la pausa: se sigue con el siguiente.
        if (isBanned(ls, type)) continue;
        res = { ok: true, type };
        break;
      }
      if (s.typeWait) {
        waited = true;
        continue;
      }
      // Un error de GQL o usher es del tipo: se prueba el siguiente.
      if (TYPE_ERRORS.has(s.reason)) {
        lastError = s;
        continue;
      }
      res = s.reason === REASON.ESPERA && lastError ? no(lastError.reason) : no(s.reason);
      break;
    }
    if (!res) res = endOfTypes(lastError, waited);
    st.lastBoot = res;
    return res;
  }

  /** Resultado cuando ningún tipo sirvió: el último error, o por qué no se probó. */
  function endOfTypes(lastError, waited) {
    if (lastError) return clean(lastError);
    return no(waited ? REASON.ESPERA : REASON.SIN_TIPO);
  }

  async function begin(raw, authoritative) {
    try {
      if (stopped) return no(REASON.APAGADA);
      const login = normalizeLogin(raw);
      if (!login) {
        if (authoritative) discard();
        return no(REASON.LOGIN_INVALIDO);
      }
      if (cur && cur.login === login) {
        const st = cur;
        if (authoritative) {
          st.confirmed = true;
          // Detrás de lo que esté en vuelo, la cadena otra vez: «sin emisión»
          // dura hasta la siguiente maestra de site, también si llegó
          // después de un arranque bueno. Con las sesiones vivas no pide nada
          // salvo la ráfaga pendiente.
          const prev = st.ready;
          st.ready = (async () => {
            await prev;
            if (!alive(st)) return no(REASON.DESCARTADA);
            st.offline = false;
            return boot(st, true);
          })();
        } else if (st.offline) {
          return no(REASON.SIN_EMISION);
        }
        return await st.ready;
      }
      // El login de la página no pisa al de una maestra de site.
      if (!authoritative && cur && cur.confirmed) return no(REASON.IGNORADO);
      discard();
      const st = newPlayback(login);
      st.confirmed = authoritative;
      cur = st;
      st.ready = boot(st, authoritative);
      return await st.ready;
    } catch {
      return no(REASON.INTERNO);
    }
  }

  // --- API ------------------------------------------------------------------

  /**
   * Arranca la cadena con el login leído de la página (al crearse el worker).
   * @param {string} rawLogin
   * @returns {Promise<{ok:true, type:string}|{ok:false, reason:string}>}
   */
  function start(rawLogin) {
    return begin(rawLogin, false);
  }

  /**
   * Confirma con el login de la maestra de site: si no casa, descarta lo
   * pedido y empieza con él. Si la cadena anterior no salió, la repite.
   * @param {string} rawLogin
   */
  function confirm(rawLogin) {
    return begin(rawLogin, true);
  }

  /**
   * Lista alternativa de la variante de site indicada, ya validada. Sirve la
   * copia guardada si tiene `maxAgeMs` o menos; si no, la pide. Rota de tipo
   * cuando el actual está sucio por la pausa.
   *
   * @param {{stableVariantId?:string, resolution?:string, frameRate?:number, codecs:string}} variant
   * @param {{maxAgeMs?:number}} [opts]
   */
  async function getList(variant, opts = {}) {
    try {
      if (stopped) return no(REASON.APAGADA);
      const st = cur;
      if (!st) return no(REASON.SIN_LOGIN);
      if (st.offline) return no(REASON.SIN_EMISION);
      const d = describeVariant(variant);
      if (!d) return no(REASON.SIN_VARIANTE);
      const maxAge = typeof opts.maxAgeMs === 'number' && opts.maxAgeMs >= 0 ? opts.maxAgeMs : ALT_LIMITS.FRESH_MS;
      const ls = loginState(st.login);
      let waited = false;
      let lastError = null;
      for (const type of ALT_TYPES) {
        if (!typeAllowed(type, d) || isBanned(ls, type)) continue;
        const r = await refreshWith(st, type, d, maxAge);
        if (!alive(st)) return no(REASON.DESCARTADA);
        if (r.ok) return r;
        if (r.reason === REASON.SUCIA_PAUSA) continue;
        if (r.typeWait) {
          waited = true;
          continue;
        }
        if (TYPE_ERRORS.has(r.reason) || (pauseActive && LIST_ERRORS.has(r.reason))) {
          lastError = r;
          continue;
        }
        return r.reason === REASON.ESPERA && lastError ? clean(lastError) : clean(r);
      }
      return endOfTypes(lastError, waited);
    } catch {
      return no(REASON.INTERNO);
    }
  }

  /**
   * Copia vigente (sin pedir nada) más reciente de los tipos usables, con su
   * edad: si una fuente falló, manda la que la relevó.
   * @returns {ReturnType<typeof toResult>|null}
   */
  function peek(variant) {
    try {
      if (stopped || !cur) return null;
      const st = cur;
      const d = describeVariant(variant);
      if (!d) return null;
      const ls = loginState(st.login);
      let best = null;
      for (const type of ALT_TYPES) {
        if (!typeAllowed(type, d) || isBanned(ls, type)) continue;
        const sk = sessionKey(type, d.audio);
        const s = st.sessions.get(sk);
        if (!s) continue;
        const alt = matchVariant(s.variants, d);
        const entry = alt && st.lists.get(`${sk}|${alt.id}`);
        if (entry && (!best || entry.fetchedAt > best.fetchedAt)) best = entry;
      }
      return best ? toResult(best) : null;
    } catch {
      return null;
    }
  }

  /** El llamador vio el anuncio de la pausa en la alternativa de ese tipo. */
  function markDirtyByPause(type) {
    if (stopped || !cur || !ALT_TYPES.includes(type)) return false;
    markDirty(cur, type);
    return true;
  }

  /** Inicio y fin de una pausa publicitaria en site. */
  function setPause(active) {
    const was = pauseActive;
    pauseActive = Boolean(active);
    if (!was || pauseActive) return;
    const until = now() + ALT_LIMITS.DIRTY_EXTRA_MS;
    for (const ls of loginStates.values()) {
      for (const d of ls.dirty.values()) {
        if (!d.untilPause) continue;
        d.untilPause = false;
        d.until = Math.max(d.until, until);
      }
    }
  }

  /** Solo números: peticiones hechas, para el diagnóstico. */
  function stats() {
    return { gql: counters.gql, usher: counters.usher, lists: counters.lists };
  }

  /**
   * Sesión alternativa que usaría la cadena para esta descripción: la del
   * primer tipo permitido y no sucio que ya tenga maestra (el mismo orden que
   * `getList` y `peek`), o null.
   */
  function sessionFor(st, d) {
    const ls = loginState(st.login);
    for (const type of ALT_TYPES) {
      if (!typeAllowed(type, d) || isBanned(ls, type)) continue;
      const s = st.sessions.get(sessionKey(type, d.audio));
      if (s) return s;
    }
    return null;
  }

  /**
   * Diagnóstico: ¿tiene pareja esta variante de site en la
   * alternativa vigente? No pide nada. `sin-alternativa` si aún no hay maestra
   * alternativa (o la cadena está parada); si la hay, `type` es su tipo.
   */
  function explainMatch(variant) {
    try {
      const d = describeVariant(variant);
      if (!d) return { ok: false, why: 'sin-describir' };
      const s = stopped || !cur ? null : sessionFor(cur, d);
      if (!s) return { ok: false, why: 'sin-alternativa' };
      return { ...matchOutcome(s.variants, d), type: s.type };
    } catch {
      return { ok: false, why: 'sin-alternativa' };
    }
  }

  /**
   * Diagnóstico: las variantes de vídeo de la maestra alternativa vigente, solo
   * familia, tamaño y fps (sin URLs ni nombres), o null.
   */
  function ladder() {
    try {
      if (stopped || !cur) return null;
      const s = sessionFor(cur, { audio: false, height: 0 });
      if (!s) return null;
      return {
        type: s.type,
        variants: s.variants.map((v) => ({ family: v.audioOnly ? 'audio' : v.family, width: v.width, height: v.height, fps: v.fps })),
      };
    } catch {
      return null;
    }
  }

  /** Aborta lo que está en vuelo, suelta los temporizadores y olvida todo. */
  function stop() {
    stopped = true;
    discard();
    loginStates.clear();
  }

  return { start, confirm, getList, peek, markDirtyByPause, setPause, stats, explainMatch, ladder, stop };
}

/**
 * Lee el cuerpo con el tope de tamaño y dentro del mismo tiempo límite que la
 * petición: un cuerpo colgado pierde la carrera contra `deadline` y se cancela.
 * @returns {Promise<{text?:string, reason?:string}>}
 */
async function readBody(res, deadline) {
  const max = ALT_LIMITS.BODY_MAX_BYTES;
  const declared = res.headers && typeof res.headers.get === 'function' ? Number(res.headers.get('content-length')) : 0;
  if (declared > max) {
    discardBody(res);
    return { reason: REASON.CUERPO_GRANDE };
  }
  const stream = res.body;
  if (stream && typeof stream.getReader === 'function') {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    let total = 0;
    let out = '';
    for (;;) {
      const next = reader.read();
      next.catch(noop);
      const r = await Promise.race([next, deadline]);
      if (r === TIMEOUT) {
        cancelReader(reader);
        return { reason: REASON.TIEMPO };
      }
      if (r.done) break;
      total += r.value.byteLength;
      if (total > max) {
        cancelReader(reader);
        return { reason: REASON.CUERPO_GRANDE };
      }
      out += decoder.decode(r.value, { stream: true });
    }
    return { text: out + decoder.decode() };
  }
  if (typeof res.text !== 'function') return { reason: REASON.RED };
  const pending = Promise.resolve().then(() => res.text());
  pending.catch(noop);
  const t = await Promise.race([pending, deadline]);
  if (t === TIMEOUT) return { reason: REASON.TIEMPO };
  if (typeof t !== 'string') return { reason: REASON.RED };
  if (t.length > max) return { reason: REASON.CUERPO_GRANDE };
  return { text: t };
}

function discardBody(res) {
  try {
    if (res.body && typeof res.body.cancel === 'function') res.body.cancel().catch(noop);
  } catch {
    // Cuerpo ya bloqueado o sin flujo: nada que liberar.
  }
}

function cancelReader(reader) {
  try {
    reader.cancel().catch(noop);
  } catch {
    // Ya cancelado.
  }
}
