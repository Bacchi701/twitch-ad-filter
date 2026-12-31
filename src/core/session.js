/**
 * Sesión de reproducción: una por cada maestra de
 * site, con su máquina de estados, su presupuesto por pausa y el estado de
 * cada variante.
 *
 * Estados de la sesión: IDLE, ARMED, SUBSTITUTE, HOLD, FAILOPEN, RECOVER y
 * DEGRADED. La decisión de cada pausa (sustituir o dejar ver el anuncio) es de
 * la sesión y vale para todas sus variantes. Cada variante pasa por NEW →
 * WAIT_SOURCE → PUBLISHING y guarda su propia ventana, su DS, su
 * TARGETDURATION y sus memorias ruta → g: nada de una variante entra en la
 * lista de otra (I2, C2).
 *
 * Fuentes: site es la lista que pide el reproductor; la alternativa la da un
 * proveedor inyectado (ver `createCore`), que en producción envuelve
 * `alt-source.js` y en las pruebas, el replay.
 *
 * Presupuesto de espera:
 * `PAUSE_BUDGET_MS` de reloj por corte de la alternativa durante los que al
 * menos una respuesta está retenida esperándola o reemitida en HOLD,
 * compartidos por todas las variantes. Se renueva cuando la alternativa avanza. Las esperas van con
 * `Promise.race` contra un único temporizador del reloj inyectado; agotado, la
 * sesión entera pasa a FAILOPEN en esa pausa, con numeración coherente (I9).
 *
 * Sin red, sin `setInterval` y sin registrar nada de las listas.
 */

import { parseMediaPlaylist } from './m3u8.js';
import { hasAdMarkers, markAdSegments } from './ad-detect.js';
import { assignG, createRouteMemory, learnRoutes } from './identity.js';
import { keptTailLength, nextHead, renderWindow, rewriteSite } from './publisher.js';
import { checkWindow } from './invariants.js';
import { createTimeline } from './timeline.js';

export const STATE = Object.freeze({
  IDLE: 'IDLE',
  ARMED: 'ARMED',
  SUBSTITUTE: 'SUBSTITUTE',
  HOLD: 'HOLD',
  FAILOPEN: 'FAILOPEN',
  RECOVER: 'RECOVER',
  DEGRADED: 'DEGRADED',
});

export const PHASE = Object.freeze({ NEW: 'NEW', WAIT_SOURCE: 'WAIT_SOURCE', PUBLISHING: 'PUBLISHING' });

/** Espera como mucho por cada corte de la alternativa antes de dejar ver el anuncio. */
export const PAUSE_BUDGET_MS = 4500;
/** Un anuncio que vuelve antes de 30 s de directo es la misma pausa. */
export const SAME_PAUSE_S = 30;
/** Listas seguidas de site con directo al día antes de volver a site. */
export const RECOVER_LISTS = 3;
/** Listas seguidas sin anuncio para pasar de RECOVER a IDLE. */
export const QUIET_LISTS = 3;
/** Sin señal previa en este tiempo, ARMED vuelve a IDLE. */
export const ARMED_TIMEOUT_MS = 30000;
/** Vueltas como mucho de una espera de la alternativa (cada una, una lista nueva). */
export const MAX_WAIT_ROUNDS = 8;
/** Listas seguidas sin violaciones para salir de DEGRADED, y vueltas como mucho por sesión. */
export const DEGRADED_LISTS = 30;
export const DEGRADED_MAX_RETURNS = 3;
/** Una variante sin pedirse en este tiempo vuelve con una ventana nueva si hay hueco. */
export const STALE_MS = 10000;

const EXHAUSTED = Symbol('exhausted');

/**
 * Por qué una pausa se quedó sin presupuesto o pasó a fail-open (diagnóstico,
 * incremento 11b). Cuenta el primero:
 *  - `sin-alternativa`: el proveedor respondió que no hay alternativa;
 *  - `espera`: se agotó el presupuesto esperando a la alternativa;
 *  - `parada`: el borde de la alternativa dejó de avanzar (HOLD);
 *  - `vueltas`: las vueltas de espera se acabaron sin una lista aceptable;
 *  - `violacion`: la ventana construida incumplía los invariantes;
 *  - `sin-ventana`: la alternativa no dio nada que publicar;
 *  - `otro`: cualquier otro camino.
 */
export const FAILOPEN_WHY = Object.freeze(['sin-alternativa', 'espera', 'parada', 'vueltas', 'violacion', 'sin-ventana', 'otro']);
const PREFETCH = '#EXT-X-TWITCH-PREFETCH:';
const MAP = '#EXT-X-MAP:';

/** Anota la línea MAP vigente para cada segmento de una lista. */
function mapsOf(playlist) {
  let current = null;
  for (const line of playlist.header) if (line.startsWith(MAP)) current = line;
  return playlist.segments.map((seg) => {
    for (const tag of seg.tags) if (tag.startsWith(MAP)) current = tag;
    return current;
  });
}

/**
 * Lo que interesa de una lista site para decidir y publicar.
 * @param {string} text
 * @param {{memSite: ReturnType<typeof createRouteMemory>, lastG: number|null}} vs
 */
