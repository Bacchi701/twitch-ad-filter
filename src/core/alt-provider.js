/**
 * Proveedor de alternativa del núcleo en producción (diseño §4.5 y
 * §4.7; incrementos 8 y 9): envuelve `alt-source.js` con la interfaz que
 * espera `createCore`.
 *
 *   latest(variant) => { text } | null        la copia vigente (`peek`), sin esperar
 *   next(variant)   => Promise<{ text }|null> la siguiente copia nueva (`getList`)
 *
 * Además:
 *  - `onMaster(url)`: la maestra de site confirma su login (`confirm`);
 *  - `hint(login)`: el login que da la página arranca la cadena antes (P1, `start`);
 *  - `prewarm(variant)`: P2. Cada lista de site de la variante activa dispara,
 *    sin esperarlo, un refresco de su alternativa si la copia tiene más de
 *    1,5 s y no hay otro en vuelo. Sin temporizadores: si el reproductor deja
 *    de pedir (cambio de canal, pausa, cierre), deja de pedir (H-11);
 *  - `setPause(active)`: inicio y fin de una pausa de site, para la rotación;
 *  - `reasons()`: cuántas copias rechazó la fuente, por motivo (diagnóstico);
 *  - `explain(variant)`: si la variante tiene pareja en la alternativa y, si
 *    no, por qué (diagnóstico).
 *
 * Nunca da la alternativa de un canal a la sesión de otro: cada variante se
 * atribuye al login de su maestra, y solo se sirve la del último login
 * confirmado. El núcleo vuelve a validar todo lo que recibe.
 *
 * Sin red propia, sin registro y sin `setInterval`: la única espera es la del
 * reintento de `next`, con el reloj inyectado y un plazo total.
 */

import { serializeOriginal } from './m3u8.js';
import { ALT_LIMITS, REASON, normalizeLogin } from './alt-source.js';
import { channelFromMasterUrl } from './twitch-urls.js';

/** Plazo total de un `next`, algo mayor que la espera del núcleo (`PAUSE_BUDGET_MS`). Pasado, null. */
export const NEXT_DEADLINE_MS = 5000;
/** Espera entre intentos de `next` cuando la fuente pide paciencia. */
export const NEXT_RETRY_MS = 250;

/** Motivos de la fuente que se arreglan esperando un poco. */
const RETRYABLE = new Set([REASON.TOPE, REASON.PREROLL_PROPIO, REASON.TIEMPO, REASON.RED, REASON.HTTP]);
/** Maestras y variantes que se recuerdan (acotado). */
const MAX_MASTERS = 8;
const MAX_VARIANTS = 64;
const MAX_REASONS = 32;

const noop = () => {};

/** El LRU más simple: al llenarse, fuera la entrada más antigua. */
function remember(map, key, value, limit) {
  if (map.has(key)) map.delete(key);
  else if (map.size >= limit) map.delete(map.keys().next().value);
  map.set(key, value);
}

/**
 * @param {Object} deps
 * @param {ReturnType<import('./alt-source.js').createAltSource>} deps.source
 * @param {() => number} deps.now                     Milisegundos.
 * @param {(fn: Function, ms: number) => any} deps.setTimeout
 */
