import { parseMediaPlaylist } from '../../src/core/m3u8.js';
import { markAdSegments, isAdDateRange, collectAdWindows } from '../../src/core/ad-detect.js';
import { makeMediaPlaylist, makeCueOutPlaylist } from '../fixtures/playlists.js';

describe('isAdDateRange', () => {
  test.each([
    [{ CLASS: 'twitch-stitched-ad' }, true],
    [{ ID: 'stitched-ad-1234' }, true],
    [{ 'X-TV-TWITCH-AD-ROLL-TYPE': 'MIDROLL' }, true],
    [{ CLASS: 'twitch-trigger', ID: 'trigger-1' }, false],
    [{}, false],
  ])('%o -> %s', (attrs, expected) => {
    expect(isAdDateRange(attrs)).toBe(expected);
  });
});

describe('collectAdWindows', () => {
  test('deriva la ventana a partir de START-DATE y DURATION', () => {
    const windows = collectAdWindows([
      { CLASS: 'twitch-stitched-ad', 'START-DATE': '2026-08-17T12:00:00.000Z', DURATION: '30' },
    ]);
    expect(windows).toHaveLength(1);
    // 30 s de anuncio + 500 ms de margen únicamente por delante.
    expect(windows[0].end - windows[0].start).toBe(30500);
  });

  test('descarta los DATERANGE que no son de anuncio', () => {
    expect(collectAdWindows([{ CLASS: 'twitch-trigger', 'START-DATE': '2026-08-17T12:00:00Z' }])).toHaveLength(0);
  });
});

describe('markAdSegments', () => {
  test('marca exactamente el bloque publicitario', () => {
    const playlist = parseMediaPlaylist(makeMediaPlaylist({ count: 8, adAt: 2, adSegments: 3 }));
    const result = markAdSegments(playlist);

    expect(result.hasAd).toBe(true);
    expect(result.adSegments).toBe(3);
    expect(playlist.segments.map((s) => s.ad)).toEqual([
      false, false, true, true, true, false, false, false,
    ]);
  });

  test('una lista limpia no produce falsos positivos', () => {
    const playlist = parseMediaPlaylist(makeMediaPlaylist({ count: 10 }));
    const result = markAdSegments(playlist);
    expect(result.hasAd).toBe(false);
    expect(result.adSegments).toBe(0);
  });

  test('detecta anuncios señalizados con CUE-OUT/CUE-IN y sin PDT', () => {
    const playlist = parseMediaPlaylist(makeCueOutPlaylist());
    const result = markAdSegments(playlist);
    expect(result.adSegments).toBe(2);
    expect(playlist.segments.map((s) => s.ad)).toEqual([false, true, true, false]);
  });

  test('reconoce pre-rolls (anuncio en la primera posición)', () => {
    const playlist = parseMediaPlaylist(makeMediaPlaylist({ count: 6, adAt: 0, adSegments: 2 }));
    const result = markAdSegments(playlist);
    expect(result.adSegments).toBe(2);
    expect(playlist.segments[0].ad).toBe(true);
  });

  test('acumula la duración publicitaria', () => {
    const playlist = parseMediaPlaylist(makeMediaPlaylist({ count: 8, adAt: 1, adSegments: 4 }));
    expect(markAdSegments(playlist).adDuration).toBeCloseTo(8);
  });
});