function analyzeSite(text, vs) {
  const pl = parseMediaPlaylist(text);
  const det = markAdSegments(pl);
  const ids = assignG(pl, {
    source: 'site',
    isAd: (seg) => seg.ad === true,
    isAdPrefetch: (k) => det.prefetchAd[k] === true,
    memory: vs.memSite,
    lastPublishedG: vs.lastG,
  });
  learnRoutes(vs.memSite, pl, ids);
  const maps = mapsOf(pl);
  const segs = pl.segments.map((seg, i) => ({
    seg,
    g: seg.ad ? null : ids.segments[i],
    local: pl.mediaSequence + i,
    ad: seg.ad === true,
    uri: seg.uri,
    duration: seg.duration,
    map: maps[i],
  }));
  const prefetch = pl.prefetch.map((line, k) => ({ line, uri: line.slice(PREFETCH.length).trim(), g: ids.prefetch[k], ad: det.prefetchAd[k] === true }));
  let lastAd = -1;
  segs.forEach((s, i) => {
    if (s.ad) lastAd = i;
  });
  const last = segs[segs.length - 1];
  const lastEnd = last && last.seg.pdt ? last.seg.pdt + last.duration * 1000 : 0;
  const live = segs.filter((s) => !s.ad);
  const avgDur = live.length > 0 ? live.reduce((a, s) => a + s.duration, 0) / live.length : 2;
  const liveAfterAdS = lastAd === -1 ? null : segs.slice(lastAd + 1).reduce((a, s) => a + s.duration, 0);
  return {
    pl,
    segs,
    prefetch,
    hasAd: det.hasAd,
    lastAd,
    tailAd: Boolean(last && last.ad),
    liveEdgeG: last && !last.ad ? last.g : null,
    liveAfterAdS,
    avgDur,
    pendingPods: lastEnd > 0 && det.windows.some((w) => w.end > lastEnd + 500),
    armedSignal: det.announced || det.prefetchAd.some(Boolean),
    prefetchAd: det.prefetchAd,
    td: pl.targetDuration,
  };
}

/**
 * Valida y prepara una lista alternativa: sin ningún marcador de
 * anuncio, sin ENDLIST, al menos 3 segmentos y g calculable y consecutivo en
 * todos. Si no, null (no se usa).
 */
function analyzeAlt(entry, vs) {
  if (!entry || typeof entry.text !== 'string') return null;
  if (vs.altCache && vs.altCache.text === entry.text) return vs.altCache.result;
  let result = null;
  try {
    const pl = parseMediaPlaylist(entry.text);
    const det = markAdSegments(pl);
    if (pl.trailer.length === 0 && pl.segments.length >= 3 && !det.hasAd && !hasAdMarkers(pl) && !det.prefetchAd.some(Boolean)) {
      const ids = assignG(pl, { source: 'alt', isAd: () => false, memory: vs.memAlt });
      const ok = ids.segments.every((g, i) => g !== null && (i === 0 || g === ids.segments[i - 1] + 1));
      if (ok) {
        learnRoutes(vs.memAlt, pl, ids);
        const maps = mapsOf(pl);
        const segs = pl.segments.map((seg, i) => ({ seg, g: ids.segments[i], local: null, ad: false, uri: seg.uri, duration: seg.duration, map: maps[i] }));
        result = {
          pl,
          segs,
          byG: new Map(segs.map((s) => [s.g, s])),
          firstG: segs[0].g,
          edgeG: segs[segs.length - 1].g,
          prefetch: pl.prefetch.map((line, k) => ({ line, g: ids.prefetch[k] })),
          td: pl.targetDuration,
        };
      }
    }
  } catch {
    result = null;
  }
  vs.altCache = { text: entry.text, result };
  return result;
}

/** Clave de contenido de una entrada (ver `clash` en timeline.js). */
const keyOf = (e) => (e.g !== null ? `g:${e.g}` : `${e.ad ? 'a' : 'l'}:${e.local}`);

/**
 * @param {Object} deps
 * @param {string} deps.masterUrl
 * @param {{now:() => number, setTimeout:Function, clearTimeout:Function}} deps.clock  Milisegundos.
 * @param {{latest:Function, next:Function}} deps.alternative
 * @param {ReturnType<import('./timeline.js').createAnchors>} deps.anchors
 * @param {Record<string, number>} deps.counters
 * @param {number} [deps.budgetMs]
 */
