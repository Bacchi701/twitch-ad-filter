/**
 * Modo diagnóstico: esquema, topes
 * y almacenamiento de los eventos. Puro, sin `chrome.*` ni DOM: lo usan el
 * worker (al construirlos), el puente (al validarlos), el service worker (al
 * revalidarlos y guardarlos) y el popup (al exportarlos).
 *
 * Qué no guarda nunca: URLs, rutas de segmento, tokens, `sig`,
 * `play_session_id`, IDs de sesión, IPs, nombres de usuario, el canal ni textos
 * de la página. Solo hay números acotados, booleanos y palabras de listas
 * blancas; todo lo demás se descarta. Los tiempos son relativos al inicio de
 * cada página y las sesiones, pausas y workers van por ordinal.
 *
 * Recorrido: worker (anillo de `DIAG_LIMITS.WORKER_RING`) → mundo MAIN →
 * puente (valida con `sanitizeEvents`) → service worker (revalida y guarda con
 * `appendStored`) → popup (`buildExport`).
 */

import { COUNTERS } from './constants.js';
import { ALT_TYPES, REASON, codecFamily } from './alt-source.js';

/** Estados del núcleo (src/core/session.js) más DISABLED. */
const STATES = new Set(['IDLE', 'ARMED', 'SUBSTITUTE', 'HOLD', 'FAILOPEN', 'RECOVER', 'DEGRADED', 'DISABLED']);
const VIDEO_EVENTS = new Set(['waiting', 'stalled', 'playing', 'pause', 'emptied', 'error', 'seeking']);
/** Detectores del DOM (sin validar contra anuncios reales todavía). */
export const UI_DETECTORS = Object.freeze({
  'ad-label': '[data-a-target="video-ad-label"]',
  'ad-countdown': '[data-a-target="video-ad-countdown"]',
});
const UI_KEYS = new Set(Object.keys(UI_DETECTORS));

/**
 * Contadores que puede emitir el worker, nombre a nombre: los del núcleo, las
 * violaciones de invariantes, los rechazos de la alternativa por motivo y las
 * peticiones de la cadena. Una lista blanca exacta y no una forma: con una
 * expresión regular, la página podía colar texto libre en el nombre (un canal,
 * un trozo de URL) hasta el archivo exportado (auditoría M1). Una prueba
 * comprueba que están todos los que aparecen en el código.
 */
const CORE_COUNTERS = [
  'altRejected', 'altRepeated', 'budgetExhausted', 'degraded', 'degradedReturn', 'exceptions', 'failOpen', 'gapEpoch',
  'hold', 'localRenumbered', 'masters', 'midPauseRecovery', 'pauses', 'recover', 'restart', 'stallCharged',
  'switchDeferred', 'unknownVariant', 'waitRounds', 'windowRestart',
];
const VIOLATIONS = ['a.cabeza', 'consecutivas', 'vacia', 'I7', 'd.contenido', 'd.monotonia', 'd-prima.cc', 'd-prima.ds', 'site-renumerada', 'reintento'];
export const COUNTER_NAMES = new Set([
  ...CORE_COUNTERS,
  ...VIOLATIONS.map((v) => `violation:${v}`),
  ...Object.values(REASON).map((r) => `alt:${r}`),
  'altGql',
  'altUsher',
  'altLists',
]);

/**
 * Descripción de una variante: familia de códec, ancho, alto
 * y fps redondeados. Sin nombre ni URL. `sin-codecs` es una variante sin el
 * atributo CODECS y `desconocido`, uno que `codecFamily` no reconoce.
 */
const FAMILIES = new Set(['h264', 'h265', 'av1', 'vp9', 'audio', 'desconocido', 'sin-codecs']);
/** Por qué una variante no tiene pareja en la alternativa (`matchOutcome` y `explainMatch`). */
const MATCH_WHY = new Set(['sin-describir', 'familia', 'resolucion', 'sin-alternativa']);
/**
 * Motivo de un fallo abierto: la misma lista que `FAILOPEN_WHY` de
 * `session.js` (una prueba lo comprueba), copiada para no meter el núcleo en
 * los bundles del puente, del service worker y del popup.
 */
export const FAILOPEN_WHY = new Set(['sin-alternativa', 'espera', 'parada', 'vueltas', 'violacion', 'sin-ventana', 'otro']);
const ALT_TYPE_NAMES = new Set(ALT_TYPES);
const MAX_DIMENSION = 16384;
const MAX_FPS = 999;
const RESOLUTION_RE = /^(\d{1,5})x(\d{1,5})$/;

