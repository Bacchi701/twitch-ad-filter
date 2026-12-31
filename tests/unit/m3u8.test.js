import { jest } from '@jest/globals';
import {
  parseAttributes,
  parseMediaPlaylist,
  parseMasterPlaylist,
  serializeMediaPlaylist,
  sanitizeSegment,
} from '../../src/core/m3u8.js';
import { makeMediaPlaylist, makeMasterPlaylist } from '../fixtures/playlists.js';

describe('parseAttributes', () => {
  test('respeta las comas dentro de valores entrecomillados', () => {
    const attrs = parseAttributes('ID="a,b",CLASS="twitch-stitched-ad",DURATION=30.5');
    expect(attrs.ID).toBe('a,b');
    expect(attrs.CLASS).toBe('twitch-stitched-ad');
    expect(attrs.DURATION).toBe('30.5');
  });

  test('no se cuelga con entradas malformadas', () => {
    expect(parseAttributes('')).toEqual({});
    expect(parseAttributes('SIN_IGUAL')).toEqual({});
    expect(parseAttributes('A="sin cerrar')).toEqual({});
  });
});

describe('parseMediaPlaylist', () => {
  test('extrae segmentos, PDT y duraciones', () => {
    const playlist = parseMediaPlaylist(makeMediaPlaylist({ count: 4, startIndex: 10 }));
    expect(playlist.segments).toHaveLength(4);
    expect(playlist.mediaSequence).toBe(10);
    expect(playlist.targetDuration).toBe(2);
    expect(playlist.segments[0].duration).toBeCloseTo(2);
    expect(playlist.segments[0].pdt).toBeGreaterThan(0);
    expect(playlist.segments[1].pdt - playlist.segments[0].pdt).toBe(2000);
  });

  test('tolera CRLF y líneas vacías', () => {
    const raw = makeMediaPlaylist({ count: 3 }).replace(/\n/g, '\r\n');
    const playlist = parseMediaPlaylist(`${raw}\r\n\r\n`);
    expect(playlist.segments).toHaveLength(3);
    expect(playlist.segments[0].uri.endsWith('.ts')).toBe(true);
  });

  test('conserva las etiquetas desconocidas de Twitch', () => {
    const playlist = parseMediaPlaylist(makeMediaPlaylist({ count: 2 }));
    expect(playlist.header).toContain('#EXT-X-TWITCH-LIVE-SEQUENCE:1');
  });

  test('recoge los DATERANGE de anuncio', () => {
    const playlist = parseMediaPlaylist(makeMediaPlaylist({ count: 6, adAt: 2 }));
    expect(playlist.dateRanges).toHaveLength(1);
    expect(playlist.dateRanges[0].CLASS).toBe('twitch-stitched-ad');
  });
});