export function createSession({ masterUrl, clock, alternative, anchors, counters, budgetMs = PAUSE_BUDGET_MS }) {
  const timeline = createTimeline();
  /** @type {Map<string, Object>} */
  const variants = new Map();
  const s = {
    state: STATE.IDLE,
    pause: null,
    pauseSeq: 0,
    liveSinceAdS: Infinity,
    prevSiteEdgeG: null,
    recoverCount: 0,
    quiet: 0,
    armedAt: null,
    lastOut: null,
    lastG: null,
    degradedLists: 0,
    degradedReturns: 0,
  };
  const count = (key) => {
    counters[key] = (counters[key] || 0) + 1;
  };
  const now = () => clock.now();
  const inPause = () => s.pause !== null && (s.state === STATE.SUBSTITUTE || s.state === STATE.HOLD || s.state === STATE.FAILOPEN);

  // ---- presupuesto ----------------------------------------------------------

  function newPause() {
    s.pause = { id: ++s.pauseSeq, budgetLeft: budgetMs, holdingSince: null, retained: 0, timer: null, exhausted: false, waiters: new Set(), failopen: false, why: null };
    s.recoverCount = 0;
    for (const v of variants.values()) {
      v.altEdgeG = null;
      v.altEdgeSince = null;
      v.stallCharged = 0;
    }
    count('pauses');
  }

  /** Anota cuándo avanzó por última vez el borde de la alternativa de esta variante. */
  function trackAltEdge(vs, alt) {
    if (!alt) return;
    if (vs.altEdgeG === null || alt.edgeG > vs.altEdgeG) {
      const resumed = vs.altEdgeG !== null;
      vs.altEdgeG = alt.edgeG;
      vs.altEdgeSince = now();
      vs.stallCharged = 0;
      if (resumed) renewBudget(s.pause);
    }
  }

  /**
   * La alternativa volvió a avanzar: el corte siguiente tiene su espera
   * entera. Con un presupuesto para toda la pausa, el segundo corte de un
   * anuncio largo ya no tenía ninguna. No se renueva agotado ni con una
   * respuesta retenida: ninguna espera más que el presupuesto.
   */
  function renewBudget(p) {
    if (p && !p.exhausted && p.holdingSince === null) p.budgetLeft = budgetMs;
  }

  /**
   * HOLD: a la alternativa le falta g_last+1. Se carga al
   * presupuesto de la pausa el tiempo que su borde lleva sin avanzar, pasada
   * una duración de segmento: una alternativa que va por detrás pero avanza no
   * gasta nada; una que se para agota el presupuesto y la pausa pasa a fail-open.
   */
  function chargeStall(p, vs, alt) {
    if (p.exhausted || vs.altEdgeSince === null) return;
    const segMs = Math.max(1000, (alt.segs[alt.segs.length - 1].duration || 2) * 1000);
    const stalled = Math.max(0, now() - vs.altEdgeSince - segMs);
    const inc = stalled - vs.stallCharged;
    if (inc <= 0) return;
    vs.stallCharged = stalled;
    p.budgetLeft -= inc;
    count('stallCharged');
    // `stalled`: aunque otra variante que sí avanza renueve el presupuesto común.
    if (remaining(p) <= 0 || stalled >= budgetMs) exhaust(p, 'parada');
    else if (p.timer !== null) {
      clock.clearTimeout(p.timer);
      p.timer = clock.setTimeout(() => exhaust(p, 'espera'), remaining(p));
    }
  }

  function remaining(p) {
    return Math.max(0, p.budgetLeft - (p.holdingSince === null ? 0 : now() - p.holdingSince));
  }

  /** Anota el motivo de la pausa si aún no tiene (cuenta el primero). */
  function blame(p, why) {
    if (p && p.why === null) p.why = why;
  }

  function exhaust(p, why) {
    if (p.exhausted) return;
    blame(p, why);
    if (p.holdingSince !== null) p.budgetLeft = 0;
    p.holdingSince = null;
    if (p.timer !== null) clock.clearTimeout(p.timer);
    p.timer = null;
    p.exhausted = true;
    count('budgetExhausted');
    for (const wake of p.waiters) wake(EXHAUSTED);
    p.waiters.clear();
  }

  /** Arranca o para el reloj del presupuesto según haya alguna respuesta retenida. */
  function refreshHolding(p) {
    if (p.exhausted) return;
    const t = now();
    const holding = p.retained > 0;
    if (holding && p.holdingSince === null) {
      p.holdingSince = t;
      if (p.budgetLeft <= 0) return exhaust(p, 'espera');
      p.timer = clock.setTimeout(() => exhaust(p, 'espera'), p.budgetLeft);
    } else if (!holding && p.holdingSince !== null) {
      p.budgetLeft -= t - p.holdingSince;
      p.holdingSince = null;
      if (p.timer !== null) clock.clearTimeout(p.timer);
      p.timer = null;
      if (p.budgetLeft <= 0) exhaust(p, 'espera');
    } else if (holding && remaining(p) <= 0) {
      exhaust(p, 'espera');
    }
  }

  /** Cede el turno con el temporizador inyectado: deja correr el del presupuesto. */
  const yieldTurn = () =>
    new Promise((resolve) => {
      clock.setTimeout(resolve, 0);
    });

  /**
   * Espera, con cargo al presupuesto, una alternativa que cumpla `accept`.
   * Acotada también en vueltas: un proveedor que responde al momento con
   * listas que se rechazan (o con la misma de antes) no deja el worker en
   * espera activa.
   */
  async function waitAlt(p, vs, accept) {
    p.retained++;
    refreshHolding(p);
    vs.phase = vs.phase === PHASE.NEW ? PHASE.WAIT_SOURCE : vs.phase;
    let lastText = null;
    try {
      for (let round = 0; round < MAX_WAIT_ROUNDS && !p.exhausted; round++) {
        if (remaining(p) <= 0) {
          exhaust(p, 'espera');
          return null;
        }
        let wake;
        const exhausted = new Promise((resolve) => {
          wake = resolve;
          p.waiters.add(resolve);
        });
        let next;
        try {
          next = await Promise.race([Promise.resolve().then(() => alternative.next(vs.info)), exhausted]);
        } catch {
          next = null;
        } finally {
          p.waiters.delete(wake);
        }
        if (next === EXHAUSTED) return null;
        // El proveedor no tiene alternativa: no sirve de nada seguir esperando.
        if (!next) {
          exhaust(p, 'sin-alternativa');
          return null;
        }
        if (next.text === lastText) {
          // La misma lista otra vez: no hay nada nuevo que mirar.
          count('altRepeated');
          await yieldTurn();
          continue;
        }
        lastText = next.text;
        const alt = analyzeAlt(next, vs);
        trackAltEdge(vs, alt);
        if (alt && accept(alt)) return alt;
        if (!alt) count('altRejected');
        await yieldTurn();
      }
      if (!p.exhausted) count('waitRounds');
      return null;
    } finally {
      p.retained--;
      refreshHolding(p);
    }
  }

  function latestAlt(vs) {
    try {
      return analyzeAlt(alternative.latest(vs.info), vs);
    } catch {
      return null;
    }
  }

  // ---- variantes -----------------------------------------------------------

  function variantState(url, info) {
    let vs = variants.get(url);
    if (!vs) {
      vs = {
        url,
        info,
        phase: PHASE.NEW,
        window: [],
        lastOut: null,
        lastG: null,
        lastAt: null,
        ds: 0,
        dsOn: false,
        td: null,
        altEdgeG: null,
        altEdgeSince: null,
        stallCharged: 0,
        prefetchedFrom: new Map(),
        memSite: createRouteMemory(),
        memAlt: createRouteMemory(),
        altCache: null,
      };
      variants.set(url, vs);
    }
    return vs;
  }

  /**
   * ¿Trae site segmentos de anuncio posteriores al último de site que publicó
   * esta variante (por posición local)? Solo cuenta si lo último publicado es
   * de site: es la posición con la que se sigue en fail-open.
   */
  function unpublishedAd(vs, site) {
    const last = vs.window[vs.window.length - 1];
    if (!last || last.source !== 'site' || last.local === null) return false;
    return site.segs.some((x) => x.ad && x.local > last.local);
  }

  /** ¿Trae site un anuncio por delante de lo que ya publicó esta variante? */
  function adAhead(vs, site) {
    if (!site.hasAd) return false;
    const ref = vs.lastG ?? s.lastG;
    if (ref === null) return true;
    let lastKnown = -1;
    site.segs.forEach((seg, i) => {
      if (seg.g !== null && seg.g <= ref) lastKnown = i;
    });
    return site.segs.some((seg, i) => seg.ad && i > lastKnown);
  }

  /** Transiciones de la sesión que dependen de la lista site recibida. */
  function observe(vs, site) {
    const t = now();
    if (site.armedSignal) s.armedAt = t;
    const liveBefore = s.liveSinceAdS;
    if (site.hasAd) {
      s.liveSinceAdS = site.liveAfterAdS;
      s.prevSiteEdgeG = site.liveEdgeG;
    } else if (site.liveEdgeG !== null) {
      if (s.prevSiteEdgeG !== null && site.liveEdgeG > s.prevSiteEdgeG) s.liveSinceAdS += (site.liveEdgeG - s.prevSiteEdgeG) * site.avgDur;
      s.prevSiteEdgeG = Math.max(s.prevSiteEdgeG ?? site.liveEdgeG, site.liveEdgeG);
    }
    const ahead = adAhead(vs, site);

    switch (s.state) {
      case STATE.IDLE:
      case STATE.ARMED:
        if (ahead) {
          newPause();
          s.state = STATE.SUBSTITUTE;
        } else if (site.armedSignal) s.state = STATE.ARMED;
        else if (s.state === STATE.ARMED && (s.armedAt === null || t - s.armedAt > ARMED_TIMEOUT_MS)) s.state = STATE.IDLE;
        break;
      case STATE.RECOVER:
        if (ahead) {
          // Antes de 30 s de directo es la misma pausa, con el mismo presupuesto.
          if (s.pause && liveBefore < SAME_PAUSE_S) s.state = s.pause.failopen || s.pause.exhausted ? STATE.FAILOPEN : STATE.SUBSTITUTE;
          else {
            newPause();
            s.state = STATE.SUBSTITUTE;
          }
          s.quiet = 0;
        } else if (!site.hasAd) {
          s.quiet++;
          if (s.quiet >= QUIET_LISTS) {
            s.state = STATE.IDLE;
            s.pause = null;
          }
        } else s.quiet = 0;
        break;
      case STATE.SUBSTITUTE:
      case STATE.HOLD: {
        // Fin de la pausa con histéresis.
        const healthy = latestAlt(vs) !== null;
        const pending = site.tailAd || site.pendingPods;
        const longEnough = !healthy || s.liveSinceAdS >= SAME_PAUSE_S;
        const caught = site.liveEdgeG !== null && vs.lastG !== null && site.liveEdgeG >= vs.lastG;
        s.recoverCount = !pending && longEnough && caught ? s.recoverCount + 1 : 0;
        if (s.recoverCount >= RECOVER_LISTS || (!healthy && !pending && site.liveEdgeG !== null)) {
          s.state = STATE.RECOVER;
          s.quiet = 0;
          count('recover');
        }
        break;
      }
      case STATE.FAILOPEN:
        // Si la lista trae segmentos de anuncio que esta variante aún no
        // publicó (p. ej. llega con dos posiciones de avance), el anuncio
        // sale entero en esta respuesta y se recupera en la
        // siguiente: saltárselos abriría un hueco que ninguna fuente justifica.
        if (!site.tailAd && !site.pendingPods && !unpublishedAd(vs, site)) {
          s.state = STATE.RECOVER;
          s.quiet = 0;
        }
        break;
      case STATE.DEGRADED:
        s.degradedLists++;
        if (s.degradedLists >= DEGRADED_LISTS && s.degradedReturns < DEGRADED_MAX_RETURNS && !site.hasAd) {
          s.degradedReturns++;
          s.state = STATE.IDLE;
          count('degradedReturn');
        }
        break;
      default:
        break;
    }
  }

  /** Qué fuente usa esta respuesta. Puede esperar con cargo al presupuesto. */
  async function decide(vs, site) {
    if (s.state === STATE.SUBSTITUTE || s.state === STATE.HOLD) {
      const p = s.pause;
      const latest = latestAlt(vs);
      trackAltEdge(vs, latest);
      const waitFor = async (accept) => {
        // Sin presupuesto no se espera ni se retiene nada.
        if (p.exhausted) return failOpen();
        const alt = await waitAlt(p, vs, accept);
        if (alt && s.state !== STATE.FAILOPEN) {
          s.state = STATE.SUBSTITUTE;
          return { mode: 'alt', alt };
        }
        // Si el presupuesto ya se agotó, su motivo manda; si no, se acabaron las vueltas.
        return failOpen('vueltas');
      };
      if (vs.window.length === 0) {
        // Primera respuesta de la variante (en frío o tras un cambio de
        // calidad): solo con una alternativa al día con lo ya publicado por la
        // sesión; si no, se espera, como en frío.
        const fresh = (a) => s.lastG === null || a.edgeG >= s.lastG;
        if (latest && fresh(latest)) {
          s.state = STATE.SUBSTITUTE;
          return { mode: 'alt', alt: latest };
        }
        return waitFor(fresh);
      }
      if (!latest) return waitFor((a) => vs.lastG === null || a.edgeG >= vs.lastG);
      if (vs.lastG === null || latest.edgeG > vs.lastG) {
        s.state = STATE.SUBSTITUTE;
        return { mode: 'alt', alt: latest };
      }
      // A la alternativa le falta g_last+1: HOLD, con cargo al presupuesto si se para.
      chargeStall(p, vs, latest);
      if (p.exhausted) return failOpen();
      if (latest.edgeG === vs.lastG) {
        // Al borde: la misma ventana, con las PREFETCH que tenga la alternativa.
        s.state = STATE.SUBSTITUTE;
        return { mode: 'alt', alt: latest };
      }
      s.state = STATE.HOLD;
      count('hold');
      return { mode: 'hold' };
    }
    if (s.state === STATE.FAILOPEN) {
      const latest = latestAlt(vs);
      trackAltEdge(vs, latest);
      const segMs = latest ? Math.max(1000, (latest.segs[latest.segs.length - 1].duration || 2) * 1000) : 0;
      const advancing = latest && vs.altEdgeSince !== null && now() - vs.altEdgeSince <= 2 * segMs;
      if (latest && advancing && site.tailAd && vs.window.length > 0 && (vs.lastG === null || latest.edgeG > vs.lastG)) {
        // La alternativa vuelve sana a mitad de pausa: se corta el anuncio.
        s.state = STATE.SUBSTITUTE;
        count('midPauseRecovery');
        return { mode: 'alt', alt: latest, resume: true };
      }
      return { mode: 'site', failopen: true };
    }
    if (s.state === STATE.DEGRADED) return { mode: 'site', failopen: true };
    return { mode: 'site', failopen: false };
  }

  function failOpen(why = 'otro') {
    if (s.pause) {
      blame(s.pause, why);
      s.pause.failopen = true;
      exhaust(s.pause, why);
    }
    s.state = STATE.FAILOPEN;
    count('failOpen');
    return { mode: 'site', failopen: true };
  }

  // ---- construcción ----------------------------------------------------------

  /**
   * Añade al final de la ventana. Devuelve false si el `out` no encaja
   * (un hueco en la numeración): entonces la ventana vuelve a empezar.
   */
  function pushEntry(ctx, entry) {
    const last = ctx.entries[ctx.entries.length - 1];
    const lastOut = last ? last.out : ctx.lastOut;
    if (lastOut !== null && entry.out <= lastOut) return;
    if (lastOut !== null && entry.out > lastOut + 1) {
      if (ctx.stale || (s.lastOut !== null && lastOut < s.lastOut)) {
        // La variante llevaba rato sin pedirse, u otra variante ya publicó más
        // allá: renumerar reutilizaría out ajenos (I4). Su ventana empieza de
        // nuevo, declarada, con la numeración de la sesión.
        ctx.entries = [];
        ctx.restart = true;
        count('windowRestart');
      } else {
        // Un hueco que ninguna fuente cubre (p. ej. el resto de un anuncio que
        // no se publica): época nueva para que la numeración siga seguida, y
        // DISCONTINUITY.
        const epoch = timeline.epoch;
        ctx.epoch = timeline.open(epoch.mode, epoch.offset - (entry.out - lastOut - 1));
        entry = { ...entry, out: lastOut + 1 };
        count('gapEpoch');
      }
      entry = { ...entry, disc: true, own: true };
    } else if (last && (last.source !== entry.source || (entry.g !== null && last.g !== null && entry.g !== last.g + 1))) {
      entry = { ...entry, disc: true, own: true };
    } else if (!last && ctx.prevSource && ctx.prevSource !== entry.source) {
      entry = { ...entry, disc: true, own: true };
    }
    ctx.entries.push(entry);
    ctx.added.push(entry);
  }

  function makeEntry(src, source, out, failopen) {
    return {
      out,
      g: src.g,
      local: src.local,
      source,
      ad: src.ad,
      uri: src.uri,
      tags: src.seg.tags,
      duration: src.duration,
      map: src.map,
      disc: source === 'site' ? src.seg.discontinuity === true : false,
      own: false,
      failopen,
      key: keyOf(src),
    };
  }

  /**
   * Si la URL ya se publicó en otra sesión, la numeración sigue desde su
   * ancla, con DISCONTINUITY, y nunca retrocede.
   */
  function withAnchor(ctx, vs, epoch, first) {
    if (vs.lastOut !== null) return epoch;
    const anchor = anchors.get(vs.url);
    if (!anchor) return epoch;
    ctx.anchored = anchor;
    const out = timeline.outOf(epoch, first);
    if (out !== null && out > anchor.lastOut) return epoch;
    const base = epoch.mode === 'g' ? first.g : first.local;
    return timeline.open(epoch.mode, anchor.lastOut + 1 - base);
  }

  /**
   * La época con la que publica esta variante de la manera `mode` (por g o
   * por la secuencia local de site), a partir de su primer candidato.
   */
  function epochFor(ctx, vs, mode, first, site) {
    const current = timeline.epoch;
    if (current && current.mode === mode) return withAnchor(ctx, vs, current, first);
    const base = mode === 'g' ? first.g : first.local;
    let offset = null;
    // 1. Traducir la época vigente con un segmento de site que tenga g y
    //    posición local: el mismo instante queda en el mismo out en todas las
    //    variantes, también en una que vuelve tras un rato sin pedir.
    if (current) {
      if (mode === 'local' && first.g !== null) offset = first.g + current.offset - first.local;
      else if (mode === 'g') {
        const both = site.segs.find((x) => x.g !== null && !x.ad);
        if (both) offset = both.local + current.offset - both.g;
      }
    }
    // 2. Si no se puede (p. ej. en pleno anuncio), seguir desde el último out de la variante.
    if (offset === null && vs.lastOut !== null) offset = vs.lastOut + 1 - base;
    // 3. En frío, la última época de esta manera; si no, tras lo último publicado.
    if (offset === null && timeline.last(mode)) offset = timeline.last(mode).offset;
    if (offset === null) offset = s.lastOut !== null ? s.lastOut + 1 - base : 0;
    return withAnchor(ctx, vs, timeline.open(mode, offset), first);
  }

  function appendFromAlt(ctx, vs, site, alt, resume) {
    const lastEntry = ctx.entries[ctx.entries.length - 1];
    let g;
    if (ctx.entries.length === 0 && vs.lastOut === null) g = alt.firstG;
    else if (resume || vs.lastG === null || (lastEntry && lastEntry.ad)) g = Math.max(alt.edgeG - 1, alt.firstG);
    else g = vs.lastG + 1;
    if (g < alt.firstG) g = alt.firstG;
    ctx.epoch = epochFor(ctx, vs, 'g', { g, local: null }, site);
    for (;;) {
      let src = null;
      let source = 'alt';
      if (vs.prefetchedFrom.get(g) === 'site') {
        const fromSite = site.segs.find((x) => x.g === g && !x.ad);
        if (fromSite) {
          src = fromSite;
          source = 'site';
        }
      }
      if (!src) src = alt.byG.get(g) || null;
      if (!src) break;
      const out = timeline.outOf(ctx.epoch, src);
      if (out === null) break;
      pushEntry(ctx, makeEntry(src, source, out, false));
      g++;
    }
    // PREFETCH de la fuente asignada (la alternativa) para g_last+1 y g_last+2.
    const lastG = ctx.entries.length > 0 ? ctx.entries[ctx.entries.length - 1].g : null;
    if (lastG !== null) {
      for (const pf of alt.prefetch) {
        if (pf.g === lastG + 1 || pf.g === lastG + 2) {
          ctx.prefetch.push(pf.line);
          ctx.prefetched.push([pf.g, 'alt']);
        }
      }
    }
  }

  /**
   * Primer índice nuevo de la lista site. `fromLocal`: la posición local del
   * último segmento de site publicado (ya traducida si Twitch renumeró);
   * `lastG`: el último g publicado.
   */
  function siteStart(site, failopen, fromLocal, lastG) {
    const segs = site.segs;
    let idx;
    if (fromLocal !== null) {
      idx = segs.findIndex((x) => x.local > fromLocal);
      if (idx === -1) idx = segs.length;
    } else if (lastG !== null) {
      let lastKnown = -1;
      segs.forEach((x, i) => {
        if (x.g !== null && x.g <= lastG) lastKnown = i;
      });
      if (lastKnown !== -1) idx = lastKnown + 1;
      else {
        idx = segs.findIndex((x) => x.g !== null && x.g > lastG);
        if (idx === -1) idx = failopen ? Math.max(0, segs.length - 2) : segs.length;
      }
    } else idx = 0;
    if (!failopen) idx = Math.max(idx, site.lastAd + 1);
    return idx;
  }

  function appendFromSite(ctx, vs, site, failopen, restart) {
    const segs = site.segs;
    if (restart) {
      // Último recurso: la ventana empieza de nuevo, por encima de todo lo
      // publicado en la sesión y con DISCONTINUITY.
      ctx.entries = [];
      ctx.restart = true;
      ctx.firstDisc = true;
      const idx = failopen ? 0 : site.lastAd + 1;
      if (idx >= segs.length) return;
      const top = Math.max(vs.lastOut ?? -1, s.lastOut ?? -1);
      ctx.epoch = timeline.open('local', top + 1 - segs[idx].local);
      appendSiteEntries(ctx, site, failopen, idx);
      return;
    }
    let lastEntry = ctx.entries[ctx.entries.length - 1];
    // §4.8: el g que salió como PREFETCH de la alternativa se toma entero de
    // ella; el cambio a site (con su DISCONTINUITY) va después.
    if (!failopen && lastEntry && lastEntry.source === 'alt' && lastEntry.g !== null && ctx.epoch && ctx.epoch.mode === 'g') {
      const alt = latestAlt(vs);
      trackAltEdge(vs, alt);
      const segMs = alt ? Math.max(1000, (alt.segs[alt.segs.length - 1].duration || 2) * 1000) : 0;
      const advancing = alt && vs.altEdgeSince !== null && now() - vs.altEdgeSince <= 2 * segMs;
      let g = lastEntry.g + 1;
      for (; alt && vs.prefetchedFrom.get(g) === 'alt' && alt.byG.has(g); g++) {
        const src = alt.byG.get(g);
        const out = timeline.outOf(ctx.epoch, src);
        if (out === null) break;
        pushEntry(ctx, makeEntry(src, 'alt', out, false));
      }
      if (advancing && !ctx.stale && vs.prefetchedFrom.get(g) === 'alt' && g > alt.edgeG) {
        // Anunciado desde la alternativa y aún no completo en ella: el cambio a
        // site espera a la respuesta siguiente; se siguen anunciando sus PREFETCH.
        for (const pf of alt.prefetch) {
          if (vs.prefetchedFrom.get(pf.g) === 'alt' && pf.g >= g) {
            ctx.prefetch.push(pf.line);
            ctx.prefetched.push([pf.g, 'alt']);
          }
        }
        count('switchDeferred');
        return;
      }
      lastEntry = ctx.entries[ctx.entries.length - 1];
    }
    let lastG = vs.lastG;
    for (const e of ctx.entries) if (e.g !== null && (lastG === null || e.g > lastG)) lastG = e.g;
    let fromLocal = lastEntry && lastEntry.source === 'site' && lastEntry.local !== null ? lastEntry.local : null;
    let keepEpoch = false;
    if (fromLocal !== null) {
      // ¿Ha renumerado Twitch la lista (la MEDIA-SEQUENCE baja en la misma URL)?
      const j = segs.findIndex((x) => x.uri === lastEntry.uri);
      const newerG = segs.find((x) => x.g !== null && lastG !== null && x.g > lastG);
      if (j !== -1 && segs[j].local !== lastEntry.local) {
        // El mismo segmento con otra posición local: la numeración sigue seguida.
        count('localRenumbered');
        ctx.epoch = timeline.open('local', lastEntry.out - segs[j].local);
        fromLocal = segs[j].local;
        keepEpoch = true;
      } else if (j === -1 && !segs.some((x) => x.local > lastEntry.local) && segs.length > 0) {
        count('localRenumbered');
        if (newerG) {
          ctx.epoch = timeline.open('local', lastEntry.out + 1 - newerG.local);
          fromLocal = newerG.local - 1;
          keepEpoch = true;
        } else {
          // Sin forma de casar la lista nueva con lo publicado: DEGRADED.
          ctx.unmatched = true;
          return;
        }
      }
    }
    const idx = siteStart(site, failopen, fromLocal, lastG);
    if (idx >= segs.length) {
      ctx.native = true;
      return;
    }
    if (!keepEpoch) ctx.epoch = epochFor(ctx, vs, 'local', segs[idx], site);
    appendSiteEntries(ctx, site, failopen, idx);
  }

  function appendSiteEntries(ctx, site, failopen, idx) {
    const segs = site.segs;
    for (let i = idx; i < segs.length; i++) {
      const src = segs[i];
      if (src.ad && !failopen) continue;
      const out = timeline.outOf(ctx.epoch, src);
      if (out === null) continue;
      pushEntry(ctx, makeEntry(src, 'site', out, failopen));
    }
    ctx.nativeFirst = timeline.outOf(ctx.epoch, segs[0]);
    ctx.native = true;
    // La cola de site: entera en fail-open; si no, sin el bloque de cola de anuncio.
    const keep = failopen ? site.pl.dangling.length : keptTailLength(site.pl.dangling, site.prefetchAd);
    ctx.keepTail = keep;
    let k = 0;
    for (let i = 0; i < keep; i++) {
      const line = site.pl.dangling[i];
      if (!line.startsWith(PREFETCH)) continue;
      const pf = site.prefetch[k++];
      ctx.prefetch.push(line);
      if (pf && pf.g !== null) ctx.prefetched.push([pf.g, 'site']);
    }
  }

  /** La respuesta de esta variante para un plan, sin tocar el estado. */
  function build(vs, site, plan, at) {
    const ctx = {
      entries: vs.window.slice(),
      added: [],
      prefetch: [],
      prefetched: [],
      lastOut: vs.lastOut,
      prevSource: vs.window.length > 0 ? vs.window[vs.window.length - 1].source : null,
      restart: false,
      anchored: null,
      native: false,
      nativeFirst: null,
      keepTail: 0,
      epoch: timeline.epoch,
      stale: vs.lastAt !== null && at - vs.lastAt > STALE_MS,
    };
    const failopen = plan.mode === 'site' && plan.failopen === true;
    if (plan.mode === 'alt') appendFromAlt(ctx, vs, site, plan.alt, plan.resume === true);
    else if (plan.mode === 'site') appendFromSite(ctx, vs, site, failopen, plan.restart === true);
    if (ctx.unmatched) return { unmatched: true };
    if (vs.window.length === 0 || ctx.restart) {
      // Una ventana que empieza no usa ningún out que otra variante publicó con
      // otro contenido: empieza después.
      let cut = -1;
      ctx.entries.forEach((e, i) => {
        if (timeline.conflicts(e.out, e.key)) cut = i;
      });
      if (cut >= 0) {
        ctx.entries = ctx.entries.slice(cut + 1);
        ctx.added = ctx.added.filter((e) => ctx.entries.includes(e));
      }
    }
    if (ctx.entries.length === 0) return null;

    // La cabeza de site solo manda en fail-open o si la ventana es la lista
    // site entera; si no (ventana construida o mixta), la regla de §4.4.
    const siteUris = new Set(site.segs.map((x) => x.uri));
    const entryUris = new Set(ctx.entries.map((e) => e.uri));
    const exact = ctx.native && site.segs.every((x) => entryUris.has(x.uri)) && ctx.entries.every((e) => e.source === 'site' && siteUris.has(e.uri));
    ctx.native = ctx.native && (failopen || exact);
    const elapsedS = vs.lastAt === null ? 0 : (at - vs.lastAt) / 1000;
    const prevHead = ctx.restart || vs.window.length === 0 ? null : vs.window[0].out;
    const head = nextHead(ctx.entries, { prevHead, elapsedS, native: ctx.native, nativeFirst: ctx.nativeFirst });
    let entries = ctx.entries.filter((e) => e.out >= head);
    if (ctx.anchored || ctx.firstDisc) entries = entries.map((e, i) => (i === 0 ? { ...e, disc: true, own: true } : e));

    // DS: ausente hasta la primera DISCONTINUITY publicada (propia o de site,
    // en fail-open); desde entonces, siempre, y solo sube por las que salen.
    const departed = vs.window.filter((e) => e.out < head);
    const anyDisc = entries.some((e) => e.disc) || (ctx.anchored && ctx.anchored.dsOn);
    const dsOn = vs.dsOn || Boolean(anyDisc);
    const base = vs.dsOn ? vs.ds : ctx.anchored ? ctx.anchored.ds : 0;
    const ds = dsOn ? base + departed.filter((e) => e.disc).length : 0;

    const td = vs.td ?? Math.max(site.td || 0, plan.alt ? plan.alt.td || 0 : 0, Math.ceil(Math.max(...entries.map((e) => e.duration))));

    // ¿Es la lista site tal cual (salvo cabeceras y cola)?
    const segs = site.segs;
    const sameAsSite =
      ctx.native &&
      entries.length === segs.length &&
      entries.every((e, i) => e.source === 'site' && e.uri === segs[i].uri && e.local === segs[i].local && e.disc === (segs[i].seg.discontinuity === true));
    let text;
    if (sameAsSite) {
      text = rewriteSite(site.pl, {
        mediaSequence: entries[0].out,
        discontinuitySequence: dsOn ? ds : null,
        targetDuration: vs.td === null ? null : td,
        keepTail: ctx.keepTail,
      });
    } else {
      // En una ventana construida, las PREFETCH solo si siguen al borde publicado.
      text = renderWindow({
        header: site.pl.header,
        entries,
        prefetch: ctx.prefetch,
        targetDuration: td,
        discontinuitySequence: dsOn ? ds : null,
        failopen,
      });
    }
    return { entries, text, ds, dsOn, td, prefetched: ctx.prefetched, added: ctx.added, restart: ctx.restart, built: !ctx.native, failopen };
  }

  function commit(vs, result, at) {
    vs.window = result.entries;
    const last = result.entries[result.entries.length - 1];
    vs.lastOut = last.out;
    for (const e of result.entries) if (e.g !== null && (vs.lastG === null || e.g > vs.lastG)) vs.lastG = e.g;
    vs.lastAt = at;
    vs.ds = result.ds;
    vs.dsOn = result.dsOn;
    vs.td = result.td;
    vs.phase = PHASE.PUBLISHING;
    for (const [g, source] of result.prefetched) vs.prefetchedFrom.set(g, source);
    for (const g of vs.prefetchedFrom.keys()) if (vs.lastG !== null && g <= vs.lastG) vs.prefetchedFrom.delete(g);
    for (const e of result.added) timeline.remember(e.out, e.key);
    s.lastOut = s.lastOut === null ? vs.lastOut : Math.max(s.lastOut, vs.lastOut);
    if (vs.lastG !== null) s.lastG = s.lastG === null ? vs.lastG : Math.max(s.lastG, vs.lastG);
    const epoch = timeline.epoch;
    anchors.set(vs.url, {
      lastOut: vs.lastOut,
      ds: vs.ds,
      dsOn: vs.dsOn,
      localOffset: epoch && epoch.mode === 'local' && last.local !== null ? last.out - last.local : null,
      head: result.entries[0].out,
    });
  }

  function violationsOf(vs, result, at) {
    const prev = vs.window.length > 0 && !result.restart ? { entries: vs.window, ds: vs.ds, dsOn: vs.dsOn, at: vs.lastAt } : null;
    const next = { entries: result.entries, ds: result.ds, dsOn: result.dsOn, at };
    const found = checkWindow(prev, next, { allowAds: result.failopen, built: result.built });
    if (result.added.some((e) => timeline.conflicts(e.out, e.key))) found.push('d.contenido');
    return found;
  }

  return {
    get state() {
      return s.state;
    },
    get pause() {
      return s.pause ? { id: s.pause.id, budgetLeftMs: remaining(s.pause), exhausted: s.pause.exhausted, failopen: s.pause.failopen, why: s.pause.why } : null;
    },
    masterUrl,
    /** @param {string} url @param {Object} info @param {string} text */
    async process(url, info, text) {
      const vs = variantState(url, info);
      const site = analyzeSite(text, vs);
      observe(vs, site);
      let plan = await decide(vs, site);
      const at = now();
      // Las épocas que abra una construcción solo cuentan si se publica: si se
      // descarta, se deshacen (build no toca el estado de la sesión).
      const snap = timeline.snapshot();
      const attempt = (p) => {
        timeline.restore(snap);
        return build(vs, site, p, at);
      };
      let result = attempt(plan);
      if (result === null && plan.mode !== 'site') {
        // Nada que publicar desde la alternativa (p. ej. HOLD sin ventana): site.
        plan = inPause() ? failOpen('sin-ventana') : { mode: 'site', failopen: false };
        result = attempt(plan);
      }
      let found = result === null ? [] : result.unmatched ? ['site-renumerada'] : violationsOf(vs, result, at);
      if (found.length > 0) {
        for (const code of found) count(`violation:${code}`);
        plan = inPause() ? failOpen('violacion') : degrade();
        result = attempt(plan);
        found = result === null || result.unmatched ? ['reintento'] : violationsOf(vs, result, at);
        if (found.length > 0) {
          // El reintento también falla: la ventana empieza de nuevo, declarada.
          count('restart');
          result = attempt({ ...plan, restart: true });
          if (result !== null && (result.unmatched || violationsOf(vs, result, at).length > 0)) result = null;
        }
      }
      if (result === null) {
        timeline.restore(snap);
        return { text, original: true };
      }
      commit(vs, result, at);
      return result.text === text ? { text, original: true } : { text: result.text, original: false };
    },
  };

  function degrade() {
    s.state = STATE.DEGRADED;
    s.degradedLists = 0;
    count('degraded');
    return { mode: 'site', failopen: true };
  }
}