export const DIAG_LIMITS = Object.freeze({
  /** Variantes que se describen como mucho por maestra o escalera. */
  VARIANTS: 16,
  /** Eventos que retiene cada worker entre volcados. */
  WORKER_RING: 500,
  /** Eventos por lote (worker → puente → service worker). */
  BATCH: 200,
  /** Eventos guardados en `storage.local` (FIFO). */
  STORED: 2000,
  /** Tope del registro guardado, en caracteres de JSON (~1 MB). */
  STORED_CHARS: 1_000_000,
  /** Resúmenes de pausa guardados aparte, para que no los arrastre el FIFO (D-15). */
  PAUSES: 500,
  /** Páginas recordadas (cada una con su hora de inicio, al minuto). */
  PAGES: 200,
  /** Claves de un evento `c` que se llegan a mirar (las demás ni se leen). */
  COUNTER_KEYS_SEEN: 256,
  /** Tiempos: hasta 30 días en ms. */
  MAX_MS: 30 * 24 * 3600 * 1000,
});

const isInt = (v, max) => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= max;

/**
 * Descripción de una variante de site para el diagnóstico, a partir de lo que
 * el worker sabe de ella (`variantsOfMaster`). Lo que falte o se salga de
 * rango queda en 0.
 * @param {{codecs?:unknown, resolution?:unknown, frameRate?:unknown}|null} v
 * @returns {{f:string, w:number, h:number, r:number}}
 */
export function describeVariantForDiag(v) {
  const codecs = v && typeof v.codecs === 'string' ? v.codecs.trim() : '';
  const f = codecs ? codecFamily(codecs) || 'desconocido' : 'sin-codecs';
  const m = v && typeof v.resolution === 'string' ? RESOLUTION_RE.exec(v.resolution) : null;
  const dim = (raw) => {
    const n = Number(raw);
    return n <= MAX_DIMENSION ? n : 0;
  };
  const fps = v && typeof v.frameRate === 'number' && Number.isFinite(v.frameRate) && v.frameRate > 0 ? Math.round(v.frameRate) : 0;
  return { f, w: m ? dim(m[1]) : 0, h: m ? dim(m[2]) : 0, r: fps <= MAX_FPS ? fps : 0 };
}

/**
 * Descripción de una variante de la escalera alternativa (`ladder()` de
 * `alt-source.js`, ya validada allí).
 * @param {{family:string, width:number, height:number, fps:number}} v
 */
export function describeAltForDiag(v) {
  const int = (n, max) => (typeof n === 'number' && Number.isFinite(n) && n >= 0 && Math.round(n) <= max ? Math.round(n) : 0);
  return { f: FAMILIES.has(v.family) ? v.family : 'desconocido', w: int(v.width, MAX_DIMENSION), h: int(v.height, MAX_DIMENSION), r: int(v.fps, MAX_FPS) };
}

/** Valida una descripción de variante: solo sus cuatro campos, con tipos y rangos. */
function cleanVariant(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (!FAMILIES.has(raw.f) || !isInt(raw.w, MAX_DIMENSION) || !isInt(raw.h, MAX_DIMENSION) || !isInt(raw.r, MAX_FPS)) return null;
  return { f: raw.f, w: raw.w, h: raw.h, r: raw.r };
}

/** Una lista de descripciones, todas válidas y como mucho `DIAG_LIMITS.VARIANTS`; si no, null. */
function cleanVariants(raw) {
  if (!Array.isArray(raw) || raw.length > DIAG_LIMITS.VARIANTS) return null;
  const out = [];
  for (const item of raw) {
    const v = cleanVariant(item);
    if (!v) return null;
    out.push(v);
  }
  return out;
}

/**
 * Valida un evento y devuelve una copia con solo los campos permitidos, o null.
 * @param {unknown} raw
 * @returns {Object|null}
 */
