/**
 * Build en dos fases.
 *
 * Fase 1: `src/worker/payload.js` -> `build/payload.js` (IIFE autocontenido).
 * Fase 2: el resto de bundles. El inyector importa el módulo virtual
 *         `virtual:payload-source`, que resuelve al **texto** del payload ya
 *         compilado y minificado. Así el código que se antepone al worker de
 *         Twitch viaja como una cadena literal dentro del propio bundle: no hay
 *         `eval`, ni `web_accessible_resources`, ni descarga remota.
 *
 * Rollup procesa las configuraciones del array en orden, por lo que en la fase
 * 2 el artefacto de la fase 1 ya existe en disco.
 *
 * Cada tipo de build escribe en su propia carpeta de `dist/` (ver
 * `scripts/build-targets.mjs`): solo el de producción toca `dist/chrome` y
 * `dist/firefox`; los de prueba van a `dist/e2e-*` y `dist/debug-*`, con una
 * marca en el nombre del manifiesto y un archivo `BUILD-DE-PRUEBA.json`.
 */

import { readFileSync, mkdirSync, writeFileSync, cpSync, existsSync, rmSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import terser from '@rollup/plugin-terser';
import replace from '@rollup/plugin-replace';
import {
  TEST_BUILD_MARKER_FILE,
  markManifest,
  resolveBuild,
  testBuildMarker,
} from './scripts/build-targets.mjs';

const root = dirname(fileURLToPath(import.meta.url));
const BUILD = resolveBuild(process.env);
const DEBUG = BUILD.debug;
const E2E = BUILD.e2e;
const TARGET = BUILD.target;
const outDir = resolve(root, 'dist', BUILD.dirName);
// El payload intermedio también va aparte por tipo de build. Si compartieran
// `build/payload.js`, un build de prueba lanzado a la vez que uno de producción
// (p. ej. `test:e2e` mientras corre `build`) podría colar en el injector de
// producción un payload con los endpoints del servidor simulado.
const payloadFile = resolve(root, 'build', BUILD.production ? 'payload.js' : `payload.${BUILD.kind}.js`);

/**
 * Token aleatorio del canal de control: uno por ejecución de
 * rollup, el mismo en el payload, el injector y el puente.
 */
const BUILD_TOKEN = randomBytes(8).toString('hex');

const minify = () =>
  DEBUG
    ? null
    : terser({
        compress: { passes: 2, pure_funcs: ['console.debug'], drop_debugger: true },
        format: { comments: false },
        // Los nombres de propiedad no se manglan: `chrome.*` y las claves de
        // los mensajes deben permanecer estables.
        mangle: { properties: false },
      });

/**
 * Puerto fijo del servidor simulado de e2e. Debe coincidir con el que levanta
 * `tests/e2e/mock-twitch-server.mjs`, porque el origen se compila en el bundle.
 */
export const E2E_PORT = 8899;

const defines = () =>
  replace({
    preventAssignment: true,
    values: {
      __DEBUG__: JSON.stringify(DEBUG),
      __BUILD_TOKEN__: JSON.stringify(BUILD_TOKEN),
      __GQL_ENDPOINT__: JSON.stringify(
        E2E ? `http://localhost:${E2E_PORT}/gql` : 'https://gql.twitch.tv/gql',
      ),
      __USHER_ORIGIN__: JSON.stringify(
        E2E ? `http://localhost:${E2E_PORT}` : 'https://usher.ttvnw.net',
      ),
      // Origen de las listas alternativas que admite `alt-source` además de
      // los hosts de Twitch: solo el servidor simulado y solo en el build E2E.
      __E2E_LIST_ORIGIN__: JSON.stringify(E2E ? `http://localhost:${E2E_PORT}` : ''),
    },
  });

/** Módulo virtual con el texto del payload compilado. */
function payloadSource() {
  return {
    name: 'payload-source',
    resolveId(id) {
      return id === 'virtual:payload-source' ? '\0virtual:payload-source' : null;
    },
    load(id) {
      if (id !== '\0virtual:payload-source') return null;
      if (!existsSync(payloadFile)) {
        this.error(`Falta ${payloadFile}: la fase 1 del build no se ha ejecutado.`);
      }
      const code = readFileSync(payloadFile, 'utf8');
      return `export default ${JSON.stringify(code)};`;
    },
  };
}

/** Copia el manifiesto correcto, las reglas, la UI y los iconos. */
function assets() {
  return {
    name: 'assets',
    writeBundle() {
      mkdirSync(outDir, { recursive: true });

      const manifestPath = resolve(root, 'src', `manifest.${TARGET}.json`);
      // Los builds de prueba llevan su marca en el nombre (en producción el
      // manifiesto sale tal cual).
      const manifest = markManifest(JSON.parse(readFileSync(manifestPath, 'utf8')), BUILD);

      if (E2E) {
        // Solo para las pruebas end-to-end contra el servidor simulado local.
        // Nunca forma parte de un build de distribución.
        const localhost = 'http://localhost/*';
        manifest.host_permissions.push(localhost);
        for (const cs of manifest.content_scripts) cs.matches.push(localhost);
      }

      writeFileSync(resolve(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2));

      // Archivo de marca: `npm run package` se niega a empaquetar una carpeta
      // que lo contenga. El build de producción lo borra por si alguien
      // hubiera copiado a mano un build de prueba en su carpeta.
      const marker = testBuildMarker(BUILD);
      const markerPath = resolve(outDir, TEST_BUILD_MARKER_FILE);
      if (marker) writeFileSync(markerPath, `${JSON.stringify(marker, null, 2)}\n`);
      else rmSync(markerPath, { force: true });

      cpSync(resolve(root, 'src', 'rules'), resolve(outDir, 'rules'), { recursive: true });
      cpSync(resolve(root, 'src', 'ui', 'popup.html'), resolve(outDir, 'ui', 'popup.html'));
      cpSync(resolve(root, 'src', 'ui', 'popup.css'), resolve(outDir, 'ui', 'popup.css'));
      if (existsSync(resolve(root, 'src', 'icons'))) {
        cpSync(resolve(root, 'src', 'icons'), resolve(outDir, 'icons'), { recursive: true });
      }
    },
  };
}

export default [
  // Fase 1 — payload del worker.
  {
    input: 'src/worker/payload.js',
    output: {
      file: payloadFile,
      format: 'iife',
      // Sin `name`: el IIFE no debe exportar nada al scope global del worker.
      sourcemap: false,
      strict: false,
    },
    plugins: [defines(), minify()].filter(Boolean),
    treeshake: { moduleSideEffects: true },
  },

  // Fase 2a — content scripts. Formato IIFE obligatorio: los content scripts
  // no son módulos ES y no pueden usar `import` en tiempo de ejecución.
  bundle('src/content/injector.js', 'content/injector.js', 'iife', [payloadSource()]),
  bundle('src/content/bridge.js', 'content/bridge.js', 'iife'),

  // Fase 2b — contextos que sí son módulos ES (service worker MV3 con
  // `"type": "module"` y el popup con `<script type="module">`).
  bundle('src/background/service-worker.js', 'background/service-worker.js', 'es'),
  bundle('src/ui/popup.js', 'ui/popup.js', 'es', [assets()]),
];

/**
 * @param {string} input
 * @param {string} file      Ruta relativa dentro de `dist/<target>`.
 * @param {'iife'|'es'} format
 * @param {import('rollup').Plugin[]} [extra]
 * @returns {import('rollup').RollupOptions}
 */
function bundle(input, file, format, extra = []) {
  return {
    input,
    output: {
      file: resolve(outDir, file),
      format,
      sourcemap: DEBUG ? 'inline' : false,
      // El código compartido (`src/core/*`) se duplica en cada bundle. Es
      // intencionado: elimina la carga de fragmentos y deja cada contexto
      // totalmente autocontenido, a cambio de unos pocos KB.
      inlineDynamicImports: true,
    },
    plugins: [...extra, defines(), minify()].filter(Boolean),
  };
}
