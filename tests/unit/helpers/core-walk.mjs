/**
 * Recorridos para probar el núcleo fuera del replay del
 * congelamiento:
 *
 *  - `runEvents`: el mismo recorrido que `runReplay` (reloj y temporizadores
 *    virtuales, caché de la alternativa, `seen` para juzgar (c) por
 *    pertenencia), pero con las listas en memoria, para series y escenarios
 *    sintéticos. Sus respuestas valen para `verifyReplay`.
 *  - `synthScenario`: escenarios sintéticos con la nomenclatura de los fixtures
 *    del replay (`REDACTED-<origen>-<variante>-tNNNN`, `adNNNN` es anuncio), así
 *    que el verificador independiente reconoce el mismo instante en cualquier
 *    fuente y variante.
 *  - `loadSeries` y `checkSeries`: las series reales `tests/fixtures/twitch-seq-*`
 *    (sondeos site y embed por su orden de captura) y una comprobación propia,
 *    con las etiquetas de verdad de `tests/fixtures/etiquetas/`, porque sus URIs
 *    no siguen esa nomenclatura.
 *
 * Nada de aquí importa `src/`: es la vara de medir.
 */

import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
export const FIXTURES = join(here, '..', '..', 'fixtures');

const MAX_TIMERS = 20000;

async function settle() {
  for (let i = 0; i < 3; i++) await new Promise((resolve) => setImmediate(resolve));
}

/**
 * @param {{masters:{site:string}, events:Array<{t:number, kind:'site'|'embed', variant:string, text:string, file?:string}>}} scenario
 * @param {(env:Object) => {process:(body:string, request:Object) => Promise<string>}} createProcessor
 * @param {{drainS?:number}} [options]
 */
export async function runEvents(scenario, createProcessor, { drainS = 60 } = {}) {
  const events = scenario.events.slice().sort((a, b) => a.t - b.t);
  let clock = 0;
  const cache = new Map();
  const waiters = new Map();
  const timers = [];
  let timerSeq = 0;
  const env = {
    now: () => clock,
    setTimeout: (fn, ms = 0) => {
      const id = ++timerSeq;
      timers.push({ id, due: Math.round((clock + Math.max(0, ms) / 1000) * 1e6) / 1e6, fn });
      return id;
    },
    clearTimeout: (id) => {
      const i = timers.findIndex((x) => x.id === id);
      if (i !== -1) timers.splice(i, 1);
    },
    channel: 'canalsintetico',
    masters: scenario.masters,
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
  let inFlight = [];
  let step = 0;
  const seenSite = new Map();
  const seenAlt = new Map();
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
        seen: { site: (seenSite.get(job.variant) || []).slice(), alternative: (seenAlt.get(job.variant) || []).slice() },
        extra: processor.afterResponse ? processor.afterResponse() : undefined,
        atEnd,
      });
    }
    inFlight = still;
  };
  const runTimersUntil = async (limit) => {
    for (let fired = 0; ; fired++) {
      if (fired > MAX_TIMERS) throw new Error('demasiados temporizadores');
      let next = null;
      for (const timer of timers) if (timer.due <= limit && (!next || timer.due < next.due || (timer.due === next.due && timer.id < next.id))) next = timer;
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
      const entry = { text: ev.text, at: ev.t, file: ev.file };
      cache.set(ev.variant, entry);
      remember(seenAlt, ev.variant, ev.text);
      const list = waiters.get(ev.variant) || [];
      waiters.delete(ev.variant);
      for (const wake of list) wake(entry);
    } else if (ev.kind === 'site') {
      remember(seenSite, ev.variant, ev.text);
      const job = { step: step++, request: ev.file ?? `${ev.variant}@${ev.t}`, variant: ev.variant, t: ev.t, site: ev.text, done: false };
      Promise.resolve()
        .then(() => processor.process(ev.text, { variant: ev.variant, file: job.request, t: ev.t }))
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
    } else throw new Error(`evento desconocido: ${ev.kind}`);
    await settle();
    collect();
  }
  await runTimersUntil(clock + drainS);
  for (const list of waiters.values()) for (const wake of list) wake(null);
  waiters.clear();
  await settle();
  collect(true);
  if (inFlight.length > 0) throw new Error(`${inFlight.length} respuestas sin entregar`);
  return { responses };
}

