/**
 * Procesador heredado extraído de `src/worker/payload.js`.
 *
 * Fija el comportamiento de cada rama tal como estaba en el worker: no es la
 * especificación del núcleo nuevo, sino la línea base que el replay
 * (`replay-preroll-frio.test.js`) compara con el tap real.
 */

import { jest } from '@jest/globals';
import { createLegacyProcessor, variantHint } from '../../src/core/legacy-processor.js';
import { createSpliceState } from '../../src/core/splicer.js';
import { parseMediaPlaylist, MAX_PLAYLIST_CHARS } from '../../src/core/m3u8.js';
import { TIMING } from '../../src/core/constants.js';
import { makeMediaPlaylist } from '../fixtures/playlists.js';

const UNKNOWN = '\0desconocido';
const CLEAN = makeMediaPlaylist({ count: 6, startIndex: 10 });
const ALL_AD = makeMediaPlaylist({ count: 6, startIndex: 10, adAt: 0, adSegments: 6 });
const PART_AD = makeMediaPlaylist({ count: 6, startIndex: 10, adAt: 3, adSegments: 3 });
const BACKUP = makeMediaPlaylist({ count: 6, startIndex: 10, host: 'https://backup.hls.ttvnw.net' });

function setup({ peek = () => null, refresh = async () => null, hint = { name: '720p60' } } = {}) {
  let clock = 1_000_000;
  const state = { splice: createSpliceState(), lastAdAt: 0, hint };
  const metrics = { adsBlocked: 0, segmentsReplaced: 0, segmentsRemoved: 0, backupHits: 0, backupMisses: 0, failOpen: 0 };
  const backup = { peek: jest.fn(peek), refresh: jest.fn(refresh) };
  const masterUrl = jest.fn(() => 'https://usher.ttvnw.net/api/channel/hls/canal.m3u8');
  const process = createLegacyProcessor({
    now: () => clock,
    getState: () => state,
    backup,
    masterUrl,
    metrics,
    unknownChannel: UNKNOWN,
  });
  return {
    process,
    state,
    metrics,
    backup,
    masterUrl,
    advance: (ms) => {
      clock += ms;
    },
  };
}

const uris = (text) => parseMediaPlaylist(text).segments.map((s) => s.uri);

describe('variantHint', () => {
  test('usa el grupo y, si no lo hay, el nombre', () => {
    expect(variantHint({ group: '720p60', name: '720p', bandwidth: 1, resolution: '1280x720' })).toEqual({
      name: '720p60',
      bandwidth: 1,
      resolution: '1280x720',
    });
    expect(variantHint({ group: '', name: '480p', bandwidth: 2, resolution: '' }).name).toBe('480p');
  });
});

