/**
 * F1: ningún script ni prueba puede desactivar el sandbox de Chrome.
 *
 * El navegador de pruebas carga páginas reales de Twitch con anuncios de
 * terceros; sin sandbox, un fallo del motor de renderizado tendría acceso
 * directo al equipo de quien las lanza. Las cuatro llamadas a `puppeteer.launch` que
 * había (e2e, perfilado, live-check y force-ad) llevaban la bandera.
 *
 * Esta prueba recorre todo el código versionado del repositorio (y, en
 * `scripts/`, `tests/` y `eval/`, también los archivos que no son código), y
 * falla si la bandera aparece escrita en cualquiera, y también si alguien abre
 * un navegador sin pasar por el lanzador común, que es quien aplica las
 * medidas.
 *
 * QUÉ SON ESTAS GUARDAS, Y QUÉ NO. Son redes contra errores, no barreras. Leen
 * el texto de los archivos, así que ven lo que está escrito y nada más:
 *
 *   - No ven un nombre montado en tiempo de ejecución. El nombre de un paquete,
 *     de un método, de una bandera o de un archivo hecho con trozos (una lista
 *     unida con `join`, una suma de cadenas, una ruta dada segmento a segmento)
 *     pasa sin que lo vean. Este mismo archivo monta así sus ejemplos, para no
 *     encontrarse a sí mismo. Cada guarda lo deja dicho con una prueba de
 *     «límite conocido».
 *   - No siguen el código: no saben qué se ejecuta ni con qué valores.
 *
 * Quien quiera saltárselas, puede. Sirven para que nadie lo haga sin darse
 * cuenta, y para que quien lo haga a propósito tenga que escribirlo de una
 * forma que se note en una revisión.
 *
 * La barrera de verdad es en ejecución, y parte de ella llega en la Fase 3.
 * Hoy el lanzador ya revisa el proceso real del navegador (ejecutable,
 * versión, banderas, perfil) y se niega a abrir contra Twitch una sesión que
 * no se anuncie como automatizada. Lo que falta es vigilar la sesión una vez
 * abierta: en la Fase 3 el lanzador observará por CDP el User-Agent con el que
 * las peticiones salen hacia Twitch y cerrará la sesión si no es el que
 * autorizó. Hasta entonces, contra un script que cambie el UA por su cuenta
 * sobre una sesión ya abierta no hay más red que la de este archivo.
 */

import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findCalls, stringLiteral } from './helpers/llamadas.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

// La cadena buscada se monta en tiempo de ejecución: si estuviera escrita
// aquí, la prueba se encontraría a sí misma.
const FLAG = ['-', '-', 'no', '-', 'sandbox'].join('');

/**
 * Carpetas en las que, además del código, se mira cualquier otro archivo
 * (fixtures, listas, JSON): lo que se busca en todos los tipos de archivo.
 */
const SCANNED = ['scripts', 'tests', 'eval'];

/** Cara pública del lanzador: lo único que importan los scripts y las pruebas con navegador. */
const LAUNCHER = 'eval/evaluator/launcher.mjs';
/** Su implementación: el único archivo que puede abrir un navegador. */
const LAUNCHER_INTERNALS = 'eval/evaluator/launcher-interno.mjs';

const rel = (file) => relative(root, file).split(sep).join('/');

/** Archivos de código: JavaScript y TypeScript, en sus tres sabores de módulo, con o sin JSX. */
const CODE = /\.[cm]?[jt]sx?$/i;

/**
 * Los archivos de un repositorio que git versiona o versionaría: los que ya
 * sigue y los nuevos que no están ignorados. Es la misma lista que mira el
 * escáner de secretos con `--all`.
 *
 * Se le pregunta a git, en vez de recorrer carpetas, para que el alcance no
 * sea una lista que haya que acordarse de ampliar: una carpeta nueva en la
 * raíz entra sola, y lo que `.gitignore` deja fuera (dependencias, builds,
 * capturas crudas, informes, los worktrees de `.claude/`, perfiles de
 * navegador) no se lee. Si git no responde, lanza: una guarda que no ha
 * podido mirar el repositorio no puede darlo por bueno.
 *
 * @param {string} dir  La raíz del repositorio.
 * @param {Record<string, string>} [env]  Variables de entorno de más para git (solo lo usa una prueba).
 * @returns {string[]} Rutas relativas a `dir`, con «/», ordenadas.
 */
function versionedFiles(dir, env = {}) {
  const out = execFileSync('git', ['-C', dir, 'ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'ignore'],
    env: { ...process.env, ...env },
  });
  // Sin repetidos (un archivo en conflicto sale varias veces) y sin los que
  // git sigue pero ya no están en el disco.
  return [...new Set(out.split('\0').filter(Boolean))].filter((name) => existsSync(join(dir, name))).sort();
}

const versioned = versionedFiles(root);

/** Todo el código del repositorio, esté en la carpeta que esté. */
const scripts = versioned.filter((name) => CODE.test(name)).map((name) => join(root, name));

/** El código y, en `scripts/`, `tests/` y `eval/`, también todo lo demás. */
const files = versioned
  .filter((name) => CODE.test(name) || SCANNED.some((dir) => name.startsWith(`${dir}/`)))
  .map((name) => join(root, name));

/** Nombre del paquete, montado en tiempo de ejecución para los ejemplos. */
const PKG = ['pup', 'peteer'].join('');

/**
 * El código de cada línea de un archivo: la línea sin los comentarios con los
 * que empieza. Una línea que es solo comentario (`// …`, `/* … *\/`, o una de
 * las de dentro de un `/** … *\/` de varias líneas) da la cadena vacía; si
 * tras cerrar un comentario de bloque hay algo, eso sí es código.
 *
 * Una línea que empieza por `*` solo es comentario si continúa un bloque que
 * se abrió más arriba, al principio de una línea, y sigue abierto. Fuera de un
 * bloque es código: un método generador (`*abrir() { … }`) o una
 * multiplicación partida en dos líneas. Y dentro de un bloque abierto, la
 * línea que NO empieza por `*` se mira como código aunque sea texto del
 * comentario: de más, nunca de menos.
 *
 * No es un analizador de JavaScript: no sabe de cadenas ni de plantillas, así
 * que una línea de una plantilla que empiece por `/*` le parece un comentario.
 *
 * @param {string} source
 * @returns {{lines: string[], open: boolean}}
 *   Una entrada por línea, y si el archivo acaba dentro de un bloque sin cerrar.
 */
