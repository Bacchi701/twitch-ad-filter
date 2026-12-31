/**
 * Verificador de invariantes sobre las respuestas de un
 * replay (`tests/unit/helpers/replay.mjs`). Vive en las pruebas a propósito: no
 * comparte código con `src/` (tiene su propio lector de listas) para que un
 * error del procesador no se cuele también en quien lo juzga.
 *
 * Identidad de un segmento: los fixtures saneados nombran cada segmento
 * `REDACTED-<origen>-<variante>-tNNNN`, con el mismo `tNNNN` para el mismo
 * instante en cualquier variante y origen; `adNNNN` es anuncio.
 *
 * Lectura de cada invariante (la de `defaults` en
 * `tests/fixtures/twitch-replay-preroll-frio/violaciones-esperadas.json`, con la
 * holgura de R3-04 en la cabeza de (a)):
 *  - a.cabeza: lo que sale por la cabeza entre dos respuestas de la misma
 *    variante dura más que el tiempo transcurrido más la mayor EXTINF de la
 *    lista entregada.
 *  - a.borde: el borde avanza más que el tiempo transcurrido más la
 *    TARGETDURATION de la lista entregada (lectura como ritmo).
 *  - a.frio: la primera respuesta de la sesión deja su borde más de una EXTINF
 *    (la mayor de la fuente) por detrás del borde de la lista de la que sale.
 *  - b.primera-respuesta: la primera respuesta de una variante trae URIs que no
 *    están en sus fuentes (como c.uri-ajena). El estado heredado se comprueba
 *    aparte, con el contrafactual (`differentialSteps`).
 *  - c.uri-ajena: alguna URI (segmento, PREFETCH o MAP) no está en ninguna
 *    lista site-V pedida ni en ninguna alternativa-V recibida hasta la entrega
 *    (pertenencia, no el nombre del archivo).
 *  - d.contenido: un mismo out apunta a dos instantes distintos en dos
 *    respuestas (de cualquier variante). d.monotonia: la MEDIA-SEQUENCE baja
 *    respecto de la respuesta anterior de la misma variante. d.vuelve: vuelve
 *    a la ventana un out que había salido en la respuesta anterior.
 *  - d-prima.cc-cambia: el cc de un out que sigue en la ventana cambia.
 *    d-prima.ds-sube-sin-salida: la DS sube sin que salga una DISCONTINUITY.
 *  - e.hueco-publicado: entre la respuesta anterior y esta, o dentro de esta,
 *    falta contenido sin una DISCONTINUITY declarada.
 *  - I7.anuncio: segmento con título distinto de `live`, URI de anuncio,
 *    DATERANGE de anuncio o etiquetas colgando al final.
 *
 * Fuera de §3.3 (claves aparte en `summarize`, `EXTRA`): casi todas las
 * cláusulas de §3.3 son cotas superiores o comparan con la respuesta
 * anterior, así que una salida vacía o congelada las cumple. La vivacidad lo
 * impide:
 *  - viva.vacia: la respuesta no trae ningún segmento;
 *  - viva.borde: hay una alternativa limpia de esa variante en caché y el borde
 *    publicado queda más de una EXTINF (la mayor de la alternativa) + 0,1 s por
 *    detrás del suyo. Es a.frio aplicada a todas las respuestas.
 * Y una de etiquetas:
 *  - etiquetas.ext-x-start: la respuesta lleva EXT-X-START y algún segmento
 *    que no es de las listas site de su variante. Con TIME-OFFSET=0 el
 *    reproductor arranca por lo más antiguo de la ventana (unos 26 s por
 *    detrás en el frío de C1); en sustitución no se publica nunca.
 */

import { runReplay } from './replay.mjs';

/** Tolerancia de los PDT para decidir si dos segmentos son contiguos (s). */
const CONTIGUITY_TOLERANCE_S = 0.1;

const NAME = /REDACTED-(site|embed)-([^-/.]+)-((?:t|ad)\d+)/;
const PREFETCH_NAME = /REDACTED-prefetch-(\d+)\.ts/;
const AD_DATERANGE_CLASSES = ['twitch-stitched-ad', 'twitch-maf-ad', 'twitch-ad-quartile'];