// ---- escenarios sintéticos -------------------------------------------------

const HOST = 'https://000000000000.j.cloudfront.hls.ttvnw.net/v1/segment/';
const BASE_PDT = Date.parse('2026-10-04T22:00:00.000Z');
const SEG_S = 2;
/** Índice del primer instante: el g es G0 + índice. */
const FIRST = 100;
const G0 = 5000;
const pad = (i) => String(i).padStart(4, '0');
const pdt = (i) => new Date(BASE_PDT + i * SEG_S * 1000).toISOString();

/** Lista maestra site con estas variantes. */
export function synthMaster(variants, origin = 'site') {
  const lines = ['#EXTM3U'];
  for (const v of variants) {
    lines.push(`#EXT-X-STREAM-INF:BANDWIDTH=1000000,RESOLUTION=1280x720,CODECS="avc1.4D401F,mp4a.40.2",FRAME-RATE=60.000,STABLE-VARIANT-ID="${v}",IVS-NAME="${v}"`);
    lines.push(`https://pop00.playlist.ttvnw.net/v1/playlist/REDACTED-${origin}-${v}.m3u8`);
  }
  return `${lines.join('\n')}\n`;
}

/**
 * Lista de la alternativa limpia con borde en el índice `n`.
 * @param {string} variant
 * @param {number} n
 * @param {{fmp4?:boolean, poisoned?:boolean, size?:number}} [o]
 */
export function synthEmbed(variant, n, { fmp4 = false, poisoned = false, size = 14 } = {}) {
  const first = Math.max(0, n - size + 1);
  const ext = fmp4 ? 'mp4' : 'ts';
  const lines = ['#EXTM3U', `#EXT-X-VERSION:${fmp4 ? 6 : 3}`, '#EXT-X-TARGETDURATION:6', `#EXT-X-MEDIA-SEQUENCE:${G0 + first}`, `#EXT-X-TWITCH-LIVE-SEQUENCE:${G0 + first}`];
  if (fmp4) lines.push(`#EXT-X-MAP:URI="${HOST}REDACTED-embed-${variant}-t9000.mp4"`);
  for (let i = first; i <= n; i++) {
    const ad = poisoned && i === n;
    if (ad) lines.push(`#EXT-X-DATERANGE:ID="stitched-ad-${i}",CLASS="twitch-stitched-ad",START-DATE="${pdt(i)}",DURATION=2.000`);
    lines.push(`#EXT-X-PROGRAM-DATE-TIME:${pdt(i)}`, `#EXTINF:2.000,${ad ? 'Amazon|1' : 'live'}`, `${HOST}REDACTED-embed-${variant}-${ad ? 'ad' : 't'}${pad(i)}.${ext}`);
  }
  if (!poisoned) for (const k of [1, 2]) lines.push(`#EXT-X-TWITCH-PREFETCH:${HOST}REDACTED-embed-${variant}-t${pad(n + k)}.${ext}`);
  return `${lines.join('\n')}\n`;
}

/**
 * Lista site con borde en `n`. `ads`: intervalos de índices [from, to).
 * @param {string} variant
 * @param {number} n
 * @param {{ads?:Array<{from:number,to:number}>, fmp4?:boolean, size?:number, localBase?:number}} [o]
 */
