/**
 * Identidad g: la secuencia global de directo de cada segmento y de cada
 * PREFETCH de una lista de medios.
 *
 * g es la única clave que sirve para alinear fuentes. Nunca se usan como
 * identidad entre fuentes el PDT (tras un anuncio coinciden 0 de 4014 pares)
 * ni la URI (en el navegador, 0 de 377): aquí no se lee ninguno de los dos
 * para numerar, y la URI solo sirve de ruta dentro de UNA fuente (la memoria).
 *
 * Reglas:
 *
 *   - Los anuncios no tienen g y cortan la cuenta. Qué es anuncio lo decide
 *     quien llama (`isAd`, `isAdPrefetch`): el detector es de otra pieza.
 *   - `EXT-X-TWITCH-LIVE-SEQUENCE` es posicional: numera el segmento (o la
 *     PREFETCH) que la sigue, y desde ella se cuentan los siguientes sin
 *     anuncio entre medias. En site es la única fuente de g: su
 *     `MEDIA-SEQUENCE` es un contador local y no sirve.
 *   - Alternativa limpia (embed y demás tipos limpios): sin etiqueta, g es
 *     `MEDIA-SEQUENCE` + índice. Una etiqueta, también a mitad de la lista,
 *     manda. La `MEDIA-SEQUENCE` solo es g en una sesión de usher que nunca
 *     mostró anuncio: si la lista trae anuncio, o su etiqueta de cabecera dice
 *     otra cosa (la sesión ya pasó por un pre-roll, como una popout sucia que
 *     se limpia), es tan local como la de site y se numera con las reglas de
 *     site. Una sesión que mostró anuncio y no trae etiqueta no se distingue
 *     desde la lista: quien llama no debe pasarla como `alt`.
 *   - PREFETCH: g del último segmento + 1 + k, o la `LIVE-SEQUENCE` final + k.
 *     Una PREFETCH con un corte delante (DISCONTINUITY, MAP o DATERANGE: el
 *     bloque de cola de anuncio, §4.8) solo tiene g si la numera una
 *     `LIVE-SEQUENCE` válida escrita tras el corte (el regreso del directo).
 *   - Etiqueta inválida: vale 0, no se entiende, es antigua (todo lo que
 *     numera, etiqueta + n − 1, queda por debajo del último g publicado menos
 *     la ventana) o contradice la memoria ruta → g. No numera y corta la
 *     cuenta que venía de antes.
 *   - Respaldos, por orden: la memoria ruta → g de la misma fuente, sesión de
 *     usher y variante; la continuidad dentro de la lista (g previo + 1, sin
 *     DISCONTINUITY ni anuncio entre medias); si nada funciona, null (el
 *     segmento no se publica).
 *
 * Es puro: `assignG` lee la memoria y no la cambia; quien llama decide cuándo
 * aprende de una lista (`learnRoutes`). Sin reloj, sin red y sin más estado.
 */

/** Cuánto puede quedar una etiqueta por detrás del último g publicado. */
export const G_WINDOW = 15;

/** Entradas de la memoria ruta → g por fuente, sesión de usher y variante. */
export const ROUTE_MEMORY_CAPACITY = 256;

/** Rutas más largas no entran en la memoria: no son de Twitch y solo gastarían memoria. */
const MAX_ROUTE_LENGTH = 4096;
const MAX_CAPACITY = 4096;
const MAX_WINDOW = 1000;

const LIVE_SEQUENCE = '#EXT-X-TWITCH-LIVE-SEQUENCE:';
const PREFETCH = '#EXT-X-TWITCH-PREFETCH:';
const MEDIA_SEQUENCE = '#EXT-X-MEDIA-SEQUENCE:';
const DISCONTINUITY = '#EXT-X-DISCONTINUITY';
const DISCONTINUITY_SEQUENCE = '#EXT-X-DISCONTINUITY-SEQUENCE:';
const CUT_MARKERS = ['#EXT-X-MAP:', '#EXT-X-DATERANGE:'];

/** Hasta 15 cifras: siempre un entero seguro. Sin signo, sin exponente, sin espacios por dentro. */
const DIGITS = /^\d{1,15}$/;

/** Etiqueta ausente. */
const NO_TAG = undefined;
/** Etiqueta presente que no se entiende. */
const UNREADABLE = null;

const isG = (g) => Number.isSafeInteger(g) && g >= 0;