/**
 * @param {string} uri
 * @returns {{short:string, origin:string, variant:string, id:string}|null}
 */
export function segmentName(uri) {
  // Las PREFETCH de directo de las alternativas se sanearon sin variante ni
  // instante (`REDACTED-prefetch-NNNN`): solo salen en listas embed limpias.
  const prefetch = PREFETCH_NAME.exec(uri);
  if (prefetch) return { short: `prefetch-${prefetch[1]}`, origin: 'embed', variant: '', id: `prefetch-${prefetch[1]}` };
  const m = NAME.exec(uri);
  if (!m) return null;
  const [, origin, variant, pos] = m;
  // El mismo tNNNN es el mismo instante en cualquier variante y origen; un
  // anuncio solo es igual a sí mismo.
  const id = pos.startsWith('t') ? pos : `${origin}-${variant}-${pos}`;
  return { short: `${origin}-${variant}-${pos}`, origin, variant, id };
}

/**
 * Lector mínimo de una lista de medios, independiente de `src/core/m3u8.js`.
 * @param {string} text
 */
export function readPlaylist(text) {
  const lines = text.split('\n').map((l) => l.replace(/\r$/, ''));
  const list = {
    mediaSequence: 0,
    discontinuitySequence: 0,
    targetDuration: 0,
    segments: [],
    prefetch: [],
    maps: [],
    dateRanges: [],
    dangling: [],
    start: '',
  };
  let pending = { duration: 0, title: '', pdt: 0, discontinuity: false };
  let sawSegment = false;
  for (const line of lines) {
    if (line === '') continue;
    if (!line.startsWith('#')) {
      list.segments.push({ ...pending, uri: line, name: segmentName(line) });
      pending = { duration: 0, title: '', pdt: 0, discontinuity: false };
      list.dangling = [];
      sawSegment = true;
      continue;
    }
    if (sawSegment && line !== '#EXT-X-ENDLIST') list.dangling.push(line);
    if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) list.mediaSequence = Number(line.slice(22));
    else if (line.startsWith('#EXT-X-DISCONTINUITY-SEQUENCE:')) list.discontinuitySequence = Number(line.slice(30));
    else if (line === '#EXT-X-DISCONTINUITY') pending.discontinuity = true;
    else if (line.startsWith('#EXT-X-TARGETDURATION:')) list.targetDuration = Number(line.slice(22));
    else if (line.startsWith('#EXT-X-PROGRAM-DATE-TIME:')) pending.pdt = Date.parse(line.slice(25)) / 1000;
    else if (line.startsWith('#EXTINF:')) {
      const body = line.slice(8);
      const comma = body.indexOf(',');
      pending.duration = Number(comma === -1 ? body : body.slice(0, comma));
      pending.title = comma === -1 ? '' : body.slice(comma + 1);
    } else if (line.startsWith('#EXT-X-TWITCH-PREFETCH:')) list.prefetch.push(line.slice(23));
    else if (line.startsWith('#EXT-X-MAP:')) {
      const m = /URI="([^"]*)"/.exec(line);
      if (m) list.maps.push(m[1]);
    } else if (line.startsWith('#EXT-X-DATERANGE:')) list.dateRanges.push(line);
    else if (line.startsWith('#EXT-X-START:')) list.start = line;
  }
  // Las PREFETCH de directo al final son la cola legítima de una lista limpia.
  list.dangling = list.dangling.filter((l) => !(l.startsWith('#EXT-X-TWITCH-PREFETCH:') && isLiveUri(l)));
  let cc = list.discontinuitySequence;
  list.segments.forEach((seg, i) => {
    if (seg.discontinuity) cc++;
    seg.out = list.mediaSequence + i;
    seg.cc = cc;
  });
  return list;
}

/**
 * Un nombre que no se reconoce no cuenta como directo: en estos fixtures todo
 * segmento de directo está catalogado.
 * @param {string} uri
 */
function isLiveUri(uri) {
  const name = segmentName(uri);
  return Boolean(name) && !name.id.includes('-ad');
}

/** URIs de segmentos, PREFETCH y MAP de una lista ya leída. */
const urisOf = (list) => [...list.segments.map((s) => s.uri), ...list.prefetch, ...list.maps];

