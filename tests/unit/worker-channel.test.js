/**
 * Incremento 10: los mensajes del worker
 * (`src/worker/channel.js`).
 *
 *  - La configuración solo entra por el puerto privado que entrega el mundo
 *    MAIN en el primer mensaje; la que llegue por `worker.postMessage` (lo que
 *    puede hacer la página) se consume y se ignora.
 *  - Solo se acepta el primer puerto.
 *  - Fallo cerrado: sin puerto, el filtro sigue encendido y las métricas no
 *    salen por ningún sitio.
 */

import { MessageChannel } from 'node:worker_threads';
import { attachWorkerChannel } from '../../src/worker/channel.js';
import { MSG } from '../../src/core/constants.js';

/** `self` falso: guarda las escuchas y entrega eventos con `stopImmediatePropagation`. */
function fakeScope() {
  const listeners = [];
  return {
    listeners,
    addEventListener: (type, fn) => listeners.push(fn),
    removeEventListener: (type, fn) => listeners.splice(listeners.indexOf(fn), 1),
    /** Entrega un mensaje; devuelve true si alguien lo detuvo. */
    deliver(data, ports = [], trusted = true) {
      let stopped = false;
      const event = { data, ports, isTrusted: trusted, stopImmediatePropagation: () => (stopped = true) };
      for (const fn of listeners) fn(event);
      return stopped;
    },
  };
}

function fakeFilter() {
  return {
    configs: [],
    hints: [],
    metrics: { playlists: 3 },
    configure(cfg) {
      this.configs.push(cfg);
    },
    onMessage(data) {
      if (Object.hasOwn(data, MSG.WEAVER_MAP)) {
        this.hints.push(data[MSG.WEAVER_MAP].channel);
        return true;
      }
      return false;
    },
    takeMetrics() {
      const m = this.metrics;
      this.metrics = null;
      return m;
    },
    takeDiag: () => null,
  };
}

/** Siguiente mensaje que llega a un puerto de Node. */
const next = (port) => new Promise((resolve) => port.once('message', resolve));

let open = [];
afterEach(() => {
  for (const p of open) p.close();
  open = [];
});

function setup() {
  const scope = fakeScope();
  const filter = fakeFilter();
  let tick = null;
  const intervals = [];
  const channel = attachWorkerChannel({
    scope,
    filter,
    flushMs: 5000,
    setInterval: (fn, ms) => {
      intervals.push(ms);
      tick = fn;
      return 1;
    },
    clearInterval: () => {},
  });
  const pair = () => {
    const ch = new MessageChannel();
    open.push(ch.port1, ch.port2);
    return ch;
  };
  return { scope, filter, channel, pair, intervals, flush: () => tick() };
}

test('la configuración por mensaje normal (la vía de la página) se consume y no se aplica', () => {
  const { scope, filter } = setup();
  expect(scope.deliver({ [MSG.CONFIG]: { enabled: false } })).toBe(true);
  expect(filter.configs).toEqual([]);
});

test('por el puerto privado sí llega, y solo por el primero', async () => {
  const { scope, filter, pair } = setup();
  const mine = pair();
  expect(scope.deliver({ [MSG.PORT]: true }, [mine.port1])).toBe(true);
  // Un segundo puerto (p. ej. de la página): se detiene y no se usa.
  const theirs = pair();
  expect(scope.deliver({ [MSG.PORT]: true }, [theirs.port1])).toBe(true);
  theirs.port2.postMessage({ [MSG.CONFIG]: { enabled: false } });
  mine.port2.postMessage({ [MSG.CONFIG]: { enabled: true, diag: true } });
  await new Promise((r) => setTimeout(r, 50));
  expect(filter.configs).toEqual([{ enabled: true, diag: true }]);
});

test('el único temporizador periódico es el volcado de métricas', () => {
  expect(setup().intervals).toEqual([5000]);
});

test('un puerto entregado con un evento sintético (dispatchEvent) no se acepta', async () => {
  const { scope, filter, pair } = setup();
  const fake = pair();
  expect(scope.deliver({ [MSG.PORT]: true }, [fake.port1], false)).toBe(true);
  fake.port2.postMessage({ [MSG.CONFIG]: { enabled: false } });
  // El de verdad, después, sí.
  const mine = pair();
  scope.deliver({ [MSG.PORT]: true }, [mine.port1]);
  mine.port2.postMessage({ [MSG.CONFIG]: { enabled: true } });
  await new Promise((r) => setTimeout(r, 50));
  expect(filter.configs).toEqual([{ enabled: true }]);
});

test('un mensaje de puerto mal formado no instala nada', () => {
  const { scope, filter, pair } = setup();
  const ch = pair();
  expect(scope.deliver({ [MSG.PORT]: 'sí' }, [ch.port1])).toBe(true);
  expect(scope.deliver({ [MSG.PORT]: true })).toBe(true);
  expect(filter.configs).toEqual([]);
});

test('las métricas salen solo por el puerto; sin puerto no salen', async () => {
  const { scope, filter, pair, flush } = setup();
  flush();
  expect(filter.metrics).toEqual({ playlists: 3 });
  const ch = pair();
  scope.deliver({ [MSG.PORT]: true }, [ch.port1]);
  const got = next(ch.port2);
  flush();
  expect(await got).toEqual({ [MSG.METRICS]: { playlists: 3 } });
});

test('el login de la página (P1) sigue llegando por mensaje normal', () => {
  const { scope, filter } = setup();
  expect(scope.deliver({ [MSG.WEAVER_MAP]: { channel: 'canal', entries: [] } })).toBe(true);
  expect(filter.hints).toEqual(['canal']);
  // Lo que no es nuestro pasa sin tocar.
  expect(scope.deliver({ kind: 'de-twitch' })).toBe(false);
});

test('dispose quita la escucha', () => {
  const { scope, channel } = setup();
  channel.dispose();
  expect(scope.listeners).toHaveLength(0);
});
