import { parseMediaPlaylist } from '../../src/core/m3u8.js';
import { markAdSegments } from '../../src/core/ad-detect.js';
import { createSpliceState, passthrough, stripAds, spliceBackup } from '../../src/core/splicer.js';
import { LIMITS } from '../../src/core/constants.js';
import { makeMediaPlaylist } from '../fixtures/playlists.js';

/**
 * @param {string} text
 * @returns {import('../../src/core/m3u8.js').MediaPlaylist}
 */
function prepare(text) {
  const playlist = parseMediaPlaylist(text);
  markAdSegments(playlist);
  return playlist;
}

/** @param {string} text */
function mediaSequenceOf(text) {
  return parseMediaPlaylist(text).mediaSequence;
}

describe('passthrough', () => {
  test('conserva todos los segmentos y sus URIs', () => {
    const state = createSpliceState();
    const origin = prepare(makeMediaPlaylist({ count: 5 }));
    const { text } = passthrough(origin, state);
    const out = parseMediaPlaylist(text);
    expect(out.segments.map((s) => s.uri)).toEqual(origin.segments.map((s) => s.uri));
  });

  test('MEDIA-SEQUENCE avanza monótonamente entre refrescos', () => {
    const state = createSpliceState();
    let previous = -1;
    for (let i = 0; i < 10; i++) {
      const origin = prepare(makeMediaPlaylist({ count: 6, startIndex: i * 2 }));
      const seq = mediaSequenceOf(passthrough(origin, state).text);
      expect(seq).toBeGreaterThanOrEqual(previous);
      previous = seq;
    }
    expect(previous).toBeGreaterThan(0);
  });

  test('no inserta discontinuidades espurias', () => {
    const state = createSpliceState();
    const origin = prepare(makeMediaPlaylist({ count: 5 }));
    expect(passthrough(origin, state).text).not.toMatch(/^#EXT-X-DISCONTINUITY$/m);
  });
});

describe('stripAds', () => {
  test('elimina los segmentos de anuncio y conserva el contenido', () => {
    const state = createSpliceState();
    const origin = prepare(makeMediaPlaylist({ count: 8, adAt: 3, adSegments: 3 }));
    const { text, stats } = stripAds(origin, state);

    expect(stats.removed).toBe(3);
    const out = parseMediaPlaylist(text);
    expect(out.segments).toHaveLength(5);
    expect(out.segments.some((s) => s.uri.includes('amzn_ad'))).toBe(false);
  });

  test('si toda la lista es publicidad, congela la última ventana buena', () => {
    const state = createSpliceState();

    // Primero una ventana limpia, que queda retenida como referencia.
    const clean = prepare(makeMediaPlaylist({ count: 4 }));
    const before = parseMediaPlaylist(passthrough(clean, state).text);

    // Ahora una ventana enteramente publicitaria y sin señal alternativa.
    const allAds = prepare(makeMediaPlaylist({ count: 4, startIndex: 4, adAt: 0, adSegments: 4 }));
    const after = parseMediaPlaylist(stripAds(allAds, state).text);

    // Se reemite exactamente lo anterior: ni un anuncio, ni una lista vacía,
    // ni un retroceso de secuencia.
    expect(after.segments.map((s) => s.uri)).toEqual(before.segments.map((s) => s.uri));
    expect(after.mediaSequence).toBe(before.mediaSequence);
    expect(after.segments.some((s) => s.uri.includes('amzn_ad'))).toBe(false);
  });

  test('en arranque en frío con todo publicidad NO emite lista vacía, avisa al llamador', () => {
    const state = createSpliceState();
    const origin = prepare(makeMediaPlaylist({ count: 4, adAt: 0, adSegments: 4 }));
    const { text, stats } = stripAds(origin, state);

    // Este es el fallo que dejaba el directo en "Sin conexión": una lista de
    // directo sin segmentos hace que el reproductor concluya que el canal no
    // emite. Nunca debe producirse; el llamador decide qué hacer.
    expect(stats.starved).toBe(true);
    expect(text).toBeNull();
  });

  test('una lista vacía nunca es una salida válida de stripAds', () => {
    const state = createSpliceState();
    for (let tick = 0; tick < 6; tick++) {
      const origin = prepare(
        makeMediaPlaylist({ count: 4, startIndex: tick * 4, adAt: 0, adSegments: 4 }),
      );
      const { text } = stripAds(origin, state);
      if (text === null) continue;
      expect(parseMediaPlaylist(text).segments.length).toBeGreaterThan(0);
    }
  });

  test('señala la discontinuidad provocada por el recorte', () => {
    const state = createSpliceState();
    const origin = prepare(makeMediaPlaylist({ count: 8, adAt: 2, adSegments: 2 }));
    expect(stripAds(origin, state).text).toContain('#EXT-X-DISCONTINUITY');
  });
});

describe('spliceBackup', () => {
  test('sustituye los segmentos con anuncio por los de la señal limpia', () => {
    const state = createSpliceState();
    const origin = prepare(makeMediaPlaylist({ count: 6, adAt: 2, adSegments: 3 }));
    const backup = prepare(makeMediaPlaylist({ count: 6, host: 'https://backup.example' }));

    const { text } = spliceBackup(origin, backup, state);
    const out = parseMediaPlaylist(text);

    expect(out.segments.every((s) => s.uri.startsWith('https://backup.example'))).toBe(true);
    expect(out.segments.some((s) => s.uri.includes('amzn_ad'))).toBe(false);
  });

  test('conserva la cabecera del origen y con ella el bitrate en curso', () => {
    const state = createSpliceState();
    const origin = prepare(makeMediaPlaylist({ count: 6, adAt: 1, quality: 'chunked' }));
    const backup = prepare(makeMediaPlaylist({ count: 6, host: 'https://backup.example' }));

    const text = spliceBackup(origin, backup, state).text;
    expect(text).toContain('#EXT-X-TARGETDURATION:2');
    expect(text).toContain('#EXT-X-TWITCH-LIVE-SEQUENCE:1');
  });

  test('marca la discontinuidad exactamente una vez al cambiar de origen', () => {
    const state = createSpliceState();
    const backup = prepare(makeMediaPlaylist({ count: 6, host: 'https://backup.example' }));

    // La etiqueta exacta, en su propia línea: `#EXT-X-DISCONTINUITY-SEQUENCE`
    // es una cabecera distinta y no debe contarse.
    const first = spliceBackup(prepare(makeMediaPlaylist({ count: 6, adAt: 1 })), backup, state).text;
    expect((first.match(/^#EXT-X-DISCONTINUITY$/gm) || []).length).toBe(1);

    const second = spliceBackup(
      prepare(makeMediaPlaylist({ count: 6, startIndex: 2, adAt: 1 })),
      prepare(makeMediaPlaylist({ count: 6, startIndex: 2, host: 'https://backup.example' })),
      state,
    ).text;
    expect(second).not.toMatch(/^#EXT-X-DISCONTINUITY$/m);
  });

  test('la secuencia sigue siendo monótona a través del ciclo completo con anuncio', () => {
    const state = createSpliceState();
    const sequences = [];
    const uris = [];

    for (let tick = 0; tick < 12; tick++) {
      const start = tick * 2;
      // Ciclo: limpio (0-3) -> anuncio (4-7) -> limpio (8-11).
      const adAt = tick >= 4 && tick < 8 ? 0 : -1;
      const origin = prepare(makeMediaPlaylist({ count: 6, startIndex: start, adAt, adSegments: 6 }));
      const backup = prepare(
        makeMediaPlaylist({ count: 6, startIndex: start, host: 'https://backup.example' }),
      );

      const result = adAt >= 0 ? spliceBackup(origin, backup, state) : passthrough(origin, state);
      const out = parseMediaPlaylist(result.text);

      sequences.push(out.mediaSequence);
      uris.push(...out.segments.map((s) => s.uri));
    }

    // Monotonía estricta no decreciente: es lo que impide el error de
    // reproducción y la pantalla morada.
    for (let i = 1; i < sequences.length; i++) {
      expect(sequences[i]).toBeGreaterThanOrEqual(sequences[i - 1]);
    }
    // Continuidad: ni un solo segmento publicitario llega al reproductor.
    expect(uris.some((u) => u.includes('amzn_ad'))).toBe(false);
    // Y hubo contenido real de ambos orígenes.
    expect(uris.some((u) => u.startsWith('https://backup.example'))).toBe(true);
    expect(uris.some((u) => u.includes('video-weaver'))).toBe(true);
  });

  test('no reemite segmentos ya entregados', () => {
    const state = createSpliceState();
    const backupText = makeMediaPlaylist({ count: 6, host: 'https://backup.example' });

    const first = spliceBackup(
      prepare(makeMediaPlaylist({ count: 6, adAt: 0, adSegments: 6 })),
      prepare(backupText),
      state,
    );
    const emittedAfterFirst = state.emitted;

    // Mismo backup: no hay segmentos nuevos, la cuenta no debe crecer.
    spliceBackup(
      prepare(makeMediaPlaylist({ count: 6, adAt: 0, adSegments: 6 })),
      prepare(backupText),
      state,
    );

    expect(state.emitted).toBe(emittedAfterFirst);
    expect(first.stats.mode).toBe('backup');
  });
});

describe('acotación de memoria', () => {
  test('la cola de URIs vistos no crece sin límite', () => {
    const state = createSpliceState();
    for (let i = 0; i < 500; i++) {
      // Sin PDT: fuerza el uso de la cola de URIs.
      const origin = {
        header: ['#EXTM3U'],
        segments: [{ uri: `s_${i}.ts`, duration: 2, pdt: 0, discontinuity: false, tags: [], ad: false }],
        trailer: [],
        dangling: [],
        mediaSequence: i,
        targetDuration: 2,
        discontinuitySequence: 0,
        dateRanges: [],
      };
      passthrough(origin, state);
    }
    expect(state.seenUris.length).toBeLessThanOrEqual(LIMITS.SEEN_URIS);
  });
});

/**
 * Twitch sirve ya buena parte de sus canales en fMP4/CMAF. Ahí los segmentos no
 * se pueden decodificar sin su `#EXT-X-MAP` (el segmento de inicialización), y
 * el empalme descarta segmentos: si la etiqueta viajaba en uno de los
 * descartados, el reproductor se queda sin poder inicializar el flujo y no
 * pinta nada, aunque la lista sea impecable por lo demás.
 */
describe('conservación del segmento de inicialización (fMP4)', () => {
  const MAP_ANUNCIO = '#EXT-X-MAP:URI="https://cdn.example/init-anuncio.mp4"';
  const MAP_CONTENIDO = '#EXT-X-MAP:URI="https://cdn.example/init-contenido.mp4"';

  /** Lista con pre-roll: el MAP cuelga del primer segmento de anuncio. */
  const conAnuncio = [
    '#EXTM3U',
    '#EXT-X-VERSION:6',
    '#EXT-X-TARGETDURATION:5',
    '#EXT-X-MEDIA-SEQUENCE:0',
    '#EXT-X-DATERANGE:ID="stitched-ad-1",CLASS="twitch-stitched-ad",START-DATE="2026-08-20T06:42:44.699Z",DURATION=4.000,X-TV-TWITCH-AD-ROLL-TYPE="PREROLL"',
    '#EXT-X-DISCONTINUITY',
    MAP_ANUNCIO,
    '#EXT-X-PROGRAM-DATE-TIME:2026-08-20T06:42:44.699Z',
    '#EXTINF:2.000,',
    'https://cdn.example/anuncio0.mp4',
    '#EXT-X-PROGRAM-DATE-TIME:2026-08-20T06:42:46.699Z',
    '#EXTINF:2.000,',
    'https://cdn.example/anuncio1.mp4',
    '#EXT-X-PROGRAM-DATE-TIME:2026-08-20T06:42:48.699Z',
    '#EXTINF:2.000,',
    'https://cdn.example/contenido0.mp4',
  ].join('\n');

  const limpia = [
    '#EXTM3U',
    '#EXT-X-VERSION:6',
    '#EXT-X-TARGETDURATION:5',
    '#EXT-X-MEDIA-SEQUENCE:10',
    MAP_CONTENIDO,
    '#EXT-X-PROGRAM-DATE-TIME:2026-08-20T06:42:50.699Z',
    '#EXTINF:2.000,',
    'https://backup.example/limpio0.mp4',
    '#EXT-X-PROGRAM-DATE-TIME:2026-08-20T06:42:52.699Z',
    '#EXTINF:2.000,',
    'https://backup.example/limpio1.mp4',
  ].join('\n');

  test('al recortar, el segmento conservado no se queda sin su MAP', () => {
    const origin = prepare(conAnuncio);
    const { text } = stripAds(origin, createSpliceState());
    expect(text).toContain(MAP_ANUNCIO);
    expect(text).toContain('contenido0.mp4');
    expect(text).not.toContain('anuncio0.mp4');
  });

  test('al empalmar se sirve el MAP del backup, no el del origen', () => {
    const origin = prepare(conAnuncio);
    const backup = prepare(limpia);
    const { text } = spliceBackup(origin, backup, createSpliceState());
    expect(text).toContain(MAP_CONTENIDO);
    expect(text).not.toContain(MAP_ANUNCIO);
  });

  test('el MAP del origen no se cuela cuando vive en la cabecera', () => {
    // Caso de lista limpia: ahí el MAP sí está en la cabecera, y la cabecera del
    // origen se conserva para no alterar el bitrate. Debe retirarse igualmente.
    const origenLimpio = prepare(
      conAnuncio.replace(MAP_ANUNCIO + '\n', '').replace('#EXTM3U', '#EXTM3U\n' + MAP_ANUNCIO),
    );
    const backup = prepare(limpia);
    const { text } = spliceBackup(origenLimpio, backup, createSpliceState());
    expect(text).toContain(MAP_CONTENIDO);
    expect(text).not.toContain(MAP_ANUNCIO);
  });

  test('no se duplica el MAP cuando ya viene en la cabecera del origen', () => {
    const sinAnuncio = prepare(limpia);
    const { text } = passthrough(sinAnuncio, createSpliceState());
    const veces = text.split('\n').filter((l) => l.startsWith('#EXT-X-MAP')).length;
    expect(veces).toBe(1);
  });
});