function scanCode(source) {
  let open = false;
  const lines = source.split('\n').map((line) => {
    let rest = line.trimStart();
    for (;;) {
      const opens = rest.startsWith('/*');
      if (!opens && !(open && rest.startsWith('*'))) break;
      // El cierre se busca después de la apertura: `/*/` no se cierra a sí mismo.
      const end = rest.indexOf('*/', opens ? 2 : 0);
      if (end === -1) {
        open = true;
        return '';
      }
      open = false;
      rest = rest.slice(end + 2).trimStart();
    }
    // Texto de un bloque abierto que no empieza por `*`: si lo cierra, cerrado queda.
    if (open && rest.includes('*/')) open = false;
    return rest.startsWith('//') ? '' : rest;
  });
  return { lines, open };
}

/** @param {string} source */
const codeLines = (source) => scanCode(source).lines;

/**
 * Una cadena que nombra Puppeteer, `puppeteer-core` o `@puppeteer/browsers`
 * (que también sabe lanzar un navegador), o cualquier ruta dentro de ellos:
 * los tres exportan sus módulos internos (`puppeteer-core/internal/…`,
 * `puppeteer/lib/…`).
 *
 * Vale el nombre a secas y vale la ruta que llega al paquete a través de la
 * carpeta de dependencias (`../node_modules/puppeteer/…`, relativa, con las
 * barras de Windows o como `file:`), que abre el mismo módulo.
 *
 * Y vale toda la familia: cualquier `puppeteer-*` y cualquier `@puppeteer/*`.
 * Los de terceros (puppeteer-extra y sus plugins, puppeteer-cluster…)
 * envuelven al de verdad y abren navegadores igual, y alguno existe
 * precisamente para esconder la automatización. Hoy no hay ninguno instalado;
 * si un día hiciera falta, tendría que entrar por el lanzador.
 *
 * Lo que no cuenta es el nombre del paquete en mitad de otra ruta, como la de
 * su caché de navegadores (`~/.cache/puppeteer`).
 */
