import { jest } from '@jest/globals';
import { createBackupSource } from '../../src/core/backup-source.js';
import { TIMING } from '../../src/core/constants.js';
import { makeMasterPlaylist, makeMediaPlaylist } from '../fixtures/playlists.js';

/**
 * Servidor falso mínimo con contador de llamadas por tipo de recurso.
 * @param {Object} [overrides]
 */
function makeFetch(overrides = {}) {
  const calls = { gql: 0, usher: 0, media: 0 };
  const fetchImpl = jest.fn(async (url, init) => {
    if (String(url).includes('gql.twitch.tv')) {
      calls.gql++;
      if (overrides.gqlStatus && overrides.gqlStatus !== 200) {
        return new Response('', { status: overrides.gqlStatus });
      }
      const body = JSON.parse(init.body);
      return new Response(
        JSON.stringify({
          data: {
            streamPlaybackAccessToken: {
              value: `token-${body.variables.playerType}`,
              signature: 'sig',
            },
          },
        }),
        { status: 200 },
      );
    }
    if (String(url).includes('usher.ttvnw.net')) {
      calls.usher++;
      return new Response(makeMasterPlaylist(), { status: 200 });
    }
    calls.media++;
    if (overrides.mediaStatus && overrides.mediaStatus !== 200) {
      return new Response('', { status: overrides.mediaStatus });
    }
    return new Response(makeMediaPlaylist({ count: 6, host: 'https://backup.example' }), {
      status: 200,
    });
  });
  return { fetchImpl, calls };
}

describe('createBackupSource', () => {
  let clock = 1_000_000;
  const now = () => clock;

  beforeEach(() => {
    clock = 1_000_000;
  });

  test('obtiene el token con un playerType sin inserción de anuncios', async () => {
    const { fetchImpl } = makeFetch();
    const source = createBackupSource({ fetchImpl, now });

    const token = await source.getToken('streamer');
    // `embed` primero, y no por capricho: es el único backend sin anuncios que
    // ofrece la escalera de calidad completa (1080p/720p). `thunderdome` capa a
    // 480p, así que usarlo en cabeza dejaba al espectador en 480p durante todo
    // el bloque publicitario.
    expect(token.playerType).toBe('embed');
    expect(token.value).toBe('token-embed');
    source.dispose();
  });

  test('el token se cachea durante su TTL y se renueva al expirar', async () => {
    const { fetchImpl, calls } = makeFetch();
    const source = createBackupSource({ fetchImpl, now });

    await source.getToken('streamer');
    await source.getToken('streamer');
    expect(calls.gql).toBe(1);

    clock += TIMING.TOKEN_TTL + 1;
    await source.getToken('streamer');
    expect(calls.gql).toBe(2);
    source.dispose();
  });

  test('deduplica las peticiones concurrentes', async () => {
    const { fetchImpl, calls } = makeFetch();
    const source = createBackupSource({ fetchImpl, now });

    await Promise.all([
      source.refresh('streamer', { name: 'chunked' }),
      source.refresh('streamer', { name: 'chunked' }),
      source.refresh('streamer', { name: 'chunked' }),
    ]);

    expect(calls.gql).toBe(1);
    expect(calls.usher).toBe(1);
    expect(calls.media).toBe(1);
    source.dispose();
  });

  test('devuelve null y no lanza cuando GQL falla', async () => {
    const { fetchImpl } = makeFetch({ gqlStatus: 500 });
    const source = createBackupSource({ fetchImpl, now });
    await expect(source.refresh('streamer', {})).resolves.toBeNull();
    source.dispose();
  });

  test('un 403 en la lista de medios invalida el token cacheado', async () => {
    const { fetchImpl, calls } = makeFetch({ mediaStatus: 403 });
    const source = createBackupSource({ fetchImpl, now });

    await source.refresh('streamer', { name: 'chunked' });
    expect(calls.gql).toBe(1);

    await source.refresh('streamer', { name: 'chunked' });
    expect(calls.gql).toBe(2); // se renovó tras el 403
    source.dispose();
  });

  test('peek no toca la red y respeta la caducidad', async () => {
    const { fetchImpl, calls } = makeFetch();
    const source = createBackupSource({ fetchImpl, now });

    expect(source.peek('streamer', 'chunked')).toBeNull();
    await source.refresh('streamer', { name: 'chunked' });

    const before = calls.media;
    expect(source.peek('streamer', 'chunked')).toContain('#EXTM3U');
    expect(calls.media).toBe(before); // cero peticiones en el camino crítico

    clock += TIMING.BACKUP_TTL * 5;
    expect(source.peek('streamer', 'chunked')).toBeNull();
    source.dispose();
  });

  test('peek es O(1) y se mantiene muy por debajo de 50 ms', async () => {
    const { fetchImpl } = makeFetch();
    const source = createBackupSource({ fetchImpl, now });
    await source.refresh('streamer', { name: 'chunked' });

    const started = performance.now();
    for (let i = 0; i < 10000; i++) source.peek('streamer', 'chunked');
    const perCall = (performance.now() - started) / 10000;

    expect(perCall).toBeLessThan(0.05);
    source.dispose();
  });
});

