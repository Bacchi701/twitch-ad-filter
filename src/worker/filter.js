/**
 * Filtro del worker de Twitch (diseño §4.1, §4.5, §4.7 y §4.11;
 * incrementos 7 a 9): lo que hay detrás del hook de `self.fetch`.
 *
 *   maestra de site  -> se devuelve sin las calidades que la señal limpia no
 *                       tiene (`master-filter.js`), o la Response original si
 *                       no hay nada que quitar; antes, su copia abre
 *                       una sesión del núcleo (`onMaster`) y confirma el login
 *                       de la cadena alternativa
 *   lista de medios  -> precalentamiento P2 (sin esperarlo) y `processMedia`
 *                       con la URL exacta de la maestra; con `original: true`
 *                       o ante cualquier fallo, la Response original
 *   todo lo demás    -> el fetch nativo, sin tocar
 *
 * La señal alternativa (`alt-source.js`) usa el fetch nativo capturado antes
 * del parche, siempre con `credentials: 'omit'` y solo hacia Twitch.
 *
 * Fallo seguro: ningún error propio llega al reproductor. Si algo falla antes
 * de la petición, va el fetch nativo; si falla después, la Response original.
 * Los errores de red del propio fetch llegan igual que sin la extensión.
 *
 * Sin registro de nada de las listas, de las URLs ni de los tokens. Sin
 * `setInterval`: los únicos temporizadores son el presupuesto de cada pausa
 * del núcleo, el tiempo límite de cada petición auxiliar y el reintento corto
 * de la alternativa.
 */

import { MSG } from '../core/constants.js';
import { MAX_PLAYLIST_CHARS, parseMasterPlaylist } from '../core/m3u8.js';
import { isMasterPlaylistUrl, isMediaPlaylistUrl } from '../core/twitch-urls.js';
import { createCore } from '../core/core.js';
import { STATE } from '../core/session.js';
import { codecFamily, createAltSource } from '../core/alt-source.js';
import { createAltProvider } from '../core/alt-provider.js';
import { substitutableMaster } from '../core/master-filter.js';
import { DIAG_LIMITS, describeAltForDiag, describeVariantForDiag } from '../core/diag.js';

const IN_PAUSE = new Set([STATE.SUBSTITUTE, STATE.HOLD, STATE.FAILOPEN]);
const LATENCY_SAMPLES = 128;
/** Pausas ya contadas en las métricas (acotado). */
const COUNTED_MAX = 32;

const MAX_URL_LENGTH = 4096;
/** Variantes de las últimas maestras que se recuerdan para P2 (acotado). */
const MAX_VARIANTS = 48;
/** Contadores del núcleo que son medidas, no sucesos: no van al diagnóstico. */
const GAUGES = new Set(['sessions', 'anchors']);
/** Sesiones a las que el diagnóstico da ordinal (acotado). */
const MAX_DIAG_SESSIONS = 64;
/** Fuera de pausa, los contadores del diagnóstico salen como mucho con este periodo. */
const DIAG_COUNTERS_MS = 60000;
/** Una pausa abierta cuya sesión lleva este tiempo sin pedir listas se da por terminada. */
const DIAG_STALE_MS = 30000;

/**
 * Las variantes de una maestra de site, descritas exactamente como las
 * describe `createCore` al pasárselas al proveedor de alternativa (misma
 * identidad, mismos campos): P2 las necesita antes de llamar al núcleo, y el
 * núcleo no las expone. Una prueba comprueba que coinciden.
 *
 * @param {string} masterUrl
 * @param {string} text
 * @returns {Map<string, Object>} URL de lista -> variante.
 */
export function variantsOfMaster(masterUrl, text) {
  const out = new Map();
  for (const v of parseMasterPlaylist(text)) {
    if (typeof v.uri !== 'string' || v.uri.length > MAX_URL_LENGTH || out.has(v.uri)) continue;
    out.set(
      v.uri,
      Object.freeze({ id: v.group || v.name || v.resolution, url: v.uri, resolution: v.resolution, frameRate: v.frameRate, codecs: v.codecs, bandwidth: v.bandwidth, masterUrl }),
    );
  }
  return out;
}