const PUPPETEER_SPECIFIER =
  /['"`](?:[^'"`\n]*node_modules[\\/]+)?(?:@puppeteer[\\/]+[^'"`\s]*|puppeteer(?:-[\w.-]+)?(?:[\\/]+[^'"`\s]*)?)['"`]/;

/**
 * Las líneas de un archivo que nombran el paquete en una cadena, fuera de un
 * comentario.
 *
 * No se mira la forma de la importación (`from`, `import(`, `require(`,
 * `createRequire(…)(`, `require.resolve(`…), solo la cadena: así da igual
 * cómo se llegue al módulo y en cuántas líneas se reparta la sentencia, porque
 * el nombre del paquete tiene que estar escrito en alguna. Los tipos de JSDoc
 * dentro de un comentario no cuentan: no ejecutan nada.
 *
 * @param {string} source
 * @returns {number[]} Línea (desde 1) de cada una.
 */
const puppeteerImports = (source) => codeLines(source).flatMap((code, index) => (PUPPETEER_SPECIFIER.test(code) ? [index + 1] : []));

/**
 * La llamada que abre un navegador (`launch`) o se engancha a uno abierto
 * (`connect`) sobre el objeto `puppeteer`, también repartida en varias líneas.
 * Se busca en todo el texto, comentarios incluidos.
 */
const PUPPETEER_LAUNCH = /\bpuppeteer\s*\.\s*(?:launch|connect)\s*\(/g;

/**
 * @param {string} source
 * @returns {number[]} Línea (desde 1) de cada una de esas llamadas.
 */
const launchCalls = (source) =>
  [...source.matchAll(PUPPETEER_LAUNCH)].map((match) => source.slice(0, match.index).split('\n').length);

/**
 * Las guardas de este archivo miran el texto de los archivos del repositorio.
 * Si un archivo de código queda fuera de lo que recorren, lo que lleve dentro
 * no lo ve ninguna: por eso recorren todo el código versionado, esté donde
 * esté, y no una lista de carpetas que haya que acordarse de ampliar.
 */
describe('qué archivos recorren las guardas', () => {
  test('todo el código del repositorio, también el de fuera de scripts/, tests/ y eval/', () => {
    const scanned = scripts.map(rel);
    expect(scanned).toEqual(
      expect.arrayContaining([
        // La extensión.
        'src/content/injector.js',
        'src/worker/payload.js',
        'src/background/service-worker.js',
        'src/core/backup-source.js',
        'src/ui/popup.js',
        // La raíz.
        'eslint.config.mjs',
        'jest.config.mjs',
        'rollup.config.mjs',
        // Y lo de siempre.
        'scripts/live-check.mjs',
        'tests/perf/profile.mjs',
        'tests/security/audit.mjs',
        'tests/unit/no-sandbox-flag.test.js',
        LAUNCHER,
        LAUNCHER_INTERNALS,
      ]),
    );
    // Solo código.
    expect(scanned.filter((name) => !CODE.test(name))).toEqual([]);
  });

  test('sin leer dependencias, builds, capturas crudas ni otros worktrees', () => {
    const scanned = files.map(rel);
    for (const skipped of ['node_modules/', 'dist/', 'build/', 'reports/', 'eval/raw/', '.claude/worktrees/']) {
      expect(scanned.filter((name) => name.startsWith(skipped) || name.includes(`/${skipped}`))).toEqual([]);
    }
    // Lo que no es código solo se mira donde ya se miraba: fixtures y datos de las pruebas.
    expect(scanned).toEqual(expect.arrayContaining(['eval/evaluator/entorno.json']));
    expect(scanned.filter((name) => !CODE.test(name) && !/^(?:scripts|tests|eval)\//.test(name))).toEqual([]);
  });

  test('en un repositorio de prueba: ve una carpeta nueva y todas las extensiones de código; no lee lo que git ignora', () => {
    const repo = mkdtempSync(join(tmpdir(), 'ttvab-guardas-test-'));
    try {
      execFileSync('git', ['init', '-q', '-b', 'main', repo]);
      // Con las mismas reglas de exclusión que el repositorio de verdad.
      copyFileSync(join(root, '.gitignore'), join(repo, '.gitignore'));
      const put = (name) => {
        mkdirSync(dirname(join(repo, name)), { recursive: true });
        writeFileSync(join(repo, name), '// x\n');
      };
      const code = [
        // Una carpeta nueva en la raíz, y un archivo suelto en ella.
        'herramientas/nuevo.mjs',
        'herramientas/sub/otro.js',
        'suelto.cjs',
        // TypeScript, en sus tres sabores, y con JSX.
        'tipos/a.ts',
        'tipos/b.mts',
        'tipos/c.cts',
        'ui/vista.jsx',
        'ui/vista.tsx',
        // La extensión en mayúsculas es el mismo tipo de archivo.
        'MAYUSCULAS.MJS',
        // Una carpeta `build` que no es la de la raíz es código.
        'src/core/build/paso.js',
        'docs/ejemplo.js',
        '.claude/hooks/guarda.mjs',
      ];
      const ignored = [
        'node_modules/paquete/index.js',
        'tests/node_modules/otro/index.js',
        'dist/chrome/content/injector.js',
        'build/payload.js',
        'eval/raw/captura.js',
        '.claude/worktrees/wf_1/scripts/copia.mjs',
        'reports/informe.js',
        'coverage/lcov-report/prettify.js',
      ];
      const notCode = ['README.md', 'datos.json', 'tests/fixtures/lista.m3u8', 'script.sh'];
      [...code, ...ignored, ...notCode].forEach(put);

      const listed = versionedFiles(repo);
      expect(listed.filter((name) => CODE.test(name))).toEqual([...code].sort());
      expect(listed).toEqual(expect.arrayContaining(notCode));
      expect(listed.filter((name) => ignored.includes(name))).toEqual([]);

      // Un archivo ya versionado que se ha borrado del disco no se lista: no hay nada que leer.
      execFileSync('git', ['-C', repo, 'add', '--', 'suelto.cjs']);
      rmSync(join(repo, 'suelto.cjs'));
      expect(versionedFiles(repo)).not.toContain('suelto.cjs');
    } finally {
      rmSync(repo, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  test('si no se puede preguntar a git, falla: no se da por bueno un repositorio que no se ha mirado', () => {
    const notARepo = mkdtempSync(join(tmpdir(), 'ttvab-guardas-test-'));
    try {
      // Con el techo puesto ahí, git no sube a buscar un repositorio por encima.
      expect(() => versionedFiles(notARepo, { GIT_CEILING_DIRECTORIES: dirname(notARepo) })).toThrow();
    } finally {
      rmSync(notARepo, { recursive: true, force: true });
    }
  });
});

describe('la bandera que desactiva el sandbox de Chrome', () => {
  test('la búsqueda cubre los cuatro archivos que la llevaban y el lanzador', () => {
    const scanned = files.map(rel);
    expect(scanned).toEqual(
      expect.arrayContaining([
        'scripts/live-check.mjs',
        'scripts/force-ad-check.mjs',
        'tests/e2e/adblock.e2e.test.js',
        'tests/perf/profile.mjs',
        LAUNCHER,
        LAUNCHER_INTERNALS,
      ]),
    );
    expect(scanned.some((file) => file.startsWith('eval/raw/'))).toBe(false);
    expect(scanned.some((file) => file.includes('node_modules'))).toBe(false);
  });

  test('la búsqueda cubre también los scripts de la raíz del repositorio', () => {
    expect(scripts.map(rel)).toEqual(expect.arrayContaining(['eslint.config.mjs', 'jest.config.mjs', 'rollup.config.mjs']));
  });

  test('no aparece en ningún archivo de código del repositorio, ni en nada de scripts/, tests/ y eval/', () => {
    const offenders = [];
    for (const file of files) {
      const lines = readFileSync(file, 'latin1').split('\n');
      lines.forEach((line, index) => {
        if (line.toLowerCase().includes(FLAG)) offenders.push(`${rel(file)}:${index + 1}`);
      });
    }
    expect(offenders).toEqual([]);
  });
});

describe('solo el lanzador abre navegadores', () => {
  test('nadie más llama a puppeteer.launch ni a connect', () => {
    const offenders = [];
    for (const file of scripts) {
      if (rel(file) === LAUNCHER_INTERNALS) continue;
      for (const line of launchCalls(readFileSync(file, 'utf8'))) offenders.push(`${rel(file)}:${line}`);
    }
    expect(offenders).toEqual([]);
  });

  // El nombre del objeto se monta en tiempo de ejecución (`PKG`): esta prueba
  // también se recorre a sí misma.
  test.each([
    [`const browser = await ${PKG}.launch({ headless: true });`],
    [`const browser = await ${PKG}\n  .launch(options);`],
    [`await ${PKG} . connect ({ browserWSEndpoint });`],
  ])('detecta la llamada: %s', (source) => {
    expect(launchCalls(source)).toHaveLength(1);
  });

  test('da la línea de la llamada, y no se confunde con otros objetos', () => {
    expect(launchCalls(`const a = 1;\nconst b = await ${PKG}\n  .launch();`)).toEqual([2]);
    expect(launchCalls('const fake = fakePuppeteer();\nawait launcher.launch();\nserver.connect();')).toEqual([]);
  });

  test('nadie más importa Puppeteer para ejecutarlo', () => {
    const offenders = [];
    for (const file of scripts) {
      if (rel(file) === LAUNCHER_INTERNALS) continue;
      for (const line of puppeteerImports(readFileSync(file, 'utf8'))) offenders.push(`${rel(file)}:${line}`);
    }
    expect(offenders).toEqual([]);
  });

  // En los ejemplos el nombre del paquete se monta en tiempo de ejecución
  // (`PKG`): esta prueba también se recorre a sí misma.
  test.each([
    [`import p from '${PKG}';`],
    [`import p from "${PKG}-core";`],
    [`const p = require('${PKG}');`],
    [`const { default: p } = await import('${PKG}');`],
    // `@puppeteer/browsers` también sabe lanzar un navegador (`launch`), y es
    // dependencia directa desde que el lanzador la usa.
    [`import { launch } from '@${PKG}/browsers';`],
    [`const { launch } = await import('@${PKG}/browsers');`],
    [`const browsers = require('@${PKG}/browsers');`],
    // Un comentario al principio de la línea no esconde el código que le sigue.
    [`/** nota */ const p = (await import('${PKG}')).default;`],
    [`  /* a */ /* b */ import p from '${PKG}';`],
    [`   */ import p from '${PKG}';`],
    // Los cinco huecos que señaló el auditor (ronda 3, C6).
    // 1. Una ruta dentro del paquete: la parte interna de puppeteer-core…
    [`import { ChromeLauncher } from '${PKG}-core/internal/node/ChromeLauncher.js';`],
    // 2. …o la de los otros dos paquetes.
    [`import p from '${PKG}/lib/puppeteer/puppeteer.js';`],
    [`import { launch } from "@${PKG}/browsers/lib/launch.js";`],
    // 3. `from` y el nombre del paquete, en líneas distintas.
    [`import p from\n  '${PKG}';`],
    [`import {\n  launch,\n} from\n  '@${PKG}/browsers';`],
    // 4. `import(` con el paquete en la línea siguiente.
    [`const { default: p } = await import(\n  '${PKG}'\n);`],
    // 5. `createRequire`, que no pasa por `require(`.
    [`const p = createRequire(import.meta.url)('${PKG}');`],
    // Y otras formas de llegar al mismo módulo.
    [`const ruta = require.resolve('${PKG}-core');`],
    [`const p = await import(\`${PKG}\`);`],
    [`export * from '${PKG}';`],
    // Una línea que empieza por «*» fuera de un comentario es código (ronda 4):
    // un método generador…
    [`const lanzador = {\n  *abrir() { yield import('${PKG}'); },\n};`],
    [`class Lanzador {\n  static *[Symbol.iterator]() {}\n  * abrir() { return require('${PKG}'); }\n}`],
    // …también justo después de un comentario ya cerrado…
    [`/**\n * Abre el navegador.\n */\n*abrir() { yield import('${PKG}'); }`],
    // …o una multiplicación partida en dos líneas.
    [`const veces = 2\n  * require('${PKG}').defaultArgs().length;`],
    // Dentro de un bloque abierto, el texto que no empieza por «*» se mira
    // igual: de más, nunca de menos.
    [`/*\n  import p from '${PKG}';\n*/`],
    // Por la ruta de la carpeta de dependencias, que llega al mismo módulo sin
    // pasar por el nombre del paquete «a secas» (ronda 4): relativa…
    [`import p from '../node_modules/${PKG}/lib/puppeteer/puppeteer.js';`],
    [`const p = await import('../../node_modules/${PKG}-core/lib/puppeteer/puppeteer-core.js');`],
    [`const { launch } = require('./node_modules/@${PKG}/browsers/lib/main.js');`],
    [`const dir = resolve(root, 'node_modules/${PKG}-core');`],
    // …con las barras de Windows…
    [`const p = require("..\\\\node_modules\\\\${PKG}");`],
    // …o como URL de archivo.
    [`await import('file:///C:/repo/node_modules/${PKG}/lib/puppeteer/puppeteer.js');`],
    [`await import(\`file://\${root}/node_modules/@${PKG}/browsers/lib/launch.js\`);`],
    // Los paquetes de terceros de la familia envuelven al de verdad y también
    // abren navegadores; alguno existe para esconder la automatización.
    [`import p from '${PKG}-extra';`],
    [`import stealth from '${PKG}-extra-plugin-stealth';`],
    [`const { Cluster } = require('${PKG}-cluster');`],
    [`import { otra } from '${PKG}-extra-cosa';`],
    [`import { createRunner } from '@${PKG}/replay';`],
  ])('detecta: %s', (source) => {
    expect(puppeteerImports(source).length).toBeGreaterThan(0);
  });

  // Lo que da sentido a lo anterior: saber cuándo se está dentro de un bloque.
  // Si un archivo se quedara «dentro» hasta el final, sus líneas con «*»
  // dejarían de mirarse: aquí se vería.
  test('ningún archivo recorrido acaba dentro de un comentario de bloque sin cerrar', () => {
    expect(scripts.filter((file) => scanCode(readFileSync(file, 'utf8')).open).map(rel)).toEqual([]);
    expect(scanCode('const a = 1;\n/**\n * sin cerrar').open).toBe(true);
    expect(scanCode('/* abre\n  texto libre */ const a = 1;\n* b() {}').open).toBe(false);
  });

  test('da la línea, también detrás de un comentario de varias líneas', () => {
    const source = ['/**', ' * Nota.', ' */', "const a = 'otra cosa';", `const p = require('${PKG}');`].join('\n');
    expect(puppeteerImports(source)).toEqual([5]);
  });

  test.each([
    // Los tipos de JSDoc no ejecutan nada.
    [`/** @param {import('${PKG}').Page} page */`],
    [`/**\n * @returns {Promise<import('${PKG}').Browser>}\n */`],
    [`// antes: import p from '${PKG}';`],
    [`  /* import p from '${PKG}'; */`],
    [`/* nota */ // import p from '${PKG}';`],
    ["import { launchBrowser } from '../../eval/evaluator/launcher.mjs';"],
    // Pasar por la carpeta de dependencias hacia otro paquete no es importar este.
    ["const jestBin = resolve(root, 'node_modules', 'jest', 'bin', 'jest.js');"],
    ["const bin = './node_modules/jest/bin/jest.js';"],
    ["    ignores: ['dist/**', 'build/**', 'node_modules/**', 'reports/**'],"],
    // La caché de navegadores lleva el nombre del paquete, pero no es el paquete.
    [`const cache = join(homedir(), '.cache/${PKG}/chrome');`],
    [`  ['caché dentro de las dependencias', 'C:/repo/node_modules/.cache/${PKG}'],`],
    [`const perfil = '${PKG}_dev_chrome_profile-abc';`],
    // Nombrar el paquete dentro de otra cadena o de una expresión regular no es importarlo.
    [`  ['usuario de la imagen Docker', '/home/pptruser/.cache/${PKG}'],`],
    [`  { re: /(^|\\/)\\.?(chrome|browser|${PKG})-profile[^/]*\\//i, what: 'perfil del navegador de pruebas' },`],
    [`const puppeteer = { async launch(options) {} };`],
    [`/**\n * @returns {Promise<{\n *   browser: import('${PKG}').Browser,\n * }>}\n */`],
    // Un bloque que se cierra en la misma línea en la que sigue el código.
    [`/**\n * import p from '${PKG}';\n */ const p = null;`],
  ])('no confunde: %s', (source) => {
    expect(puppeteerImports(source)).toEqual([]);
  });

  // Lo que la guarda NO ve, dicho con una prueba para que conste (ver la
  // cabecera del archivo): un nombre montado en tiempo de ejecución.
  test('límite conocido: el nombre del paquete montado en tiempo de ejecución no se ve', () => {
    expect(puppeteerImports("const p = await import(['pup', 'peteer'].join(''));")).toEqual([]);
    expect(puppeteerImports("const p = require('pup' + 'peteer');")).toEqual([]);
    expect(puppeteerImports("const p = require(resolve(root, 'node_modules', nombre, 'lib', 'main.js'));")).toEqual([]);
  });

  test('el lanzador sí lo hace, y solo en su implementación', () => {
    expect(readFileSync(join(root, LAUNCHER_INTERNALS), 'utf8')).toMatch(/puppeteer\.launch\(/);
    expect(readFileSync(join(root, LAUNCHER), 'utf8')).not.toMatch(/puppeteer\s*\.\s*(?:launch|connect)/);
  });
});

/**
 * La variante del lanzador con dependencias inyectables (Puppeteer, la red, la
 * lista de navegadores instalados, la política de aislamiento) existe para las
 * pruebas unitarias. Un script que la usara podría abrir contra Twitch un
 * Chrome antiguo o autorizar el UA normal sin el archivo de política.
 *
 * Por eso vive en un módulo interno, y lo que se vigila aquí es quién lo
 * NOMBRA: la cara pública (`launchBrowser(options)`) rechaza un segundo
 * argumento, así que la única forma de inyectar dobles es importar el módulo
 * interno. Mirar la ruta de importación no depende de cómo se haga después la
 * llamada (directa, con un alias, con `.call` o `.apply`, con los argumentos
 * esparcidos), que es donde fallaba el analizador de argumentos que había
 * antes aquí.
 */
describe('el módulo interno del lanzador solo lo importan el lanzador y sus pruebas unitarias', () => {
  const INTERNALS_NAME = 'launcher-interno';

  /** ¿Puede este archivo importar el módulo interno? */
  const mayUseInternals = (name) => name === LAUNCHER || name === LAUNCHER_INTERNALS || name.startsWith('tests/unit/');

  /**
   * Como hace Node al resolver una ruta de importación: `%2D` es `-`. En una
   * ruta relativa o `file:`, cualquier letra del nombre se puede escribir
   * codificada (`launcher%2Dinterno.mjs`, `%75nit/`) y se abre el mismo
   * archivo (medido con Node 22: una sola pasada; `%252D` no se decodifica dos
   * veces). Lo que no sea `%XX` se deja como está.
   * @param {string} text
   */
  const decodePercent = (text) => text.replace(/%([0-9a-f]{2})/gi, (_all, hex) => String.fromCharCode(parseInt(hex, 16)));

  /**
   * ¿El texto nombra el módulo interno? En cualquier sitio: una importación,
   * una cadena, un comentario. Sin distinguir mayúsculas, porque en Windows la
   * ruta `LAUNCHER-INTERNO.mjs` abre el mismo archivo.
   * @param {string} text
   */
  const namesInternals = (text) => decodePercent(text).toLowerCase().includes(INTERNALS_NAME);

  /**
   * ¿El texto usa el nombre corto de Windows de algún módulo (`LAUNCH~1.MJS`)?
   * Ese nombre abre el mismo archivo sin nombrarlo.
   * @param {string} text
   */
  const usesShortModuleName = (text) => /~\d+\.(?:m?js|cjs)\b/i.test(decodePercent(text));

  /**
   * Una ruta que entra en una carpeta `unit/`, con el principio de la ruta a
   * la vista (`./`, `../`, `/`, `file:`, una unidad). Se busca en cualquier
   * línea, comentarios incluidos. Sin distinguir mayúsculas, como el nombre
   * del módulo interno: en Windows `UNIT/` es la misma carpeta.
   */
  const UNIT_PATH_ANCHORED = /['"`](?:\.{1,2}[\\/]|[\\/]|file:|[A-Za-z]:)(?:[^'"`\n]*[\\/])?unit[\\/]/i;

  /**
   * La misma ruta escrita sin ese principio (`'tests/unit/…'`), que no vale
   * para un `import` pero sí para `spawn`, `resolve` o `readFile`. Se busca
   * solo en el código: los comentarios nombran así a las pruebas. Y sin
   * asteriscos por medio, para no tomar por ruta un patrón como el de
   * `testMatch`.
   */
  const UNIT_PATH_BARE = /['"`](?:[^'"`\n*]*[\\/])?unit[\\/]/i;

  /**
   * Las líneas con una ruta que entra en `tests/unit/`. Lo que hay allí puede
   * importar el módulo interno, así que nadie de fuera puede usarlo a su vez:
   * sería una forma de llegar a los dobles con un intermediario.
   * @param {string} source
   * @returns {number[]} Línea (desde 1) de cada una.
   */
  const unitTestPaths = (source) => {
    const code = codeLines(source);
    return source
      .split('\n')
      .flatMap((line, index) => (UNIT_PATH_ANCHORED.test(decodePercent(line)) || UNIT_PATH_BARE.test(decodePercent(code[index])) ? [index + 1] : []));
  };

  const outsiders = scripts.filter((file) => !mayUseInternals(rel(file)));

  test('nadie más nombra el módulo interno, ni por su nombre corto de Windows', () => {
    const offenders = [];
    for (const file of outsiders) {
      const lines = readFileSync(file, 'utf8').split('\n');
      lines.forEach((line, index) => {
        if (namesInternals(line) || usesShortModuleName(line)) offenders.push(`${rel(file)}:${index + 1}`);
      });
    }
    expect(offenders).toEqual([]);
  });

  test('nadie de fuera importa nada de tests/unit/', () => {
    const offenders = [];
    for (const file of outsiders) {
      for (const line of unitTestPaths(readFileSync(file, 'utf8'))) offenders.push(`${rel(file)}:${line}`);
    }
    expect(offenders).toEqual([]);
  });

  test('la búsqueda ve el módulo interno, a quien lo importa y las seis llamadas reales', () => {
    const scanned = scripts.map(rel);
    expect(scanned).toEqual(expect.arrayContaining([LAUNCHER, LAUNCHER_INTERNALS]));
    expect(existsSync(join(root, LAUNCHER_INTERNALS))).toBe(true);

    // Quién nombra el módulo interno hoy: la cara pública y las pruebas unitarias.
    const users = scripts.filter((file) => rel(file) !== LAUNCHER_INTERNALS && namesInternals(readFileSync(file, 'utf8'))).map(rel);
    expect(users.sort()).toEqual([
      LAUNCHER,
      'tests/unit/helpers/sesion-sin-cerrar.mjs',
      'tests/unit/launcher-sin-paquete.test.js',
      'tests/unit/launcher.test.js',
      'tests/unit/no-sandbox-flag.test.js',
    ]);

    // Y quién abre un navegador: todos por la cara pública.
    const callers = outsiders.filter((file) => /\blaunchBrowser\b/.test(readFileSync(file, 'utf8'))).map(rel);
    expect(callers.sort()).toEqual([
      'scripts/force-ad-check.mjs',
      'scripts/live-check.mjs',
      'tests/e2e/adblock.e2e.test.js',
      // El único de L1: las pruebas de `tests/e2e/eval/` piden el navegador ahí.
      'tests/e2e/lanzador.e2e.test.js',
      'tests/perf/profile.mjs',
    ]);
    for (const caller of callers) {
      expect(readFileSync(join(root, caller), 'utf8')).toMatch(/import \{[^}]*\blaunchBrowser\b[^}]*\} from '[./]+\/eval\/evaluator\/launcher\.mjs';/);
    }
  });

  test('la cara pública no deja pasar un segundo argumento al módulo interno', () => {
    const source = readFileSync(join(root, LAUNCHER), 'utf8');
    // Una sola llamada a la variante con dobles, y solo con las opciones.
    expect(source.match(/launchBrowserWithDeps\s*\(/g)).toHaveLength(1);
    expect(source).toMatch(/return launchBrowserWithDeps\(options\);/);
  });

  test.each([
    ["import { launchBrowserWithDeps } from '../eval/evaluator/launcher-interno.mjs';"],
    ["const interno = await import('../../eval/evaluator/launcher-interno.mjs');"],
    ['} from\n  "./launcher-interno.mjs";'],
    ["const { launchBrowserWithDeps: abrir } = require('./LAUNCHER-INTERNO.mjs');"],
    ["const abrir = createRequire(import.meta.url)('../eval/evaluator/launcher-interno.mjs');"],
    ["export * from './launcher-interno.mjs';"],
    ["await import('file:///C:/repo/eval/evaluator/launcher-interno.mjs');"],
    ["const ruta = join(here, 'launcher-interno' + '.mjs');"],
    // Con letras codificadas, que Node decodifica al importar (ronda 4).
    ["const interno = await import('../eval/evaluator/launcher%2Dinterno.mjs');"],
    ["import { launchBrowserWithDeps } from './l%61uncher-interno.mjs';"],
    ["await import('./launcher%2dinterno%2Emjs');"],
    ["await import('file:///C:/repo/eval/evaluator/%6C%61%75%6E%63%68%65%72%2D%69%6E%74%65%72%6E%6F.mjs');"],
  ])('detecta que se nombra el módulo interno: %s', (source) => {
    expect(source.split('\n').some(namesInternals)).toBe(true);
  });

  test.each([
    ["await import('../eval/evaluator/LAUNCH~1.MJS');"],
    ["require('./launch~2.mjs')"],
    ["import x from './LA1B2C~1.js';"],
    // También con la virgulilla o el punto codificados.
    ["await import('../eval/evaluator/LAUNCH%7E1.MJS');"],
    ["await import('./launch~1%2Emjs');"],
  ])('detecta un nombre corto de Windows: %s', (source) => {
    expect(usesShortModuleName(source)).toBe(true);
  });

  test.each([
    ["import { doblesDelLanzador } from '../unit/helpers/dobles.mjs';"],
    ["await import('../../tests/unit/helpers/sesion-sin-cerrar.mjs');"],
    ["spawnSync(process.execPath, ['./tests/unit/helpers/sesion-sin-cerrar.mjs']);"],
    ['require("..\\\\unit\\\\helpers\\\\dobles.cjs")'],
    ["import('file:///C:/repo/tests/unit/launcher.test.js')"],
    // También en un comentario, si la ruta lleva su principio.
    ["// import { dobles } from '../unit/helpers/dobles.mjs';"],
    ["// import { dobles } from '../UNIT/helpers/dobles.mjs';"],
    // Con letras codificadas (ronda 4).
    ["await import('../%75nit/helpers/dobles.mjs');"],
    // Con otras mayúsculas, que en Windows es la misma carpeta.
    ["await import('../UNIT/helpers/dobles.mjs');"],
    // Escrita sin «./» delante: no vale para importar, pero sí para ejecutar,
    // resolver o leer el archivo.
    ["spawnSync(process.execPath, ['tests/unit/helpers/sesion-sin-cerrar.mjs']);"],
    ["const doble = resolve(root, 'tests/unit/helpers/dobles.mjs');"],
    ['const doble = join(root, "tests\\\\unit\\\\dobles.cjs");'],
    ["const fuente = readFileSync(`tests/unit/launcher.test.js`, 'utf8');"],
    ["const doble = await import(pathToFileURL(resolve('unit/helpers/dobles.mjs')).href);"],
    // Detrás de un comentario ya cerrado, sigue siendo código.
    ["/**\n * Nota.\n */\nconst doble = resolve(root, 'tests/unit/helpers/dobles.mjs');"],
  ])('detecta una ruta que entra en tests/unit/: %s', (source) => {
    expect(unitTestPaths(source).length).toBeGreaterThan(0);
  });

  test.each([
    ["import { launchBrowser } from '../eval/evaluator/launcher.mjs';"],
    ["import { launchBrowser } from '../../eval/evaluator/launcher.mjs';"],
    ['// la implementación interna del lanzador'],
    ["testMatch: ['**/tests/unit/**/*.test.js'],"],
    // Los comentarios nombran así a las pruebas: no es una ruta que se use.
    ['/**\n * (`tests/unit/package.test.js`) falla en cuanto un patrón de esta lista deja\n */'],
    ["// lo comprueba 'tests/unit/twitch-urls.test.js'"],
    ["      displayName: 'unit',"],
    ["const aproximado = '~3 s';"],
    ["const progreso = '100%25 de las pruebas';"],
  ])('no confunde: %s', (source) => {
    expect(source.split('\n').some((line) => namesInternals(line) || usesShortModuleName(line))).toBe(false);
    expect(unitTestPaths(source)).toEqual([]);
  });

  test('límite conocido: una ruta montada en tiempo de ejecución no se ve', () => {
    expect(namesInternals("await import(join(here, ['launcher', 'interno'].join('-') + '.mjs'));")).toBe(false);
    expect(unitTestPaths("const doble = resolve(root, 'tests', 'unit', 'helpers', 'dobles.mjs');")).toEqual([]);
  });
});

/**
 * El modo «UA normal» (hacerse pasar por un Chrome normal) solo se permite si
 * la guarda del lanzador lo autoriza. Si un script pudiera cambiar el UA por
 * su cuenta sobre una sesión ya abierta, o esconder de otra forma que el
 * navegador está automatizado, la guarda no serviría de nada: todo eso,
 * cuando llegue, tiene que vivir dentro del lanzador.
 */
describe('solo el lanzador puede cambiar el UA u ocultar la automatización', () => {
  // Todo se monta en tiempo de ejecución, como la bandera del sandbox: esta
  // prueba también se recorre a sí misma.
  const J = (...parts) => parts.join('');
  const QUOTE = '[\'"`]';
  const NAV = J('navi', 'gator');
  const UA_PROPERTIES = J('(?:user', 'Agent|user', 'AgentData|web', 'driver|platform|vendor|app', 'Version)');

  /** @type {Array<[string, RegExp]>} Qué se busca y con qué expresión. */
  const UA_PATTERNS = [
    // El método de la página y las órdenes de CDP (Network y Emulation).
    ['cambiar el UA', new RegExp(J('set', 'User', 'Agent'), 'gi')],
    ['cambiar el UA por CDP', new RegExp(J('User', 'Agent', 'Override'), 'gi')],
    ['la bandera de Chrome que cambia el UA', new RegExp(J('--', 'user', '-', 'agent'), 'gi')],
    // Las cabeceras: todas a la vez, o una a una en las órdenes Fetch.
    ['cabeceras extra', new RegExp(J('set', 'Extra', 'HTTP', 'Headers'), 'gi')],
    ['una cabecera con el UA', new RegExp(J(QUOTE, 'user', '-', 'agent', QUOTE), 'gi')],
    ['una cabecera de client hints', new RegExp(J('sec', '-ch-', 'ua'), 'gi')],
    ['los client hints del UA', new RegExp(J('user', 'Agent', 'Metadata'), 'gi')],
    // Emular un dispositivo: en Puppeteer 25, el método de la página que lo
    // hace pone su tamaño de pantalla y también su UA. Las demás emulaciones
    // (`emulateCPUThrottling`, `emulateMediaFeatures`…) llevan otro nombre.
    ['emular un dispositivo', new RegExp(J('\\bemu', 'late\\s*\\('), 'gi')],
    ['los dispositivos que trae Puppeteer, con su UA', new RegExp(J('Known', 'Devices'), 'gi')],
    // Lo que delata la automatización además del UA.
    ['la bandera que oculta la automatización', new RegExp(J('Automation', 'Controlled'), 'gi')],
    ['la orden de CDP que la oculta', new RegExp(J('Automation', 'Override'), 'gi')],
    ['desactivar funciones de Blink', new RegExp(J('disable', '-blink-', 'features'), 'gi')],
    ['la propiedad que delata la automatización', new RegExp(J('web', 'driver'), 'gi')],
    // Redefinir lo que la página ve en `navigator`.
    ['redefinir propiedades de navigator', new RegExp(J('define(?:Property|Properties)\\s*\\([^;]{0,80}?\\b', NAV, '\\b'), 'gi')],
    ['redefinir con los métodos antiguos', new RegExp(J('__define', '(?:Getter|Setter)__'), 'gi')],
    ['tocar el prototipo de navigator', new RegExp(J(NAV, '\\s*\\.\\s*(?:prototype|__proto__)\\b'), 'gi')],
    [
      'asignar una propiedad de navigator',
      new RegExp(J('\\b', NAV, '\\s*(?:\\.\\s*|\\[\\s*', QUOTE, ')', UA_PROPERTIES, '\\b', QUOTE, '?\\s*\\]?\\s*=(?!=)'), 'gi'),
    ],
  ];

  /**
   * @param {string} text
   * @returns {number[]} Línea (desde 1) de cada cosa que cambia el UA u oculta la automatización.
   */
  const uaOffences = (text) =>
    UA_PATTERNS.flatMap(([, pattern]) => [...text.matchAll(pattern)].map((match) => text.slice(0, match.index).split('\n').length));

  test('nadie más lo hace en ningún archivo de código del repositorio, ni en nada de scripts/, tests/ y eval/', () => {
    const offenders = [];
    for (const file of files) {
      if (rel(file) === LAUNCHER_INTERNALS) continue;
      for (const line of uaOffences(readFileSync(file, 'latin1'))) offenders.push(`${rel(file)}:${line}`);
    }
    expect(offenders).toEqual([]);
  });

  test.each([
    // Cambiar el UA.
    [['await page.', 'set', 'User', 'Agent', "('Mozilla/5.0 …');"]],
    [["await client.send('Network.", 'set', 'User', 'Agent', "Override', { userAgent });"]],
    [["await client.send('Emulation.", 'set', 'User', 'Agent', "Override', { userAgent });"]],
    [["extraArgs: ['", '-', '-', 'user', '-', "agent=Mozilla/5.0 …'],"]],
    // Por otras vías (ronda 3, C3).
    [['await page.', 'set', 'Extra', 'HTTP', "Headers({ 'X-Otra': '1' });"]],
    [["await client.send('Network.", 'set', 'Extra', 'HTTP', "Headers', { headers });"]],
    [["await session.send('Fetch.continueRequest', { requestId, headers: [{ name: 'User", '-', "Agent', value: ua }] });"]],
    [['const headers = { "user', '-', 'agent": ua };']],
    [["headers: [{ name: 'Sec", '-CH-', "UA', value: '\"Chromium\";v=\"155\"' }],"]],
    [["{ name: 'sec", '-ch-', "ua-platform', value: '\"Windows\"' }"]],
    [['const override = { userAgent, user', 'Agent', 'Metadata: { brands, platform } };']],
    // Ocultar la automatización.
    [["args: ['--", 'disable', '-blink-', 'features=', 'Automation', "Controlled'],"]],
    [["args: ['--", 'disable', '-blink-', "features=OtraCosa'],"]],
    [['await page.evaluateOnNewDocument(() => delete ', 'navi', 'gator.web', 'driver);']],
    [['Object.defineProperty(', 'navi', "gator, 'user", "Agent', { get: () => ua });"]],
    [['Object.defineProperty(\n  Navi', 'gator.prototype,\n  nombre,\n  { get: () => false },\n);']],
    [['Reflect.defineProperty(Object.getPrototypeOf(', 'navi', "gator), 'platform', descriptor);"]],
    [['Object.defineProperties(window.', 'navi', 'gator, descriptors);']],
    [['navi', 'gator.__define', "Getter__('vendor', () => 'Google Inc.');"]],
    [['Navi', 'gator.prototype.plugins = [];']],
    [['navi', 'gator.user', "Agent = 'Mozilla/5.0 …';"]],
    [['navi', "gator['user", "Agent'] = ua;"]],
    [['window.navi', 'gator .\n  platform = "Win32";']],
    // Emular un dispositivo (ronda 4): en Puppeteer 25 cambia también el UA.
    [['await page.', 'emu', 'late(dispositivo);']],
    [['await page\n  .', 'emu', 'late (\n    movil,\n  );']],
    [['const movil = ', 'Known', "Devices['iPhone 15 Pro'];"]],
    [['const { ', 'Known', 'Devices } = paquete;']],
    // Y la orden de CDP que hace que el navegador deje de decir que está automatizado.
    [["await client.send('Emulation.set", 'Automation', "Override', { enabled: false });"]],
  ])('detecta (%#)', (parts) => {
    expect(uaOffences(parts.join('')).length).toBeGreaterThan(0);
  });

  test('da la línea, también cuando la sentencia ocupa varias', () => {
    const source = ['const a = 1;', J('Object.defineProperty('), J('  navi', "gator, nombre, descriptor);")].join('\n');
    expect(uaOffences(source)).toEqual([2]);
  });

  test.each([
    // Leer no es cambiar.
    ['const ua = await page.evaluate(() => navigator.userAgent);'],
    ['const ua = await browser.userAgent();'],
    ['if (navigator.userAgent === esperado) return;'],
    ['if (navigator.platform == otro) return;'],
    ['const { userAgent } = await client.send("Browser.getVersion");'],
    // Nombrar un UA dentro de un texto no es una cabecera.
    ["['versiones de un user-agent', 'Mozilla/5.0 AppleWebKit/537.36 Chrome/137.0.0.0 Safari/537.36'],"],
    ["['user-agent codificado', encodeURIComponent('Mozilla/5.0 Chrome/137.0.0.0')],"],
    ["describe('solo el lanzador puede cambiar el User-Agent', () => {"],
    // Otras cabeceras y otras propiedades.
    ["{ name: 'content-type', value: 'application/vnd.apple.mpegurl' },"],
    ['Object.defineProperty(window, "__video", { value: {} });'],
    ['window.__video = { waiting: 0, stalled: 0 };'],
    // Otras emulaciones, que no tocan el UA ni ocultan nada.
    ["await client.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 720, deviceScaleFactor: 1, mobile: false });"],
    ["await client.send('Emulation.setCPUThrottlingRate', { rate: 4 });"],
    ['await page.emulateCPUThrottling(4);'],
    ["await page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'reduce' }]);"],
    ['await page.emulateNetworkConditions(lenta);'],
  ])('no confunde: %s', (source) => {
    expect(uaOffences(source)).toEqual([]);
  });

  // Contra esto no hay red estática: la barrera es vigilar, con el navegador
  // abierto, el UA que sale hacia Twitch (Fase 3; ver la cabecera del archivo).
  test('límite conocido: un método o una orden montados en tiempo de ejecución no se ven', () => {
    expect(uaOffences("await page['set' + 'User' + 'Agent'](ua);")).toEqual([]);
    expect(uaOffences("await client.send(['Network', orden].join('.'), { userAgent });")).toEqual([]);
  });
});

/**
 * Las pruebas y los scripts levantan servidores (el Twitch simulado, los de la
 * e2e del lanzador). Todos escuchan solo en este equipo: uno que escuchara en
 * todas las interfaces quedaría visible desde la red local mientras corre la
 * suite, y en Windows haría saltar el aviso del cortafuegos.
 *
 * Se mira cada llamada directa a `listen`, y se le exige la dirección escrita
 * a la vista: una cadena literal de bucle. Sin dirección, Node escucha en
 * todas las interfaces; con una variable, aquí no se puede saber dónde. Lo que
 * no se mira es un reenvío (`original.apply(this, args)`), que no trae
 * dirección propia: la que cuenta es la de la llamada que reenvía, y esa sí se
 * ve.
 */
describe('las pruebas y los scripts solo escuchan en este equipo', () => {
  // El nombre se monta en tiempo de ejecución: esta prueba también se recorre
  // a sí misma, y sus ejemplos no son servidores.
  const L = ['lis', 'ten'].join('');
  const LISTEN_CALL = new RegExp(`\\.\\s*${L}\\s*\\(`, 'g');
  const LOOPBACK = ['127.0.0.1', '::1', 'localhost'];

  /**
   * La dirección en la que escucha una llamada a `listen`, si está escrita.
   * @param {string[]|null} args
   * @returns {string|null}  `null` si no se sabe: sin dirección, con una variable o con algo que no se entiende.
   */
  function listenHost(args) {
    if (args === null || args.length === 0) return null;
    // Con un objeto de opciones: `{ port, host }`.
    if (args[0].startsWith('{')) return /\bhost\s*:\s*(['"`])([^'"`\\$\n]*)\1/.exec(args[0])?.[2] ?? null;
    // Con argumentos sueltos: el puerto y la dirección.
    return stringLiteral(args[1]);
  }

  /**
   * @param {string} source
   * @returns {Array<{line:number, host:string|null}>} Cada llamada a `listen`, con su dirección.
   */
  const listenCalls = (source) => findCalls(source, LISTEN_CALL).map(({ line, args }) => ({ line, host: listenHost(args) }));

  /**
   * @param {string} source
   * @returns {number[]} Línea (desde 1) de cada `listen` del que no consta que escuche solo en este equipo.
   */
  const listensBeyondLoopback = (source) =>
    listenCalls(source)
      .filter(({ host }) => host === null || !LOOPBACK.includes(host))
      .map(({ line }) => line);

  test('ningún listen escucha en una dirección que no sea de bucle', () => {
    const offenders = [];
    for (const file of scripts) {
      for (const line of listensBeyondLoopback(readFileSync(file, 'utf8'))) offenders.push(`${rel(file)}:${line}`);
    }
    expect(offenders).toEqual([]);
  });

  test('la búsqueda ve los servidores que hay: el Twitch simulado y los de la e2e del lanzador', () => {
    const found = scripts.flatMap((file) => listenCalls(readFileSync(file, 'utf8')).map(({ host }) => `${rel(file)} en ${host}`));
    expect(found.sort()).toEqual([
      // El de IPv4 y el que solo sirve para dar con un puerto libre.
      'tests/e2e/lanzador.e2e.test.js en 127.0.0.1',
      'tests/e2e/lanzador.e2e.test.js en 127.0.0.1',
      'tests/e2e/lanzador.e2e.test.js en ::1',
      'tests/e2e/mock-twitch-server.mjs en 127.0.0.1',
    ]);
  });

  test.each([
    // Sin dirección, Node escucha en todas las interfaces.
    [`server.${L}(0);`],
    [`server.${L}(port, () => resolve());`],
    [`server.${L}({ port: 0 });`],
    // En todas, dicho a las claras.
    [`server.${L}(0, '0.0.0.0', done);`],
    [`server.${L}(8899, "::");`],
    [`server.${L}({ port: 0, host: '0.0.0.0' });`],
    [`server\n  .${L}(\n    0,\n    '0.0.0.0', // todas\n  );`],
    // Una dirección que no es de bucle (192.0.2.1 es de documentación).
    [`server.${L}(0, '192.0.2.1');`],
    // Una variable o una expresión: aquí no se puede saber dónde escucha.
    [`server.${L}(0, host, done);`],
    [`server.${L}(0, \`\${host}\`);`],
    [`server.${L}({ port: 0, host });`],
    [`createServer(handler).${L}(puerto(), direccion());`],
    [`server.${L}(0, lan ?? '127.0.0.1');`],
    // Una llamada que no se cierra no se da por buena.
    [`server.${L}(0, '127.0.0.1'`],
  ])('detecta: %s', (source) => {
    expect(listensBeyondLoopback(source)).toHaveLength(1);
  });

  test.each([
    [`server.${L}(0, '127.0.0.1', done);`],
    [`server.${L}(port, "::1");`],
    [`server.${L}(0, 'localhost', () => resolve(server.address().port));`],
    [`server.${L}({ port: 0, host: '127.0.0.1' });`],
    [`createServer((req, res) => res.end('hola, (mundo)')).${L}(\n  0, // el que haya libre\n  '::1',\n);`],
    // Nombrarlo no es llamarlo.
    [`const original = Server.prototype.${L};`],
    ['return original.apply(this, args);'],
    [`server.once('${L}ing', done);`],
    ["window.addEventListener('message', listener);"],
  ])('no confunde: %s', (source) => {
    expect(listensBeyondLoopback(source)).toEqual([]);
  });

  test('da la línea y la dirección de cada llamada', () => {
    const source = `const a = 1;\nserver.${L}(0, '127.0.0.1');\notro\n  .${L}(0);\n`;
    expect(listenCalls(source)).toEqual([
      { line: 2, host: '127.0.0.1' },
      // La de la llamada, que empieza en el punto: no la del objeto.
      { line: 4, host: null },
    ]);
  });
});