export function sanitizeEvent(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const { e, t } = raw;
  if (typeof e !== 'string' || !isInt(t, DIAG_LIMITS.MAX_MS)) return null;
  const w = raw.w === undefined ? undefined : isInt(raw.w, 999) ? raw.w : null;
  if (w === null) return null;
  const base = w === undefined ? { e, t } : { e, t, w };
  switch (e) {
    case 'ms': {
      // sesión abierta por una maestra: ordinal, número de variantes y, desde
      // el incremento 11b, la descripción de cada una
      if (!isInt(raw.s, 9999) || !isInt(raw.n, 64)) return null;
      if (raw.v === undefined) return { ...base, s: raw.s, n: raw.n };
      const v = cleanVariants(raw.v);
      return v ? { ...base, s: raw.s, n: raw.n, v } : null;
    }
    case 'al': {
      // escalera de la alternativa vigente: su tipo y sus variantes
      const v = cleanVariants(raw.v);
      return typeof raw.ty === 'string' && ALT_TYPE_NAMES.has(raw.ty) && v ? { ...base, ty: raw.ty, v } : null;
    }
    case 'vm': {
      // ¿tiene pareja en la alternativa la variante que se pide? Y si no, por qué
      const v = cleanVariant(raw.v);
      if (!isInt(raw.s, 9999) || !v || typeof raw.ok !== 'boolean') return null;
      if (raw.ty !== undefined && !(typeof raw.ty === 'string' && ALT_TYPE_NAMES.has(raw.ty))) return null;
      const ty = raw.ty === undefined ? {} : { ty: raw.ty };
      if (raw.ok) return { ...base, s: raw.s, v, ok: true, ...ty };
      return typeof raw.why === 'string' && MATCH_WHY.has(raw.why) ? { ...base, s: raw.s, v, ok: false, why: raw.why, ...ty } : null;
    }
    case 'st': // transición de estado de una sesión
      return isInt(raw.s, 9999) && typeof raw.to === 'string' && STATES.has(raw.to) ? { ...base, s: raw.s, to: raw.to } : null;
    case 'ps': {
      // fin de una pausa: duración, fallo abierto, presupuesto agotado, listas
      // servidas y, con fallo abierto, su motivo
      const ok = isInt(raw.s, 9999) && isInt(raw.p, 9999) && isInt(raw.dur, DIAG_LIMITS.MAX_MS) && typeof raw.fo === 'boolean' && typeof raw.ex === 'boolean' && isInt(raw.lists, 1e5);
      if (!ok) return null;
      const ps = { ...base, s: raw.s, p: raw.p, dur: raw.dur, fo: raw.fo, ex: raw.ex, lists: raw.lists };
      if (raw.why === undefined || !raw.fo) return ps;
      return typeof raw.why === 'string' && FAILOPEN_WHY.has(raw.why) ? { ...ps, why: raw.why } : null;
    }
    case 'c': {
      // contadores del núcleo y de la alternativa (solo los que cambiaron);
      // lo que no está en la lista se cae nombre a nombre
      if (!raw.k || typeof raw.k !== 'object' || Array.isArray(raw.k)) return null;
      const k = {};
      let n = 0;
      for (const [name, value] of Object.entries(raw.k).slice(0, DIAG_LIMITS.COUNTER_KEYS_SEEN)) {
        if (n >= COUNTER_NAMES.size || !COUNTER_NAMES.has(name) || !isInt(value, 1e6) || value === 0) continue;
        k[name] = value;
        n++;
      }
      return n > 0 ? { ...base, k } : null;
    }
    case 'v': // evento del <video> principal
      return typeof raw.ev === 'string' && VIDEO_EVENTS.has(raw.ev) ? { ...base, ev: raw.ev } : null;
    case 'fz': // vídeo parado sin estar en pausa: empieza (on) o acaba (on=false, con su duración)
      if (raw.on === true) return { ...base, on: true };
      return raw.on === false && isInt(raw.dur, DIAG_LIMITS.MAX_MS) ? { ...base, on: false, dur: raw.dur } : null;
    case 'ui': // detector del DOM: aparece o desaparece
      return typeof raw.k === 'string' && UI_KEYS.has(raw.k) && typeof raw.on === 'boolean' ? { ...base, k: raw.k, on: raw.on } : null;
    case 'vis': // pestaña visible o no
      return typeof raw.on === 'boolean' ? { ...base, on: raw.on } : null;
    case 'wd': // perro guardián: el temporizador del puente se retrasó `gap` ms
      return isInt(raw.gap, DIAG_LIMITS.MAX_MS) ? { ...base, gap: raw.gap } : null;
    default:
      return null;
  }
}

/**
 * Valida un lote: como mucho `DIAG_LIMITS.BATCH` eventos válidos; los inválidos
 * se descartan uno a uno.
 * @param {unknown} raw
 * @returns {Object[]}
 */
export function sanitizeEvents(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw.slice(0, DIAG_LIMITS.BATCH)) {
    const ev = sanitizeEvent(item);
    if (ev) out.push(ev);
  }
  return out;
}

/** Identificador de página que genera el puente: 16 hexadecimales aleatorios. */
export const PAGE_ID = /^[0-9a-f]{16}$/;

/** Registro guardado vacío. */
export function emptyStored() {
  return { pages: [], events: [], pauses: [] };
}

/**
 * Normaliza lo que haya en `storage.local` (puede venir de una versión anterior
 * o estar corrupto): se queda con lo que valida.
 * @param {unknown} raw
 */
