/**
 * Procesador heredado de listas de medios, extraído de `src/worker/payload.js`
 * sin cambiar su lógica (incremento 5 de la Fase 4, diseño §7.2).
 *
 * Por qué está aquí y no en el worker: el arnés de replay
 * (`tests/unit/helpers/replay.mjs`) tiene que ejecutar **el código real** que
 * decide qué recibe el reproductor, no una imitación. Para eso todo lo que el
 * worker tomaba de su entorno (reloj, estado por canal, señal alternativa,
 * URL de la maestra y métricas) llega inyectado. El worker le pasa sus
 * objetos de siempre, así que en producción el comportamiento es el mismo,
 * con las mismas salidas, métricas y fallo seguro.
 *
 * Es la línea base que el núcleo nuevo sustituye: no se
 * arreglan aquí sus defectos conocidos (C1 y C2 de diseño §2.1).
 */

import { TIMING } from './constants.js';
import { parseMediaPlaylist } from './m3u8.js';
import { markAdSegments } from './ad-detect.js';
import { passthrough, stripAds, spliceBackup } from './splicer.js';

/**
 * @typedef {Object} LegacyChannelState
 * @property {import('./splicer.js').SpliceState} splice
 * @property {number} lastAdAt
 * @property {{name?:string, bandwidth?:number, resolution?:string}} hint
 */

/**
 * @typedef {Object} LegacyMetrics
 * @property {number} adsBlocked
 * @property {number} segmentsReplaced
 * @property {number} segmentsRemoved
 * @property {number} backupHits
 * @property {number} backupMisses
 * @property {number} failOpen
 */

/**
 * @typedef {Object} LegacyBackup
 * @property {(channel:string, variantKey:string) => (string|null)} peek
 * @property {(channel:string, hint:Object, template?:string) => Promise<string|null>} refresh
 */

/**
 * Pista de variante con la que el heredado asocia una entrada de la maestra.
 * Es la misma expresión que usan `registerMaster` (worker) y el injector.
 *
 * @param {{group:string, name:string, bandwidth:number, resolution:string}} v
 * @returns {{name:string, bandwidth:number, resolution:string}}
 */
export function variantHint(v) {
  return { name: v.group || v.name, bandwidth: v.bandwidth, resolution: v.resolution };
}

/**
 * @param {Object} deps
 * @param {() => number} deps.now Reloj en ms (en el worker, `Date.now`).
 * @param {(channel:string) => LegacyChannelState} deps.getState Estado por
 *   canal; el llamador decide su vida útil y su límite.
 * @param {LegacyBackup} deps.backup Señal alternativa (en el worker, la de
 *   `createBackupSource`).
 * @param {(channel:string) => (string|undefined)} deps.masterUrl Plantilla de
 *   la maestra observada para ese canal.
 * @param {LegacyMetrics} deps.metrics Contadores que se incrementan en sitio.
 * @param {string} deps.unknownChannel Clave del canal desconocido: con ella no
 *   se pide la alternativa.
 * @returns {(body:string, channel:string) => Promise<{text:string, changed:boolean}>}
 */
export function createLegacyProcessor({ now, getState, backup, masterUrl, metrics, unknownChannel }) {
  /**
   * Transforma el cuerpo de una lista de medios.
   * Función pura respecto de la red: todo lo que necesita ya está en caché.
   *
   * Solo espera a la red en el arranque en frío con publicidad; en el resto de
   * casos todo lo que necesita ya está en caché y resuelve en un par de ms.
   *
   * @param {string} body
   * @param {string} channel
   * @returns {Promise<{text:string, changed:boolean}>}
   */
  return async function processPlaylist(body, channel) {
    const origin = parseMediaPlaylist(body);
    const detection = markAdSegments(origin);
    const state = getState(channel);
    const at = now();

    if (detection.hasAd) {
      state.lastAdAt = at;
      metrics.adsBlocked++;
    }

    const inCooldown = state.lastAdAt !== 0 && at - state.lastAdAt < TIMING.AD_COOLDOWN;

    if (!detection.hasAd && !inCooldown) {
      const { text } = passthrough(origin, state.splice);
      return { text, changed: state.splice.source !== 'origin' };
    }

    const variantKey = state.hint?.name || state.hint?.resolution || 'auto';

    /**
     * @param {string|null} raw
     * @returns {import('./m3u8.js').MediaPlaylist|null} La lista alternativa
     *   solo si está limpia: Twitch puede insertar publicidad también en el
     *   `playerType` alternativo, y en ese caso cambiar de origen no aporta nada.
     */
    const usableBackup = (raw) => {
      if (!raw) return null;
      let parsed;
      try {
        parsed = parseMediaPlaylist(raw);
      } catch {
        return null; // fuera de los topes: se descarta la alternativa, no la lista de site
      }
      markAdSegments(parsed);
      if (parsed.segments.length === 0) return null;
      return parsed.segments.every((s) => !s.ad) ? parsed : null;
    };

    let clean = usableBackup(backup.peek(channel, variantKey));

    // Arranque en frío con publicidad desde el primer instante (el pre-roll
    // típico). No hay nada publicado antes que congelar, así que aquí SÍ merece
    // la pena esperar a la señal limpia: el reproductor está esperando la lista
    // de todos modos, y una respuesta lenta es infinitamente mejor que una lista
    // vacía, que le haría concluir que el canal no emite.
    if (!clean && state.splice.lastWindow.length === 0 && channel !== unknownChannel) {
      clean = usableBackup(await backup.refresh(channel, state.hint, masterUrl(channel)).catch(() => null));
    }

    if (clean) {
      metrics.backupHits++;
      const { text, stats } = spliceBackup(origin, clean, state.splice);
      metrics.segmentsReplaced += stats.replaced;
      return { text, changed: true };
    }

    metrics.backupMisses++;
    // Refresco en segundo plano para que el siguiente ciclo (~2 s) ya lo tenga.
    // Sin canal conocido no hay `login` que pedirle a GQL: se recorta y ya está.
    if (channel !== unknownChannel) {
      void backup.refresh(channel, state.hint, masterUrl(channel)).catch(() => {});
    }

    const { text, stats } = stripAds(origin, state.splice);
    metrics.segmentsRemoved += stats.removed;

    if (stats.starved) {
      // No se puede producir ninguna lista segura. Se devuelve el original tal
      // cual: se verá el anuncio, pero el directo carga. Un stream que no arranca
      // es peor fallo que un anuncio, y es exactamente lo que ocurría al entregar
      // una lista sin segmentos.
      metrics.failOpen++;
      return { text: body, changed: false };
    }

    return { text, changed: stats.removed > 0 };
  };
}
