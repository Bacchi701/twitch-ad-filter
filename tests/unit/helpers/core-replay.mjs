/**
 * Adaptador del núcleo nuevo (`src/core/core.js`) al arnés de replay
 * (`replay.mjs`): lo que hará el worker del incremento 9, sin red.
 *
 *  - el reloj y los temporizadores son los virtuales del replay (en ms);
 *  - la maestra site del escenario abre la sesión, y cada petición site se
 *    procesa con la URL de su variante en esa maestra;
 *  - el proveedor de alternativa envuelve `env.alternative`: `latest` es lo que
 *    hay en caché y `next`, el siguiente embed de esa variante.
 */

import { parseMasterPlaylist } from '../../../src/core/m3u8.js';
import { createCore } from '../../../src/core/core.js';

/** URL ficticia de la maestra site del replay. */
export const REPLAY_MASTER_URL = 'https://usher.ttvnw.net/api/v2/channel/hls/canalreplay.m3u8';

/**
 * Proveedor de alternativa sobre `env.alternative` del arnés.
 * @param {{latest:(v:string)=>any, next:(v:string)=>Promise<any>}} alt
 */
export function replayAlternative(alt) {
  return {
    latest: (variant) => alt.latest(variant.id),
    next: (variant) => alt.next(variant.id),
  };
}

/**
 * @param {Object} env El de `runReplay`.
 * @param {{alternative?: Object, budgetMs?: number}} [options]
 */
export function createCoreReplayProcessor(env, options = {}) {
  const core = createCore({
    now: () => Math.round(env.now() * 1000),
    setTimeout: (fn, ms) => env.setTimeout(fn, ms),
    clearTimeout: (id) => env.clearTimeout(id),
    alternative: options.alternative ?? replayAlternative(env.alternative),
    budgetMs: options.budgetMs,
  });
  core.onMaster(REPLAY_MASTER_URL, env.masters.site);
  const urlOf = new Map(parseMasterPlaylist(env.masters.site).map((v) => [v.group, v.uri]));
  return {
    core,
    async process(body, request) {
      return (await core.processMedia(urlOf.get(request.variant), body)).text;
    },
    afterResponse() {
      return core.sessionOf(urlOf.values().next().value)?.state;
    },
  };
}