export function synthSite(variant, n, { ads = [], fmp4 = false, size = 15, localBase = 0, from = 0 } = {}) {
  const first = Math.max(from, n - size + 1);
  const ext = fmp4 ? 'mp4' : 'ts';
  const podOf = (i) => ads.find((a) => i >= a.from && i < a.to);
  const isAd = (i) => Boolean(podOf(i));
  const lines = ['#EXTM3U', `#EXT-X-VERSION:${fmp4 ? 6 : 3}`, '#EXT-X-TARGETDURATION:5', `#EXT-X-MEDIA-SEQUENCE:${localBase + first}`];
  if (isAd(first)) lines.push('#EXT-X-START:TIME-OFFSET=0.000');
  for (let i = first; i <= n; i++) {
    const ad = isAd(i);
    const startsAd = ad && (i === first || !isAd(i - 1));
    const endsAd = !ad && i > first && isAd(i - 1);
    if (startsAd) {
      const pod = podOf(i);
      if (i > first) lines.push('#EXT-X-DISCONTINUITY');
      lines.push(`#EXT-X-DATERANGE:ID="stitched-ad-${pod.from}",CLASS="twitch-stitched-ad",START-DATE="${pdt(pod.from)}",DURATION=${((pod.to - pod.from) * SEG_S).toFixed(3)},X-TV-TWITCH-AD-ROLL-TYPE="MIDROLL"`);
      lines.push(`#EXT-X-DATERANGE:ID="source-${pod.from}",CLASS="twitch-stream-source",START-DATE="${pdt(pod.from)}",END-ON-NEXT=YES,X-TV-TWITCH-STREAM-SOURCE="Amazon|1"`);
      if (fmp4) lines.push(`#EXT-X-MAP:URI="${HOST}REDACTED-site-${variant}-ad9000.mp4"`);
    }
    if (endsAd) {
      lines.push('#EXT-X-DISCONTINUITY', `#EXT-X-TWITCH-LIVE-SEQUENCE:${G0 + i}`);
      if (fmp4) lines.push(`#EXT-X-MAP:URI="${HOST}REDACTED-site-${variant}-t9000.mp4"`);
    }
    if (i === first && !ad) {
      lines.push(`#EXT-X-TWITCH-LIVE-SEQUENCE:${G0 + i}`);
      if (fmp4) lines.push(`#EXT-X-MAP:URI="${HOST}REDACTED-site-${variant}-t9000.mp4"`);
    }
    lines.push(`#EXT-X-PROGRAM-DATE-TIME:${pdt(i)}`, `#EXTINF:2.000,${ad ? 'Amazon|1' : 'live'}`, `${HOST}REDACTED-site-${variant}-${ad ? 'ad' : 't'}${pad(i)}.${ext}`);
  }
  if (!isAd(n) && !isAd(n + 1)) for (const k of [1, 2]) if (!isAd(n + k)) lines.push(`#EXT-X-TWITCH-PREFETCH:${HOST}REDACTED-site-${variant}-t${pad(n + k)}.${ext}`);
  return `${lines.join('\n')}\n`;
}

/**
 * Escenario sintético: el reproductor pide cada 2 s (o con `requestEvery`) la
 * variante que diga `variantAt(t)`; la alternativa se refresca cada 2 s con
 * `altLagS` de retraso. Los anuncios se dan en segundos de directo.
 *
 * @param {Object} o
 * @param {string[]} [o.variants]
 * @param {(t:number) => string} [o.variantAt]
 * @param {number} [o.durationS]
 * @param {Array<{fromS:number, toS:number}>} [o.ads]
 * @param {number} [o.altLagS]
 * @param {number} [o.altFromS]   Desde cuándo responde la alternativa (frío).
 * @param {'ok'|'absent'|'poisoned'} [o.alt]
 * @param {boolean} [o.fmp4]
 * @param {number} [o.startS]
 * @param {number} [o.requestEvery]
 */
export function synthScenario({
  variants = ['720p60'],
  variantAt = () => variants[0],
  durationS = 60,
  ads = [],
  altLagS = 0.6,
  altFromS = 0,
  alt = 'ok',
  fmp4 = false,
  startS = 4,
  requestEvery = 2,
} = {}) {
  const adIdx = ads.map((a) => ({ from: FIRST + Math.round(a.fromS / SEG_S), to: FIRST + Math.round(a.toS / SEG_S) }));
  // Con un pre-roll (anuncio desde el segundo 0), la sesión site empieza con él:
  // su ventana no trae directo anterior.
  const from = adIdx.length > 0 && adIdx[0].from === FIRST ? FIRST : 0;
  const events = [];
  for (let t = startS; t <= durationS + 1e-9; t = Math.round((t + requestEvery) * 1000) / 1000) {
    const variant = variantAt(t);
    const n = FIRST + Math.floor(t / SEG_S);
    events.push({ t, kind: 'site', variant, text: synthSite(variant, n, { ads: adIdx, fmp4, from }) });
  }
  if (alt !== 'absent') {
    for (let j = 0; j * SEG_S + altLagS <= durationS; j++) {
      const t = Math.round((j * SEG_S + altLagS) * 1000) / 1000;
      if (t < altFromS) continue;
      for (const variant of variants) events.push({ t, kind: 'embed', variant, text: synthEmbed(variant, FIRST + j, { fmp4, poisoned: alt === 'poisoned' }) });
    }
  }
  // A igual instante, la alternativa llega antes que la petición.
  events.sort((a, b) => a.t - b.t || (a.kind === 'embed' ? -1 : 1));
  return { masters: { site: synthMaster(variants) }, events };
}

