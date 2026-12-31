/**
 * Publicador: ventana de una variante, regla de la
 * cabeza y serialización de la lista que recibe el reproductor.
 *
 * Una entrada de la ventana es un segmento ya publicado (o a punto de
 * publicarse) con su `out`, su fuente y las etiquetas que trae de ella:
 *
 *   { out, g, local, source:'site'|'alt', ad, uri, tags, duration, map, disc, failopen }
 *
 * - `g`: secuencia global de directo (null en anuncios o si no se sabe);
 *   `local`: `MEDIA-SEQUENCE` + índice en la lista site (null en la alternativa).
 * - `map`: la línea `#EXT-X-MAP` vigente para el segmento en su fuente (fMP4).
 * - `disc`: lleva `#EXT-X-DISCONTINUITY` delante. Una vez publicada, la
 *   discontinuidad queda anclada a su `out` mientras siga en la ventana (I4 d').
 *
 * Dos formas de responder:
 *  - `rewriteSite`: la propia lista site, línea a línea, cambiando solo
 *    `MEDIA-SEQUENCE`, la DS, la `TARGETDURATION` y el bloque de cola de
 *    anuncio. Si no cambia nada, es la original byte a byte (I10).
 *  - `renderWindow`: una ventana construida (sustitución o mezcla de fuentes),
 *    sin `EXT-X-START` ni DATERANGE (salvo en fail-open), con el MAP de cada
 *    fuente y las PREFETCH que se le pasen.
 *
 * Puro: sin reloj propio (el tiempo transcurrido lo da quien llama).
 */

/** Posiciones de la ventana, como site. */
export const WINDOW_SIZE = 15;
/** Como mucho, durante una puesta al día. */
export const MAX_WINDOW = 30;

const PREFETCH = '#EXT-X-TWITCH-PREFETCH:';
const MEDIA_SEQUENCE = '#EXT-X-MEDIA-SEQUENCE:';
const DISCONTINUITY_SEQUENCE = '#EXT-X-DISCONTINUITY-SEQUENCE:';
const TARGET_DURATION = '#EXT-X-TARGETDURATION:';

/** Cabeceras de site que se conservan en una ventana construida (en este orden de aparición). */
const HEADER_KEEP = ['#EXT-X-VERSION:', '#EXT-X-INDEPENDENT-SEGMENTS', '#EXT-X-TWITCH-ELAPSED-SECS:', '#EXT-X-TWITCH-TOTAL-SECS:'];
/** Etiquetas de segmento que se conservan en una ventana construida. */
const SEGMENT_KEEP = ['#EXTINF:', '#EXT-X-PROGRAM-DATE-TIME:', '#EXT-X-BYTERANGE:'];

/** Líneas que abren el bloque de cola de anuncio. */
const TAIL_BLOCK = ['#EXT-X-DATERANGE:', '#EXT-X-DISCONTINUITY', '#EXT-X-MAP:', '#EXT-X-CUE-OUT', '#EXT-X-CUE-IN', '#EXT-X-SCTE35'];

/**
 * Cuántas líneas del final (`dangling`) se quedan: las PREFETCH de directo
 * anteriores al bloque de cola de anuncio. El bloque se quita entero, nunca
 * por partes (incluidas las PREFETCH que vengan detrás).
 *
 * @param {string[]} dangling
 * @param {boolean[]} [prefetchAd] Paralelo a las PREFETCH de `dangling`.
 * @returns {number}
 */
export function keptTailLength(dangling, prefetchAd = []) {
  let k = 0;
  for (let i = 0; i < dangling.length; i++) {
    const line = dangling[i];
    if (TAIL_BLOCK.some((p) => line.startsWith(p))) return i;
    if (line.startsWith(PREFETCH)) {
      if (prefetchAd[k] === true) return i;
      k++;
    } else if (!line.startsWith('#EXT-X-TWITCH-LIVE-SEQUENCE:')) {
      // Cualquier otra etiqueta colgando no es de una cola de directo limpia.
      return i;
    }
  }
  return dangling.length;
}

/**
 * La cabeza de la ventana en esta respuesta.
 *
 * - `native`: la de site (la primera de sus posiciones), sin retroceder nunca.
 * - construida: `cabeza = max(anterior, min(borde − 15 + 1, …))`, con lo que
 *   sale por la cabeza acotado por el tiempo transcurrido más la mayor
 *   duración de lo que se queda (I1, holgura de R3-04), y como mucho 30
 *   posiciones durante una puesta al día. En frío, cerca del borde.
 *
 * @param {Array<{out:number, duration:number}>} entries Ordenadas por `out`, consecutivas.
 * @param {{prevHead:number|null, elapsedS:number, native?:boolean, nativeFirst?:number|null}} opts
 * @returns {number}
 */
