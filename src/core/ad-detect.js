/**
 * Detección de segmentos publicitarios en listas de medios de Twitch.
 *
 * Twitch inserta los anuncios directamente en el manifiesto (server-side ad
 * stitching), señalizándolos de tres formas que coexisten según la versión del
 * backend que atienda la petición:
 *
 *  1. `#EXT-X-DATERANGE:ID="stitched-ad-...",CLASS="twitch-stitched-ad",
 *      START-DATE="...",DURATION=30.0,X-TV-TWITCH-AD-...` sobre el primer
 *      segmento del bloque.
 *  2. Etiquetas `#EXT-X-CUE-OUT` / `#EXT-X-CUE-IN` delimitando el bloque.
 *  3. URIs de segmento con marca de origen del ad server.
 *
 * Se cubren las tres, con un fallback por duración acumulada para el caso en
 * que los segmentos no traigan PROGRAM-DATE-TIME.
 */

import { parseAttributes } from './m3u8.js';

const DATERANGE_AD_HINTS = ['twitch-stitched-ad', 'stitched-ad', 'twitch-ad'];
const URI_AD_HINTS = ['-amzn_', 'stitched-ad', '/ads/', 'amazon-adsystem'];

/**
 * ¿Este DATERANGE declara el intervalo de un anuncio? Solo la clase exacta, el
 * ID `stitched-ad-*` o el tipo de pausa: el cuartil y el `stream-source`
 * también llevan el prefijo `X-TV-TWITCH-AD-` o hablan del anuncio, pero no lo
 * delimitan.
 *
 * @param {Record<string,string>} attrs
 * @returns {boolean}
 */
export function isStitchedAdDateRange(attrs) {
  const cls = attrs.CLASS || '';
  if (cls === 'twitch-stitched-ad' || cls === 'twitch-maf-ad') return true;
  if ((attrs.ID || '').startsWith('stitched-ad-')) return true;
  return attrs['X-TV-TWITCH-AD-ROLL-TYPE'] !== undefined;
}

/**
 * ¿Este bloque de atributos de DATERANGE habla de un anuncio? Lectura amplia,
 * para decidir si una lista está limpia del todo; para delimitar el anuncio se
 * usa `isStitchedAdDateRange`.
 * @param {Record<string,string>} attrs
 * @returns {boolean}
 */
export function isAdDateRange(attrs) {
  const cls = (attrs.CLASS || '').toLowerCase();
  const id = (attrs.ID || '').toLowerCase();
  for (let i = 0; i < DATERANGE_AD_HINTS.length; i++) {
    const hint = DATERANGE_AD_HINTS[i];
    if (cls.includes(hint) || id.includes(hint)) return true;
  }
  for (const key in attrs) {
    if (key.startsWith('X-TV-TWITCH-AD-')) return true;
  }
  return false;
}

/**
 * ¿Lleva esta línea alguna marca de anuncio?
 *
 * Más amplia que la detección por segmento: también cuenta lo que solo
 * describe el anuncio (cuartil, `stream-source` distinto de `live`) y lo que
 * lo anuncia por delante en la cola de la lista. Sirve para decidir si una
 * lista está limpia del todo.
 *
 * @param {string} line
 * @returns {boolean}
 */
function isAdMarkerLine(line) {
  if (line.startsWith('#EXTINF:')) {
    const comma = line.indexOf(',');
    const title = comma === -1 ? '' : line.slice(comma + 1).trim();
    return title !== '' && title !== 'live';
  }
  if (line.startsWith('#EXT-X-DATERANGE:')) {
    const attrs = parseAttributes(line.slice(17));
    if (isAdDateRange(attrs) || attrs.CLASS === 'twitch-maf-ad') return true;
    const source = attrs['X-TV-TWITCH-STREAM-SOURCE'];
    return source !== undefined && source !== 'live';
  }
  if (line.startsWith('#EXT-X-CUE-OUT') || line.startsWith('#EXT-X-CUE-IN') || line.startsWith('#EXT-X-SCTE35')) {
    return true;
  }
  const uri = line.startsWith('#EXT-X-TWITCH-PREFETCH:') ? line.slice(23) : line.charCodeAt(0) === 35 ? '' : line;
  for (let h = 0; h < URI_AD_HINTS.length; h++) {
    if (uri.includes(URI_AD_HINTS[h])) return true;
  }
  return false;
}