// ---- series reales -----------------------------------------------------------

const stripComments = (raw) =>
  raw
    .split('\n')
    .filter((line) => !line.startsWith('# '))
    .join('\n');

/**
 * Lee una serie `twitch-seq-*` y ordena sus sondeos. Si la cabecera trae el
 * instante (`t=+… s`), se usa; si no, se intercalan por número de archivo,
 * cada embed 0,5 s antes que su site, con `stepS` entre pares.
 *
 * @param {string} name
 * @param {{stepS?:number}} [o]
 */
export function loadSeries(name, { stepS = 8 } = {}) {
  const dir = join(FIXTURES, name);
  const files = readdirSync(dir).filter((f) => f.endsWith('.m3u8')).sort();
  const items = files.map((file) => {
    const raw = readFileSync(join(dir, file), 'utf8');
    const t = /t=\+([0-9.]+) s/.exec(raw);
    const [, kind, num] = /^(site|embed)-(\d+)\.m3u8$/.exec(file);
    return { file, kind, num: Number(num), t: t ? Number(t[1]) : null, text: stripComments(raw) };
  });
  const timed = items.every((x) => x.t !== null);
  if (!timed) {
    for (const x of items) x.t = x.num * stepS + (x.kind === 'embed' ? 0.5 : 1);
  }
  return { name, timed, items: items.sort((a, b) => a.t - b.t || (a.kind === 'embed' ? -1 : 1)) };
}

/** Bloques de segmento de una lista embed (sin DATERANGE), con su g = MEDIA-SEQUENCE + índice. */
function embedSegments(text) {
  const lines = text.split('\n');
  let ms = 0;
  let td = 6;
  let block = [];
  const segs = [];
  const prefetch = [];
  let sawSeg = false;
  for (const line of lines) {
    if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) ms = Number(line.slice(22));
    else if (line.startsWith('#EXT-X-TARGETDURATION:')) td = Number(line.slice(22));
    else if (line.startsWith('#EXT-X-PROGRAM-DATE-TIME:') || line.startsWith('#EXTINF:')) block.push(line);
    else if (line.startsWith('#EXT-X-TWITCH-PREFETCH:')) prefetch.push(line);
    else if (line !== '' && !line.startsWith('#')) {
      const duration = Number(/#EXTINF:([0-9.]+)/.exec(block.join('\n'))?.[1] ?? 2);
      segs.push({ g: ms + segs.length, lines: block, uri: line, duration });
      block = [];
      sawSeg = true;
    } else if (line.startsWith('#EXT-X-DISCONTINUITY') && sawSeg) block.push('#EXT-X-DISCONTINUITY');
  }
  return { segs, prefetch, td, edge: segs.length ? segs[segs.length - 1].g : null };
}

/**
 * Reconstruye la alternativa a la cadencia de un refresco cada 2 s a
 * partir de los sondeos embed, que en las series llegan cada 5-12 s: cada g
 * se da por publicado cuando pasó a ser el borde, estimado con lo que trae
 * detrás en el primer sondeo que lo contiene (y nunca antes del sondeo
 * anterior). Todas las líneas salen de los sondeos reales.
 *
 * @param {Array<{t:number, text:string}>} probes Sondeos embed, en orden.
 * @param {string} variant
 * @returns {Array<{t:number, kind:'embed', variant:string, text:string}>}
 */
