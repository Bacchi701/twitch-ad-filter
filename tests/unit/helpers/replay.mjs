/**
 * Arnés de replay sin red para los escenarios de un fixture con `manifest.json`
 * (por ahora, `tests/fixtures/twitch-replay-preroll-frio/`).
 *
 * Recorre los eventos de un escenario con un reloj falso:
 *  - un evento `embed` deja esa lista en la caché de la alternativa simulada,
 *    desde su `t`, y despierta a quien la estuviera esperando;
 *  - un evento `site` es una petición del reproductor: el procesador recibe el
 *    cuerpo y su respuesta se anota con el instante en que la entrega.
 * Si el procesador espera a la alternativa (el heredado lo hace en frío,
 * `src/core/legacy-processor.js`), la espera se resuelve con el siguiente
 * `embed` de la misma variante, como en la sesión real. Los temporizadores
 * virtuales (`env.setTimeout`) se disparan en orden entre eventos, con el reloj
 * en su vencimiento; al acabar los eventos el reloj sigue de temporizador en
 * temporizador (hasta `drainS`) y lo que siga esperando se resuelve con `null`.
 *
 * Interfaz para enchufar otro procesador (el núcleo del incremento 6):
 *
 *   runReplay(scenario, createProcessor, { omitVariants })
 *
 *   createProcessor(env) => { process(body, request) => Promise<string>, afterResponse?() }
 *     env.now()                        reloj del replay, en segundos
 *     env.channel                      login ficticio del canal
 *     env.masters                      { site, embed }: textos de las maestras
 *     env.alternative.latest(variant)  { text, at, file } | null (lo que hay en caché)
 *     env.alternative.next(variant)    Promise<{ text, at, file } | null> (el siguiente embed)
 *     env.setTimeout(fn, ms)           temporizador virtual ligado a now(); devuelve su id
 *     env.clearTimeout(id)             lo cancela
 *     request                          { variant, file, t }
 *     afterResponse()                  dato libre que se guarda en `extra` de la respuesta
 *
 * Devuelve las respuestas en el orden en que se entregan:
 *   { step, request, variant, t, at, text, site, alternative, seen, extra, atEnd }
 * `step` es el índice de la petición site (el «paso» del informe y de
 * `legacy-golden.json`), `t` cuándo llegó y `at` cuándo se entregó; `site` es el
 * cuerpo pedido y `alternative` la lista embed de esa variante que había en caché
 * al entregarla (o `null`); `seen.site` y `seen.alternative`, todas las listas
 * site pedidas y alternativas recibidas de esa variante hasta `at`, para juzgar
 * (c) por pertenencia.
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { parseMasterPlaylist } from '../../../src/core/m3u8.js';
import { createSpliceState } from '../../../src/core/splicer.js';
import { TIMING } from '../../../src/core/constants.js';
import { createLegacyProcessor, variantHint } from '../../../src/core/legacy-processor.js';

const here = dirname(fileURLToPath(import.meta.url));
export const PREROLL_FRIO_DIR = join(here, '..', '..', 'fixtures', 'twitch-replay-preroll-frio');

/**
 * Lee un archivo del fixture sin las líneas de comentario («# »), que no son HLS.
 * @param {string} file
 * @param {string} [dir]
 */
export function readFixture(file, dir = PREROLL_FRIO_DIR) {
  const raw = readFileSync(join(dir, file), 'utf8');
  return raw
    .split('\n')
    .filter((line) => !line.startsWith('# '))
    .join('\n');
}

/** @param {string} [dir] */
export function loadManifest(dir = PREROLL_FRIO_DIR) {
  return JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));
}

/** @param {string} file @param {string} [dir] */
export function loadJson(file, dir = PREROLL_FRIO_DIR) {
  return JSON.parse(readFileSync(join(dir, file), 'utf8'));
}

/** Tope de temporizadores disparados en un replay (contra uno que se rearma sin fin). */
const MAX_TIMERS = 10000;

/** Deja correr todas las microtareas y continuaciones pendientes. */
async function settle() {
  for (let i = 0; i < 3; i++) await new Promise((resolve) => setImmediate(resolve));
}