/**
 * La memoria ruta → g de UNA fuente, sesión de usher y variante. Acotada:
 * al llenarse, se descarta la entrada más antigua. Lo que ya sabe de una
 * ruta no se pisa (el primer g con que la vio es el bueno).
 *
 * @param {{capacity?: number}} [options]
 * @returns {{get(route: string): number|null, remember(route: string, g: number): boolean, readonly size: number, clear(): void}}
 */
export function createRouteMemory({ capacity = ROUTE_MEMORY_CAPACITY } = {}) {
  if (!Number.isInteger(capacity) || capacity < 1 || capacity > MAX_CAPACITY) throw new RangeError('capacity must be an integer between 1 and 4096');
  /** @type {Map<string, number>} */
  const routes = new Map();
  return Object.freeze({
    get(route) {
      const g = routes.get(route);
      return g === undefined ? null : g;
    },
    remember(route, g) {
      if (typeof route !== 'string' || route === '' || route.length > MAX_ROUTE_LENGTH || !isG(g)) return false;
      if (routes.has(route)) return false;
      if (routes.size >= capacity) routes.delete(routes.keys().next().value);
      routes.set(route, g);
      return true;
    },
    get size() {
      return routes.size;
    },
    clear() {
      routes.clear();
    },
  });
}

const isMemory = (memory) => memory !== null && typeof memory === 'object' && typeof memory.get === 'function' && typeof memory.remember === 'function';

/** El valor de una `LIVE-SEQUENCE`: un g, o `UNREADABLE`. */
function tagValue(line) {
  const raw = line.slice(LIVE_SEQUENCE.length).trim();
  return DIGITS.test(raw) ? Number(raw) : UNREADABLE;
}

/** La última `LIVE-SEQUENCE` de unas líneas, o `NO_TAG`. */
function lastTag(lines, start = NO_TAG) {
  let tag = start;
  for (let i = 0; i < lines.length; i++) if (lines[i].startsWith(LIVE_SEQUENCE)) tag = tagValue(lines[i]);
  return tag;
}

/** La `MEDIA-SEQUENCE` escrita en la cabecera, o null (el parser pone 0 si falta, y eso no numera nada). */
function writtenMediaSequence(header) {
  let value = null;
  for (let i = 0; i < header.length; i++) {
    if (!header[i].startsWith(MEDIA_SEQUENCE)) continue;
    const raw = header[i].slice(MEDIA_SEQUENCE.length).trim();
    value = DIGITS.test(raw) ? Number(raw) : null;
  }
  return value;
}

/** Un predicado de quien llama, con fallo seguro: si lanza, la entrada cuenta como anuncio. */
function safely(predicate, ...args) {
  try {
    return predicate(...args) === true;
  } catch {
    return true;
  }
}

/**
 * Las entradas de la lista en orden: los segmentos y después las PREFETCH,
 * cada una con la etiqueta que la numera y lo que tiene delante.
 */
function entriesOf(playlist, isAd, isAdPrefetch) {
  const entries = [];
  const headerTag = lastTag(playlist.header);
  const segments = playlist.segments;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    entries.push({
      kind: 'segment',
      index: i,
      route: seg.uri,
      tag: lastTag(seg.tags, i === 0 ? headerTag : NO_TAG),
      discontinuity: seg.discontinuity === true,
      cut: false,
      ad: safely(isAd, seg, i),
    });
  }
  let tag = segments.length === 0 ? headerTag : NO_TAG;
  let cut = false;
  let k = 0;
  const dangling = playlist.dangling;
  for (let i = 0; i < dangling.length; i++) {
    const line = dangling[i];
    if (line.startsWith(PREFETCH)) {
      const route = line.slice(PREFETCH.length).trim();
      entries.push({ kind: 'prefetch', index: k, route, tag, discontinuity: cut, cut, ad: safely(isAdPrefetch, k, route) });
      k++;
      tag = NO_TAG;
      cut = false;
    } else if (line.startsWith(LIVE_SEQUENCE)) {
      tag = tagValue(line);
    } else if ((line.startsWith(DISCONTINUITY) && !line.startsWith(DISCONTINUITY_SEQUENCE)) || CUT_MARKERS.some((marker) => line.startsWith(marker))) {
      cut = true;
    }
  }
  return entries;
}

