/**
 * Reloj virtual en milisegundos para las pruebas del worker: `now`,
 * `setTimeout` y `clearTimeout` que solo avanzan con `advance`.
 */

/** Deja correr las microtareas y un par de vueltas del bucle de eventos. */
export async function flush() {
  for (let i = 0; i < 5; i++) {
    for (let j = 0; j < 20; j++) await Promise.resolve();
    await new Promise((resolve) => setImmediate(resolve));
  }
}

export function createClock(start = 1_791_139_676_000) {
  let t = start;
  let seq = 0;
  const timers = new Map();
  return {
    now: () => t,
    setTimeout: (fn, ms) => {
      const id = ++seq;
      timers.set(id, { at: t + Math.max(0, Number(ms) || 0), fn });
      return id;
    },
    clearTimeout: (id) => {
      timers.delete(id);
    },
    pending: () => timers.size,
    async advance(ms) {
      const end = t + ms;
      for (;;) {
        await flush();
        let next = null;
        for (const [id, x] of timers) {
          if (x.at <= end && (!next || x.at < next[1].at)) next = [id, x];
        }
        if (!next) break;
        timers.delete(next[0]);
        t = next[1].at;
        next[1].fn();
      }
      t = end;
      await flush();
    },
  };
}