export function normalizeStored(raw) {
  const out = emptyStored();
  if (!raw || typeof raw !== 'object') return out;
  if (Array.isArray(raw.pages)) {
    for (const p of raw.pages.slice(-DIAG_LIMITS.PAGES)) {
      if (p && isInt(p.n, 1e6) && isInt(p.startMin, 1e8)) out.pages.push({ n: p.n, startMin: p.startMin });
    }
  }
  for (const key of ['events', 'pauses']) {
    if (!Array.isArray(raw[key])) continue;
    for (const item of raw[key].slice(-DIAG_LIMITS.STORED)) {
      const ev = item && isInt(item.pg, 1e6) ? sanitizeEvent(item) : null;
      if (ev) out[key].push({ pg: item.pg, ...ev });
    }
  }
  return out;
}

/**
 * Añade un lote de una página al registro guardado, con los topes (FIFO).
 *
 * @param {ReturnType<typeof emptyStored>} stored  Registro normalizado (se modifica).
 * @param {Object} batch
 * @param {number} batch.pageOrdinal   Ordinal de la página (lo asigna el service worker).
 * @param {number} batch.startMin      Minuto de inicio de la página (epoch / 60 000).
 * @param {Object[]} batch.events      Ya validados.
 */
export function appendStored(stored, { pageOrdinal, startMin, events }) {
  if (!stored.pages.some((p) => p.n === pageOrdinal)) {
    stored.pages.push({ n: pageOrdinal, startMin });
    if (stored.pages.length > DIAG_LIMITS.PAGES) stored.pages.splice(0, stored.pages.length - DIAG_LIMITS.PAGES);
  }
  for (const ev of events) {
    const row = { pg: pageOrdinal, ...ev };
    stored.events.push(row);
    if (ev.e === 'ps') stored.pauses.push(row);
  }
  if (stored.events.length > DIAG_LIMITS.STORED) stored.events.splice(0, stored.events.length - DIAG_LIMITS.STORED);
  if (stored.pauses.length > DIAG_LIMITS.PAUSES) stored.pauses.splice(0, stored.pauses.length - DIAG_LIMITS.PAUSES);
  // Tope de tamaño: se quitan los más antiguos de a 10 % hasta caber.
  while (stored.events.length > 0 && JSON.stringify(stored).length > DIAG_LIMITS.STORED_CHARS) {
    stored.events.splice(0, Math.max(1, Math.floor(stored.events.length / 10)));
  }
  return stored;
}

/**
 * El archivo que exporta el popup.
 * @param {ReturnType<typeof emptyStored>} stored
 * @param {Object} meta
 * @param {string} meta.version          Versión del manifiesto.
 * @param {string} meta.browser          `chrome`, `brave` o `firefox`.
 * @param {number|null} meta.browserMajor
 * @param {boolean|null} meta.loggedIn   Casilla del popup (la extensión no lo sabe).
 * @param {boolean|null} meta.browserGuard
 * @param {number} meta.exportedMin      Minuto de la exportación.
 * @param {Record<string, unknown>} [meta.stats]  Contadores acumulados del popup.
 */
export function buildExport(stored, meta) {
  // Solo los contadores, la latencia y el modo: `since` es la hora absoluta de
  // la instalación y enlazaría todas las exportaciones (auditoría M2).
  const stats = {};
  const raw = meta.stats && typeof meta.stats === 'object' ? meta.stats : {};
  for (const k of [...COUNTERS, 'latencyP95']) {
    if (typeof raw[k] === 'number' && Number.isFinite(raw[k]) && raw[k] >= 0) stats[k] = raw[k];
  }
  if (typeof raw.mode === 'string' && /^[a-z]{1,16}$/.test(raw.mode)) stats.mode = raw.mode;
  // Los lotes de varios workers y del puente llegan entremezclados: se
  // exportan por página y por tiempo (orden estable).
  const clean = normalizeStored(stored);
  const byTime = (a, b) => a.pg - b.pg || a.t - b.t;
  clean.events.sort(byTime);
  clean.pauses.sort(byTime);
  return {
    // 2 desde el incremento 11b: `s` es el ordinal de una sesión del núcleo
    // (antes, de un canal) y hay eventos de variantes (`ms.v`, `al`, `vm`).
    formato: 'ttv-diagnostico/2',
    version: String(meta.version).slice(0, 32),
    navegador: ['chrome', 'brave', 'firefox'].includes(meta.browser) ? meta.browser : 'otro',
    navegadorVersion: isInt(meta.browserMajor, 999) ? meta.browserMajor : null,
    sesionIniciada: typeof meta.loggedIn === 'boolean' ? meta.loggedIn : null,
    browserGuard: typeof meta.browserGuard === 'boolean' ? meta.browserGuard : null,
    exportadoMin: meta.exportedMin,
    estadisticas: stats,
    ...clean,
  };
}