describe('createLegacyProcessor', () => {
  test('sin anuncio ni enfriamiento: passthrough, sin tocar métricas ni la alternativa', async () => {
    const t = setup();
    const { text, changed } = await t.process(CLEAN, 'canal');
    expect(changed).toBe(false);
    expect(uris(text)).toEqual(uris(CLEAN));
    expect(t.metrics).toEqual({ adsBlocked: 0, segmentsReplaced: 0, segmentsRemoved: 0, backupHits: 0, backupMisses: 0, failOpen: 0 });
    expect(t.backup.peek).not.toHaveBeenCalled();
  });

  test('con alternativa limpia en caché: la empalma y cuenta el acierto', async () => {
    const t = setup({ peek: () => BACKUP });
    const { text, changed } = await t.process(ALL_AD, 'canal');
    expect(changed).toBe(true);
    expect(uris(text).every((u) => u.startsWith('https://backup.hls.ttvnw.net/'))).toBe(true);
    expect(t.backup.peek).toHaveBeenCalledWith('canal', '720p60');
    expect(t.backup.refresh).not.toHaveBeenCalled();
    expect(t.metrics).toMatchObject({ adsBlocked: 1, backupHits: 1, segmentsReplaced: 6, backupMisses: 0 });
    expect(t.state.lastAdAt).toBe(1_000_000);
  });

  test('la clave de variante cae a la resolución y luego a «auto»', async () => {
    const a = setup({ hint: { resolution: '1280x720' } });
    await a.process(ALL_AD, UNKNOWN);
    expect(a.backup.peek).toHaveBeenCalledWith(UNKNOWN, '1280x720');
    const b = setup({ hint: {} });
    await b.process(ALL_AD, UNKNOWN);
    expect(b.backup.peek).toHaveBeenCalledWith(UNKNOWN, 'auto');
  });

  test('en frío espera a la alternativa con la pista y la maestra del canal', async () => {
    const t = setup({ refresh: async () => BACKUP });
    const { changed } = await t.process(ALL_AD, 'canal');
    expect(changed).toBe(true);
    expect(t.backup.refresh).toHaveBeenCalledWith('canal', { name: '720p60' }, 'https://usher.ttvnw.net/api/channel/hls/canal.m3u8');
    expect(t.masterUrl).toHaveBeenCalledWith('canal');
    expect(t.metrics.backupHits).toBe(1);
  });

  test('en frío, si la alternativa falla, fail open: devuelve el original y lo cuenta', async () => {
    const t = setup({
      refresh: async () => {
        throw new Error('red');
      },
    });
    const { text, changed } = await t.process(ALL_AD, 'canal');
    expect(changed).toBe(false);
    expect(text).toBe(ALL_AD);
    expect(t.metrics).toMatchObject({ backupMisses: 1, failOpen: 1, segmentsRemoved: 6 });
  });

  test('sin canal conocido no pide la alternativa ni en frío ni en segundo plano', async () => {
    const t = setup();
    const { text } = await t.process(ALL_AD, UNKNOWN);
    expect(text).toBe(ALL_AD);
    expect(t.backup.refresh).not.toHaveBeenCalled();
    expect(t.metrics.failOpen).toBe(1);
  });

  test.each([
    ['sucia (con anuncio)', () => ALL_AD],
    ['sin segmentos', () => '#EXTM3U\n#EXT-X-TARGETDURATION:2\n'],
    ['demasiado grande', () => `#EXTM3U\n${'#'.repeat(MAX_PLAYLIST_CHARS)}\n`],
  ])('una alternativa %s no se usa', async (_name, raw) => {
    const t = setup({ peek: raw });
    const { text } = await t.process(ALL_AD, UNKNOWN);
    expect(text).toBe(ALL_AD);
    expect(t.metrics.backupHits).toBe(0);
  });

  test('con ventana publicada y sin alternativa: repite la ventana y refresca en segundo plano', async () => {
    const t = setup({ peek: () => BACKUP });
    const first = await t.process(ALL_AD, 'canal');
    t.backup.peek.mockImplementation(() => null);
    t.backup.refresh.mockImplementation(async () => {
      throw new Error('red');
    });
    const { text, changed } = await t.process(ALL_AD, 'canal');
    expect(changed).toBe(true);
    expect(uris(text)).toEqual(uris(first.text));
    expect(t.backup.refresh).toHaveBeenCalledTimes(1);
    expect(t.metrics).toMatchObject({ backupMisses: 1, segmentsRemoved: 6, failOpen: 0 });
  });

  test('sin alternativa recorta los segmentos de anuncio', async () => {
    const t = setup();
    const { text, changed } = await t.process(PART_AD, UNKNOWN);
    expect(changed).toBe(true);
    expect(uris(text)).toEqual(uris(PART_AD).slice(0, 3));
    expect(t.metrics.segmentsRemoved).toBe(3);
  });

  test('una lista limpia dentro del enfriamiento sigue por la alternativa; después vuelve al origen', async () => {
    const t = setup({ peek: () => BACKUP });
    await t.process(ALL_AD, 'canal');
    t.advance(TIMING.AD_COOLDOWN - 1);
    await t.process(CLEAN, 'canal');
    expect(t.metrics.backupHits).toBe(2);
    t.advance(1);
    const after = await t.process(CLEAN, 'canal');
    expect(t.metrics.backupHits).toBe(2);
    expect(after.changed).toBe(false);
    expect(t.metrics.adsBlocked).toBe(1);
  });
});
