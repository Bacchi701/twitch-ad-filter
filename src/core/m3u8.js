/**
 * Parser/serializador HLS de una sola pasada, especializado en las listas de
 * medios en directo de Twitch.
 *
 * Decisiones de rendimiento:
 *  - Un único recorrido `for` sobre las líneas; sin expresiones regulares con
 *    backtracking sobre el cuerpo completo (una lista de directo tiene ~10-20
 *    segmentos, pero el parser se ejecuta cada ~2 s durante horas).
 *  - Sin `split` intermedios por segmento: se usa `startsWith` sobre índices.
 *  - Las etiquetas desconocidas se conservan literalmente para no romper
 *    funcionalidades futuras del reproductor.
 *  - Sin pérdidas: además de la vista estructurada se guardan las líneas
 *    originales, de modo que `serializeOriginal` devuelve la lista byte a byte.
 *  - Topes de tamaño y de líneas: una lista mayor no es de
 *    Twitch y se rechaza con `RangeError`; el worker devuelve entonces la
 *    respuesta original.
 */

const CR = 13;
const HASH = 35;

/** Tope de tamaño de una lista de medios, en unidades de código. */
export const MAX_PLAYLIST_CHARS = 512 * 1024;
/** Tope de líneas de una lista de medios. */
export const MAX_PLAYLIST_LINES = 5000;

const PREFETCH = '#EXT-X-TWITCH-PREFETCH:';

/**
 * @typedef {Object} Segment
 * @property {string}   uri
 * @property {number}   duration      Segundos (0 si no había EXTINF).
 * @property {number}   pdt           Epoch ms de PROGRAM-DATE-TIME, o 0.
 * @property {boolean}  discontinuity
 * @property {string[]} tags          Etiquetas previas al URI, en orden.
 * @property {boolean}  ad            Lo rellena `ad-detect`.
 */

/**
 * @typedef {Object} MediaPlaylist
 * @property {string[]}   header    Etiquetas globales (antes del primer segmento).
 * @property {Segment[]}  segments
 * @property {string[]}   trailer   Etiquetas finales (ENDLIST...).
 * @property {string[]}   dangling  Etiquetas tras el último URI sin cerrar.
 * @property {string[]}   prefetch  Las `#EXT-X-TWITCH-PREFETCH` de `dangling`, en orden.
 * @property {string[]}   lines     Líneas originales tal como salen de separar por `\n`
 *                                  (con su `\r`, si lo había, y las vacías).
 * @property {number}     mediaSequence
 * @property {number}     targetDuration
 * @property {number}     discontinuitySequence
 * @property {Array<Record<string,string>>} dateRanges
 */

/**
 * Parsea atributos HLS del tipo `KEY=VALUE,KEY="VALUE,CON,COMAS"`.
 * @param {string} input
 * @returns {Record<string,string>}
 */
export function parseAttributes(input) {
  /** @type {Record<string,string>} */
  const out = {};
  const len = input.length;
  let i = 0;
  while (i < len) {
    const eq = input.indexOf('=', i);
    if (eq === -1) break;
    const key = input.slice(i, eq).trim();
    let value;
    if (input.charCodeAt(eq + 1) === 34 /* " */) {
      const end = input.indexOf('"', eq + 2);
      if (end === -1) break;
      value = input.slice(eq + 2, end);
      i = end + 2; // salta la comilla y la coma
    } else {
      let end = input.indexOf(',', eq + 1);
      if (end === -1) end = len;
      value = input.slice(eq + 1, end);
      i = end + 1;
    }
    if (key) out[key] = value;
  }
  return out;
}

/**
 * @param {string} text Cuerpo de la lista de medios.
 * @returns {MediaPlaylist}
 */
