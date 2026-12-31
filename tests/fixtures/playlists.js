/**
 * Generadores de listas HLS con la forma exacta que devuelve Twitch en directo.
 * Compartidos entre las pruebas unitarias y el servidor simulado de e2e.
 */

const BASE_TIME = Date.parse('2026-08-17T12:00:00.000Z');

/**
 * @param {Object} [opts]
 * @param {number} [opts.count]       Número de segmentos.
 * @param {number} [opts.startIndex]  Índice global del primer segmento.
 * @param {number} [opts.duration]    Duración de cada segmento (s).
 * @param {number} [opts.adAt]        Índice relativo donde empieza el anuncio (-1 = sin anuncio).
 * @param {number} [opts.adSegments]  Número de segmentos de anuncio.
 * @param {number} [opts.baseTime]
 * @param {string} [opts.host]
 * @param {string} [opts.quality]
 * @returns {string}
 */
export function makeMediaPlaylist({
  count = 6,
  startIndex = 0,
  duration = 2,
  adAt = -1,
  adSegments = 3,
  baseTime = BASE_TIME,
  host = 'https://video-weaver.ams1.hls.ttvnw.net',
  quality = 'chunked',
} = {}) {
  const lines = [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    '#EXT-X-TARGETDURATION:2',
    `#EXT-X-MEDIA-SEQUENCE:${startIndex}`,
    '#EXT-X-TWITCH-LIVE-SEQUENCE:1',
    '#EXT-X-TWITCH-ELAPSED-SECS:120.000',
    '#EXT-X-TWITCH-TOTAL-SECS:126.000',
  ];

  for (let i = 0; i < count; i++) {
    const index = startIndex + i;
    const pdt = new Date(baseTime + index * duration * 1000).toISOString();
    const isAdStart = adAt >= 0 && i === adAt;
    const isAd = adAt >= 0 && i >= adAt && i < adAt + adSegments;

    if (isAdStart) {
      lines.push('#EXT-X-DISCONTINUITY');
      lines.push(
        `#EXT-X-DATERANGE:ID="stitched-ad-${index}",CLASS="twitch-stitched-ad",` +
          `START-DATE="${pdt}",DURATION=${(adSegments * duration).toFixed(3)},` +
          'X-TV-TWITCH-AD-POD-LENGTH="2",X-TV-TWITCH-AD-ROLL-TYPE="MIDROLL",' +
          'X-TV-TWITCH-AD-ADVERTISER-NAME="Anunciante, S.A."',
      );
    }
    lines.push(`#EXT-X-PROGRAM-DATE-TIME:${pdt}`);
    lines.push(`#EXTINF:${duration.toFixed(3)},live`);
    lines.push(
      isAd
        ? `${host}/v1/segment/${quality}-amzn_ad_${index}.ts`
        : `${host}/v1/segment/${quality}_${index}.ts`,
    );
  }

  return `${lines.join('\n')}\n`;
}

/**
 * Lista con anuncios señalizados solo con CUE-OUT/CUE-IN y sin PDT.
 * @returns {string}
 */
export function makeCueOutPlaylist() {
  return [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    '#EXT-X-TARGETDURATION:2',
    '#EXT-X-MEDIA-SEQUENCE:40',
    '#EXTINF:2.000,live',
    'seg_40.ts',
    '#EXT-X-CUE-OUT:DURATION=4.000',
    '#EXTINF:2.000,live',
    'seg_41.ts',
    '#EXTINF:2.000,live',
    'seg_42.ts',
    '#EXT-X-CUE-IN',
    '#EXTINF:2.000,live',
    'seg_43.ts',
    '',
  ].join('\n');
}

/**
 * @param {Object} [opts]
 * @param {string} [opts.host]
 * @returns {string}
 */
export function makeMasterPlaylist({ host = 'https://video-weaver.ams1.hls.ttvnw.net' } = {}) {
  return [
    '#EXTM3U',
    '#EXT-X-TWITCH-INFO:NODE="video-weaver.ams1",CLUSTER="ams1"',
    '#EXT-X-MEDIA:TYPE=VIDEO,GROUP-ID="chunked",NAME="1080p60 (source)",AUTOSELECT=YES,DEFAULT=YES',
    '#EXT-X-STREAM-INF:BANDWIDTH=6000000,CODECS="avc1.64002A,mp4a.40.2",RESOLUTION=1920x1080,VIDEO="chunked",FRAME-RATE=60.000',
    `${host}/v1/playlist/chunked.m3u8`,
    '#EXT-X-MEDIA:TYPE=VIDEO,GROUP-ID="720p60",NAME="720p60",AUTOSELECT=YES,DEFAULT=YES',
    '#EXT-X-STREAM-INF:BANDWIDTH=3000000,CODECS="avc1.4D402A,mp4a.40.2",RESOLUTION=1280x720,VIDEO="720p60",FRAME-RATE=60.000',
    `${host}/v1/playlist/720p60.m3u8`,
    '#EXT-X-MEDIA:TYPE=VIDEO,GROUP-ID="480p30",NAME="480p",AUTOSELECT=YES,DEFAULT=YES',
    '#EXT-X-STREAM-INF:BANDWIDTH=1400000,CODECS="avc1.4D401F,mp4a.40.2",RESOLUTION=852x480,VIDEO="480p30",FRAME-RATE=30.000',
    `${host}/v1/playlist/480p30.m3u8`,
    '',
  ].join('\n');
}
