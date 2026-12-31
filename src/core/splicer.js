/**
 * Empalmador de listas de reproducción.
 *
 * Principio de diseño: **el reproductor nunca ve un cambio de origen**. Todas
 * las respuestas (con o sin anuncio, del origen o del stream alternativo) se
 * reescriben a través de este módulo con una numeración `MEDIA-SEQUENCE` propia
 * y estrictamente monótona. Así, al conmutar de la señal con anuncios a la
 * señal limpia, el reproductor observa una lista continua y no dispara ni el
 * error de reinicio ni la pantalla morada de bloqueo.
 *
 * Todas las funciones son puras salvo por la mutación explícita del objeto
 * `state`, que el llamador posee y cuya vida útil controla (evita fugas).
 */

import { serializeMediaPlaylist, sanitizeSegment } from './m3u8.js';
import { hasAdMarkers } from './ad-detect.js';
import { LIMITS, MODE } from './constants.js';

/**
 * @typedef {Object} SpliceState
 * @property {string}  mode
 * @property {number}  emitted        Total de segmentos únicos emitidos.
 * @property {number}  discontinuities
 * @property {number}  lastPdt        PDT del último segmento emitido.
 * @property {string[]} seenUris      Cola FIFO acotada de URIs ya emitidos.
 * @property {boolean} pendingDiscontinuity
 * @property {string}  source         Origen del último render ('origin'|'backup').
 * @property {import('./m3u8.js').Segment[]} lastWindow Última ventana publicada.
 */

/** @returns {SpliceState} */
export function createSpliceState() {
  return {
    mode: MODE.PASSTHROUGH,
    emitted: 0,
    discontinuities: 0,
    lastPdt: 0,
    seenUris: [],
    pendingDiscontinuity: false,
    source: 'origin',
    lastWindow: [],
  };
}

/**
 * ¿El segmento es nuevo respecto a lo ya entregado al reproductor?
 * Prioriza PDT (fiable y comparable entre orígenes distintos); si no lo hay,
 * cae a una cola FIFO acotada de URIs.
 *
 * @param {SpliceState} state
 * @param {import('./m3u8.js').Segment} seg
 * @returns {boolean}
 */
function isNew(state, seg) {
  if (seg.pdt) return seg.pdt > state.lastPdt;
  return state.seenUris.indexOf(seg.uri) === -1;
}

/**
 * @param {SpliceState} state
 * @param {import('./m3u8.js').Segment} seg
 */
function remember(state, seg) {
  if (seg.pdt && seg.pdt > state.lastPdt) state.lastPdt = seg.pdt;
  const uris = state.seenUris;
  uris.push(seg.uri);
  if (uris.length > LIMITS.SEEN_URIS) uris.splice(0, uris.length - LIMITS.SEEN_URIS);
}

/**
 * Localiza la etiqueta `#EXT-X-MAP` vigente para el segmento `index`.
 *
 * Twitch ya sirve buena parte de sus canales en fMP4/CMAF, y ahí los segmentos
 * son inservibles sin su segmento de inicialización: el reproductor no puede
 * configurar el decodificador y no pinta nada. La etiqueta puede estar en la
 * cabecera (lista limpia) o colgando de un segmento anterior, que es donde cae
 * cuando Twitch abre un bloque publicitario con `#EXT-X-DISCONTINUITY`.
 *
 * Buscarla hacia atrás es imprescindible porque el empalme descarta segmentos:
 * si el `MAP` viajaba en uno de los descartados, se perdería y el reproductor
 * se quedaría sin poder inicializar el flujo.
 *
 * @param {import('./m3u8.js').MediaPlaylist} playlist
 * @param {number} index Índice del primer segmento que se va a publicar.
 * @returns {string|null}
 */
function initMapFor(playlist, index) {
  for (let i = Math.min(index, playlist.segments.length - 1); i >= 0; i--) {
    const tags = playlist.segments[i].tags;
    for (let t = tags.length - 1; t >= 0; t--) {
      if (tags[t].startsWith('#EXT-X-MAP')) return tags[t];
    }
  }
  for (let i = playlist.header.length - 1; i >= 0; i--) {
    if (playlist.header[i].startsWith('#EXT-X-MAP')) return playlist.header[i];
  }
  return null;
}

/**
 * Garantiza que el primer segmento de la ventana lleva su `#EXT-X-MAP`.
 *
 * @param {import('./m3u8.js').Segment[]} window
 * @param {string|null} map
 * @returns {import('./m3u8.js').Segment[]}
 */
function withInitMap(window, map) {
  if (!map || window.length === 0) return window;
  if (window[0].tags.some((t) => t.startsWith('#EXT-X-MAP'))) return window;
  return [{ ...window[0], tags: [map, ...window[0].tags] }, ...window.slice(1)];
}

/**
 * @param {string[]} lines
 * @returns {boolean}
 */