/**
 * @param {{events:Array<{t:number, kind:'site'|'embed', variant:string, file:string}>, masters:{site:string, embed:string}}} scenario
 * @param {(env:Object) => {process:(body:string, request:Object) => Promise<string>, afterResponse?:() => any}} createProcessor
 * @param {{omitVariants?:string[], dir?:string, drainS?:number}} [options] `omitVariants` quita
 *   todos los eventos de esas variantes: es el contrafactual del invariante (b).
 *   `drainS`: cuánto sigue avanzando el reloj tras el último evento para
 *   disparar los temporizadores pendientes (60 s).
 */
export async function runReplay(scenario, createProcessor, { omitVariants = [], dir = PREROLL_FRIO_DIR, drainS = 60 } = {}) {
  const events = scenario.events.filter((e) => !omitVariants.includes(e.variant));
  let clock = 0;
  /** @type {Map<string, {text:string, at:number, file:string}>} */
  const cache = new Map();
  /** @type {Map<string, Array<(entry:any) => void>>} */
  const waiters = new Map();
  /** Temporizadores virtuales pendientes: vencimiento en segundos del replay. */
  /** @type {Array<{id:number, due:number, fn:() => void}>} */
  const timers = [];
  let timerSeq = 0;

  const env = {
    now: () => clock,
    setTimeout: (fn, ms = 0) => {
      if (typeof fn !== 'function') throw new TypeError('setTimeout virtual: fn tiene que ser una función');
      const id = ++timerSeq;
      const delay = Number.isFinite(ms) && ms > 0 ? ms : 0;
      timers.push({ id, due: Math.round((clock + delay / 1000) * 1e6) / 1e6, fn });
      return id;
    },
    clearTimeout: (id) => {
      const i = timers.findIndex((timer) => timer.id === id);
      if (i !== -1) timers.splice(i, 1);
    },
    channel: 'canalreplay',
    masters: { site: readFixture(scenario.masters.site, dir), embed: readFixture(scenario.masters.embed, dir) },
    alternative: {
      latest: (variant) => cache.get(variant) || null,
      next: (variant) =>
        new Promise((resolve) => {
          const list = waiters.get(variant) || [];
          list.push(resolve);
          waiters.set(variant, list);
        }),
    },
  };
  const processor = createProcessor(env);

  const responses = [];
  /** @type {Array<Object>} */
  let inFlight = [];
  let step = 0;
  /** Listas site pedidas y alternativas recibidas hasta ahora, por variante. */
  const seenSite = new Map();
  const seenAlternative = new Map();
  const remember = (map, variant, text) => {
    const list = map.get(variant) || [];
    list.push(text);
    map.set(variant, list);
  };

  const collect = (atEnd = false) => {
    const still = [];
    for (const job of inFlight) {
      if (!job.done) {
        still.push(job);
        continue;
      }
      if (job.error) throw job.error;
      responses.push({
        step: job.step,
        request: job.request,
        variant: job.variant,
        t: job.t,
        at: clock,
        text: job.text,
        site: job.site,
        alternative: cache.get(job.variant)?.text ?? null,
        seen: {
          site: (seenSite.get(job.variant) || []).slice(),
          alternative: (seenAlternative.get(job.variant) || []).slice(),
        },
        extra: processor.afterResponse ? processor.afterResponse() : undefined,
        atEnd,
      });
    }
    inFlight = still;
  };

  /**
   * Dispara, en orden de vencimiento (y de alta si empatan), los temporizadores
   * que vencen hasta `limit`, con el reloj en su vencimiento; tras cada uno se
   * recogen las respuestas que haya terminado.
   * @param {number} limit
   */
  const runTimersUntil = async (limit) => {
    for (let fired = 0; ; fired++) {
      if (fired > MAX_TIMERS) throw new Error(`más de ${MAX_TIMERS} temporizadores: ¿uno que se rearma sin fin?`);
      let next = null;
      for (const timer of timers) {
        if (timer.due <= limit && (!next || timer.due < next.due || (timer.due === next.due && timer.id < next.id))) {
          next = timer;
        }
      }
      if (!next) return;
      timers.splice(timers.indexOf(next), 1);
      clock = Math.max(clock, next.due);
      next.fn();
      await settle();
      collect();
    }
  };

  for (const ev of events) {
    await runTimersUntil(ev.t);
    clock = ev.t;
    if (ev.kind === 'embed') {
      const entry = { text: readFixture(ev.file, dir), at: ev.t, file: ev.file };
      cache.set(ev.variant, entry);
      remember(seenAlternative, ev.variant, entry.text);
      const list = waiters.get(ev.variant) || [];
      waiters.delete(ev.variant);
      for (const wake of list) wake(entry);
    } else if (ev.kind === 'site') {
      const site = readFixture(ev.file, dir);
      remember(seenSite, ev.variant, site);
      const job = { step: step++, request: ev.file, variant: ev.variant, t: ev.t, site, done: false };
      Promise.resolve()
        .then(() => processor.process(site, { variant: ev.variant, file: ev.file, t: ev.t }))
        .then(
          (text) => {
            job.text = text;
            job.done = true;
          },
          (error) => {
            job.error = error;
            job.done = true;
          },
        );
      inFlight.push(job);
    } else {
      throw new Error(`evento desconocido: ${ev.kind}`);
    }
    await settle();
    collect();
  }

  // Sin más eventos, el reloj avanza de temporizador en temporizador, hasta
  // `drainS` segundos después del último evento.
  await runTimersUntil(clock + drainS);
  for (const list of waiters.values()) for (const wake of list) wake(null);
  waiters.clear();
  await settle();
  collect(true);
  if (inFlight.length > 0) throw new Error(`${inFlight.length} respuestas sin entregar al acabar el replay`);
  return { responses };
}