/** Cuántos segmentos numeraría una etiqueta desde la entrada `from`: hasta un anuncio, una PREFETCH cortada o la etiqueta siguiente. */
function segmentsNumberedFrom(entries, from) {
  let count = 0;
  for (let n = from; n < entries.length; n++) {
    const entry = entries[n];
    if (entry.ad || entry.cut || (n > from && entry.tag !== NO_TAG)) break;
    if (entry.kind === 'segment') count++;
  }
  return count;
}

/**
 * El g de cada segmento y de cada PREFETCH de una lista.
 *
 * @param {import('./m3u8.js').MediaPlaylist} playlist  Lo que da `parseMediaPlaylist`.
 * @param {Object} options
 * @param {'site'|'alt'} options.source  `alt`: la alternativa (embed y demás tipos limpios) de una sesión de usher sin anuncio.
 * @param {(seg: import('./m3u8.js').Segment, i: number) => boolean} options.isAd  ¿Es anuncio el segmento i?
 * @param {(k: number, route: string) => boolean} [options.isAdPrefetch]  ¿Es anuncio la PREFETCH k? Por defecto, no; el corte de §4.8 se aplica igual.
 * @param {ReturnType<typeof createRouteMemory>} [options.memory]  La de esta fuente, sesión de usher y variante. Solo se lee.
 * @param {number|null} [options.lastPublishedG]  El último g publicado; sin él, no se descartan etiquetas por antiguas.
 * @param {number} [options.window]  Cuánto puede quedar una etiqueta por detrás de `lastPublishedG`.
 * @returns {{
 *   segments: Array<number|null>,
 *   prefetch: Array<number|null>,
 *   origins: {segments: Array<string|null>, prefetch: Array<string|null>},
 *   reasons: Array<{kind: 'segment'|'prefetch', index: number, code: string, value?: number|null}>,
 * }}
 *   `segments[i]` y `prefetch[k]` son paralelos a `playlist.segments` y `playlist.prefetch`.
 *   `origins`: `tag`, `media-sequence`, `memory` o `continuity` (null sin g).
 *   `reasons` (códigos): `tag-zero`, `tag-unreadable`, `tag-stale`, `tag-contradicts-memory` (etiqueta descartada, con su valor);
 *   `count-contradicts-memory`; `header-tag-differs-from-media-sequence` (alternativa: su MEDIA-SEQUENCE es local y no numera);
 *   `prefetch-after-cut`; `no-g` (directo sin g). Los anuncios no llevan motivo.
 * @throws {TypeError|RangeError} Si la lista o las opciones no tienen la forma esperada.
 */