export function reconstructAlternative(probes, variant) {
  const known = new Map();
  const prefetchLines = new Map();
  let prevT = -Infinity;
  let td = 6;
  for (const probe of probes) {
    const { segs, prefetch, td: t } = embedSegments(probe.text);
    td = Math.max(td, t);
    let after = 0;
    for (let i = segs.length - 1; i >= 0; i--) {
      const seg = segs[i];
      if (!known.has(seg.g)) known.set(seg.g, { ...seg, at: Math.max(prevT, probe.t - after) });
      after += seg.duration;
    }
    const edge = segs.length ? segs[segs.length - 1].g : null;
    prefetch.forEach((line, k) => {
      if (edge !== null && !prefetchLines.has(edge + 1 + k)) prefetchLines.set(edge + 1 + k, line);
    });
    prevT = probe.t;
  }
  const size = Math.max(...probes.map((p) => embedSegments(p.text).segs.length));
  const byTime = [...known.values()].sort((a, b) => a.at - b.at || a.g - b.g);
  const events = [];
  const published = [];
  for (const seg of byTime) {
    published.push(seg);
    published.sort((a, b) => a.g - b.g);
    const window = published.slice(-size);
    if (window.length < Math.min(3, size)) continue;
    // Solo listas contiguas: si falta un g por medio, se espera a tenerlo.
    if (window.some((s, i) => i > 0 && s.g !== window[i - 1].g + 1)) continue;
    const edge = window[window.length - 1].g;
    const lines = ['#EXTM3U', '#EXT-X-VERSION:3', `#EXT-X-TARGETDURATION:${td}`, `#EXT-X-MEDIA-SEQUENCE:${window[0].g}`, `#EXT-X-TWITCH-LIVE-SEQUENCE:${window[0].g}`];
    for (const s of window) lines.push(...s.lines.filter((l) => !l.startsWith('#EXT-X-DISCONTINUITY')), s.uri);
    // Las PREFETCH son posicionales (borde + 1 + k): solo seguidas desde el borde.
    for (const k of [1, 2]) {
      if (!prefetchLines.has(edge + k)) break;
      lines.push(prefetchLines.get(edge + k));
    }
    const t = Math.round(seg.at * 1000) / 1000;
    const last = events[events.length - 1];
    const text = `${lines.join('\n')}\n`;
    if (last && last.t === t) last.text = text;
    else events.push({ t, kind: 'embed', variant, text });
  }
  return events;
}

/**
 * Escenario de una serie: los sondeos site como peticiones del reproductor y
 * la alternativa reconstruida (o los sondeos embed tal cual con `raw`).
 */
export function seriesScenario(name, { variant = '1080p60', raw = false, stepS } = {}) {
  const series = loadSeries(name, { stepS });
  const probes = series.items.filter((x) => x.kind === 'embed');
  const embedEvents = raw ? probes.map((p) => ({ t: p.t, kind: 'embed', variant, text: p.text, file: p.file })) : reconstructAlternative(probes, variant);
  const siteEvents = series.items.filter((x) => x.kind === 'site').map((x) => ({ t: x.t, kind: 'site', variant, text: x.text, file: x.file }));
  const events = [...embedEvents, ...siteEvents].sort((a, b) => a.t - b.t || (a.kind === 'embed' ? -1 : 1));
  return { series, scenario: { masters: { site: synthMaster([variant]) }, events } };
}

/** Claves (último tramo de la ruta) de las entradas de anuncio según las etiquetas de verdad. */
export function adKeysOf(name) {
  const labels = JSON.parse(readFileSync(join(FIXTURES, 'etiquetas', `${name}.json`), 'utf8'));
  const keys = new Set();
  for (const list of Object.values(labels.listas)) {
    for (const e of list.entradas || []) {
      const verdict = e.etiqueta === 'dudosa' ? e.propuesta : e.etiqueta;
      if (verdict === 'anuncio') keys.add(e.clave);
    }
  }
  return keys;
}

const keyOfUri = (uri) => uri.split('?')[0].split('/').pop();

