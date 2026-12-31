/**
 * Fachada del núcleo para el worker (diseño §4.1 y §4.2; la integración
 * es el incremento 9).
 *
 *   const core = createCore({ now, setTimeout, clearTimeout, alternative });
 *   core.onMaster(url, text);                       // maestra de site: abre una sesión
 *   const { text, original } = await core.processMedia(url, text);
 *
 * `processMedia` nunca lanza ni rechaza. Ante cualquier excepción solo se
 * reescribe la `MEDIA-SEQUENCE` con la última ancla de esa URL y, si eso
 * también falla, se devuelve la lista original (`original: true`). Con
 * `original: true` el worker debe devolver la `Response` original (I10).
 *
 * Proveedor de alternativa (inyectado; en producción envolverá `alt-source.js`):
 *
 *   alternative.latest(variant) => { text } | null        sin esperar: lo que hay en caché
 *   alternative.next(variant)   => Promise<{ text } | null> la siguiente lista nueva de esa
 *                                                          variante; null si no la habrá
 *   variant = { id, url, resolution, frameRate, codecs, bandwidth, masterUrl }
 *
 * El núcleo valida cada lista que recibe (sin anuncio, g calculable…) y no
 * confía en el proveedor. Si `next` lanza o da null, la pausa pasa a fail-open.
 *
 * Reloj inyectado en milisegundos (`now`, `setTimeout`, `clearTimeout`): el
 * único temporizador es el del presupuesto de cada pausa. Sin `setInterval`,
 * sin red y sin registrar nada de las listas.
 */

import { parseMasterPlaylist } from './m3u8.js';
import { createSession, PAUSE_BUDGET_MS } from './session.js';
import { createAnchors } from './timeline.js';

/** Sesiones activas por worker. */
export const MAX_SESSIONS = 3;

const MAX_URL_LENGTH = 4096;
const MEDIA_SEQUENCE = '#EXT-X-MEDIA-SEQUENCE:';

/**
 * @param {Object} deps
 * @param {() => number} deps.now                Milisegundos.
 * @param {(fn: Function, ms: number) => any} deps.setTimeout
 * @param {(id: any) => void} deps.clearTimeout
 * @param {{latest: Function, next: Function}} deps.alternative
 * @param {number} [deps.budgetMs]
 */
export function createCore({ now, setTimeout, clearTimeout, alternative, budgetMs = PAUSE_BUDGET_MS } = {}) {
  if (typeof now !== 'function' || typeof setTimeout !== 'function' || typeof clearTimeout !== 'function') {
    throw new TypeError('createCore necesita now, setTimeout y clearTimeout');
  }
  if (!alternative || typeof alternative.latest !== 'function' || typeof alternative.next !== 'function') {
    throw new TypeError('createCore necesita un proveedor de alternativa con latest y next');
  }
  const clock = { now, setTimeout, clearTimeout };
  const anchors = createAnchors();
  /** @type {Record<string, number>} */
  const counters = {};
  const count = (key) => {
    counters[key] = (counters[key] || 0) + 1;
  };
  /** @type {Array<{session: ReturnType<typeof createSession>, urls: Map<string, Object>}>} */
  const sessions = [];
  /** URL de lista → la sesión más reciente que la anunció. */
  const byUrl = new Map();
  /** Identificador de la última sesión abierta (solo un número, para el diagnóstico). */
  let lastId = 0;

  function onMaster(url, text) {
    try {
      if (typeof url !== 'string' || typeof text !== 'string' || url.length > MAX_URL_LENGTH) return false;
      const parsed = parseMasterPlaylist(text);
      const urls = new Map();
      for (const v of parsed) {
        if (typeof v.uri !== 'string' || v.uri.length > MAX_URL_LENGTH || urls.has(v.uri)) continue;
        urls.set(v.uri, Object.freeze({ id: v.group || v.name || v.resolution, url: v.uri, resolution: v.resolution, frameRate: v.frameRate, codecs: v.codecs, bandwidth: v.bandwidth, masterUrl: url }));
      }
      if (urls.size === 0) return false;
      const session = createSession({ masterUrl: url, clock, alternative, anchors, counters, budgetMs });
      const record = { session, urls, id: ++lastId };
      sessions.push(record);
      while (sessions.length > MAX_SESSIONS) {
        const old = sessions.shift();
        for (const u of old.urls.keys()) if (byUrl.get(u) === old) byUrl.delete(u);
      }
      for (const u of urls.keys()) byUrl.set(u, record);
      count('masters');
      return true;
    } catch {
      count('exceptions');
      return false;
    }
  }

  /** Solo la `MEDIA-SEQUENCE`, con la última ancla de numeración de la URL. */
  function headerOnly(url, text) {
    const anchor = anchors.get(url);
    if (!anchor || anchor.localOffset === null || anchor.localOffset === 0) return null;
    const lines = text.split('\n');
    const i = lines.findIndex((l) => l.startsWith(MEDIA_SEQUENCE));
    if (i === -1) return null;
    const raw = lines[i].slice(MEDIA_SEQUENCE.length).trim();
    if (!/^\d{1,15}$/.test(raw)) return null;
    const ms = Number(raw) + anchor.localOffset;
    if (!Number.isSafeInteger(ms) || ms < anchor.head) return null;
    lines[i] = `${MEDIA_SEQUENCE}${ms}`;
    return lines.join('\n');
  }

  async function processMedia(url, text) {
    if (typeof text !== 'string') return { text, original: true };
    try {
      if (typeof url !== 'string') return { text, original: true };
      const record = byUrl.get(url);
      if (!record) {
        // Variante desconocida: no se toca (se cuenta).
        count('unknownVariant');
        return { text, original: true };
      }
      const out = await record.session.process(url, record.urls.get(url), text);
      if (!out || typeof out.text !== 'string') return { text, original: true };
      return out;
    } catch {
      count('exceptions');
      try {
        const rewritten = headerOnly(url, text);
        if (rewritten !== null) return { text: rewritten, original: false };
      } catch {
        // Sigue abajo.
      }
      return { text, original: true };
    }
  }

  return {
    onMaster,
    processMedia,
    /** Contadores del diagnóstico (copia). */
    stats() {
      return { ...counters, sessions: sessions.length, anchors: anchors.size };
    },
    /**
     * Estado de la sesión que publica una URL de lista (para el diagnóstico y
     * las pruebas). `id` distingue dos sesiones de la misma maestra: el
     * reproductor puede seguir pidiendo las listas de una mientras otra
     * maestra del mismo canal abre la siguiente.
     */
    sessionOf(url) {
      const record = byUrl.get(url);
      // Sin la query: en producción lleva la firma, el token y el identificador de sesión.
      return record ? { id: record.id, state: record.session.state, pause: record.session.pause, masterUrl: record.session.masterUrl.split(/[?#]/)[0] } : null;
    },
  };
}