/**
 * Adaptador del procesador heredado: el mismo `createLegacyProcessor` que usa
 * `src/worker/payload.js`, con lo que el worker le da alrededor. Lo que imita
 * del worker se limita a esto:
 *  - la pista de variante sale de la maestra site con `variantHint`, como en
 *    `registerMaster`, y se fija antes de procesar (`state.hint = entry.hint`);
 *  - la alternativa responde como `createBackupSource`: `peek` descarta una
 *    lista con más de 4 × BACKUP_TTL y `refresh` devuelve la de caché si tiene
 *    menos de BACKUP_TTL o, si no, espera a la siguiente;
 *  - ante una excepción se entrega el cuerpo original, como el hook de fetch;
 *  - las métricas se vuelcan tras cada respuesta (como `flushMetrics`).
 *
 * @param {Object} env El de `runReplay`.
 */
export function createLegacyReplayProcessor(env) {
  const UNKNOWN_CHANNEL = '\0desconocido';
  const hints = new Map();
  for (const v of parseMasterPlaylist(env.masters.site)) {
    const hint = variantHint(v);
    hints.set(hint.name, hint);
  }

  const state = { splice: createSpliceState(), lastAdAt: 0, warmTimer: null, hint: {} };
  const metrics = {
    adsBlocked: 0,
    segmentsReplaced: 0,
    segmentsRemoved: 0,
    backupHits: 0,
    backupMisses: 0,
    failOpen: 0,
  };
  const nowMs = () => Math.round(env.now() * 1000);
  const keyOf = (hint) => hint?.name || hint?.resolution || 'auto';

  const backup = {
    peek(_channel, variantKey) {
      const entry = env.alternative.latest(variantKey);
      if (!entry) return null;
      if (nowMs() - Math.round(entry.at * 1000) > TIMING.BACKUP_TTL * 4) return null;
      return entry.text;
    },
    async refresh(_channel, hint) {
      const key = keyOf(hint);
      const cached = env.alternative.latest(key);
      if (cached && nowMs() - Math.round(cached.at * 1000) < TIMING.BACKUP_TTL) return cached.text;
      const entry = await env.alternative.next(key);
      return entry ? entry.text : null;
    },
  };

  const processPlaylist = createLegacyProcessor({
    now: nowMs,
    getState: () => state,
    backup,
    masterUrl: () => undefined,
    metrics,
    unknownChannel: UNKNOWN_CHANNEL,
  });

  return {
    async process(body, request) {
      const hint = hints.get(request.variant);
      if (hint) state.hint = hint;
      try {
        return (await processPlaylist(body, env.channel)).text;
      } catch {
        return body;
      }
    },
    afterResponse() {
      const snapshot = { ...metrics, mode: state.splice.mode };
      for (const key of Object.keys(metrics)) metrics[key] = 0;
      return snapshot;
    },
  };
}