/** g de cada URI de las fuentes, con lectores propios (embed: MS + índice; site: LIVE-SEQUENCE posicional). */
function gIndex(responses) {
  const index = new Map();
  const put = (uri, g) => {
    if (index.has(uri) && index.get(uri) !== g) index.set(uri, null);
    else if (!index.has(uri)) index.set(uri, g);
  };
  const texts = new Map();
  for (const r of responses) {
    for (const t of r.seen.site) texts.set(t, false);
    for (const t of r.seen.alternative) texts.set(t, true);
  }
  for (const [text, isEmbedLike] of texts) {
    const lines = text.split('\n');
    let ms = 0;
    let cur = null;
    let idx = 0;
    let title = 'live';
    for (const line of lines) {
      if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) ms = Number(line.slice(22));
      else if (line.startsWith('#EXT-X-TWITCH-LIVE-SEQUENCE:')) {
        const v = Number(line.slice(28));
        cur = v > 0 ? v : null;
      } else if (line.startsWith('#EXTINF:')) title = line.slice(line.indexOf(',') + 1);
      else if (line !== '' && !line.startsWith('#')) {
        if (title !== 'live') cur = null;
        else if (isEmbedLike) put(line, ms + idx);
        else if (cur !== null) put(line, cur++);
        idx++;
      }
    }
  }
  return index;
}

/**
 * Comprobación de una serie: lo que se puede afirmar sin la nomenclatura del
 * replay.
 *  - `monotonia`: la MEDIA-SEQUENCE nunca baja;
 *  - `uri-ajena`: toda URI (segmento, PREFETCH o MAP) está en alguna lista
 *    site pedida o alternativa recibida hasta la entrega;
 *  - `anuncio`: título distinto de `live`, clave de anuncio según las
 *    etiquetas de verdad (segmento o PREFETCH), DATERANGE de anuncio o
 *    etiquetas colgando (salvo `allowAds`);
 *  - `contenido`: un mismo out con dos URIs o dos g distintos;
 *  - `hueco`: dos segmentos seguidos con g no consecutivos y sin DISCONTINUITY;
 *  - `cc`: con DS en las dos, cambia el cc de un out que sigue en la ventana.
 * Devuelve también los out en los que se publicó una DISCONTINUITY (cada
 * cambio de fuente lleva una).
 *
 * @param {Array<Object>} responses
 * @param {{adKeys?:Set<string>, allowAds?:boolean}} [o]
 */