/**
 * ¿Hay alguna marca de anuncio en cualquier parte de la lista (cabecera,
 * segmentos o cola)?
 *
 * @param {import('./m3u8.js').MediaPlaylist} playlist
 * @returns {boolean}
 */
export function hasAdMarkers(playlist) {
  for (let i = 0; i < playlist.header.length; i++) if (isAdMarkerLine(playlist.header[i])) return true;
  for (let i = 0; i < playlist.segments.length; i++) {
    const seg = playlist.segments[i];
    if (isAdMarkerLine(seg.uri)) return true;
    for (let t = 0; t < seg.tags.length; t++) if (isAdMarkerLine(seg.tags[t])) return true;
  }
  for (let i = 0; i < playlist.dangling.length; i++) if (isAdMarkerLine(playlist.dangling[i])) return true;
  return false;
}

/**
 * Extrae las ventanas temporales de anuncio de la lista.
 * @param {Array<Record<string,string>>} dateRanges
 * @returns {Array<{start:number, end:number, duration:number, declaredStart:number}>}
 */
export function collectAdWindows(dateRanges) {
  const windows = [];
  for (let i = 0; i < dateRanges.length; i++) {
    const attrs = dateRanges[i];
    if (!isStitchedAdDateRange(attrs)) continue;
    const start = Date.parse(attrs['START-DATE'] || '') || 0;
    const duration =
      parseFloat(attrs.DURATION) ||
      parseFloat(attrs['PLANNED-DURATION']) ||
      parseFloat(attrs['X-TV-TWITCH-AD-COMMERCIAL-DURATION']) ||
      0;
    if (!start) continue;
    // `start` conserva el margen heredado de 500 ms por delante (lo usan otros
    // llamadores), pero el detector compara el punto medio del segmento con
    // `declaredStart`, sin margen: el punto medio ya absorbe los milisegundos
    // en que `START-DATE` puede ir por detrás del PDT. El borde final es exacto
    // y excluyente, para no comerse el primer segmento de directo.
    windows.push({ start: start - 500, end: start + duration * 1000, duration, declaredStart: start });
  }
  return windows;
}

/**
 * Título de un `#EXTINF`, o `null` si no lo hay.
 * @param {string[]} tags
 * @returns {string|null}
 */
function extinfTitle(tags) {
  for (let t = 0; t < tags.length; t++) {
    if (!tags[t].startsWith('#EXTINF:')) continue;
    const comma = tags[t].indexOf(',');
    const title = comma === -1 ? '' : tags[t].slice(comma + 1).trim();
    return title === '' ? null : title;
  }
  return null;
}

/**
 * ¿Es un título de anuncio? Twitch los escribe como `Origen|id` (`Amazon|…`).
 * Un título desconocido (`LIVE`, `live|1`, con caracteres invisibles…) no
 * convierte el segmento en anuncio: el heredado retiene la ventana sin límite
 * mientras ve anuncio y sin alternativa, así que tomarlo por anuncio
 * congelaría el directo. La lista sigue sin contar como limpia
 * (`hasAdMarkers`), así que tampoco se publican sus PREFETCH.
 *
 * @param {string|null} title
 * @returns {boolean}
 */
function isAdTitle(title) {
  if (title === null || title === 'live') return false;
  return title.includes('|') && !/^live/i.test(title);
}

/** @param {string} uri */
function hasAdUriHint(uri) {
  for (let h = 0; h < URI_AD_HINTS.length; h++) if (uri.includes(URI_AD_HINTS[h])) return true;
  return false;
}