const hasInitMap = (lines) => lines.some((l) => l.startsWith('#EXT-X-MAP'));

/**
 * Renderiza una ventana de segmentos con numeración propia.
 *
 * @param {SpliceState} state
 * @param {string[]} header
 * @param {import('./m3u8.js').Segment[]} window Segmentos a publicar, en orden.
 * @param {string[]} trailer
 * @param {string} source 'origin' | 'backup'
 * @param {{keepTags?:boolean, tail?:string[]}} [opts] Solo para una lista sin
 *   ninguna marca de anuncio: `keepTags` publica las etiquetas de cada
 *   segmento tal cual (con las DISCONTINUITY de Twitch, H-06) y `tail`, lo que
 *   va tras el último segmento (las PREFETCH, H-07).
 * @returns {{text:string, newSegments:number}}
 */
function render(state, header, window, trailer, source, opts = {}) {
  if (source !== state.source) {
    state.pendingDiscontinuity = true;
    state.source = source;
  }

  let newSegments = 0;
  const out = new Array(window.length);
  for (let i = 0; i < window.length; i++) {
    const clean = opts.keepTags ? window[i] : sanitizeSegment(window[i]);
    if (isNew(state, window[i])) {
      newSegments++;
      remember(state, window[i]);
    }
    out[i] = clean;
  }
  state.emitted += newSegments;

  if (state.pendingDiscontinuity && out.length > 0) {
    // La discontinuidad se antepone al primer segmento del nuevo origen: avisa
    // al demuxer de que cambian los timestamps del contenedor. Si ese segmento
    // ya traía la suya (lista limpia publicada tal cual), no se duplica.
    if (!out[0].tags.includes('#EXT-X-DISCONTINUITY')) {
      out[0] = { ...out[0], tags: ['#EXT-X-DISCONTINUITY', ...out[0].tags], discontinuity: true };
    }
    state.discontinuities++;
    state.pendingDiscontinuity = false;
  }

  // MEDIA-SEQUENCE = número de segmentos que ya salieron de la ventana.
  const mediaSequence = Math.max(0, state.emitted - out.length);
  state.lastWindow = out;

  return {
    text: serializeMediaPlaylist({
      header,
      segments: out,
      tail: opts.tail,
      trailer,
      mediaSequence,
      discontinuitySequence: state.discontinuities > 0 ? state.discontinuities - 1 : null,
    }),
    newSegments,
  };
}

/**
 * Reemite exactamente la última ventana publicada, sin tocar la contabilidad.
 *
 * Es la respuesta correcta para "todavía no hay contenido nuevo que no sea
 * publicidad": en HLS, una lista idéntica a la anterior significa justo eso, y
 * el reproductor se limita a reintentar sin volver a descargar nada ni emitir
 * un error. Es preferible tanto a entregar un segmento de anuncio como a
 * devolver una lista vacía.
 *
 * @param {SpliceState} state
 * @param {string[]} header
 * @param {string[]} trailer
 * @returns {string}
 */
function holdWindow(state, header, trailer) {
  const out = state.lastWindow;
  return serializeMediaPlaylist({
    header,
    segments: out,
    trailer,
    mediaSequence: Math.max(0, state.emitted - out.length),
    discontinuitySequence: state.discontinuities > 0 ? state.discontinuities - 1 : null,
  });
}

/**
 * Camino normal: sin anuncios. Se reescribe igualmente para mantener la
 * numeración alineada con la de los tramos empalmados.
 *
 * Si la lista no lleva ninguna marca de anuncio (ni siquiera anunciado en la
 * cola), sus segmentos salen con sus etiquetas intactas y con sus PREFETCH:
 * sin ellas el reproductor desactiva la baja latencia. Con cualquier marca, el
 * comportamiento heredado: segmentos saneados y nada de la cola, así que el
 * bloque de cola de anuncio no sale nunca por partes.
 *
 * @param {import('./m3u8.js').MediaPlaylist} origin
 * @param {SpliceState} state
 * @returns {{text:string, stats:{mode:string, removed:number}}}
 */
export function passthrough(origin, state) {
  state.mode = MODE.PASSTHROUGH;
  // Tras el último segmento solo pueden quedar PREFETCH: si la cola trae
  // cualquier otra cosa, no se publica nada de ella.
  const tail = origin.dangling;
  const clean = !hasAdMarkers(origin) && tail.every((l) => l.startsWith('#EXT-X-TWITCH-PREFETCH:'));
  const opts = clean ? { keepTags: true, tail } : {};
  const { text } = render(state, origin.header, origin.segments, origin.trailer, 'origin', opts);
  return { text, stats: { mode: MODE.PASSTHROUGH, removed: 0 } };
}