export function nextHead(entries, { prevHead, elapsedS, native = false, nativeFirst = null }) {
  const first = entries[0].out;
  const edge = entries[entries.length - 1].out;
  // Hasta dónde querría llegar la cabeza: la de site (nativa) o 15 posiciones.
  const target = native ? Math.min(edge, nativeFirst === null ? first : Math.max(first, nativeFirst)) : Math.max(first, edge - WINDOW_SIZE + 1);
  if (prevHead === null) return target;
  let head = Math.max(prevHead, first);
  const staying = entries.filter((e) => e.out >= Math.max(head, target));
  const slack = staying.length > 0 ? Math.max(...staying.map((e) => e.duration)) : 0;
  const allowance = Math.max(0, elapsedS) + slack + 1e-6;
  let departed = 0;
  const byOut = new Map(entries.map((e) => [e.out, e]));
  while (head < target) {
    const d = byOut.get(head)?.duration ?? 0;
    if (departed + d > allowance) break;
    departed += d;
    head++;
  }
  if (!native && edge - head + 1 > MAX_WINDOW) head = edge - MAX_WINDOW + 1;
  return Math.min(head, edge);
}

/** @param {string[]} tags */
function filteredTags(tags, keepDateRanges) {
  const out = [];
  for (const tag of tags) {
    if (SEGMENT_KEEP.some((p) => tag.startsWith(p))) out.push(tag);
    else if (keepDateRanges && tag.startsWith('#EXT-X-DATERANGE:')) out.push(tag);
  }
  return out;
}

/**
 * Serializa una ventana construida.
 *
 * @param {Object} opts
 * @param {string[]} opts.header          Cabecera de la lista site de la variante (`playlist.header`).
 * @param {Array<Object>} opts.entries    La ventana, desde la cabeza.
 * @param {string[]} opts.prefetch        Líneas `#EXT-X-TWITCH-PREFETCH:` que van al final.
 * @param {number} opts.targetDuration
 * @param {number|null} opts.discontinuitySequence  null mientras no se haya publicado ninguna discontinuidad.
 * @param {boolean} opts.failopen         Fail-open: se conservan los DATERANGE de site.
 * @returns {string}
 */
export function renderWindow({ header, entries, prefetch, targetDuration, discontinuitySequence, failopen }) {
  const out = ['#EXTM3U'];
  const kept = header.filter((line) => HEADER_KEEP.some((p) => line.startsWith(p)));
  const version = kept.filter((l) => l.startsWith('#EXT-X-VERSION:'));
  out.push(...version);
  out.push(`${TARGET_DURATION}${targetDuration}`);
  out.push(`${MEDIA_SEQUENCE}${entries[0].out}`);
  if (discontinuitySequence !== null) out.push(`${DISCONTINUITY_SEQUENCE}${discontinuitySequence}`);
  const first = entries[0];
  if (first.g !== null && !first.ad) out.push(`#EXT-X-TWITCH-LIVE-SEQUENCE:${first.g}`);
  out.push(...kept.filter((l) => !l.startsWith('#EXT-X-VERSION:')));
  let prevMap = null;
  entries.forEach((entry, i) => {
    if (entry.disc) out.push('#EXT-X-DISCONTINUITY');
    if (entry.map && (i === 0 || entry.disc || entry.map !== prevMap)) out.push(entry.map);
    prevMap = entry.map;
    out.push(...filteredTags(entry.tags, failopen && entry.source === 'site'));
    out.push(entry.uri);
  });
  out.push(...prefetch);
  out.push('');
  return out.join('\n');
}

/**
 * La lista site cambiando solo lo imprescindible, línea a línea.
 *
 * @param {import('./m3u8.js').MediaPlaylist} playlist
 * @param {{mediaSequence:number, discontinuitySequence:number|null, targetDuration:number|null, keepTail:number}} opts
 *   `keepTail`: cuántas líneas del final se quedan (`keptTailLength`).
 * @returns {string}
 */
export function rewriteSite(playlist, { mediaSequence, discontinuitySequence, targetDuration, keepTail }) {
  const lines = playlist.lines;
  // Última línea de URI: lo que va detrás es la cola.
  let lastUri = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i].replace(/\r$/, '');
    if (l !== '' && !l.startsWith('#')) {
      lastUri = i;
      break;
    }
  }
  const out = [];
  let tailSeen = 0;
  const sawMs = lines.some((l) => l.startsWith(MEDIA_SEQUENCE));
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const line = raw.replace(/\r$/, '');
    if (i > lastUri && lastUri !== -1 && line !== '' && !line.startsWith('#EXT-X-ENDLIST')) {
      if (tailSeen++ >= keepTail) continue;
    }
    if (!sawMs && i === 0 && line === '#EXTM3U' && (mediaSequence !== 0 || discontinuitySequence !== null)) {
      // Sin MEDIA-SEQUENCE de origen (vale 0): se escribe la nuestra.
      out.push(raw, `${MEDIA_SEQUENCE}${mediaSequence}`);
      if (discontinuitySequence !== null) out.push(`${DISCONTINUITY_SEQUENCE}${discontinuitySequence}`);
      continue;
    }
    if (line.startsWith(MEDIA_SEQUENCE)) {
      const value = `${MEDIA_SEQUENCE}${mediaSequence}`;
      out.push(line === value ? raw : value);
      if (discontinuitySequence !== null) out.push(`${DISCONTINUITY_SEQUENCE}${discontinuitySequence}`);
      continue;
    }
    if (line.startsWith(DISCONTINUITY_SEQUENCE)) continue;
    if (targetDuration !== null && line.startsWith(TARGET_DURATION)) {
      const value = `${TARGET_DURATION}${targetDuration}`;
      out.push(Number(line.slice(TARGET_DURATION.length)) === targetDuration ? raw : value);
      continue;
    }
    out.push(raw);
  }
  return out.join('\n');
}