export function parseMediaPlaylist(text) {
  if (text.length > MAX_PLAYLIST_CHARS) throw new RangeError('playlist too large');
  /** @type {string[]} */ const header = [];
  /** @type {Segment[]} */ const segments = [];
  /** @type {string[]} */ const trailer = [];
  /** @type {Array<Record<string,string>>} */ const dateRanges = [];
  /** @type {string[]} */ let pending = [];

  let mediaSequence = 0;
  let targetDuration = 0;
  let discontinuitySequence = 0;
  let duration = 0;
  let pdt = 0;
  let discontinuity = false;
  let sawSegment = false;

  const lines = text.split('\n');
  // El elemento vacío que deja un salto de línea final no es una línea.
  const lineCount = lines[lines.length - 1] === '' ? lines.length - 1 : lines.length;
  if (lineCount > MAX_PLAYLIST_LINES) throw new RangeError('playlist has too many lines');
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i];
    if (line.charCodeAt(line.length - 1) === CR) line = line.slice(0, -1);
    if (line.length === 0) continue;

    if (line.charCodeAt(0) !== HASH) {
      segments.push({ uri: line, duration, pdt, discontinuity, tags: pending, ad: false });
      pending = [];
      duration = 0;
      pdt = 0;
      discontinuity = false;
      sawSegment = true;
      continue;
    }

    if (line.startsWith('#EXTINF:')) {
      duration = parseFloat(line.slice(8)) || 0;
      pending.push(line);
    } else if (line.startsWith('#EXT-X-PROGRAM-DATE-TIME:')) {
      pdt = Date.parse(line.slice(25)) || 0;
      pending.push(line);
    } else if (line.startsWith('#EXT-X-DISCONTINUITY-SEQUENCE:')) {
      discontinuitySequence = parseInt(line.slice(30), 10) || 0;
      header.push(line);
    } else if (line.startsWith('#EXT-X-DISCONTINUITY')) {
      discontinuity = true;
      pending.push(line);
    } else if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      mediaSequence = parseInt(line.slice(22), 10) || 0;
      header.push(line);
    } else if (line.startsWith('#EXT-X-TARGETDURATION:')) {
      targetDuration = parseFloat(line.slice(22)) || 0;
      header.push(line);
    } else if (line.startsWith('#EXT-X-DATERANGE:')) {
      dateRanges.push(parseAttributes(line.slice(17)));
      pending.push(line);
    } else if (line.startsWith('#EXT-X-ENDLIST')) {
      trailer.push(line);
    } else if (!sawSegment && pending.length === 0) {
      header.push(line);
    } else {
      pending.push(line);
    }
  }

  return {
    header,
    segments,
    trailer,
    dangling: pending,
    prefetch: pending.filter((l) => l.startsWith(PREFETCH)),
    lines,
    mediaSequence,
    targetDuration,
    discontinuitySequence,
    dateRanges,
  };
}

/**
 * Devuelve la lista exactamente como llegó.
 * @param {MediaPlaylist} playlist
 * @returns {string}
 */
export function serializeOriginal(playlist) {
  return playlist.lines.join('\n');
}

/**
 * Reconstruye una lista de medios. Las cabeceras de secuencia se reescriben
 * siempre desde los parámetros para garantizar monotonía tras un empalme.
 *
 * `DISCONTINUITY-SEQUENCE` solo se emite si se pide: Twitch nunca la envía, y
 * no tiene sentido declararla mientras no se haya publicado una discontinuidad
 * propia. `tail` son las líneas que van tras el último segmento (las PREFETCH
 * de una lista limpia).
 *
 * @param {Object}    opts
 * @param {string[]}  opts.header
 * @param {Segment[]} opts.segments
 * @param {string[]} [opts.tail]
 * @param {string[]} [opts.trailer]
 * @param {number}    opts.mediaSequence
 * @param {number|null} [opts.discontinuitySequence]
 * @returns {string}
 */