/**
 * Todas las URIs de las fuentes de la variante de una respuesta: las listas
 * site pedidas y las alternativas recibidas hasta su entrega (`seen`, del
 * arnés) o, en un caso construido sin `seen`, su `site` y su `alternative`.
 * @param {{seen?:{site:string[], alternative:string[]}, site?:string, alternative?:string|null}} r
 */
function knownUris(r) {
  const texts = r.seen ? [...r.seen.site, ...r.seen.alternative] : [r.site, r.alternative];
  const known = new Set();
  for (const text of texts) if (text) for (const uri of urisOf(readPlaylist(text))) known.add(uri);
  return known;
}

/**
 * Lo que hace que una lista lleve anuncio según I7.
 * @param {ReturnType<typeof readPlaylist>} list
 * @returns {string[]}
 */
function adFindings(list) {
  const found = [];
  for (const seg of list.segments) {
    if (seg.title !== 'live') found.push(`segmento con título «${seg.title}»: ${seg.name?.short ?? seg.uri}`);
    else if (!isLiveUri(seg.uri)) found.push(`URI de anuncio o sin catalogar: ${seg.name?.short ?? seg.uri}`);
  }
  for (const uri of [...list.prefetch, ...list.maps]) {
    if (!isLiveUri(uri)) found.push(`PREFETCH o MAP de anuncio: ${segmentName(uri)?.short ?? uri}`);
  }
  for (const dr of list.dateRanges) {
    const cls = /CLASS="([^"]*)"/.exec(dr)?.[1] ?? '';
    const src = /X-TV-TWITCH-STREAM-SOURCE="([^"]*)"/.exec(dr)?.[1];
    if (AD_DATERANGE_CLASSES.includes(cls) || (src !== undefined && src !== 'live')) {
      found.push(`DATERANGE de anuncio (${cls})`);
    }
  }
  if (list.dangling.length > 0) found.push(`etiquetas colgando: ${list.dangling.join(' ')}`);
  return found;
}

const end = (seg) => seg.pdt + seg.duration;
const sum = (segs) => segs.reduce((acc, s) => acc + s.duration, 0);
const round = (x) => Math.round(x * 1000) / 1000;

/**
 * @param {Array<{step:number, variant:string, at:number, text:string, alternative:string|null, site:string}>} responses
 *   En orden de entrega.
 * @returns {Array<{invariant:string, clause:string, step:number, variant:string, detail:string}>}
 */