/**
 * Marca `segment.ad` in-place sobre el resultado del parser y clasifica las
 * PREFETCH:
 *
 *  - Es anuncio el segmento cuyo título de `#EXTINF` es de anuncio (`Origen|id`).
 *    Como respaldo: el intervalo de un DATERANGE de anuncio que cubre el punto
 *    medio del segmento (así un solape de 1 ms en el borde no cuenta),
 *    CUE-OUT/CUE-IN y las pistas de URI. Sin PDT, el DATERANGE de anuncio
 *    pegado al segmento abre un tramo por duración.
 *  - Una PREFETCH hereda lo que dice la cola hasta ella: el último segmento,
 *    salvo que después aparezca un DATERANGE de anuncio o un `stream-source`
 *    distinto de `live` (anuncio), o una `LIVE-SEQUENCE` o un
 *    `stream-source` `live` (vuelve el directo).
 *  - `announced`: hay un DATERANGE de anuncio que empieza después del último
 *    segmento y ningún segmento es anuncio.
 *
 * @param {import('./m3u8.js').MediaPlaylist} playlist
 * @returns {{hasAd:boolean, adSegments:number, adDuration:number, prefetchAd:boolean[], announced:boolean,
 *   windows:Array<{start:number,end:number,duration:number,declaredStart:number}>}}
 */
export function markAdSegments(playlist) {
  const windows = collectAdWindows(playlist.dateRanges);
  const segments = playlist.segments;
  let adSegments = 0;
  let adDuration = 0;

  // Fallback por duración: se activa cuando aparece un marcador de anuncio en
  // las etiquetas de un segmento pero no hay PDT con el que cotejar ventanas.
  let remainingByDuration = 0;
  let inCueOut = false;

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const title = extinfTitle(seg.tags);
    let isAd = isAdTitle(title);

    for (let t = 0; t < seg.tags.length; t++) {
      const tag = seg.tags[t];
      if (tag.startsWith('#EXT-X-DATERANGE:')) {
        if (!seg.pdt) {
          const attrs = parseAttributes(tag.slice(17));
          if (isStitchedAdDateRange(attrs)) {
            isAd = true;
            remainingByDuration = parseFloat(attrs.DURATION) || parseFloat(attrs['PLANNED-DURATION']) || 0;
          }
        }
      } else if (tag.startsWith('#EXT-X-CUE-OUT')) {
        inCueOut = true;
      } else if (tag.startsWith('#EXT-X-CUE-IN')) {
        inCueOut = false;
      }
    }

    if (inCueOut) isAd = true;

    if (!isAd && seg.pdt) {
      const mid = seg.pdt + seg.duration * 500;
      for (let w = 0; w < windows.length; w++) {
        if (mid >= windows[w].declaredStart && mid < windows[w].end) {
          isAd = true;
          break;
        }
      }
    }

    // El tramo se gasta en cada segmento, también en los que ya son anuncio por
    // su título: si no, sobraría y se comería directo después del anuncio.
    if (remainingByDuration > 0) {
      isAd = true;
      remainingByDuration -= seg.duration;
    }

    if (!isAd) isAd = hasAdUriHint(seg.uri);

    seg.ad = isAd;
    if (isAd) {
      adSegments++;
      adDuration += seg.duration;
    }
  }

  const last = segments[segments.length - 1];
  /** @type {boolean[]} */
  const prefetchAd = [];
  let tailAd = last ? last.ad : false;
  for (let i = 0; i < playlist.dangling.length; i++) {
    const line = playlist.dangling[i];
    if (line.startsWith('#EXT-X-DATERANGE:')) {
      const attrs = parseAttributes(line.slice(17));
      if (isStitchedAdDateRange(attrs)) tailAd = true;
      const source = attrs['X-TV-TWITCH-STREAM-SOURCE'];
      if (source !== undefined) tailAd = source !== 'live';
    } else if (line.startsWith('#EXT-X-TWITCH-LIVE-SEQUENCE:')) {
      tailAd = false;
    } else if (line.startsWith('#EXT-X-TWITCH-PREFETCH:')) {
      prefetchAd.push(tailAd || hasAdUriHint(line.slice(23)));
    }
  }

  const lastEnd = last && last.pdt ? last.pdt + last.duration * 1000 : 0;
  const announced = adSegments === 0 && lastEnd > 0 && windows.some((w) => w.declaredStart >= lastEnd - 1);

  return { hasAd: adSegments > 0, adSegments, adDuration, prefetchAd, announced, windows };
}