export function createAltProvider({ source, now, setTimeout }) {
  /** URL de maestra de site → login. */
  const masters = new Map();
  /** Último login confirmado por una maestra de site. */
  let login = null;
  let enabled = true;
  let paused = false;
  /** URL de lista de site → última copia entregada (para saber si una es nueva). */
  const handed = new Map();
  /** URL de lista de site → `next` en curso. */
  const pulls = new Map();
  /** URLs de lista de site con un refresco P2 en vuelo. */
  const warming = new Set();
  /** Texto de cada copia, para no serializarla en cada respuesta. */
  const texts = new WeakMap();
  /** Motivo de rechazo de la fuente → veces (diagnóstico; acotado). */
  const reasons = new Map();

  function countReason(r) {
    if (!r || r.ok === true || typeof r.reason !== 'string') return;
    if (!reasons.has(r.reason) && reasons.size >= MAX_REASONS) return;
    reasons.set(r.reason, (reasons.get(r.reason) || 0) + 1);
  }

  const describe = (v) => ({ stableVariantId: v.id, resolution: v.resolution, frameRate: v.frameRate, codecs: v.codecs });

  /** Login de una variante si es el del canal en curso; si no, null. */
  function loginFor(v) {
    if (!enabled || !v || typeof v !== 'object' || typeof v.url !== 'string') return null;
    const l = masters.get(v.masterUrl);
    return l && l === login ? l : null;
  }

  function textOf(r) {
    let t = texts.get(r.playlist);
    if (t === undefined) {
      t = serializeOriginal(r.playlist);
      texts.set(r.playlist, t);
    }
    return t;
  }

  const usable = (r, l) => Boolean(r && r.ok === true && r.login === l && r.playlist && Array.isArray(r.playlist.lines));

  function hand(v, r) {
    remember(handed, v.url, { playlist: r.playlist, gLast: r.gLast }, MAX_VARIANTS);
    return { text: textOf(r) };
  }

  /**
   * ¿Es una lista nueva de verdad respecto a la última entregada para esa
   * variante? Una copia distinta con el mismo borde (la CDN aún no avanzó)
   * no lo es: el núcleo ya la tiene.
   */
  function isNew(v, r) {
    const last = handed.get(v.url);
    if (!last) return true;
    if (r.playlist === last.playlist) return false;
    return r.restarted === true || !(Number.isFinite(r.gLast) && Number.isFinite(last.gLast)) || r.gLast > last.gLast;
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  async function pull(v, l) {
    const deadline = now() + NEXT_DEADLINE_MS;
    const d = describe(v);
    let force = false;
    for (;;) {
      if (loginFor(v) !== l) return null;
      let r;
      try {
        r = await (force ? source.getList(d, { maxAgeMs: 0 }) : source.getList(d));
      } catch {
        return null;
      }
      if (loginFor(v) !== l) return null;
      countReason(r);
      if (usable(r, l)) {
        if (isNew(v, r)) return hand(v, r);
        // La misma lista que ya tiene el núcleo: hace falta una nueva. La
        // primera vez se pide enseguida sin caché; después, con espera, para
        // no devolverle nunca lo mismo una y otra vez.
        if (!force) {
          force = true;
          continue;
        }
      } else if (!r || !RETRYABLE.has(r.reason)) {
        return null;
      }
      if (now() + NEXT_RETRY_MS > deadline) return null;
      await sleep(NEXT_RETRY_MS);
    }
  }

  function call(fn) {
    try {
      const p = fn();
      if (p && typeof p.catch === 'function') p.catch(noop);
    } catch {
      // La cadena nunca rompe al llamador.
    }
  }

  function setPause(active) {
    const next = Boolean(active);
    if (next === paused) return;
    paused = next;
    call(() => source.setPause(next));
  }

  return {
    /** Maestra de site vista por el worker: su login manda. */
    onMaster(url) {
      if (typeof url !== 'string') return;
      const l = normalizeLogin(channelFromMasterUrl(url));
      if (!l) return;
      remember(masters, url, l, MAX_MASTERS);
      login = l;
      if (enabled) call(() => source.confirm(l));
    },

    /** Login que da la página al crearse el worker (P1). No pisa al de una maestra. */
    hint(raw) {
      const l = normalizeLogin(raw);
      if (!l || !enabled) return;
      call(() => source.start(l));
    },

    latest(v) {
      const l = loginFor(v);
      if (!l) return null;
      try {
        const r = source.peek(describe(v));
        return usable(r, l) ? hand(v, r) : null;
      } catch {
        return null;
      }
    },

    next(v) {
      const l = loginFor(v);
      if (!l) return Promise.resolve(null);
      const running = pulls.get(v.url);
      if (running) return running;
      const p = pull(v, l)
        .catch(() => null)
        .finally(() => {
          if (pulls.get(v.url) === p) pulls.delete(v.url);
        });
      pulls.set(v.url, p);
      return p;
    },

    /** P2: true si ha pedido un refresco. Nunca espera. */
    prewarm(v) {
      const l = loginFor(v);
      if (!l || warming.has(v.url) || pulls.has(v.url) || warming.size >= MAX_VARIANTS) return false;
      const d = describe(v);
      try {
        const r = source.peek(d);
        if (usable(r, l) && r.age <= ALT_LIMITS.FRESH_MS) return false;
      } catch {
        return false;
      }
      warming.add(v.url);
      Promise.resolve()
        .then(() => source.getList(d))
        .then(countReason)
        .catch(noop)
        .finally(() => warming.delete(v.url));
      return true;
    },

    setPause,

    /**
     * Diagnóstico: ¿tiene pareja esta variante de site en la
     * alternativa de su canal? Sin canal confirmado (u otro canal, o apagado),
     * `sin-alternativa`. No pide nada.
     */
    explain(v) {
      if (!loginFor(v)) return { ok: false, why: 'sin-alternativa' };
      try {
        const r = source.explainMatch(describe(v));
        return r && typeof r.ok === 'boolean' ? r : { ok: false, why: 'sin-alternativa' };
      } catch {
        return { ok: false, why: 'sin-alternativa' };
      }
    },

    /** Copia de los rechazos por motivo desde el arranque. */
    reasons() {
      return Object.fromEntries(reasons);
    },

    setEnabled(value) {
      const next = value !== false;
      if (next === enabled) return;
      enabled = next;
      if (!enabled) {
        setPause(false);
      } else if (login) {
        const l = login;
        call(() => source.confirm(l));
      }
    },

    stop() {
      enabled = false;
      call(() => source.stop());
    },
  };
}
