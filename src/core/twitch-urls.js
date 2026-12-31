/**
 * Reconocimiento de las URLs de la infraestructura HLS de Twitch.
 *
 * Este módulo existe porque el reconocimiento de URLs es la parte más volátil
 * de todo el proyecto y estaba duplicada entre el worker y el inyector. Twitch
 * ha migrado ya al menos dos veces:
 *
 *   Lista maestra   /api/channel/hls/<canal>.m3u8            (heredado)
 *                   /api/v2/channel/hls/<canal>.m3u8         (actual)
 *
 *   Lista de medios video-weaver.<pop>.hls.ttvnw.net/v1/playlist/<tok>.m3u8
 *                                                            (heredado)
 *                   <pop>.playlist.ttvnw.net/v1/playlist/<tok>
 *                                                            (actual, sin
 *                                                             extensión .m3u8)
 *
 *   Segmentos       .../v1/segment/<tok>       (nunca deben interceptarse)
 *
 * Las reglas se escriben sobre la **ruta**, que es lo estable, y no sobre el
 * host, que cambia con el CDN y la región. Todas están cubiertas por
 * `tests/unit/twitch-urls.test.js` con URLs capturadas de producción.
 */

/** Lista maestra, con o sin versión en la ruta. */
const MASTER_RE = /\/api\/(?:v\d+\/)?channel\/hls\/([^/?#.]+)/;

/** Lista de medios heredada (host video-weaver / video-edge). */
const LEGACY_MEDIA_RE = /video-(?:weaver|edge)[^/]*\/.*\.m3u8/;

/**
 * @param {string} url
 * @returns {boolean}
 */
export function isMasterPlaylistUrl(url) {
  return MASTER_RE.test(url);
}

/**
 * Nombre de canal a partir de la URL de la lista maestra.
 * @param {string} url
 * @returns {string} Vacío si la URL no es una lista maestra.
 */
export function channelFromMasterUrl(url) {
  const match = MASTER_RE.exec(url);
  if (!match) return '';
  try {
    return decodeURIComponent(match[1]).toLowerCase();
  } catch {
    return match[1].toLowerCase();
  }
}

/**
 * ¿Es una lista de medios (el manifiesto que contiene los segmentos y, con
 * ellos, los marcadores de anuncio)?
 *
 * El descarte explícito de `/v1/segment/` es esencial: los segmentos comparten
 * host con las listas y son tráfico de vídeo puro. Interceptarlos supondría
 * leer megabytes en memoria por cada uno.
 *
 * @param {string} url
 * @returns {boolean}
 */
export function isMediaPlaylistUrl(url) {
  if (url.includes('/v1/segment/') || url.includes('/probe')) return false;
  if (url.includes('/v1/playlist/')) return true;
  return LEGACY_MEDIA_RE.test(url);
}

/**
 * @param {string} url
 * @returns {string} La URL sin cadena de consulta ni fragmento.
 */
export function stripQuery(url) {
  const cut = url.search(/[?#]/);
  return cut === -1 ? url : url.slice(0, cut);
}
