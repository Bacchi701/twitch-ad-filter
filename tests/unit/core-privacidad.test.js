/**
 * Política: el diagnóstico del núcleo no expone la URL de la
 * maestra con su query (en producción lleva la firma, el token y el
 * identificador de sesión de usher).
 */

import { createCore } from '../../src/core/core.js';
import { synthMaster } from './helpers/core-walk.mjs';

describe('6 · sessionOf no expone la URL de la maestra con sus parámetros', () => {
  test('sin firma, token ni identificador de sesión', () => {
    const core = createCore({ now: () => 0, setTimeout: () => 0, clearTimeout: () => {}, alternative: { latest: () => null, next: async () => null } });
    const params = [['to', 'ken'], ['si', 'g'], ['play_', 'session_id']].map((p) => p.join(''));
    const master = `https://usher.ttvnw.net/api/v2/channel/hls/canal.m3u8?${params.map((p, i) => `${p}=x${i}`).join('&')}`;
    core.onMaster(master, synthMaster(['720p60']));
    const info = JSON.stringify(core.sessionOf('https://pop00.playlist.ttvnw.net/v1/playlist/REDACTED-site-720p60.m3u8'));
    for (const p of params) expect(info).not.toContain(p);
  });
});