describe('pickVariant', () => {
  const source = createBackupSource({ fetchImpl: jest.fn(), now: () => 0 });
  const variants = [
    { group: 'chunked', name: '1080p60 (source)', bandwidth: 6000000, resolution: '1920x1080', uri: 'a' },
    { group: '720p60', name: '720p60', bandwidth: 3000000, resolution: '1280x720', uri: 'b' },
    { group: '480p30', name: '480p', bandwidth: 1400000, resolution: '852x480', uri: 'c' },
  ];

  test('coincidencia exacta por nombre de grupo (conserva la calidad)', () => {
    expect(source.pickVariant(variants, { name: '720p60' }).uri).toBe('b');
  });

  test('coincidencia por resolución cuando el nombre no encaja', () => {
    expect(source.pickVariant(variants, { name: 'inexistente', resolution: '852x480' }).uri).toBe('c');
  });

  test('sin calidad equivalente elige la menor que NO degrade', () => {
    // 3.2 Mbps no existe en la escalera. Bajar a 'b' (3.0) sería una pérdida
    // visible que dura todo el bloque publicitario, así que se sube a 'a'.
    expect(source.pickVariant(variants, { bandwidth: 3200000 }).uri).toBe('a');
  });

  test('si no hay nada igual o mejor, coge la mejor disponible', () => {
    const pobre = [
      { group: '480p30', name: '480p', bandwidth: 1400000, resolution: '852x480', uri: 'x' },
      { group: '360p30', name: '360p', bandwidth: 600000, resolution: '640x360', uri: 'y' },
    ];
    expect(source.pickVariant(pobre, { bandwidth: 3322199 }).uri).toBe('x');
  });

  test('nunca empalma con la pista de solo audio', () => {
    // Sustituir vídeo por audio deja la imagen congelada: peor que el anuncio.
    const conAudio = [
      { group: 'audio_only', name: 'audio', bandwidth: 160000, resolution: '', uri: 'audio' },
      { group: '360p30', name: '360p', bandwidth: 600000, resolution: '640x360', uri: 'v' },
    ];
    expect(source.pickVariant(conAudio, {}).uri).toBe('v');
    expect(source.pickVariant(conAudio, { bandwidth: 100000 }).uri).toBe('v');
  });

  test('sin pista elige la mejor, no la primera de la lista', () => {
    // El orden de Twitch es arbitrario: la 1080p puede ir la última y la 480p
    // la primera. Fiarse de `variants[0]` degradaba la imagen al empalmar.
    const desordenadas = [
      { group: '480p30', name: '480p', bandwidth: 1400000, resolution: '852x480', uri: 'c' },
      { group: '160p30', name: '160p', bandwidth: 216299, resolution: '284x160', uri: 'd' },
      { group: '1080p60', name: '1080p60', bandwidth: 6000000, resolution: '1920x1080', uri: 'a' },
    ];
    expect(source.pickVariant(desordenadas, {}).uri).toBe('a');
  });

  test('sin variantes devuelve null', () => {
    expect(source.pickVariant([], { name: 'chunked' })).toBeNull();
    expect(source.pickVariant(null, {})).toBeNull();
  });
});