describe('serializeMediaPlaylist', () => {
  test('el ciclo parse -> serialize preserva los URIs y el orden', () => {
    const original = makeMediaPlaylist({ count: 5, startIndex: 7 });
    const playlist = parseMediaPlaylist(original);
    const out = serializeMediaPlaylist({
      header: playlist.header,
      segments: playlist.segments,
      trailer: playlist.trailer,
      mediaSequence: 7,
    });
    const reparsed = parseMediaPlaylist(out);
    expect(reparsed.segments.map((s) => s.uri)).toEqual(playlist.segments.map((s) => s.uri));
    expect(reparsed.mediaSequence).toBe(7);
  });

  test('reescribe MEDIA-SEQUENCE en lugar de duplicarla', () => {
    const playlist = parseMediaPlaylist(makeMediaPlaylist({ count: 3, startIndex: 99 }));
    const out = serializeMediaPlaylist({ ...playlist, mediaSequence: 5 });
    expect(out.match(/#EXT-X-MEDIA-SEQUENCE:/g)).toHaveLength(1);
    expect(out).toContain('#EXT-X-MEDIA-SEQUENCE:5');
    expect(out).not.toContain('#EXT-X-MEDIA-SEQUENCE:99');
  });

  test('siempre empieza por #EXTM3U', () => {
    const out = serializeMediaPlaylist({ header: [], segments: [], mediaSequence: 0 });
    expect(out.startsWith('#EXTM3U')).toBe(true);
  });
});

describe('sanitizeSegment', () => {
  test('elimina marcadores del origen sin mutar la entrada', () => {
    const seg = {
      uri: 'a.ts',
      duration: 2,
      pdt: 1,
      discontinuity: true,
      ad: true,
      tags: ['#EXT-X-DISCONTINUITY', '#EXT-X-DATERANGE:ID="x"', '#EXTINF:2.000,live'],
    };
    const clean = sanitizeSegment(seg);
    expect(clean.tags).toEqual(['#EXTINF:2.000,live']);
    expect(clean.discontinuity).toBe(false);
    expect(seg.tags).toHaveLength(3); // la entrada no se toca
  });
});

describe('parseMasterPlaylist', () => {
  test('extrae variantes con ancho de banda, resolución y grupo', () => {
    const variants = parseMasterPlaylist(makeMasterPlaylist());
    expect(variants).toHaveLength(3);
    expect(variants[0]).toMatchObject({
      bandwidth: 6000000,
      resolution: '1920x1080',
      group: 'chunked',
      frameRate: 60,
    });
    expect(variants[2].group).toBe('480p30');
  });
});

describe('rendimiento del parser', () => {
  test('procesa una lista de directo muy por debajo del presupuesto de 50 ms', () => {
    const body = makeMediaPlaylist({ count: 20, adAt: 5 });
    // Calentamiento del JIT antes de medir.
    for (let i = 0; i < 50; i++) parseMediaPlaylist(body);

    const started = performance.now();
    const iterations = 200;
    for (let i = 0; i < iterations; i++) parseMediaPlaylist(body);
    const perCall = (performance.now() - started) / iterations;

    expect(perCall).toBeLessThan(5);
  });
});

/**
 * Formato real capturado de usher en agosto de 2026. La maestra actual ya no
 * emite `#EXT-X-MEDIA` ni el atributo `VIDEO`: el nombre de la variante vive en
 * `STABLE-VARIANT-ID` / `IVS-NAME`. Perderlo dejaba a todas las variantes sin
 * nombre y rompía el emparejamiento de calidad al empalmar.
 */
describe('parseMasterPlaylist con el formato actual de Twitch', () => {
  const MASTER = [
    '#EXTM3U',
    '#EXT-X-SESSION-DATA:DATA-ID="NODE",VALUE="aa80.j.cloudfront.hls.ttvnw.net"',
    '#EXT-X-STREAM-INF:BANDWIDTH=8042999,RESOLUTION=1920x1080,CODECS="avc1.4D401F,mp4a.40.2",FRAME-RATE=60.000,STABLE-VARIANT-ID="1080p60",IVS-NAME="1080p60",IVS-VARIANT-SOURCE="transcode"',
    'https://eun11.playlist.ttvnw.net/v1/playlist/aaa',
    '#EXT-X-STREAM-INF:BANDWIDTH=3322199,RESOLUTION=1280x720,CODECS="avc1.4D401F,mp4a.40.2",FRAME-RATE=60.000,STABLE-VARIANT-ID="720p60",IVS-NAME="720p60",IVS-VARIANT-SOURCE="transcode"',
    'https://eun11.playlist.ttvnw.net/v1/playlist/bbb',
  ].join('\n');

  test('toma el nombre de STABLE-VARIANT-ID / IVS-NAME', () => {
    const variants = parseMasterPlaylist(MASTER);
    expect(variants).toHaveLength(2);
    expect(variants[0].group).toBe('1080p60');
    expect(variants[0].name).toBe('1080p60');
    expect(variants[1].group).toBe('720p60');
    expect(variants[1].resolution).toBe('1280x720');
    expect(variants[1].bandwidth).toBe(3322199);
  });

  test('ninguna variante se queda sin identidad', () => {
    for (const variant of parseMasterPlaylist(MASTER)) {
      expect(variant.name).not.toBe('');
    }
  });

  test('sigue funcionando el formato heredado con EXT-X-MEDIA', () => {
    const legacy = [
      '#EXTM3U',
      '#EXT-X-MEDIA:TYPE=VIDEO,GROUP-ID="chunked",NAME="1080p60 (source)"',
      '#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080,VIDEO="chunked"',
      'https://video-weaver.eun1.hls.ttvnw.net/v1/playlist/ccc.m3u8',
    ].join('\n');
    const [variant] = parseMasterPlaylist(legacy);
    expect(variant.group).toBe('chunked');
    expect(variant.name).toBe('1080p60 (source)');
  });
});

afterEach(() => {
  jest.restoreAllMocks();
});