/** @param {RequestInfo|URL} input */
function urlOf(input) {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  return input && typeof input.url === 'string' ? input.url : '';
}

/**
 * @param {Object} deps
 * @param {typeof fetch} deps.nativeFetch   Capturado antes de parchear nada.
 * @param {() => number} deps.now           Reloj del núcleo (ms, monótono).
 * @param {() => number} deps.wallNow       Reloj de pared (ms): caducidad del token.
 * @param {(fn: Function, ms: number) => any} deps.setTimeout
 * @param {(id: any) => void} deps.clearTimeout
 * @param {number} [deps.budgetMs]
 */
export function createWorkerFilter({ nativeFetch, now, wallNow, setTimeout, clearTimeout, budgetMs }) {
  const source = createAltSource({ fetch: nativeFetch, now: wallNow, setTimeout, clearTimeout });
  const provider = createAltProvider({ source, now, setTimeout, clearTimeout });
  const core = createCore({ now, setTimeout, clearTimeout, alternative: provider, budgetMs });
  let enabled = true;
  let disposed = false;
  /** URL de lista -> variante, de las maestras vistas (la más reciente manda). */
  const variants = new Map();

  const metrics = { playlists: 0, adsBlocked: 0, segmentsReplaced: 0, segmentsRemoved: 0, backupHits: 0, backupMisses: 0, failOpen: 0, unknownVariant: 0 };
  const latencies = [];
  let mode = 'passthrough';
  /** Claves «sesión#pausa:qué» ya contadas, para contar cada pausa una vez. */
  const counted = new Set();
  /**
   * Modo diagnóstico: null mientras está apagado, y entonces no se
   * construye ningún evento. Encendido, un anillo de eventos sin URLs ni
   * textos: sesiones por ordinal, transiciones, pausas y contadores.
   */
  let diag = null;

  /** Añade un evento fechado en `at` (por defecto, ahora) con el reloj del worker. */
  function diagEvent(ev, at = now()) {
    diag.ring.push({ ...ev, t: Math.max(0, Math.round(at - diag.t0)) });
    if (diag.ring.length > DIAG_LIMITS.WORKER_RING) diag.ring.shift();
  }

  /**
   * Los ganchos del diagnóstico van dentro del camino de cada lista: un fallo
   * suyo nunca puede cambiar lo que se sirve. Si falla, se apaga (auditoría B3).
   */
  function diagSafely(fn) {
    try {
      fn();
    } catch {
      diag = null;
    }
  }

  /**
   * Maestra nueva: sesión nueva del núcleo, con su ordinal. Las pausas
   * abiertas de otros canales se cierran (el reproductor dejó esa sesión); las
   * del mismo canal no: el reproductor puede seguir pidiendo las listas de la
   * sesión anterior (otra maestra del mismo canal, como la de la ventana
   * pequeña que Twitch abre durante un anuncio). Si de verdad la dejó, su
   * pausa se cierra sola al quedarse sin listas (`DIAG_STALE_MS`).
   */
  function diagNewSession(sessionId, path) {
    for (const [ord, open] of diag.pauses) {
      if (open.path === path) continue;
      diagClosePause(ord, open, now());
      diag.pauses.delete(ord);
    }
    return diagOrdinal(sessionId);
  }

  /**
   * Ordinal de una sesión del núcleo, por su identificador. Hasta el
   * incremento 11b iba por la ruta de la maestra, y dos sesiones vivas del
   * mismo canal compartían ordinal: sus estados y pausas se mezclaban.
   */
  function diagOrdinal(sessionId) {
    let n = diag.ordinals.get(sessionId);
    if (n === undefined) {
      n = ++diag.lastOrdinal;
      diag.ordinals.set(sessionId, n);
      if (diag.ordinals.size > MAX_DIAG_SESSIONS) diag.ordinals.delete(diag.ordinals.keys().next().value);
    }
    return n;
  }

  /**
   * Resumen de una pausa, fechado en su final `at` (ahora, o su última lista si
   * se quedó sin listas): así `t − dur` es siempre su inicio.
   */
  function diagClosePause(ord, open, at) {
    const why = open.fo && open.why ? { why: open.why } : {};
    diagEvent({ e: 'ps', s: ord, p: open.p, dur: Math.max(0, Math.round(at - open.start)), fo: open.fo, ex: open.ex, lists: open.lists, ...why }, at);
  }

  /**
   * Cierra las pausas cuya sesión lleva `DIAG_STALE_MS` sin pedir listas (ni
   * en pausa ni en RECOVER). Se recuerdan, para que la misma pausa no salga
   * en otro resumen si su sesión vuelve a pedir.
   */
  function diagCloseStale() {
    const t = now();
    for (const [ord, open] of diag.pauses) {
      if (t - open.lastAt < DIAG_STALE_MS) continue;
      diagClosePause(ord, open, open.lastAt);
      diag.pauses.delete(ord);
      diag.staleClosed.add(`${ord}#${open.p}`);
      if (diag.staleClosed.size > MAX_DIAG_SESSIONS) diag.staleClosed.delete(diag.staleClosed.values().next().value);
    }
  }

  /** Estado y pausa de una sesión tras una lista. */
  function diagObserve(s) {
    const ord = diagOrdinal(s.id);
    if (diag.states.get(ord) !== s.state) {
      diag.states.set(ord, s.state);
      if (diag.states.size > MAX_DIAG_SESSIONS) diag.states.delete(diag.states.keys().next().value);
      diagEvent({ e: 'st', s: ord, to: s.state });
    }
    // La pausa dura lo que la del núcleo: si vuelve el anuncio desde RECOVER
    // antes de 30 s de directo, es la misma (mismo id); acaba cuando el núcleo
    // la suelta (IDLE), abre otra o deja de estar en pausa o en RECOVER
    // (DEGRADED conserva la pausa sin cerrarla).
    let open = diag.pauses.get(ord);
    const live = s.pause && (IN_PAUSE.has(s.state) || s.state === STATE.RECOVER);
    if (open && (!live || s.pause.id !== open.p)) {
      diagClosePause(ord, open, now());
      diag.pauses.delete(ord);
      open = undefined;
    }
    // Una lista en RECOVER también es de la pausa: no está inactiva (revisión 11b, medio).
    if (open) open.lastAt = now();
    if (IN_PAUSE.has(s.state) && s.pause) {
      if (!open) {
        if (diag.staleClosed.has(`${ord}#${s.pause.id}`)) return;
        open = { p: s.pause.id, start: now(), lastAt: now(), lists: 0, fo: false, ex: false, path: s.masterUrl };
        diag.pauses.set(ord, open);
        if (diag.pauses.size > MAX_DIAG_SESSIONS) diag.pauses.delete(diag.pauses.keys().next().value);
      }
      open.lists++;
      open.lastAt = now();
      open.fo = open.fo || s.pause.failopen === true;
      open.ex = open.ex || s.pause.exhausted === true;
      if (!open.why && typeof s.pause.why === 'string') open.why = s.pause.why;
    }
  }

  /**
   * Escalera de la alternativa vigente: sale cuando cambia
   * (otro tipo u otra maestra alternativa), no con cada lista.
   */
  function diagLadder() {
    const l = source.ladder();
    if (!l) return;
    const v = l.variants.slice(0, DIAG_LIMITS.VARIANTS).map(describeAltForDiag);
    const sig = `${l.type}:${v.map((d) => `${d.f}/${d.w}x${d.h}@${d.r}`).join(',')}`;
    if (sig === diag.ladderSig) return;
    diag.ladderSig = sig;
    diagEvent({ e: 'al', ty: l.type, v });
  }

  /**
   * ¿Tiene pareja en la alternativa la variante que pide el reproductor?
   *. Sale la primera vez que se pide en una sesión y cada vez
   * que cambia la respuesta: es lo que distingue una calidad sin equivalente
   * (2K, HEVC…) de una alternativa caída o de una variante sin describir.
   */
  function diagMatch(ord, url) {
    const v = variants.get(url);
    if (!v) return;
    const info = provider.explain(v);
    const key = `${ord}|${url}`;
    const sig = info.ok ? `ok|${info.type || ''}` : `${info.why}|${info.type || ''}`;
    if (diag.matches.get(key) === sig) return;
    diag.matches.delete(key);
    diag.matches.set(key, sig);
    if (diag.matches.size > MAX_VARIANTS) diag.matches.delete(diag.matches.keys().next().value);
    const ty = typeof info.type === 'string' ? { ty: info.type } : {};
    diagEvent(info.ok ? { e: 'vm', s: ord, v: describeVariantForDiag(v), ok: true, ...ty } : { e: 'vm', s: ord, v: describeVariantForDiag(v), ok: false, why: info.why, ...ty });
  }

  /** Lo que cambiaron los contadores del núcleo y de la alternativa desde el último volcado. */
  function diagCounters() {
    const current = {};
    for (const [k, v] of Object.entries(core.stats())) if (!GAUGES.has(k)) current[k] = v;
    const st = source.stats();
    current.altGql = st.gql;
    current.altUsher = st.usher;
    current.altLists = st.lists;
    for (const [k, v] of Object.entries(provider.reasons())) current[`alt:${k}`] = v;
    const k = {};
    for (const [name, value] of Object.entries(current)) {
      const delta = (Number(value) || 0) - (diag.counters[name] || 0);
      if (delta > 0) k[name] = delta;
    }
    diag.counters = current;
    diag.countersAt = now();
    if (Object.keys(k).length > 0) diagEvent({ e: 'c', k });
  }

  function countOnce(key) {
    if (counted.has(key)) return false;
    counted.add(key);
    if (counted.size > COUNTED_MAX) counted.delete(counted.values().next().value);
    return true;
  }

  /**
   * La variante inmediatamente superior (el BANDWIDTH siguiente) de la misma
   * maestra y familia de códec, o null: en ARMED, P2 también la refresca,
   * porque el ABR suele subir.
   */
  function upperOf(v) {
    const family = codecFamily(v.codecs);
    let best = null;
    for (const o of variants.values()) {
      if (o.masterUrl !== v.masterUrl || o.url === v.url || !(o.bandwidth > v.bandwidth)) continue;
      if (codecFamily(o.codecs) !== family) continue;
      if (!best || o.bandwidth < best.bandwidth) best = o;
    }
    return best;
  }

  /** Lo que dice el núcleo de la sesión tras responder: pausa y métricas. Devuelve el estado. */
  function observe(url) {
    const s = core.sessionOf(url);
    if (!s) return null;
    provider.setPause(IN_PAUSE.has(s.state));
    const key = s.pause ? `${s.masterUrl}#${s.pause.id}` : null;
    if (s.state === STATE.SUBSTITUTE || s.state === STATE.HOLD) {
      metrics.backupHits++;
      mode = 'backup';
      if (key && countOnce(`${key}:b`)) metrics.adsBlocked++;
    } else {
      mode = 'passthrough';
      if (s.state === STATE.FAILOPEN) metrics.backupMisses++;
    }
    if (key && s.pause.failopen && countOnce(`${key}:f`)) metrics.failOpen++;
    if (diag) {
      diagSafely(() => {
        diagObserve(s);
        diagLadder();
        diagMatch(diagOrdinal(s.id), url);
      });
    }
    return s.state;
  }

  /** La misma respuesta con otro cuerpo (y su `url`, que un `new Response` pierde). */
  function withBody(response, text) {
    const headers = new Headers(response.headers);
    headers.delete('content-length');
    headers.delete('content-encoding');
    const out = new Response(text, { status: response.status, statusText: response.statusText, headers });
    if (response.url) Object.defineProperty(out, 'url', { value: response.url, configurable: true });
    return out;
  }

  /**
   * Lo que recibe el reproductor por una maestra. El núcleo y el diagnóstico
   * ven la original entera; el reproductor, solo las calidades sustituibles.
   * Con el filtro apagado no se quita ninguna.
   */
  async function filterMaster(url, response) {
    const text = await observeMaster(url, response);
    if (typeof text !== 'string' || !enabled) return response;
    try {
      const out = substitutableMaster(text);
      return out === null ? response : withBody(response, out);
    } catch {
      return response;
    }
  }

  /** Abre la sesión de una maestra. Devuelve su texto, o undefined si no se abrió. */
  async function observeMaster(url, response) {
    let text;
    try {
      if (!response || !response.ok || typeof response.clone !== 'function') return undefined;
      const read = await response.clone().text();
      if (typeof read !== 'string' || read.length > MAX_PLAYLIST_CHARS) return undefined;
      const opened = core.onMaster(url, read);
      // Sin sesión no se tapa ningún anuncio: quitar calidades no serviría de nada.
      if (opened) text = read;
      const found = variantsOfMaster(url, read);
      if (diag && opened) {
        diagSafely(() => {
          const s = found.size > 0 ? core.sessionOf(found.keys().next().value) : null;
          if (!s) return;
          const v = [...found.values()].slice(0, DIAG_LIMITS.VARIANTS).map(describeVariantForDiag);
          diagEvent({ e: 'ms', s: diagNewSession(s.id, s.masterUrl), n: Math.min(found.size, 64), v });
        });
      }
      for (const [listUrl, v] of found) {
        variants.delete(listUrl);
        variants.set(listUrl, v);
        if (variants.size > MAX_VARIANTS) variants.delete(variants.keys().next().value);
      }
      provider.onMaster(url);
    } catch {
      // La maestra sigue su camino; sin sesión, sus listas no se tocan.
    }
    return text;
  }

  async function filterMedia(url, response) {
    try {
      if (!response || !response.ok || typeof response.clone !== 'function') return response;
      const started = now();
      const variant = variants.get(url);
      if (variant) provider.prewarm(variant);
      const body = await response.clone().text();
      const unknownBefore = core.stats().unknownVariant || 0;
      const out = await core.processMedia(url, body);
      // Canario: listas que no están en ninguna maestra vista (pasan sin tocar).
      metrics.unknownVariant += (core.stats().unknownVariant || 0) - unknownBefore;
      const state = observe(url);
      if (variant && state === STATE.ARMED) {
        const upper = upperOf(variant);
        if (upper) provider.prewarm(upper);
      }
      metrics.playlists++;
      latencies.push(now() - started);
      if (latencies.length > LATENCY_SAMPLES) latencies.shift();
      if (!out || out.original !== false || typeof out.text !== 'string') return response;
      return withBody(response, out.text);
    } catch {
      return response;
    }
  }

  function kindOf(url) {
    try {
      if (!url || disposed) return null;
      if (isMasterPlaylistUrl(url)) return 'master';
      // También con el filtro apagado en caliente (DISABLED, §4.3 y §4.11):
      // las listas siguen pasando por el núcleo con el proveedor apagado
      // (latest y next dan null), así que se ve el anuncio en fail-open sin
      // que la numeración retroceda (H-09). Si el worker se creó con el
      // filtro apagado, el injector no lo instrumenta y queda nativo.
      if (isMediaPlaylistUrl(url)) return 'media';
    } catch {
      // URL rara: nativo.
    }
    return null;
  }

  /** Enciende o apaga el diagnóstico; al apagarlo se descarta lo pendiente. */
  function setDiag(on) {
    if (on === true && !diag && !disposed) {
      // Los contadores de partida no se cuentan: solo lo que pase desde ahora.
      diag = {
        t0: now(),
        ring: [],
        ordinals: new Map(),
        lastOrdinal: 0,
        states: new Map(),
        pauses: new Map(),
        counters: {},
        countersAt: now(),
        /** Última escalera alternativa emitida y último emparejamiento por (sesión, lista). */
        ladderSig: null,
        matches: new Map(),
        /** Pausas («ordinal#pausa») cerradas por inactividad: no se reabren. */
        staleClosed: new Set(),
      };
      diagCounters();
      diag.ring.length = 0;
    } else if (on === false) {
      diag = null;
    }
  }

  function setEnabled(value) {
    enabled = value;
    provider.setEnabled(value);
    if (!value) mode = 'passthrough';
  }

  return {
    get enabled() {
      return enabled;
    },

    async fetch(input, init) {
      const kind = kindOf(urlOf(input));
      if (kind === null) return nativeFetch(input, init);
      const url = urlOf(input);
      const response = await nativeFetch(input, init);
      if (kind === 'master') return filterMaster(url, response);
      return filterMedia(url, response);
    },

    /**
     * Mensajes normales del worker (los puede enviar también la página).
     * Devuelve true si eran nuestros (quien llama los detiene para que el
     * código de Twitch no los vea). La configuración no entra por aquí: solo
     * por el puerto privado (`configure`, desde `channel.js`).
     */
    onMessage(data) {
      if (!data || typeof data !== 'object') return false;
      if (Object.hasOwn(data, MSG.WEAVER_MAP)) {
        const m = data[MSG.WEAVER_MAP];
        // Solo el canal: el mapa de URLs heredado ya no se usa (la sesión la
        // abre la maestra que ve el propio worker).
        if (m && typeof m.channel === 'string' && !disposed) provider.hint(m.channel);
        return true;
      }
      // El Client-ID de la página ya no se usa: la cadena va con el público.
      if (Object.hasOwn(data, MSG.GQL_CONTEXT)) return true;
      return false;
    },

    /** Configuración del puente, que llega solo por el puerto privado. */
    configure(cfg) {
      if (!cfg || typeof cfg !== 'object' || disposed) return;
      if (typeof cfg.enabled === 'boolean') setEnabled(cfg.enabled);
      if (typeof cfg.diag === 'boolean') setDiag(cfg.diag);
    },

    setDiag,

    /**
     * Eventos del diagnóstico desde la última llamada (como mucho un lote), con
     * el reloj del worker para que el puente los sitúe; null si está apagado o
     * no hay nada.
     */
    takeDiag() {
      if (!diag) return null;
      diagSafely(diagCloseStale);
      if (!diag) return null;
      // Los contadores, con cada volcado durante una pausa o si hay otros
      // eventos; en directo tranquilo, una vez por minuto como mucho. Si no,
      // el precalentamiento P2 (que pide la alternativa con cada lista) llenaba
      // el registro de eventos `c` y desalojaba lo importante (revisión, medio 2).
      if (diag.pauses.size > 0 || diag.ring.length > 0 || now() - diag.countersAt >= DIAG_COUNTERS_MS) diagSafely(diagCounters);
      if (!diag || diag.ring.length === 0) return null;
      const events = diag.ring.splice(0, DIAG_LIMITS.BATCH);
      return { now: Math.max(0, Math.round(now() - diag.t0)), events };
    },

    /** Métricas desde la última llamada, o null si no hubo listas. */
    takeMetrics() {
      if (metrics.playlists === 0 && metrics.adsBlocked === 0) return null;
      const sorted = latencies.slice().sort((a, b) => a - b);
      const p95 = sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] : 0;
      const out = { ...metrics, latencyP95: Math.round(p95 * 100) / 100, mode };
      for (const k of Object.keys(metrics)) metrics[k] = 0;
      return out;
    },

    dispose() {
      disposed = true;
      provider.stop();
    },
  };
}