export function assignG(playlist, options) {
  if (playlist === null || typeof playlist !== 'object' || !Array.isArray(playlist.segments) || !Array.isArray(playlist.header) || !Array.isArray(playlist.dangling)) {
    throw new TypeError('playlist must come from parseMediaPlaylist');
  }
  const { source, isAd, isAdPrefetch = () => false, memory = null, lastPublishedG = null, window: windowSize = G_WINDOW } = options ?? {};
  if (source !== 'site' && source !== 'alt') throw new TypeError("source must be 'site' or 'alt'");
  if (typeof isAd !== 'function' || typeof isAdPrefetch !== 'function') throw new TypeError('isAd and isAdPrefetch must be functions');
  if (memory !== null && !isMemory(memory)) throw new TypeError('memory must come from createRouteMemory');
  if (lastPublishedG !== null && !isG(lastPublishedG)) throw new RangeError('lastPublishedG must be a non-negative safe integer or null');
  if (!Number.isInteger(windowSize) || windowSize < 0 || windowSize > MAX_WINDOW) throw new RangeError('window must be an integer between 0 and 1000');

  const entries = entriesOf(playlist, isAd, isAdPrefetch);
  const reasons = [];
  const reason = (entry, code, value) => reasons.push(value === undefined ? { kind: entry.kind, index: entry.index, code } : { kind: entry.kind, index: entry.index, code, value });
  const known = (entry) => (memory === null ? null : memory.get(entry.route));

  // «MEDIA-SEQUENCE + índice» es de la alternativa limpia: sin anuncio, sin cortes en la cola y con
  // una MEDIA-SEQUENCE que es g. Si la etiqueta de la primera entrada se lee y dice otra cosa, la
  // sesión ya mostró anuncio y su MEDIA-SEQUENCE es local: se numera con las reglas de site.
  const mediaSequence = source === 'alt' ? writtenMediaSequence(playlist.header) : null;
  const firstTag = entries.length === 0 ? NO_TAG : entries[0].tag;
  const headerDiffers = mediaSequence !== null && isG(firstTag) && firstTag !== 0 && firstTag !== mediaSequence;
  if (headerDiffers) reason(entries[0], 'header-tag-differs-from-media-sequence', firstTag);
  const altClean = mediaSequence !== null && !headerDiffers && entries.every((entry) => !entry.ad && !entry.cut);

  const invalidity = (value, entry, position) => {
    if (value === UNREADABLE) return 'tag-unreadable';
    if (value === 0) return 'tag-zero';
    // Antigua solo si todo lo que numera queda fuera de la ventana: una lista de site de 15 segmentos
    // deja su etiqueta 14 por detrás de su último g, y lo publicado puede venir de una fuente que va por delante.
    if (lastPublishedG !== null && value + Math.max(segmentsNumberedFrom(entries, position), 1) - 1 < lastPublishedG - windowSize) return 'tag-stale';
    const remembered = known(entry);
    if (remembered !== null && remembered !== value) return 'tag-contradicts-memory';
    return null;
  };

  // El g que tendría la entrada siguiente, y de qué cadena sale: de una etiqueta válida (cuenta
  // también a través de una DISCONTINUITY) o de un respaldo (no).
  let next = null;
  let chain = null; // 'tag' | 'fallback' | null
  const out = entries.map((entry, position) => {
    if (entry.ad) {
      next = null;
      chain = null;
      return { g: null, origin: null };
    }
    if (entry.discontinuity && chain === 'fallback') next = null;

    let g = null;
    let origin = null;
    const remembered = known(entry);
    if (entry.tag !== NO_TAG) {
      const why = invalidity(entry.tag, entry, position);
      if (why === null) {
        g = entry.tag;
        origin = 'tag';
        chain = 'tag';
      } else {
        reason(entry, why, entry.tag);
        next = null;
        chain = null;
      }
    }
    if (entry.cut && origin !== 'tag') {
      // Una PREFETCH tras el bloque de cola sin etiqueta que la numere: no se sabe a qué se pasa.
      reason(entry, 'prefetch-after-cut');
      next = null;
      chain = null;
      return { g: null, origin: null };
    }
    if (g === null && chain === 'tag' && next !== null) {
      if (remembered !== null && remembered !== next) {
        reason(entry, 'count-contradicts-memory');
        g = remembered;
        origin = 'memory';
        chain = 'fallback';
      } else {
        g = next;
        origin = 'tag';
      }
    }
    if (g === null && altClean) {
      g = mediaSequence + position;
      origin = 'media-sequence';
      chain = 'fallback';
    }
    if (g === null && remembered !== null) {
      g = remembered;
      origin = 'memory';
      chain = 'fallback';
    }
    if (g === null && chain === 'fallback' && next !== null) {
      g = next;
      origin = 'continuity';
    }
    if (g === null) {
      chain = null;
      reason(entry, 'no-g');
    }
    next = g === null ? null : g + 1;
    return { g, origin };
  });

  const segmentCount = playlist.segments.length;
  const pick = (from, to, field) => out.slice(from, to).map((item) => item[field]);
  return {
    segments: pick(0, segmentCount, 'g'),
    prefetch: pick(segmentCount, out.length, 'g'),
    origins: { segments: pick(0, segmentCount, 'origin'), prefetch: pick(segmentCount, out.length, 'origin') },
    reasons,
  };
}

/**
 * La memoria aprende de una lista lo que `assignG` le dio: la ruta de cada
 * segmento y PREFETCH con g. Los anuncios y el directo sin g no entran.
 *
 * @param {ReturnType<typeof createRouteMemory>} memory
 * @param {import('./m3u8.js').MediaPlaylist} playlist
 * @param {ReturnType<typeof assignG>} result
 */
export function learnRoutes(memory, playlist, result) {
  if (!isMemory(memory)) throw new TypeError('memory must come from createRouteMemory');
  const segments = playlist.segments;
  for (let i = 0; i < segments.length; i++) if (result.segments[i] !== null) memory.remember(segments[i].uri, result.segments[i]);
  const prefetch = playlist.prefetch;
  for (let k = 0; k < prefetch.length; k++) if (result.prefetch[k] !== null) memory.remember(prefetch[k].slice(PREFETCH.length).trim(), result.prefetch[k]);
}