export function checkSeries(responses, { adKeys = new Set(), allowAds = false } = {}) {
  const gOf = gIndex(responses);
  const violations = [];
  const add = (code, r, detail) => violations.push({ code, step: r.step, detail });
  const outUri = new Map();
  const discOuts = new Set();
  const prevBy = new Map();
  const variantOutUri = new Map();
  const variantDisc = new Map();
  for (const r of responses) {
    if (!variantOutUri.has(r.variant)) {
      variantOutUri.set(r.variant, new Map());
      variantDisc.set(r.variant, new Set());
    }
    const mine = variantOutUri.get(r.variant);
    const mineDisc = variantDisc.get(r.variant);
    const lines = r.text.split('\n');
    let ms = 0;
    let ds = null;
    const segs = [];
    let pending = { title: '', disc: false };
    const prefetch = [];
    const maps = [];
    const dateRanges = [];
    let dangling = [];
    for (const line of lines) {
      if (line === '') continue;
      if (!line.startsWith('#')) {
        segs.push({ ...pending, uri: line });
        pending = { title: '', disc: false };
        dangling = [];
        continue;
      }
      if (segs.length > 0 && !line.startsWith('#EXT-X-TWITCH-PREFETCH:')) dangling.push(line);
      if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) ms = Number(line.slice(22));
      else if (line.startsWith('#EXT-X-DISCONTINUITY-SEQUENCE:')) ds = Number(line.slice(30));
      else if (line === '#EXT-X-DISCONTINUITY') pending.disc = true;
      else if (line.startsWith('#EXTINF:')) pending.title = line.slice(line.indexOf(',') + 1);
      else if (line.startsWith('#EXT-X-TWITCH-PREFETCH:')) prefetch.push(line.slice(23));
      else if (line.startsWith('#EXT-X-MAP:')) maps.push(/URI="([^"]*)"/.exec(line)?.[1]);
      else if (line.startsWith('#EXT-X-DATERANGE:')) dateRanges.push(line);
    }
    const known = new Set();
    for (const text of [...r.seen.site, ...r.seen.alternative]) {
      for (const line of text.split('\n')) {
        if (line !== '' && !line.startsWith('#')) known.add(line);
        else if (line.startsWith('#EXT-X-TWITCH-PREFETCH:')) known.add(line.slice(23));
        else if (line.startsWith('#EXT-X-MAP:')) known.add(/URI="([^"]*)"/.exec(line)?.[1]);
      }
    }
    for (const uri of [...segs.map((s) => s.uri), ...prefetch, ...maps]) if (!known.has(uri)) add('uri-ajena', r, keyOfUri(uri));
    if (segs.length === 0) add('vacia', r, '');
    if (!allowAds) {
      for (const s of segs) if (s.title !== 'live' || adKeys.has(keyOfUri(s.uri))) add('anuncio', r, `${s.title} ${keyOfUri(s.uri)}`);
      for (const p of prefetch) if (adKeys.has(keyOfUri(p))) add('anuncio', r, `PREFETCH ${keyOfUri(p)}`);
      for (const dr of dateRanges) if (/twitch-stitched-ad|twitch-maf-ad|twitch-ad-quartile/.test(dr) || /STREAM-SOURCE="(?!live")/.test(dr)) add('anuncio', r, 'DATERANGE');
      if (dangling.length > 0) add('anuncio', r, `colgando: ${dangling.join(' ')}`);
    }
    const prev = prevBy.get(r.variant);
    if (prev && ms < prev.ms) add('monotonia', r, `${prev.ms} → ${ms}`);
    let cc = ds ?? 0;
    const ccOf = new Map();
    segs.forEach((s, i) => {
      const out = ms + i;
      if (s.disc) {
        cc++;
        discOuts.add(out);
        mineDisc.add(out);
      }
      if (!mine.has(out)) mine.set(out, s.uri);
      ccOf.set(out, cc);
      const known = outUri.get(out);
      if (known === undefined) outUri.set(out, s.uri);
      else if (known !== s.uri) {
        const g1 = gOf.get(known);
        const g2 = gOf.get(s.uri);
        if (g1 == null || g2 == null || g1 !== g2) add('contenido', r, `out ${out}: ${keyOfUri(known)} → ${keyOfUri(s.uri)}`);
      }
      if (i > 0 && !s.disc) {
        const a = gOf.get(segs[i - 1].uri);
        const b = gOf.get(s.uri);
        if (a != null && b != null && b !== a + 1) add('hueco', r, `g ${a} → ${b} sin DISCONTINUITY`);
      }
    });
    if (prev && prev.ds !== null && ds !== null) {
      for (const [out, c] of ccOf) if (prev.cc.has(out) && prev.cc.get(out) !== c) add('cc', r, `out ${out}`);
    }
    prevBy.set(r.variant, { ms, ds, cc: ccOf });
  }
  // Cambios de fuente, por variante: out cuyo origen (site o embed, por el
  // nombre saneado) no es el del out anterior de la misma variante. Cada uno
  // tiene que llevar su DISCONTINUITY.
  const originOf = (uri) => /REDACTED-(site|embed)-/.exec(uri)?.[1] ?? null;
  const switches = new Set();
  for (const [variant, map] of variantOutUri) {
    const outs = [...map.keys()].sort((a, b) => a - b);
    for (let i = 1; i < outs.length; i++) {
      const out = outs[i];
      if (outs[i - 1] !== out - 1 || originOf(map.get(out)) === originOf(map.get(out - 1))) continue;
      switches.add(out);
      if (!variantDisc.get(variant)?.has(out)) violations.push({ code: 'cambio-sin-discontinuidad', step: null, detail: `${variant} out ${out}` });
    }
  }
  return { violations, discOuts: [...discOuts].sort((a, b) => a - b), switches: [...switches].sort((a, b) => a - b) };
}
