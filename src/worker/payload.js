/**
 * Payload inyectado **dentro** del Web Worker que Twitch usa para cargar HLS.
 *
 * Este archivo se compila a un IIFE independiente y se antepone al código
 * original del worker (ver `src/content/injector.js`). Al ejecutarse antes que
 * el código de Twitch, instala su hook sobre `fetch` con la garantía de que
 * ninguna petición de lista de reproducción escapa al filtro.
 *
 * Es un adaptador fino: la lógica vive en
 * `src/worker/filter.js` (núcleo, señal alternativa y precalentamiento P2) y
 * los mensajes en `src/worker/channel.js` (puerto privado, fallo cerrado); aquí
 * solo se les dan el fetch nativo, los relojes y los temporizadores del worker.
 *
 * Por qué en el worker y no con `declarativeNetRequest` o `webRequest`:
 *  - MV3 no permite reescribir cuerpos de respuesta con DNR.
 *  - El worker ve las peticiones ya resueltas y puede devolver un `Response`
 *    sintético sin coste de IPC, fuera del hilo principal.
 */

import { TIMING } from '../core/constants.js';
import { createLogger } from '../core/logger.js';
import { createWorkerFilter } from './filter.js';
import { attachWorkerChannel } from './channel.js';

const log = createLogger('worker');

// Referencias nativas capturadas antes de cualquier parcheo. Si Twitch (o
// cualquier otro script) reemplaza `fetch` más tarde, seguimos usando el
// original para nuestras peticiones auxiliares.
const nativeFetch = self.fetch.bind(self);
const nativeSetTimeout = self.setTimeout.bind(self);
const nativeClearTimeout = self.clearTimeout.bind(self);
const nativeSetInterval = self.setInterval.bind(self);
const nativeClearInterval = self.clearInterval.bind(self);
const monotonic = typeof performance !== 'undefined' && typeof performance.now === 'function' ? () => performance.now() : () => Date.now();

let filter = null;
try {
  filter = createWorkerFilter({
    nativeFetch,
    now: monotonic,
    wallNow: () => Date.now(),
    setTimeout: (fn, ms) => nativeSetTimeout(fn, ms),
    clearTimeout: (id) => nativeClearTimeout(id),
  });
} catch (err) {
  // Sin filtro, el worker queda nativo.
  log('no se pudo crear el filtro', err && err.message);
}

if (filter) {
  self.fetch = function patchedFetch(input, init) {
    try {
      return filter.fetch(input, init);
    } catch {
      return nativeFetch(input, init);
    }
  };

  let channel = null;
  try {
    channel = attachWorkerChannel({
      scope: self,
      filter,
      flushMs: TIMING.METRICS_FLUSH,
      setInterval: (fn, ms) => nativeSetInterval(fn, ms),
      clearInterval: (id) => nativeClearInterval(id),
    });
  } catch {
    // Sin canal, el filtro sigue encendido con los valores seguros.
  }

  // Liberación determinista: cuando el reproductor destruye el worker, se para
  // la señal alternativa y el volcado de métricas.
  const dispose = () => {
    if (channel) channel.dispose();
    filter.dispose();
  };
  self.addEventListener('close', dispose);
  self.addEventListener('unload', dispose);

  log('payload activo');
}