export function serializeMediaPlaylist({
  header,
  segments,
  tail = [],
  trailer = [],
  mediaSequence,
  discontinuitySequence = null,
}) {
  const out = [];
  let sawM3U = false;
  for (let i = 0; i < header.length; i++) {
    const line = header[i];
    if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:') || line.startsWith('#EXT-X-DISCONTINUITY-SEQUENCE:')) {
      continue; // se reinyectan controladas más abajo
    }
    if (line === '#EXTM3U') sawM3U = true;
    out.push(line);
  }
  if (!sawM3U) out.unshift('#EXTM3U');
  out.push(`#EXT-X-MEDIA-SEQUENCE:${mediaSequence}`);
  if (discontinuitySequence !== null) out.push(`#EXT-X-DISCONTINUITY-SEQUENCE:${discontinuitySequence}`);

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const tags = seg.tags;
    for (let t = 0; t < tags.length; t++) out.push(tags[t]);
    out.push(seg.uri);
  }
  for (let i = 0; i < tail.length; i++) out.push(tail[i]);
  for (let i = 0; i < trailer.length; i++) out.push(trailer[i]);
  out.push('');
  return out.join('\n');
}

/**
 * Elimina de las etiquetas de un segmento las que solo tienen sentido en el
 * origen del que provienen (marcadores de anuncio y saltos heredados).
 * Devuelve un segmento nuevo: nunca muta la entrada (los segmentos originales
 * pueden estar cacheados y reutilizarse en la siguiente pasada).
 *
 * @param {Segment} seg
 * @returns {Segment}
 */
export function sanitizeSegment(seg) {
  const tags = [];
  for (let i = 0; i < seg.tags.length; i++) {
    const t = seg.tags[i];
    if (t.startsWith('#EXT-X-DATERANGE:') || t.startsWith('#EXT-X-DISCONTINUITY')) continue;
    if (t.startsWith('#EXT-X-CUE-OUT') || t.startsWith('#EXT-X-CUE-IN') || t.startsWith('#EXT-X-SCTE35')) continue;
    tags.push(t);
  }
  return { ...seg, tags, discontinuity: false };
}

/**
 * Parsea una lista maestra (`usher`) devolviendo sus variantes.
 * @param {string} text
 * @returns {Array<{uri:string, bandwidth:number, resolution:string, frameRate:number, group:string, name:string, codecs:string}>}
 */
export function parseMasterPlaylist(text) {
  const variants = [];
  /** @type {Record<string,string>} */ const mediaNames = {};
  const lines = text.split('\n');
  let attrs = null;

  for (let i = 0; i < lines.length; i++) {
    let line = lines[i];
    if (line.charCodeAt(line.length - 1) === CR) line = line.slice(0, -1);
    if (line.length === 0) continue;

    if (line.startsWith('#EXT-X-MEDIA:')) {
      const a = parseAttributes(line.slice(13));
      if (a['GROUP-ID']) mediaNames[a['GROUP-ID']] = a.NAME || a['GROUP-ID'];
      continue;
    }
    if (line.startsWith('#EXT-X-STREAM-INF:')) {
      attrs = parseAttributes(line.slice(18));
      continue;
    }
    if (line.charCodeAt(0) === HASH) continue;
    if (!attrs) continue;

    // Identidad de la variante. Twitch la ha movido de sitio: las maestras
    // actuales ya no traen `#EXT-X-MEDIA` ni el atributo `VIDEO`, y el nombre
    // ("720p60", "1080p60"...) viaja en `STABLE-VARIANT-ID` / `IVS-NAME`. Se
    // aceptan las tres formas para no depender de la versión del backend.
    const group = attrs.VIDEO || attrs['STABLE-VARIANT-ID'] || attrs['IVS-NAME'] || '';
    variants.push({
      uri: line,
      bandwidth: parseInt(attrs.BANDWIDTH, 10) || 0,
      resolution: attrs.RESOLUTION || '',
      frameRate: parseFloat(attrs['FRAME-RATE']) || 0,
      group,
      name: mediaNames[group] || attrs['IVS-NAME'] || attrs['STABLE-VARIANT-ID'] || group,
      codecs: attrs.CODECS || '',
    });
    attrs = null;
  }
  return variants;
}