export function verifyReplay(responses) {
  const violations = [];
  const add = (invariant, clause, r, detail) =>
    violations.push({ invariant, clause, step: r.step, variant: r.variant, detail });

  /** @type {Map<string, {r:Object, list:Object}>} */
  const previous = new Map();
  /** @type {Map<number, string>} out -> identidad */
  const contentOf = new Map();
  let first = true;

  for (const r of responses) {
    const list = readPlaylist(r.text);
    const segs = list.segments;
    const prev = previous.get(r.variant);

    // I7 y aserción de seguridad.
    for (const detail of adFindings(list)) add('I7', 'anuncio', r, detail);

    // EXT-X-START: solo con segmentos de la propia lista site.
    if (list.start && segs.length > 0) {
      const siteUris = knownUris({ seen: { site: r.seen ? r.seen.site : [r.site], alternative: [] } });
      const substituted = segs.filter((s) => !siteUris.has(s.uri));
      if (substituted.length > 0) {
        add('etiquetas', 'ext-x-start', r, `${list.start} con ${substituted.length} segmentos que no son de la lista site`);
      }
    }

    // Vivacidad: algo que reproducir, cerca del borde de la alternativa limpia.
    if (segs.length === 0) add('viva', 'vacia', r, 'la respuesta no trae ningún segmento');
    else if (r.alternative) {
      const alt = readPlaylist(r.alternative);
      if (alt.segments.length > 0 && adFindings(alt).length === 0) {
        const lag = end(alt.segments[alt.segments.length - 1]) - end(segs[segs.length - 1]);
        const slack = Math.max(...alt.segments.map((s) => s.duration));
        if (lag > slack + CONTIGUITY_TOLERANCE_S) {
          add('viva', 'borde', r, `el borde queda ${round(lag)} s por detrás de la alternativa limpia (holgura ${slack} s)`);
        }
      }
    }

    // (c) y (b), primera respuesta: por pertenencia a las fuentes de la variante.
    const known = knownUris(r);
    const foreign = urisOf(list).filter((u) => !known.has(u));
    if (foreign.length > 0) {
      const names = foreign.map((u) => segmentName(u)?.short ?? u);
      add('c', 'uri-ajena', r, `${foreign.length} URIs que no son de site-${r.variant} ni de la alternativa-${r.variant}: ${names.join(', ')}`);
      if (!prev) add('b', 'primera-respuesta', r, `la primera respuesta de ${r.variant} usa fuentes que no son suyas`);
    }

    // (d) contenido: el mismo out es el mismo instante en todas las respuestas.
    for (const seg of segs) {
      if (!seg.name) continue;
      const known = contentOf.get(seg.out);
      if (known === undefined) contentOf.set(seg.out, seg.name.id);
      else if (known !== seg.name.id) add('d', 'contenido', r, `el out ${seg.out} era ${known} y ahora es ${seg.name.id}`);
    }

    // (a) frío: la primera respuesta de la sesión, cerca del borde de su fuente.
    if (first && segs.length > 0) {
      const last = segs[segs.length - 1];
      const sourceText = last.name?.origin === 'site' ? r.site : r.alternative;
      const source = sourceText ? readPlaylist(sourceText) : null;
      if (source && source.segments.length > 0) {
        const sourceEdge = end(source.segments[source.segments.length - 1]);
        const lag = sourceEdge - end(last);
        const slack = Math.max(...source.segments.map((s) => s.duration));
        if (lag > slack + CONTIGUITY_TOLERANCE_S) {
          add('a', 'frio', r, `en frío publica ${round(lag)} s por detrás del borde de su fuente (holgura ${slack} s)`);
        }
      }
    }
    if (segs.length > 0) first = false;

    if (prev) {
      const p = prev.list;
      const elapsed = r.at - prev.r.at;

      // (a) cabeza, con la holgura de R3-04.
      const leftHead = p.segments.filter((s) => s.out < list.mediaSequence);
      const slack = segs.length > 0 ? Math.max(...segs.map((s) => s.duration)) : 0;
      if (sum(leftHead) > elapsed + slack + 1e-9) {
        add('a', 'cabeza', r, `salen ${leftHead.length} segmentos (${round(sum(leftHead))} s) en ${round(elapsed)} s`);
      }
      // (a) borde, como ritmo.
      if (segs.length > 0 && p.segments.length > 0) {
        const advance = end(segs[segs.length - 1]) - end(p.segments[p.segments.length - 1]);
        if (advance > elapsed + list.targetDuration + 1e-9) {
          add('a', 'borde', r, `el borde avanza ${round(advance)} s en ${round(elapsed)} s`);
        }
      }

      // (d) monotonía y retorno, frente a la respuesta anterior de la variante.
      if (list.mediaSequence < p.mediaSequence) {
        add('d', 'monotonia', r, `MEDIA-SEQUENCE ${p.mediaSequence} → ${list.mediaSequence}`);
      }
      const back = segs.filter((s) => s.out < p.mediaSequence);
      if (back.length > 0) add('d', 'vuelve', r, `vuelven los outs ${back.map((s) => s.out).join(', ')}`);

      // (d') cc estable y DS que solo sube por lo que sale.
      const ccBefore = new Map(p.segments.map((s) => [s.out, s.cc]));
      const changed = segs.filter((s) => ccBefore.has(s.out) && ccBefore.get(s.out) !== s.cc);
      if (changed.length > 0) {
        add('d-prima', 'cc-cambia', r, `cambia el cc de los outs ${changed.map((s) => s.out).join(', ')}`);
      }
      if (list.discontinuitySequence > p.discontinuitySequence && !leftHead.some((s) => s.discontinuity)) {
        add('d-prima', 'ds-sube-sin-salida', r, `la DS sube ${p.discontinuitySequence} → ${list.discontinuitySequence} sin que salga ninguna DISCONTINUITY`);
      }

      // (e) entre respuestas: si esta empieza después de donde acabó la anterior.
      const pLast = p.segments[p.segments.length - 1];
      if (segs.length > 0 && pLast && segs[0].pdt > end(pLast) + CONTIGUITY_TOLERANCE_S && !segs[0].discontinuity) {
        add('e', 'hueco-publicado', r, `faltan ${round(segs[0].pdt - end(pLast))} s entre respuestas sin DISCONTINUITY`);
      }
    }

    // (e) dentro de la lista.
    for (let i = 1; i < segs.length; i++) {
      const gap = segs[i].pdt - end(segs[i - 1]);
      if (gap > CONTIGUITY_TOLERANCE_S && !segs[i].discontinuity) {
        add('e', 'hueco-publicado', r, `faltan ${round(gap)} s antes del out ${segs[i].out} sin DISCONTINUITY`);
      }
    }

    previous.set(r.variant, { r, list });
  }
  return violations;
}

