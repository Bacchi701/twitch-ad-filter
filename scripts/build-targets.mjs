/**
 * Qué build se está haciendo y a qué carpeta de `dist/` va.
 *
 * `dist/chrome` y `dist/firefox` son las carpetas de producción: la primera es
 * la que se carga en el Chrome de diario y las dos son las que empaqueta
 * `npm run package`. Hasta ahora los builds de prueba (E2E y depuración)
 * escribían en esas mismas carpetas, así que tras `npm run test:e2e` quedaba
 * cargado un build que reescribe los endpoints a `http://localhost` (F12).
 *
 * Ahora cada tipo de build tiene su carpeta y los de prueba llevan una marca:
 *
 *   producción           dist/chrome        dist/firefox
 *   E2E   (E2E=1)        dist/e2e-chrome    dist/e2e-firefox
 *   depuración (DEBUG=1) dist/debug-chrome  dist/debug-firefox
 *   beta       (BETA=1)  dist/beta-chrome   dist/beta-firefox
 *   evaluación           dist/eval-chrome   (reservada: incremento 9 del plan)
 *   comparación A/B      dist/ab-chrome     (reservada: incremento 12 del plan)
 *
 * Este módulo es puro (no toca el disco) para poder probarlo; lo usan
 * `rollup.config.mjs`, `scripts/package-lib.mjs` y los scripts que cargan un
 * build en un navegador de pruebas.
 */

/** Destinos válidos. */
export const TARGETS = Object.freeze(['chrome', 'firefox']);

/** Carpetas de `dist/` que solo puede escribir el build de producción. */
export const PRODUCTION_DIRS = Object.freeze([...TARGETS]);

/**
 * Tipos de build de prueba y su prefijo de carpeta. `eval` y `ab` todavía no
 * tienen conmutador de build: quedan reservados para que nadie reutilice sus
 * nombres. (`package` no se fía de los nombres de carpeta: solo empaqueta
 * `PRODUCTION_DIRS` y reconoce un build de prueba por su contenido.)
 */
const TEST_KINDS = Object.freeze({
  e2e: { label: 'E2E', targets: TARGETS },
  debug: { label: 'DEBUG', targets: TARGETS },
  eval: { label: 'EVAL', targets: Object.freeze(['chrome']) },
  ab: { label: 'AB', targets: Object.freeze(['chrome']) },
});

/**
 * La beta es el código de producción (sin logs ni endpoints simulados) con otro
 * nombre y otra carpeta: se carga a la vez que la copia de diario y tiene
 * que distinguirlas en `chrome://extensions`. No es un build de prueba, pero
 * tampoco de producción: `package` no la empaqueta.
 */
export const BETA_NAME_TAG = '(beta)';

/** Texto que llevan en el nombre del manifiesto todos los builds de prueba. */
export const TEST_BUILD_NAME_TAG = 'BUILD DE PRUEBA';

/** Archivo que acompaña a todo build de prueba, en la raíz de su carpeta. */
export const TEST_BUILD_MARKER_FILE = 'BUILD-DE-PRUEBA.json';

/**
 * @param {string} kind    `production`, `e2e`, `debug`, `eval` o `ab`.
 * @param {string} target  `chrome` o `firefox`.
 * @returns {string} Nombre de la carpeta dentro de `dist/`.
 */
export function buildDirName(kind, target) {
  if (!TARGETS.includes(target)) throw new Error(`Destino de build desconocido: ${String(target)}`);
  if (kind === 'production') return target;
  if (kind === 'beta') return `beta-${target}`;
  if (!Object.hasOwn(TEST_KINDS, kind)) throw new Error(`Tipo de build desconocido: ${String(kind)}`);
  if (!TEST_KINDS[kind].targets.includes(target)) {
    throw new Error(`El build «${kind}» no existe para el destino ${target}`);
  }
  return `${kind}-${target}`;
}

/** Todas las carpetas de build de prueba, incluidas las reservadas. */
export const TEST_BUILD_DIRS = Object.freeze(
  Object.entries(TEST_KINDS).flatMap(([kind, { targets }]) => targets.map((target) => `${kind}-${target}`)),
);

/**
 * @typedef {Object} Build
 * @property {'production'|'beta'|'e2e'|'debug'} kind
 * @property {'chrome'|'firefox'} target
 * @property {string} dirName      Carpeta dentro de `dist/`.
 * @property {boolean} production
 * @property {boolean} debug       Logs y mapas de fuente (`DEBUG=1`).
 * @property {boolean} e2e         Endpoints del servidor simulado (`E2E=1`).
 */

/**
 * Decide el build a partir de las variables de entorno. Solo el valor exacto
 * `1` activa una bandera; cualquier destino que no sea `firefox` es `chrome`
 * (como hasta ahora), así que el entorno nunca puede inventar una carpeta.
 *
 * @param {Record<string, string|undefined>} env
 * @returns {Build}
 */
export function resolveBuild(env) {
  const debug = env.DEBUG === '1';
  const e2e = env.E2E === '1';
  const target = env.TARGET === 'firefox' ? 'firefox' : 'chrome';
  // Una bandera de prueba manda sobre BETA: nunca sale una «beta» con logs o
  // con los endpoints del servidor simulado.
  const kind = e2e ? 'e2e' : debug ? 'debug' : env.BETA === '1' ? 'beta' : 'production';
  return Object.freeze({
    kind,
    target,
    dirName: buildDirName(kind, target),
    production: kind === 'production',
    debug,
    e2e,
  });
}

/**
 * Contenido del archivo de marca de un build de prueba (`null` en producción).
 *
 * @param {Build} build
 * @returns {{marca:string, tipo:string, destino:string, aviso:string}|null}
 */
export function testBuildMarker(build) {
  if (build.production || build.kind === 'beta') return null;
  return {
    marca: TEST_BUILD_NAME_TAG,
    tipo: build.kind,
    destino: build.target,
    aviso: 'Build de prueba: no se distribuye, no se empaqueta y no se carga en el navegador de uso diario.',
  };
}

/**
 * Devuelve una copia del manifiesto con el nombre marcado si el build es de
 * prueba. Así se reconoce de un vistazo en `chrome://extensions`.
 *
 * @template {{name:string}} T
 * @param {T} manifest
 * @param {Build} build
 * @returns {T}
 */
export function markManifest(manifest, build) {
  if (build.production) return { ...manifest };
  if (build.kind === 'beta') {
    return { ...manifest, name: `${manifest.name} ${BETA_NAME_TAG}`, version_name: `${manifest.version} beta` };
  }
  return { ...manifest, name: `${manifest.name} [${TEST_BUILD_NAME_TAG}: ${TEST_KINDS[build.kind].label}]` };
}
