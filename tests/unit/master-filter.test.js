/**
 * La maestra que ve el reproductor solo lleva calidades que la señal limpia
 * puede sustituir (`src/core/master-filter.js`, incremento B del plan del 7 de
 * diciembre de 2026): sin pareja, la pausa entera acababa en fallo abierto.
 */

import { substitutableMaster } from '../../src/core/master-filter.js';

const AVC = 'avc1.64002A,mp4a.40.2';
const rung = (id, res, codecs, extra = '') => [
  `#EXT-X-STREAM-INF:BANDWIDTH=6000000,CODECS="${codecs}",RESOLUTION=${res},FRAME-RATE=60.000,STABLE-VARIANT-ID="${id}"${extra}`,
  `https://pop00.playlist.ttvnw.net/v1/playlist/${id}.m3u8`,
];
const HEAD = ['#EXTM3U', '#EXT-X-SESSION-DATA:DATA-ID="NODE",VALUE="x"'];
const P1080 = rung('1080p60', '1920x1080', AVC);
const P720 = rung('720p60', '1280x720', AVC);
const master = (...rungs) => [...HEAD, ...rungs.flat(), ''].join('\n');

describe('substitutableMaster', () => {
  test.each([
    ['2K en HEVC', rung('1440p60', '2560x1440', 'hev1.1.6.L150.90,mp4a.40.2')],
    ['1080p en HEVC', rung('1080p60-h', '1920x1080', 'hvc1.1.6.L123.90,mp4a.40.2')],
    ['1080p en AV1', rung('1080p60-a', '1920x1080', 'av01.0.09M.08,mp4a.40.2')],
    ['2K en H.264', rung('1440p60', '2560x1440', 'avc1.640033,mp4a.40.2')],
  ])('quita %s y deja el resto intacto, esté donde esté', (_, odd) => {
    expect(substitutableMaster(master(odd, P1080, P720))).toBe(master(P1080, P720));
    expect(substitutableMaster(master(P1080, odd, P720))).toBe(master(P1080, P720));
    expect(substitutableMaster(master(P1080, P720, odd))).toBe(master(P1080, P720));
  });

  test('si todo tiene pareja posible, devuelve null: no hay nada que cambiar', () => {
    expect(substitutableMaster(master(P1080, P720))).toBeNull();
  });

  test('nunca deja la maestra sin vídeo: sin ninguna calidad H.264 no toca nada', () => {
    const hevc = rung('1440p60', '2560x1440', 'hev1.1.6.L150.90,mp4a.40.2');
    const audio = ['#EXT-X-STREAM-INF:BANDWIDTH=160000,CODECS="mp4a.40.2",STABLE-VARIANT-ID="audio_only"', 'https://pop00.playlist.ttvnw.net/v1/playlist/audio.m3u8'];
    expect(substitutableMaster(master(hevc))).toBeNull();
    expect(substitutableMaster(master(hevc, audio))).toBeNull();
  });

  test('conserva solo audio, las verticales de 1080 de ancho y lo que no se sabe describir', () => {
    const audio = ['#EXT-X-STREAM-INF:BANDWIDTH=160000,CODECS="mp4a.40.2",STABLE-VARIANT-ID="audio_only"', 'https://pop00.playlist.ttvnw.net/v1/playlist/audio.m3u8'];
    const vertical = rung('1080p60-v', '1080x1920', AVC, ',IVS-GROUPS="portrait"');
    const sinCodecs = ['#EXT-X-STREAM-INF:BANDWIDTH=1,RESOLUTION=640x360', 'https://pop00.playlist.ttvnw.net/v1/playlist/raro.m3u8'];
    expect(substitutableMaster(master(P1080, audio, vertical, sinCodecs))).toBeNull();
  });

  test('formato antiguo: se va también el EXT-X-MEDIA del grupo quitado, y solo ese', () => {
    const media = (id) => `#EXT-X-MEDIA:TYPE=VIDEO,GROUP-ID="${id}",NAME="${id}"`;
    const old = (id, res, codecs) => [media(id), ...rung(id, res, codecs, `,VIDEO="${id}"`)];
    const good = old('chunked', '1920x1080', AVC);
    expect(substitutableMaster(master(old('1440p60', '2560x1440', 'hev1.1.6.L150.90'), good))).toBe(master(good));
  });

  test('respeta los finales de línea CRLF', () => {
    const hevc = rung('1440p60', '2560x1440', 'hev1.1.6.L150.90');
    const crlf = (t) => t.replaceAll('\n', '\r\n');
    expect(substitutableMaster(crlf(master(hevc, P1080)))).toBe(crlf(master(P1080)));
  });

  test.each([[null], [''], ['basura'], ['#EXTM3U\n#EXT-X-STREAM-INF:CODECS="hev1.1"']])('con %p no toca nada ni lanza', (raw) => {
    expect(substitutableMaster(raw)).toBeNull();
  });
});