/** Invariantes que da el verificador, en el orden de violaciones-esperadas.json. */
export const INVARIANTS = ['a', 'b', 'c', 'd', 'd-prima', 'e', 'I7'];
/** Comprobaciones que no son de §3.3 (ver la cabecera). */
export const EXTRA = ['viva', 'etiquetas'];

/**
 * Pasos con alguna violación, por invariante (los de §3.3 y los de `EXTRA`).
 * @param {ReturnType<typeof verifyReplay>} violations
 * @returns {Record<string, number[]>}
 */
export function summarize(violations) {
  const keys = [...INVARIANTS, ...EXTRA];
  const out = Object.fromEntries(keys.map((k) => [k, []]));
  for (const v of violations) if (!out[v.invariant].includes(v.step)) out[v.invariant].push(v.step);
  for (const k of keys) out[k].sort((x, y) => x - y);
  return out;
}

/**
 * Solo los invariantes de §3.3 de un resumen.
 * @param {Record<string, number[]>} summary
 */
export function onlyPlan(summary) {
  return Object.fromEntries(INVARIANTS.map((k) => [k, summary[k]]));
}

/**
 * Contrafactual de (b): pasos (del replay completo) cuya respuesta de `variant`
 * cambia al quitar los eventos de las demás variantes.
 *
 * @param {Array<{step:number, request:string, variant:string, text:string}>} full
 * @param {Array<{request:string, text:string}>} alone Replay con solo `variant`.
 * @param {string} variant
 * @returns {number[]}
 */
export function differentialSteps(full, alone, variant) {
  const byRequest = new Map(alone.map((r) => [r.request, r.text]));
  return full
    .filter((r) => r.variant === variant && byRequest.get(r.request) !== r.text)
    .map((r) => r.step)
    .sort((x, y) => x - y);
}

/**
 * Todas las violaciones de un procesador en los escenarios de un manifiesto:
 * las de `verifyReplay` más el contrafactual de (b) (`b.estado-heredado`: la
 * respuesta de una variante cambia al quitar los eventos de las demás).
 *
 * Es la comprobación de «cero violaciones» del incremento 6: con su
 * procesador, `replayViolations(manifest, createProcessor)` tiene que dar una
 * lista vacía en cada escenario.
 *
 * @param {{scenarios:Array<Object>}} manifest
 * @param {Parameters<typeof runReplay>[1]} createProcessor
 * @returns {Promise<Record<string, ReturnType<typeof verifyReplay>>>} Por id de escenario.
 */
export async function replayViolations(manifest, createProcessor) {
  const result = {};
  for (const scenario of manifest.scenarios) {
    const { responses } = await runReplay(scenario, createProcessor);
    const violations = verifyReplay(responses);
    const variants = [...new Set(scenario.events.map((e) => e.variant))];
    for (const variant of variants) {
      const others = variants.filter((v) => v !== variant);
      if (others.length === 0) continue;
      const alone = await runReplay(scenario, createProcessor, { omitVariants: others });
      for (const step of differentialSteps(responses, alone.responses, variant)) {
        violations.push({
          invariant: 'b',
          clause: 'estado-heredado',
          step,
          variant,
          detail: `la respuesta de ${variant} cambia sin los eventos de ${others.join(', ')}`,
        });
      }
    }
    result[scenario.id] = violations;
  }
  return result;
}
