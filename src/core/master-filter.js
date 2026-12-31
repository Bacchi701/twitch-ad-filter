/**
 * Calidades que ve el reproductor (incremento B del plan del 7 de diciembre de
 * 2026; cierra la excepción temporal de diseño §4.10).
 *
 * La señal limpia es anónima y Twitch solo la da en H.264 hasta 1080p. Si el
 * reproductor elige una calidad que ahí no existe (2K, HEVC o AV1), el núcleo
 * no tiene con qué tapar el anuncio y lo deja ver en toda la sesión. Por eso
 * esas calidades se quitan de la maestra antes de que el reproductor la lea.
 *
 * La regla es fija y no espera a la maestra alternativa: hacerlo retrasaría la
 * apertura de cada canal.
 */

import { parseAttributes } from './m3u8.js';
import { codecFamily } from './alt-source.js';

/** Lado corto de la mayor calidad que da la señal anónima (también en vertical). */
export const MAX_SHORT_SIDE = 1080;

const STREAM_INF = '#EXT-X-STREAM-INF:';
const MEDIA = '#EXT-X-MEDIA:';
const VIDEO_FAMILIES = new Set(['h264', 'h265', 'av1', 'vp9']);

/** `video`: es vídeo. `keep`: puede tener pareja, o no se sabe y no se toca. */
function classify(attrs) {
  const family = codecFamily(attrs.CODECS);
  if (!VIDEO_FAMILIES.has(family)) return { video: false, keep: true };
  const m = /^(\d{1,5})x(\d{1,5})$/.exec(attrs.RESOLUTION || '');
  const shortSide = m ? Math.min(Number(m[1]), Number(m[2])) : 0;
  return { video: true, keep: family === 'h264' && shortSide <= MAX_SHORT_SIDE };
}

/**
 * La maestra sin las calidades que la señal limpia no puede sustituir, con el
 * resto de las líneas tal cual. `null` si no hay nada que quitar o si no
 * quedaría ninguna calidad de vídeo: entonces vale la original.
 *
 * @param {unknown} text
 * @returns {string|null}
 */
export function substitutableMaster(text) {
  if (typeof text !== 'string') return null;
  const lines = text.split('\n');
  const drop = new Set();
  const goneGroups = new Set();
  const keptGroups = new Set();
  let keptVideo = 0;
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].startsWith(STREAM_INF)) continue;
    const attrs = parseAttributes(lines[i].slice(STREAM_INF.length).trimEnd());
    const { video, keep } = classify(attrs);
    // Su URI es la siguiente línea que no es etiqueta ni está vacía.
    let uri = i + 1;
    while (uri < lines.length && (lines[uri].trim() === '' || lines[uri].startsWith('#'))) {
      if (lines[uri].startsWith(STREAM_INF)) return null; // variante sin URI: maestra rara, no se toca
      uri++;
    }
    if (uri >= lines.length) return null;
    if (keep) {
      if (video) keptVideo++;
      if (attrs.VIDEO) keptGroups.add(attrs.VIDEO);
    } else {
      drop.add(i).add(uri);
      if (attrs.VIDEO) goneGroups.add(attrs.VIDEO);
    }
  }
  if (drop.size === 0 || keptVideo === 0) return null;
  return lines
    .filter((line, i) => {
      if (drop.has(i)) return false;
      if (goneGroups.size === 0 || !line.startsWith(MEDIA)) return true;
      const group = parseAttributes(line.slice(MEDIA.length).trimEnd())['GROUP-ID'];
      return !goneGroups.has(group) || keptGroups.has(group);
    })
    .join('\n');
}
