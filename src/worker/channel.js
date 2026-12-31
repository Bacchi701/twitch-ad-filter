/**
 * Mensajes del worker.
 *
 * La configuración, las métricas y el diagnóstico viajan **solo** por un
 * puerto privado (`MessagePort`) que el mundo MAIN entrega al worker al
 * crearlo, en el primer mensaje, antes de devolver el worker a la página. El
 * otro extremo lo recibe el puente por el canal de control, nunca por
 * `window.postMessage`.
 *
 * Fallo cerrado: hasta que llega la configuración por el puerto (o si no llega
 * nunca), el filtro está encendido y el diagnóstico apagado. La configuración
 * que llegue por los mensajes normales del worker (los que puede enviar el
 * código de la página con `worker.postMessage`) se consume y se ignora; solo
 * se acepta el primer puerto, y el login de la página (P1) sigue llegando por
 * un mensaje normal porque como mucho adelanta la cadena alternativa.
 */

import { MSG } from '../core/constants.js';

/**
 * @param {Object} deps
 * @param {EventTarget} deps.scope            `self` del worker.
 * @param {ReturnType<import('./filter.js').createWorkerFilter>} deps.filter
 * @param {number} deps.flushMs               Periodo del volcado de métricas.
 * @param {(fn: Function, ms: number) => any} deps.setInterval
 * @param {(id: any) => void} deps.clearInterval
 */
export function attachWorkerChannel({ scope, filter, flushMs, setInterval, clearInterval }) {
  /** @type {MessagePort|null} */
  let port = null;

  function onPortMessage(event) {
    try {
      const cfg = event && event.data && event.data[MSG.CONFIG];
      if (cfg && typeof cfg === 'object') filter.configure(cfg);
    } catch {
      // Un mensaje raro no cambia nada.
    }
  }

  function onMessage(event) {
    try {
      const data = event.data;
      if (!data || typeof data !== 'object') return;
      if (Object.hasOwn(data, MSG.PORT)) {
        event.stopImmediatePropagation();
        const p = event.ports && event.ports[0];
        // Solo el primero, y solo un mensaje de verdad (no un `dispatchEvent`
        // sintético): lo entrega el MAIN antes de que la página tenga el worker.
        if (port || event.isTrusted !== true || data[MSG.PORT] !== true || !p || typeof p.postMessage !== 'function') return;
        port = p;
        port.onmessage = onPortMessage;
        return;
      }
      // Configuración por la vía de la página: se consume y se ignora.
      if (Object.hasOwn(data, MSG.CONFIG)) {
        event.stopImmediatePropagation();
        return;
      }
      if (filter.onMessage(data)) event.stopImmediatePropagation();
    } catch {
      // Un mensaje raro no rompe nada.
    }
  }

  function flush() {
    if (!port) return;
    try {
      const metrics = filter.takeMetrics();
      if (metrics) port.postMessage({ [MSG.METRICS]: metrics });
    } catch {
      // Las métricas nunca rompen el worker.
    }
    try {
      const diag = filter.takeDiag();
      if (diag) port.postMessage({ [MSG.DIAG]: diag });
    } catch {
      // El diagnóstico tampoco.
    }
  }

  // `capture: true`: corre antes que el `onmessage` que instalará después el
  // código de Twitch.
  scope.addEventListener('message', onMessage, true);
  // El único temporizador periódico del worker: el volcado de métricas y del diagnóstico.
  const timer = setInterval(flush, flushMs);

  return {
    flush,
    dispose() {
      clearInterval(timer);
      scope.removeEventListener('message', onMessage, true);
      if (port) {
        try {
          port.close();
        } catch {
          // Ya cerrado.
        }
      }
      port = null;
    },
  };
}