/**
 * Fallback sin señal alternativa disponible: se eliminan los segmentos de
 * anuncio. Provoca un salto temporal, pero mantiene la reproducción viva y
 * nunca deja la ventana vacía (eso sí colgaría al reproductor).
 *
 * @param {import('./m3u8.js').MediaPlaylist} origin
 * @param {SpliceState} state
 * @returns {{text:string|null, stats:{mode:string, removed:number, starved:boolean}}}
 *   `text` es null cuando no se puede producir ninguna lista segura (toda la
 *   ventana es publicidad y no hay nada publicado antes que congelar).
 */
export function stripAds(origin, state) {
  state.mode = MODE.STRIP;
  const kept = [];
  let removed = 0;
  for (let i = 0; i < origin.segments.length; i++) {
    if (origin.segments[i].ad) removed++;
    else kept.push(origin.segments[i]);
  }

  if (kept.length === 0) {
    // Toda la ventana es publicidad. Si ya hemos publicado algo antes, se
    // congela la última ventana buena: en HLS una lista idéntica significa
    // "todavía no hay contenido nuevo" y el reproductor espera sin error.
    if (state.lastWindow.length > 0) {
      state.pendingDiscontinuity = true;
      return {
        text: holdWindow(state, origin.header, origin.trailer),
        stats: { mode: MODE.STRIP, removed, starved: false },
      };
    }

    // Pero en arranque en frío no hay ventana anterior que congelar, y una
    // lista de directo SIN segmentos hace que el reproductor concluya que el
    // canal no está emitiendo: es la pantalla "Sin conexión". Aquí no se puede
    // producir nada seguro, así que se avisa al llamador en lugar de emitir
    // una lista vacía. Decidir qué hacer es responsabilidad suya.
    return { text: null, stats: { mode: MODE.STRIP, removed, starved: true } };
  }

  state.pendingDiscontinuity = state.pendingDiscontinuity || removed > 0;
  // El primer segmento conservado puede haber quedado huérfano de `#EXT-X-MAP`
  // si la etiqueta viajaba en uno de los segmentos de anuncio descartados.
  const firstKept = origin.segments.indexOf(kept[0]);
  const window = hasInitMap(origin.header)
    ? kept
    : withInitMap(kept, initMapFor(origin, firstKept === -1 ? 0 : firstKept));
  const { text } = render(state, origin.header, window, origin.trailer, 'origin');
  return { text, stats: { mode: MODE.STRIP, removed, starved: false } };
}

/**
 * Empalme con la señal alternativa sin anuncios.
 *
 * Se seleccionan del backup los segmentos cuyo PDT sea posterior al último
 * entregado, y se completa la ventana hacia atrás hasta igualar el tamaño de la
 * ventana original (el reproductor necesita profundidad de buffer para no
 * quedarse sin datos). Se conserva la cabecera del origen — y con ella
 * `TARGETDURATION` y el bitrate del variante en curso — para que ni el ABR ni
 * el estimador de ancho de banda del reproductor renegocien la calidad.
 *
 * @param {import('./m3u8.js').MediaPlaylist} origin
 * @param {import('./m3u8.js').MediaPlaylist} backup
 * @param {SpliceState} state
 * @returns {{text:string, stats:{mode:string, removed:number, replaced:number}}}
 */
export function spliceBackup(origin, backup, state) {
  state.mode = MODE.BACKUP;

  const windowSize = Math.max(origin.segments.length, 3);
  const src = backup.segments;

  let firstNew = src.length;
  for (let i = 0; i < src.length; i++) {
    if (isNew(state, src[i])) {
      firstNew = i;
      break;
    }
  }

  // Si no hay nada nuevo (backup por detrás del origen), se entrega la cola del
  // backup: el reproductor reutilizará los segmentos ya bufferizados sin error.
  const start = firstNew === src.length ? Math.max(0, src.length - windowSize) : Math.max(0, Math.min(firstNew, src.length - windowSize));
  // La inicialización tiene que venir del backup, no del origen: son flujos
  // distintos y se está publicando el contenido del backup. Se conserva la
  // cabecera del origen (bitrate, TARGETDURATION), pero el `#EXT-X-MAP` no
  // forma parte de esa cabecera, sino del flujo cuyos segmentos se sirven.
  const window = withInitMap(src.slice(start, start + windowSize), initMapFor(backup, start));
  // Se retira el `#EXT-X-MAP` del origen: apunta al inicializador de un flujo
  // cuyos segmentos ya no se están sirviendo. El del backup viaja pegado al
  // primer segmento de la ventana, que es donde debe aplicarse.
  const header = hasInitMap(origin.header)
    ? origin.header.filter((l) => !l.startsWith('#EXT-X-MAP'))
    : origin.header;

  let removed = 0;
  for (let i = 0; i < origin.segments.length; i++) if (origin.segments[i].ad) removed++;

  const { text, newSegments } = render(state, header, window, origin.trailer, 'backup');
  return { text, stats: { mode: MODE.BACKUP, removed, replaced: newSegments } };
}
