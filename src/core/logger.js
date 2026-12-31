/**
 * Logger con coste cero en producción: el bundler sustituye `__DEBUG__` por
 * `false` y terser elimina por completo las llamadas y el cuerpo de la función.
 */

/* global __DEBUG__ */
const ENABLED = typeof __DEBUG__ !== 'undefined' ? __DEBUG__ : false;

/**
 * @param {string} scope
 * @returns {(...args:any[]) => void}
 */
export function createLogger(scope) {
  if (!ENABLED) return () => {};
  const prefix = `[ttv-adblock:${scope}]`;
  return (...args) => {
    console.debug(prefix, ...args);
  };
}
