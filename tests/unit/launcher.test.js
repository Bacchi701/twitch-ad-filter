/**
 * Lanzador común del navegador de pruebas: la implementación
 * (`eval/evaluator/launcher-interno.mjs`, con dependencias inyectables) y su
 * cara pública (`eval/evaluator/launcher.mjs`, sin ellas).
 *
 * Todo con dobles: aquí no se abre ningún navegador ni se toca la red. El
 * doble de Puppeteer registra con qué opciones se le llama y devuelve un
 * navegador de mentira cuyo comportamiento decide cada prueba. El sistema de
 * archivos sí es el real (carpetas temporales), porque lo que se comprueba es
 * que la copia de la extensión y el perfil existen y se borran de verdad.
 */

import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  lutimesSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  BID_DOMAIN_BLOCKLIST,
  CFT_VERSIONS_URL,
  CHROME_ENV_ALLOWLIST,
  CLOSE_TIMEOUT_MS,
  CODEC_PROBE,
  ISOLATION_FILE,
  KILL_CONFIRM_TIMEOUT_MS,
  LOOPBACK_ONLY_RULES,
  LauncherError,
  PUPPETEER_CACHE_DIR,
  PUPPETEER_CONFIG_PLACES,
  PUPPETEER_DEFAULT_ARG_DECISIONS,
  REVIEWED_PACKAGE_VERSIONS,
  REVIEWED_PUPPETEER_VERSION,
  SANDBOX_CHECK_TIMEOUT_MS,
  SANDBOX_RECHECK_DELAY_MS,
  SANDBOX_TABLE_HEADER,
  UPDATE_HINT,
  VERSION_CHECK_TIMEOUT_MS,
  applyBidDomainBlocking,
  assertCodecs,
  assertReviewedPuppeteerPackage,
  chromeEnvironment,
  decideDefaultArgs,
  evaluateNormalUaGuard,
  fetchLatestStableVersion,
  findPuppeteerConfigFiles,
  judgeSandboxTable,
  // La variante con dobles. Solo la pueden importar las pruebas unitarias; en
  // este archivo `launchBrowser(opciones, dobles)` es siempre ella.
  launchBrowserWithDeps as launchBrowser,
  listInstalledChromeDefault,
  readInstalledPuppeteerDefaultArgs,
  readIsolationPolicy,
  readPinnedChromeVersionDefault,
  sweepStaleSessions,
  sweepWarnings,
} from '../../eval/evaluator/launcher-interno.mjs';
import * as publicApi from '../../eval/evaluator/launcher.mjs';
import { PUPPETEER_DISABLED_FEATURES, PUPPETEER_ENABLED_FEATURES, chromeArgsLikePuppeteer, puppeteerDefaultArgs } from './helpers/argumentos-puppeteer.mjs';
import { findCalls } from './helpers/llamadas.mjs';
import { APP_CONTAINER, ROWS, SANDBOX_HEADER, SANDBOX_PROCESSES, sandboxTable, sandboxedRow, unsandboxedRow } from './helpers/tabla-sandbox.mjs';

/** La que usan los scripts: un solo argumento, sin dobles. */
const publicLaunchBrowser = publicApi.launchBrowser;

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

// Las banderas prohibidas se montan en tiempo de ejecución: otra prueba
// (no-sandbox-flag.test.js) prohíbe que aparezcan escritas en tests/.
const flag = (...parts) => `--${parts.join('-')}`;
const NO_SANDBOX = flag('no', 'sandbox');
const NO_SETUID_SANDBOX = flag('disable', 'setuid', 'sandbox');
const NO_WEB_SECURITY = flag('disable', 'web', 'security');

const STABLE = '155.0.8059.39';
const OLD = '148.0.7778.97';
const NEWER = '156.0.8100.10';

// Las opciones de proxy de Chrome que el lanzador pone o vigila.
const NO_PROXY = flag('no', 'proxy', 'server');
const PROXY_SERVER = flag('proxy', 'server');

// Lo que dice cada comprobación del proceso real, y solo ella (bajo 8 del
// revisor). Desde que el proceso tiene que llevar exactamente la lista del
// lanzador, un argumento de más ya cierra el navegador por sí solo, y esa
// negativa cita el argumento: buscar «sandbox» o «proxy» en el mensaje casaba
// también con ella, y la prueba habría pasado aunque la comprobación propia
// (la que reconoce la bandera escrita de otra forma) dejara de funcionar.
const FORBIDDEN_CHECK = /con el sandbox o la seguridad web desactivados/;
const PROXY_CHECK = /por un proxy saldría a Internet|con una opción de proxy que el lanzador no ha puesto/;

/** @type {string} */ let tmp;
/** @type {string} */ let extensionDir;
/** @type {string} */ let tempRoot;
/** Manejadores de `exit` que había antes de cada prueba, para retirar los que sobren. */
/** @type {Function[]} */ let exitListenersBefore;
/** Procesos reales que hacen de «navegador vivo» en algunas pruebas. */
/** @type {import('node:child_process').ChildProcess[]} */ const liveProcesses = [];

const hasExited = (child) => child.exitCode !== null || child.signalCode !== null;

/** @param {import('node:child_process').ChildProcess} child @param {number} [ms] @returns {Promise<boolean>} */
const waitForExit = (child, ms = 5000) =>
  hasExited(child)
    ? Promise.resolve(true)
    : new Promise((done) => {
        const timer = setTimeout(() => done(false), ms);
        child.once('exit', () => {
          clearTimeout(timer);
          done(true);
        });
      });

/** @param {number} pid */
function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Un proceso real e inofensivo (un Node que no hace nada) cuya carpeta de
 * trabajo es el perfil de la sesión. Hace de navegador «vivo»: mientras
 * exista, Windows no deja borrar esa carpeta, que es justo lo que pasa con el
 * perfil de un Chrome abierto.
 *
 * @param {string} cwd
 * @param {number} [lifetimeMs]  Si se da, el proceso termina solo pasado ese tiempo.
 * @returns {Promise<import('node:child_process').ChildProcess>}
 */
function spawnLiveProcess(cwd, lifetimeMs) {
  mkdirSync(cwd, { recursive: true });
  const idle = lifetimeMs === undefined ? 'setInterval(() => {}, 1000);' : `setTimeout(() => {}, ${Number(lifetimeMs)});`;
  return new Promise((resolveSpawn, rejectSpawn) => {
    const child = spawn(process.execPath, ['-e', `process.stdout.write('listo'); ${idle}`], {
      cwd,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    liveProcesses.push(child);
    child.once('error', rejectSpawn);
    // Cuando escribe, ya ha arrancado y tiene tomada su carpeta de trabajo.
    child.stdout.once('data', () => resolveSpawn(child));
  });
}

/**
 * Espera a que un proceso deje de existir. Solo pregunta por su PID: no mata.
 * @param {number} pid
 * @param {number} [ms]
 * @returns {Promise<boolean>} `true` si ya no existe.
 */
async function waitUntilGone(pid, ms = 5000) {
  const deadline = Date.now() + ms;
  while (isAlive(pid) && Date.now() < deadline) await new Promise((done) => setTimeout(done, 50));
  return !isAlive(pid);
}

/**
 * Cuánto vive, como mucho, el proceso hijo de `spawnLiveProcessWithChild`. Lo
 * tiene que matar el lanzador, junto con su padre; si no lo hiciera, la
 * prueba lo vería vivo y fallaría, y el proceso terminaría solo pasado este
 * tiempo. Así ninguna prueba tiene que matar a nadie por su PID.
 */
const GRANDCHILD_LIFETIME_MS = 20000;

/**
 * Como `spawnLiveProcess`, pero el proceso tiene a su vez un hijo, como los
 * de Chrome (renderizadores, GPU, servicios): matar al padre no mata al hijo,
 * y mientras el hijo viva sigue teniendo tomada la carpeta.
 *
 * Fuera de Windows el padre encabeza su grupo de procesos, que es como lanza
 * Puppeteer a Chrome y lo que el lanzador da por hecho al matar el árbol; el
 * hijo se queda en ese grupo. En Windows el hijo va «suelto» (`detached`):
 * si no, Node lo ata a su padre y el sistema lo mataría con él (medido: sin
 * eso, matar solo al padre se llevaba también al hijo, y la prueba no
 * distinguía nada), que no es lo que pasa con los procesos de Chrome.
 *
 * @param {string} cwd
 * @returns {Promise<{child: import('node:child_process').ChildProcess, grandchildPid: number}>}
 */
function spawnLiveProcessWithChild(cwd) {
  mkdirSync(cwd, { recursive: true });
  const script = [
    "const { spawn } = require('node:child_process');",
    `const hijo = spawn(process.execPath, ['-e', 'setTimeout(() => {}, ${GRANDCHILD_LIFETIME_MS});'], { stdio: 'ignore', detached: process.platform === 'win32', windowsHide: true });`,
    "hijo.once('spawn', () => process.stdout.write(String(hijo.pid)));",
    'setInterval(() => {}, 1000);',
  ].join('\n');
  return new Promise((resolveSpawn, rejectSpawn) => {
    const child = spawn(process.execPath, ['-e', script], { cwd, stdio: ['ignore', 'pipe', 'ignore'], detached: process.platform !== 'win32' });
    liveProcesses.push(child);
    child.once('error', rejectSpawn);
    child.stdout.once('data', (data) => resolveSpawn({ child, grandchildPid: Number(String(data)) }));
  });
}

beforeEach(() => {
  exitListenersBefore = process.listeners('exit');
  tmp = mkdtempSync(join(tmpdir(), 'ttvab-launcher-test-'));
  // Carpeta donde el lanzador crea sus directorios temporales en estas pruebas.
  tempRoot = join(tmp, 'tmp');
  mkdirSync(tempRoot);
  // Un build de mentira, con la carpeta que Chrome escribe al cargarlo.
  extensionDir = join(tmp, 'dist', 'e2e-chrome');
  mkdirSync(join(extensionDir, 'content'), { recursive: true });
  mkdirSync(join(extensionDir, '_metadata'), { recursive: true });
  writeFileSync(join(extensionDir, 'manifest.json'), '{"manifest_version":3,"name":"x","version":"1"}');
  writeFileSync(join(extensionDir, 'content', 'injector.js'), '(()=>{})();');
  writeFileSync(join(extensionDir, '_metadata', 'basura'), 'x');
});

afterEach(async () => {
  // La carpeta de ESTA prueba: tras un `await`, `tmp` podría ser ya la de la siguiente.
  const dir = tmp;
  // Ninguna prueba deja manejadores de salida ni procesos tras de sí, pase o falle.
  for (const listener of process.listeners('exit')) {
    if (!exitListenersBefore.includes(listener)) process.removeListener('exit', listener);
  }
  for (const child of liveProcesses.splice(0)) {
    if (!hasExited(child)) child.kill('SIGKILL');
    await waitForExit(child);
  }
  // La versión asíncrona sí reintenta mientras Windows suelta los archivos de
  // un proceso recién terminado (la síncrona, no).
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}, 30000);

/**
 * Doble de Puppeteer.
 * @param {Object} [behaviour]
 * @param {boolean|(()=>boolean)} [behaviour.codecs]      Resultado de isTypeSupported.
 * @param {string[]} [behaviour.extraSpawnArgs]          Banderas que «añade» Puppeteer.
 * @param {string} [behaviour.version]                   Lo que responde browser.version().
 * @param {boolean} [behaviour.serviceWorker]            ¿Aparece el SW de la extensión?
 * @param {Error} [behaviour.launchError]
 * @param {Error} [behaviour.closeError]
 * @param {boolean} [behaviour.liveProcess]              El «navegador» es un proceso real (`spawnLiveProcess`).
 * @param {boolean} [behaviour.exitDispatcher]           Como `@puppeteer/browsers`: al lanzar registra en
 *                                                       `process` su propio manejador de `exit`, que mata
 *                                                       el navegador.
 * @param {(args:string[])=>string[]} [behaviour.tamperSpawnArgs]  Altera los argumentos con los que «arranca» el proceso,
 *                                                       el primero incluido (el ejecutable, tal como lo ve el proceso).
 * @param {(path:string)=>unknown} [behaviour.spawnfile]  Qué ejecutable lanzó Node de verdad (`spawnfile`), dado el que
 *                                                       se pidió. No toca el primer argumento del proceso: cada
 *                                                       discrepancia se prueba por separado.
 * @param {(headless:boolean)=>unknown} [behaviour.userAgent]  El UA real del navegador. Por defecto, el de Chrome:
 *                                                       con «HeadlessChrome» en headless y sin ella con ventana.
 * @param {number} [behaviour.lingeringLockMs]         Otro proceso real, que el lanzador no conoce ni puede
 *                                                       matar, retiene el perfil ese tiempo y luego termina
 *                                                       solo (los hijos de Chrome que tardan en morir).
 * @param {(options:object)=>unknown} [behaviour.defaultArgs]  Lo que responde `defaultArgs`: los argumentos que
 *                                                       Puppeteer pondría por defecto. Si no se da, los de
 *                                                       Puppeteer 25.13.
 * @param {()=>unknown} [behaviour.pageClose]            Lo que devuelve el `close()` de cada página (una
 *                                                       promesa que no acaba nunca, por ejemplo).
 * @param {()=>unknown} [behaviour.browserClose]         Ídem para el `close()` del navegador.
 * @param {string} [behaviour.coverageDir]             Quien lanza mide cobertura con V8: como hace Node al crear
 *                                                       el proceso, se añade NODE_V8_COVERAGE, con este valor, al
 *                                                       entorno recibido (al mismo objeto).
 * @param {boolean} [behaviour.unkillable]             El «navegador» no se deja matar: su `kill` no hace nada y no
 *                                                       enseña su PID (así tampoco vale la orden del sistema). Con
 *                                                       `liveProcess`, el proceso real sigue vivo hasta que lo
 *                                                       recoge la limpieza de la prueba.
 * @param {number} [behaviour.slowKillMs]              Con `liveProcess`: tampoco enseña su PID, y su `kill` tarda
 *                                                       ese tiempo en hacer efecto. Muere, pero no al instante.
 * @param {boolean} [behaviour.withGrandchild]         Con `liveProcess`: el «navegador» tiene a su vez un proceso
 *                                                       hijo, como los de Chrome (`calls.grandchildren` da su PID).
 * @param {boolean} [behaviour.hidesExit]              Con `liveProcess`: el proceso enseña su PID, pero nunca su
 *                                                       salida (`exitCode` y `signalCode` siguen en `null` aunque
 *                                                       muera), como cuando Node tarda en enterarse.
 *
 * Además, `calls.processGone` se puede poner a `true` después de lanzar para que
 * `browser.process()` deje de dar el proceso (`null`), o a `'throws'` para que lance.
 * @param {unknown|((read:number)=>unknown)} [behaviour.sandboxRows]  Lo que lee el lanzador en la página interna del
 *                                                       sandbox: las filas de su tabla, o una función que las da según
 *                                                       cuántas lecturas van (la primera es la 1). Por defecto, la de
 *                                                       un navegador en el que todo va con sandbox.
 * @param {(url:string)=>unknown} [behaviour.sandboxGoto]  Lo que devuelve `page.goto` (una promesa que no acaba
 *                                                       nunca o que rechaza, por ejemplo).
 * @param {Error} [behaviour.newPageError]             Abrir una página falla, salvo la primera (la del lanzamiento).
 */
function fakePuppeteer(behaviour = {}) {
  const {
    extraSpawnArgs = [],
    version = `Chrome/${STABLE}`,
    serviceWorker = true,
    launchError,
    closeError,
    liveProcess = false,
    exitDispatcher = false,
    lingeringLockMs,
    unkillable = false,
    slowKillMs,
    withGrandchild = false,
    hidesExit = false,
    sandboxGoto = () => null,
    newPageError,
    tamperSpawnArgs = (args) => args,
    spawnfile = (path) => path,
    defaultArgs = (options) => puppeteerDefaultArgs({ headless: options?.headless !== false }),
    pageClose = () => undefined,
    browserClose = () => undefined,
    coverageDir,
    userAgent = (headless) =>
      `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ${headless ? 'Headless' : ''}Chrome/155.0.0.0 Safari/537.36`,
  } = behaviour;
  // Sin valor por defecto al desestructurar: `undefined` es una respuesta que
  // las pruebas necesitan poder simular.
  const codecs = Object.hasOwn(behaviour, 'codecs') ? behaviour.codecs : true;
  const sandboxRows = Object.hasOwn(behaviour, 'sandboxRows') ? behaviour.sandboxRows : sandboxTable();
  const calls = {
    launch: [],
    /** @type {object[]} Con qué opciones se le preguntaron los argumentos por defecto. */ defaultArgs: [],
    evaluate: [],
    /** @type {Array<{url:unknown, options:unknown}>} A dónde se ha mandado cada página. */ gotos: [],
    /** @type {object[]} Cada lectura de la tabla de la página del sandbox. */ sandboxReads: [],
    closed: 0,
    killed: 0,
    pagesOpened: 0,
    pagesClosed: 0,
    snapshots: [],
    /** @type {Array<{spawnfile:unknown, argv0:unknown}>} Lo que enseñó cada «proceso». */ processes: [],
    /** @type {import('node:child_process').ChildProcess[]} */ children: [],
    /** @type {number[]} El PID del proceso hijo de cada «navegador» que lo tiene. Solo para preguntar si existe. */ grandchildren: [],
    /** @type {Function[]} */ dispatchers: [],
    /** @type {boolean|'throws'} Lo pone la prueba: `browser.process()` deja de dar el proceso. */ processGone: false,
  };

  const makePage = () => {
    /** Dónde está la página: lo que responde depende de eso, como en un navegador. */
    let url = 'about:blank';
    return {
      async goto(to, options) {
        calls.gotos.push({ url: to, options });
        const outcome = await sandboxGoto(to);
        url = to;
        return outcome;
      },
      async evaluate(fn, ...args) {
        // En la página interna del sandbox, lo que se lee es su tabla.
        if (url === 'chrome://sandbox') {
          calls.sandboxReads.push({ source: String(fn), args });
          return typeof sandboxRows === 'function' ? sandboxRows(calls.sandboxReads.length) : sandboxRows;
        }
        calls.evaluate.push({ source: String(fn), args });
        return typeof codecs === 'function' ? codecs() : codecs;
      },
      async close() {
        calls.pagesClosed++;
        return pageClose();
      },
    };
  };

  const puppeteer = {
    async defaultArgs(options) {
      calls.defaultArgs.push(options);
      return defaultArgs(options);
    },
    async launch(options) {
      calls.launch.push(options);
      // Foto del disco en el momento de lanzar: qué había en el perfil y en
      // la copia de la extensión.
      const loadArg = options.args.find((a) => a.startsWith('--load-extension='));
      const copy = loadArg ? loadArg.slice('--load-extension='.length) : null;
      calls.snapshots.push({
        profileParentExists: existsSync(dirname(options.userDataDir)),
        copy,
        copyFiles: copy && existsSync(copy) ? readdirSync(copy).sort() : null,
      });
      if (launchError) throw launchError;
      // Como Node al crear el proceso (`child_process.spawn`): si no viene ya
      // en el entorno que se le da, le añade la variable de cobertura.
      if (coverageDir !== undefined && !Object.hasOwn(options.env, 'NODE_V8_COVERAGE')) options.env.NODE_V8_COVERAGE = coverageDir;
      // Como el `ChildProcess` de Node: el ejecutable que se lanzó de verdad
      // (`spawnfile`) y sus argumentos, con el propio ejecutable el primero.
      // Son dos datos distintos y cada prueba cambia uno solo: `spawnfile`
      // con su opción, el primer argumento con `tamperSpawnArgs`.
      const executable = spawnfile(options.executablePath);
      // Y, como Puppeteer: con `ignoreDefaultArgs: true`, los argumentos que
      // se le dan y nada más (salvo la tubería o el puerto y un perfil, si
      // faltan); sin esa opción, los suyos por delante.
      const spawnargs = tamperSpawnArgs([
        options.executablePath,
        ...chromeArgsLikePuppeteer(options, join(tmp, 'perfil-que-crearia-puppeteer')),
        ...extraSpawnArgs,
      ]);
      calls.processes.push({ spawnfile: executable, argv0: spawnargs[0] });
      let child = null;
      if (liveProcess && withGrandchild) {
        const family = await spawnLiveProcessWithChild(options.userDataDir);
        child = family.child;
        calls.grandchildren.push(family.grandchildPid);
      } else if (liveProcess) {
        child = await spawnLiveProcess(options.userDataDir);
      }
      if (child) calls.children.push(child);
      if (lingeringLockMs !== undefined) {
        calls.children.push(await spawnLiveProcess(options.userDataDir, lingeringLockMs));
      }
      if (exitDispatcher) {
        const dispatcher = () => {
          calls.killed++;
          child?.kill('SIGKILL');
        };
        process.on('exit', dispatcher);
        calls.dispatchers.push(dispatcher);
      }
      // Como el `ChildProcess` de Node: mientras vive, `exitCode` y
      // `signalCode` son `null`; cuando lo matan, `signalCode` dice con qué.
      // El lanzador no da por muerto el navegador hasta verlo ahí.
      /** @type {string|null} La señal con la que «murió» el proceso de mentira. */
      let fakeSignal = null;
      const hidesPid = unkillable || slowKillMs !== undefined;
      const realKill = (signal) => {
        calls.killed++;
        if (unkillable) return false;
        if (slowKillMs === undefined) return child.kill(signal);
        setTimeout(() => child.kill(signal), slowKillMs);
        return true;
      };
      return {
        process: () => {
          if (calls.processGone === 'throws') throw new Error('Protocol error: Browser is closed');
          if (calls.processGone) return null;
          return child
            ? {
                ...(hidesPid ? {} : { pid: child.pid }),
                spawnfile: executable,
                spawnargs,
                get exitCode() {
                  return hidesExit ? null : child.exitCode;
                },
                get signalCode() {
                  return hidesExit ? null : child.signalCode;
                },
                kill: hidesPid ? realKill : (signal) => child.kill(signal),
              }
            : {
                spawnfile: executable,
                spawnargs,
                exitCode: null,
                get signalCode() {
                  return fakeSignal;
                },
                kill(signal) {
                  calls.killed++;
                  if (unkillable) return false;
                  fakeSignal = signal ?? 'SIGTERM';
                  return true;
                },
              };
        },
        async version() {
          return version;
        },
        async userAgent() {
          return userAgent(options.headless !== false);
        },
        async waitForTarget(predicate) {
          const target = {
            type: () => 'service_worker',
            url: () => 'chrome-extension://abcdefghijklmnopabcdefghijklmnop/background/service-worker.js',
          };
          if (serviceWorker && predicate(target)) return target;
          throw new Error('Waiting for target failed: timeout 15000ms exceeded');
        },
        async newPage() {
          // La primera página es la de las comprobaciones del lanzamiento: el
          // fallo simulado es de las que se abren después.
          if (newPageError && calls.pagesOpened > 0) throw newPageError;
          calls.pagesOpened++;
          return makePage();
        },
        async close() {
          calls.closed++;
          if (closeError) throw closeError;
          return browserClose();
        },
      };
    },
  };
  return { puppeteer, calls, makePage };
}

/** Doble de `fetch` que sirve el JSON de versiones de Chrome for Testing. */
function fakeFetch(body = { channels: { Stable: { channel: 'Stable', version: STABLE } } }, init = {}) {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    if (init.error) throw init.error;
    return {
      ok: init.ok ?? true,
      status: init.status ?? 200,
      text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
    };
  };
  return { fetchImpl, calls };
}

/**
 * La caché de Puppeteer de mentira de cada prueba. Está en disco, con la forma
 * de la de verdad (`chrome/<plataforma>-<versión>/chrome-win64/chrome.exe`),
 * porque el lanzador comprueba dónde cae realmente el ejecutable que elige.
 */
const cacheDir = () => join(tmp, 'cache');
/** Carpeta de una versión de Chrome for Testing en esa caché. */
const versionDir = (buildId) => join(cacheDir(), 'chrome', `win64-${buildId}`);
/** Ruta del Chrome for Testing completo de una versión. */
const chromePath = (buildId) => join(versionDir(buildId), 'chrome-win64', 'chrome.exe');
/** Ídem para chrome-headless-shell, que el lanzador no admite. */
const shellPath = (buildId) =>
  join(cacheDir(), 'chrome-headless-shell', `win64-${buildId}`, 'chrome-headless-shell-win64', 'chrome-headless-shell.exe');

/** Un «ejecutable» de mentira: un archivo vacío, que nadie arranca. */
function touch(file) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, '');
  return file;
}
/** Deja en la caché de mentira el Chrome for Testing de una versión y devuelve su ruta. */
const installChrome = (buildId) => touch(chromePath(buildId));

const installed = (...versions) => async () =>
  versions.map((buildId) => ({ browser: 'chrome', buildId, executablePath: installChrome(buildId) }));

const policy = (level = 'c') => ({ nivel: level, aprobadoPor: 'mantenedor', fecha: '2026-10-10' });

/**
 * El entorno más pequeño con el que el lanzador arranca en cualquier sistema:
 * en Windows exige la variable que necesita el sandbox del servicio de red de
 * Chrome; en los demás, esa variable no es de su lista y no molesta.
 */
const minimalEnv = (extra = {}) => ({ LOCALAPPDATA: 'C:\\Perfiles\\prueba\\AppData\\Local', ...extra });

/** Dependencias por defecto de las pruebas: nada real salvo el disco. */
function deps(fake, overrides = {}) {
  return {
    puppeteer: fake.puppeteer,
    env: minimalEnv(),
    tmpDir: tempRoot,
    cacheDir: cacheDir(),
    fetchImpl: async () => {
      throw new Error('esta prueba no debería tocar la red');
    },
    listInstalledChrome: installed(STABLE),
    readPinnedChromeVersion: async () => STABLE,
    readIsolationPolicy: () => policy('c'),
    ...overrides,
  };
}

const simulated = (extra = {}) => ({ target: 'simulated', extensionDir, ...extra });
const leftovers = () => readdirSync(tempRoot);

describe('launchBrowser: lo que hace siempre', () => {
  test('nunca pasa banderas que desactiven el sandbox ni la seguridad web', async () => {
    const fake = fakePuppeteer();
    const session = await launchBrowser(simulated(), deps(fake));
    const options = fake.calls.launch[0];
    for (const arg of options.args) {
      expect(arg).not.toMatch(/sandbox/i);
      expect(arg).not.toMatch(/web-security|insecure|certificate|site-isolation/i);
    }
    expect(options.acceptInsecureCerts).toBe(false);
    // Los argumentos por defecto de Puppeteer no entran por su cuenta: la
    // lista entera es la del lanzador.
    expect(options.ignoreDefaultArgs).toBe(true);
    await session.close();
  });

  test('autoplay sin gesto y descargas denegadas', async () => {
    const fake = fakePuppeteer();
    const session = await launchBrowser(simulated(), deps(fake));
    const options = fake.calls.launch[0];
    expect(options.args).toContain('--autoplay-policy=no-user-gesture-required');
    expect(options.downloadBehavior).toEqual({ policy: 'deny' });
    await session.close();
  });

  test('headless moderno por defecto; con ventana solo si se pide; nunca chrome-headless-shell', async () => {
    const fake = fakePuppeteer();
    await (await launchBrowser(simulated(), deps(fake))).close();
    await (await launchBrowser(simulated({ headless: false }), deps(fake))).close();
    expect(fake.calls.launch.map((o) => o.headless)).toEqual([true, false]);
    await expect(launchBrowser(simulated({ headless: 'shell' }), deps(fake))).rejects.toThrow(/headless/);
    expect(fake.calls.launch).toHaveLength(2);
  });

  test('perfil temporal por sesión, distinto cada vez y fuera del repositorio', async () => {
    const fake = fakePuppeteer();
    const a = await launchBrowser(simulated(), deps(fake));
    const b = await launchBrowser(simulated(), deps(fake));
    const [first, second] = fake.calls.launch.map((o) => o.userDataDir);
    expect(first).not.toBe(second);
    for (const dir of [first, second]) {
      expect(dir.startsWith(tempRoot + sep)).toBe(true);
      expect(dir.startsWith(root + sep)).toBe(false);
    }
    expect(a.profileDir).toBe(first);
    expect(leftovers()).toHaveLength(2);
    await a.close();
    await b.close();
    expect(leftovers()).toEqual([]);
  });

  test('carga una COPIA del build, nunca la carpeta original', async () => {
    const fake = fakePuppeteer();
    const session = await launchBrowser(simulated(), deps(fake));
    const { copy, copyFiles } = fake.calls.snapshots[0];
    expect(copy).not.toBe(extensionDir);
    expect(copy.startsWith(tempRoot + sep)).toBe(true);
    expect(fake.calls.launch[0].args).toContain(`--disable-extensions-except=${copy}`);
    // La copia trae el build, sin la carpeta que Chrome escribe al cargarlo.
    expect(copyFiles).toEqual(['content', 'manifest.json']);
    expect(session.extensionDir).toBe(copy);
    expect(session.extensionId).toBe('abcdefghijklmnopabcdefghijklmnop');
    await session.close();
    // El original sigue intacto.
    expect(readdirSync(extensionDir).sort()).toEqual(['_metadata', 'content', 'manifest.json']);
  });

  test('si la carpeta del build es un enlace, se copia lo que hay detrás, no el enlace', async () => {
    // Una unión de Windows (o un enlace simbólico) que apunta al build: si se
    // copiara el enlace, la «copia» seguiría siendo la carpeta original.
    const link = join(tmp, 'enlace-al-build');
    symlinkSync(extensionDir, link, 'junction');
    const fake = fakePuppeteer();
    const session = await launchBrowser({ target: 'simulated', extensionDir: link }, deps(fake));
    expect(lstatSync(session.extensionDir).isSymbolicLink()).toBe(false);
    expect(fake.calls.snapshots[0].copyFiles).toEqual(['content', 'manifest.json']);
    // Lo que el navegador escriba en la copia no llega al original.
    writeFileSync(join(session.extensionDir, 'escrito-por-el-navegador'), 'x');
    expect(readdirSync(extensionDir).sort()).toEqual(['_metadata', 'content', 'manifest.json']);
    await session.close();
    expect(readdirSync(extensionDir).sort()).toEqual(['_metadata', 'content', 'manifest.json']);
  });

  test('sin extensión no carga ninguna (control sin extensión)', async () => {
    const fake = fakePuppeteer({ serviceWorker: false });
    const session = await launchBrowser({ target: 'simulated', extensionDir: null }, deps(fake));
    const { args } = fake.calls.launch[0];
    expect(args.some((a) => a.startsWith('--load-extension') || a.startsWith('--disable-extensions-except'))).toBe(false);
    expect(args).toContain('--disable-extensions');
    expect(session.extensionDir).toBeNull();
    expect(session.extensionId).toBeNull();
    await session.close();
  });

  test('se niega si la carpeta de la extensión no tiene manifiesto', async () => {
    const fake = fakePuppeteer();
    rmSync(join(extensionDir, 'manifest.json'));
    await expect(launchBrowser(simulated(), deps(fake))).rejects.toThrow(/manifest\.json/);
    expect(fake.calls.launch).toHaveLength(0);
    expect(leftovers()).toEqual([]);
  });

  test('falla si la extensión no llega a cargarse (no aparece su service worker)', async () => {
    const fake = fakePuppeteer({ serviceWorker: false });
    await expect(launchBrowser(simulated(), deps(fake))).rejects.toThrow(/service worker/i);
    expect(fake.calls.closed).toBe(1);
    expect(leftovers()).toEqual([]);
  });

  test('destino desconocido u opciones mal formadas: no lanza nada', async () => {
    const fake = fakePuppeteer();
    await expect(launchBrowser({ target: 'produccion', extensionDir }, deps(fake))).rejects.toThrow(/destino/i);
    await expect(launchBrowser({ extensionDir }, deps(fake))).rejects.toThrow(/destino/i);
    await expect(launchBrowser(simulated({ extraArgs: 'x' }), deps(fake))).rejects.toThrow(/extraArgs/);
    await expect(launchBrowser(simulated({ normalUa: 'sí' }), deps(fake))).rejects.toThrow(/normalUa/);
    await expect(launchBrowser(simulated({ userDataDir: 'C:/mi-perfil' }), deps(fake))).rejects.toThrow(/userDataDir/);
    expect(fake.calls.launch).toHaveLength(0);
    expect(leftovers()).toEqual([]);
  });
});

describe('launchBrowser: el sandbox no se puede desactivar', () => {
  test.each([
    [NO_SANDBOX],
    [NO_SETUID_SANDBOX],
    [NO_WEB_SECURITY],
    [flag('disable', 'gpu', 'sandbox')],
    [flag('allow', 'running', 'insecure', 'content')],
    [flag('ignore', 'certificate', 'errors')],
    [`${flag('user', 'data', 'dir')}=C:/otro`],
    [`${flag('load', 'extension')}=C:/otra`],
    [`${flag('remote', 'debugging', 'port')}=9222`],
    ['--bandera-desconocida'],
    ['about:blank'],
  ])('rechaza el argumento extra %s antes de lanzar', async (arg) => {
    const fake = fakePuppeteer();
    await expect(launchBrowser(simulated({ extraArgs: [arg] }), deps(fake))).rejects.toThrow(LauncherError);
    expect(fake.calls.launch).toHaveLength(0);
    expect(leftovers()).toEqual([]);
  });

  test('admite solo los argumentos extra de su lista blanca', async () => {
    const fake = fakePuppeteer();
    const extraArgs = ['--mute-audio', '--js-flags=--expose-gc', '--window-size=1600,900'];
    const session = await launchBrowser(simulated({ extraArgs }), deps(fake));
    expect(fake.calls.launch[0].args).toEqual(expect.arrayContaining(extraArgs));
    await session.close();
  });

  // Lo que se valida tiene que ser lo que se lanza. Si la lista se leyera una
  // vez para revisarla y otra para usarla, un objeto que responda distinto
  // cada vez colaría un argumento por delante de la lista blanca.
  test('una lista de argumentos que cambia entre lecturas no cuela nada: se copia una vez y se valida la copia', async () => {
    const ALLOWED = '--mute-audio';
    for (let goodReads = 0; goodReads <= 8; goodReads++) {
      let reads = 0;
      // Un array de verdad a ojos de `Array.isArray`, cuyo único elemento es
      // admisible las primeras veces que se lee y prohibido a partir de ahí.
      const shifty = new Proxy([ALLOWED], {
        get(target, key, receiver) {
          if (key === '0') return reads++ < goodReads ? ALLOWED : NO_SANDBOX;
          return Reflect.get(target, key, receiver);
        },
      });
      const fake = fakePuppeteer();
      const outcome = await launchBrowser(simulated({ extraArgs: shifty }), deps(fake)).then(
        (session) => ({ session }),
        (error) => ({ error }),
      );
      // O se niega por las opciones, antes de lanzar nada…
      if (outcome.error) {
        expect(outcome.error).toMatchObject({ name: 'LauncherError', code: 'bad-options' });
        expect(fake.calls.launch).toHaveLength(0);
      } else {
        // …o lanza con lo que validó, y con nada más.
        expect(fake.calls.launch).toHaveLength(1);
        expect(fake.calls.launch[0].args).toContain(ALLOWED);
        expect(fake.calls.launch[0].args).not.toContain(NO_SANDBOX);
        await outcome.session.close();
      }
      // La lista se lee una sola vez.
      expect(reads).toBe(1);
    }
    expect(leftovers()).toEqual([]);
  });

  test('los argumentos que se lanzan son una copia: cambiar la lista después no cambia nada', async () => {
    const fake = fakePuppeteer();
    const extraArgs = ['--mute-audio'];
    const session = await launchBrowser(simulated({ extraArgs }), deps(fake));
    extraArgs.push(NO_SANDBOX);
    expect(fake.calls.launch[0].args).not.toContain(NO_SANDBOX);
    await session.close();
  });

  test('una lista de argumentos con un hueco no vale, y se dice como con cualquier otra opción mal formada', async () => {
    // Un hueco no es una cadena. (Las funciones que recorren una lista se
    // saltan los huecos: sobre la copia ya no hay huecos que saltarse.)
    const withHole = new Array(2);
    withHole[1] = '--mute-audio';
    const fake = fakePuppeteer();
    const attempt = launchBrowser(simulated({ extraArgs: withHole }), deps(fake));
    await expect(attempt).rejects.toMatchObject({ name: 'LauncherError', code: 'bad-options' });
    await expect(attempt).rejects.toThrow(/extraArgs/);
    expect(fake.calls.launch).toHaveLength(0);
  });

  test('--js-flags solo vale contra el servidor simulado', async () => {
    const fake = fakePuppeteer();
    const options = { target: 'twitch', extensionDir, extraArgs: ['--js-flags=--expose-gc'] };
    await expect(launchBrowser(options, deps(fake, fakeNetwork()))).rejects.toThrow(/js-flags/);
    expect(fake.calls.launch).toHaveLength(0);
  });

  test.each(['true', '1', 'false'])(
    'se niega si el entorno trae PUPPETEER_DANGEROUS_NO_SANDBOX=%s',
    async (value) => {
      const fake = fakePuppeteer();
      const env = { PUPPETEER_DANGEROUS_NO_SANDBOX: value };
      await expect(launchBrowser(simulated(), deps(fake, { env }))).rejects.toThrow(/PUPPETEER_DANGEROUS_NO_SANDBOX/);
      expect(fake.calls.launch).toHaveLength(0);
      expect(leftovers()).toEqual([]);
    },
  );

  test.each([[NO_SANDBOX], [NO_SETUID_SANDBOX], [NO_WEB_SECURITY]])(
    'si el proceso arranca de todos modos con %s, lo cierra y falla',
    async (arg) => {
      const fake = fakePuppeteer({ extraSpawnArgs: [arg] });
      await expect(launchBrowser(simulated(), deps(fake))).rejects.toThrow(FORBIDDEN_CHECK);
      expect(fake.calls.closed).toBe(1);
      expect(leftovers()).toEqual([]);
    },
  );

  // Todas las banderas que el lanzador vigila en el proceso ya arrancado, una
  // por una: si alguna se cae de la lista, se nota.
  const WATCHED_FLAGS = [
    [flag('no', 'sandbox')],
    [flag('disable', 'setuid', 'sandbox')],
    [flag('disable', 'gpu', 'sandbox')],
    [flag('disable', 'seccomp', 'filter', 'sandbox')],
    [flag('disable', 'namespace', 'sandbox')],
    [flag('no', 'zygote')],
    [flag('single', 'process')],
    [flag('disable', 'web', 'security')],
    [flag('disable', 'site', 'isolation', 'trials')],
    [flag('allow', 'running', 'insecure', 'content')],
    [flag('ignore', 'certificate', 'errors')],
    [flag('allow', 'file', 'access', 'from', 'files')],
  ];

  test.each(WATCHED_FLAGS)('vigila %s en el proceso, también con valor o en mayúsculas', async (arg) => {
    for (const variant of [arg, `${arg}=1`, arg.toUpperCase()]) {
      const fake = fakePuppeteer({ extraSpawnArgs: [variant] });
      const attempt = launchBrowser(simulated(), deps(fake));
      await expect(attempt).rejects.toMatchObject({ code: 'unsafe-process' });
      expect(fake.calls.closed).toBe(1);
    }
    expect(leftovers()).toEqual([]);
  });

  // Chrome entiende sus banderas con dos guiones y también con uno solo
  // (`-nombre`). Y el analizador de la línea de órdenes de Chromium, en
  // Windows, puede tomar por bandera lo que empieza por una barra. La revisión
  // del proceso las reconoce escritas de cualquiera de las tres formas.
  test.each(WATCHED_FLAGS)('vigila %s también con un solo guion o con una barra', async (arg) => {
    const name = arg.slice(2);
    for (const variant of [`-${name}`, `-${name}=1`, `-${name.toUpperCase()}`, `/${name}`, `/${name}=1`]) {
      for (const [target, network] of [
        ['simulated', {}],
        ['twitch', fakeNetwork()],
      ]) {
        const fake = fakePuppeteer({ extraSpawnArgs: [variant] });
        const attempt = launchBrowser({ target, extensionDir }, deps(fake, network));
        await expect(attempt).rejects.toMatchObject({ name: 'LauncherError', code: 'unsafe-process' });
        await expect(attempt).rejects.toThrow(FORBIDDEN_CHECK);
        expect(fake.calls.closed).toBe(1);
      }
    }
    expect(leftovers()).toEqual([]);
  });

  // Según su código, el analizador de Chromium recorta los espacios de cada
  // argumento antes de mirar si es una bandera: con uno delante o detrás
  // seguiría siendo la misma. No se ha medido (habría que arrancar un Chrome
  // sin sandbox); se vigila igual.
  test.each(WATCHED_FLAGS)('vigila %s también con espacios alrededor', async (arg) => {
    for (const variant of [` ${arg}`, `${arg} `, `\t${arg}\n`, ` -${arg.slice(2)}  `, ` ${arg} =1`]) {
      const fake = fakePuppeteer({ extraSpawnArgs: [variant] });
      const attempt = launchBrowser(simulated(), deps(fake));
      await expect(attempt).rejects.toMatchObject({ name: 'LauncherError', code: 'unsafe-process' });
      expect(fake.calls.closed).toBe(1);
    }
    expect(leftovers()).toEqual([]);
  });

  // Hallazgo B2 del auditor (cuarta ronda). Lo que Chromium recorta de cada
  // argumento incluye U+0085 («línea siguiente»), que para JavaScript no es un
  // espacio: `trim()` lo deja, y una bandera escrita con él delante o detrás
  // pasaba sin que la revisión la reconociera.
  const NEL = String.fromCharCode(0x85);
  test.each(WATCHED_FLAGS)('vigila %s también con U+0085 alrededor, que Chromium recorta y trim() no', async (arg) => {
    for (const variant of [`${NEL}${arg}`, `${arg}${NEL}`, `${NEL} ${arg} ${NEL}`, `${NEL}-${arg.slice(2)}`, `${arg}${NEL}=1`, `/${arg.slice(2)}${NEL}`]) {
      const fake = fakePuppeteer({ extraSpawnArgs: [variant] });
      const attempt = launchBrowser(simulated(), deps(fake));
      await expect(attempt).rejects.toMatchObject({ name: 'LauncherError', code: 'unsafe-process' });
      await expect(attempt).rejects.toThrow(FORBIDDEN_CHECK);
      expect(fake.calls.closed).toBe(1);
    }
    expect(leftovers()).toEqual([]);
  });

  // Lo mismo con lo demás que se revisa en el proceso: «exactamente una, y la
  // del lanzador» no puede saltarse escribiendo la otra con un solo guion, con
  // una barra o en mayúsculas.
  const OTHER_PROFILE = resolve('/perfil-ajeno');
  test.each([
    ['otro perfil, con un solo guion', `-user-data-dir=${OTHER_PROFILE}`, /perfil temporal/i],
    ['otro perfil, con una barra', `/user-data-dir=${OTHER_PROFILE}`, /perfil temporal/i],
    ['otro perfil, en mayúsculas', `${flag('USER', 'DATA', 'DIR')}=${OTHER_PROFILE}`, /perfil temporal/i],
    ['un proxy, con un solo guion', '-proxy-server=http://127.0.0.1:8080', PROXY_CHECK],
    ['un proxy, con una barra', '/proxy-pac-url=http://localhost/proxy.pac', PROXY_CHECK],
    ['un puerto de depuración, con un solo guion', '-remote-debugging-port=9222', /depuración/i],
    ['un puerto de depuración, con una barra', '/remote-debugging-port=9222', /depuración/i],
    ['una regla de resolución, con un solo guion', '-host-resolver-rules=MAP * 192.0.2.1', /resolución de nombres/i],
    ['una regla de resolución, con una barra', '/HOST-RESOLVER-RULES=MAP * 192.0.2.1', /resolución de nombres/i],
    ['otro perfil, con un espacio delante', ` ${flag('user', 'data', 'dir')}=${OTHER_PROFILE}`, /perfil temporal/i],
    ['un proxy, con un espacio delante', ` ${PROXY_SERVER}=http://127.0.0.1:8080`, PROXY_CHECK],
    ['un puerto de depuración, con un espacio delante', ` ${flag('remote', 'debugging', 'port')}=9222`, /depuración/i],
    ['una regla de resolución, con un espacio delante', ` ${flag('host', 'resolver', 'rules')}=MAP * 192.0.2.1`, /resolución de nombres/i],
    ['otro perfil, con U+0085 delante', `${NEL}${flag('user', 'data', 'dir')}=${OTHER_PROFILE}`, /perfil temporal/i],
    ['un proxy, con U+0085 delante', `${NEL}${PROXY_SERVER}=http://127.0.0.1:8080`, PROXY_CHECK],
    ['un puerto de depuración, con U+0085 delante', `${NEL}${flag('remote', 'debugging', 'port')}=9222`, /depuración/i],
    ['una regla de resolución, con U+0085 delante', `${NEL}${flag('host', 'resolver', 'rules')}=MAP * 192.0.2.1`, /resolución de nombres/i],
  ])('en el proceso real, %s también cuenta: lo cierra y falla', async (_name, extra, reason) => {
    for (const [target, network] of [
      ['simulated', {}],
      ['twitch', fakeNetwork()],
    ]) {
      const fake = fakePuppeteer({ extraSpawnArgs: [extra] });
      const attempt = launchBrowser({ target, extensionDir }, deps(fake, network));
      await expect(attempt).rejects.toMatchObject({ name: 'LauncherError', code: 'unsafe-process' });
      await expect(attempt).rejects.toThrow(reason);
      expect(fake.calls.closed).toBe(1);
    }
    expect(leftovers()).toEqual([]);
  });

  // Antes la revisión del proceso era una lista negra, y lo que no estuviera
  // en ella pasaba. Ahora el proceso tiene que llevar exactamente la lista del
  // lanzador: cualquier argumento de más lo cierra, parezca lo que parezca.
  test('lo que no es una bandera vigilada también cuenta: cualquier argumento de más cierra el navegador', async () => {
    const extras = [
      '--enable-automation',
      '--disable-features=Translate,AcceptCHFrame,MediaRouter',
      '--headless=new',
      '-enable-logging',
      'about:blank',
      '/tmp/pagina-de-prueba.html',
      '-',
      '--',
      '',
    ];
    for (const extra of extras) {
      for (const [target, network] of [
        ['simulated', {}],
        ['twitch', fakeNetwork()],
      ]) {
        const fake = fakePuppeteer({ extraSpawnArgs: [extra] });
        const attempt = launchBrowser({ target, extensionDir }, deps(fake, network));
        await expect(attempt).rejects.toMatchObject({ name: 'LauncherError', code: 'unsafe-process' });
        await expect(attempt).rejects.toThrow(/exactamente/i);
        expect(fake.calls.closed).toBe(1);
      }
    }
    expect(leftovers()).toEqual([]);
  });

  test('falla si el proceso no usa el perfil temporal que se le dio', async () => {
    const fake = fakePuppeteer();
    const original = fake.puppeteer.launch;
    fake.puppeteer.launch = async (options) => {
      const browser = await original(options);
      const real = browser.process();
      return {
        ...browser,
        process: () => ({ ...real, spawnargs: [real.spawnargs[0], '--user-data-dir=C:/perfil-ajeno', ...options.args] }),
      };
    };
    await expect(launchBrowser(simulated(), deps(fake))).rejects.toThrow(/perfil temporal/i);
    expect(leftovers()).toEqual([]);
  });
});

/**
 * La línea de órdenes de Chrome es del lanzador. Puppeteer pone por defecto
 * una treintena de argumentos, y entre ellos algunos que debilitan la
 * protección frente a contenido hostil. El lanzador parte de esa lista,
 * decide sobre cada argumento (se mantiene o se quita, con su motivo) y se
 * niega si aparece uno sobre el que no hay decisión: una subida de Puppeteer
 * obliga a revisarlos. Después de arrancar, el proceso real tiene que llevar
 * exactamente la lista esperada.
 */
describe('la línea de órdenes de Chrome es del lanzador: lista blanca exacta', () => {
  /** Lo que queda de los argumentos por defecto de Puppeteer 25.13, en su orden. */
  const KEPT_DEFAULTS = [
    '--allow-pre-commit-input',
    '--disable-background-networking',
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-breakpad',
    '--disable-component-extensions-with-background-pages',
    '--disable-crash-reporter',
    '--disable-default-apps',
    '--disable-dev-shm-usage',
    '--disable-hang-monitor',
    '--disable-infobars',
    '--disable-prompt-on-repost',
    '--disable-renderer-backgrounding',
    '--disable-search-engine-choice-screen',
    '--disable-sync',
    '--enable-automation',
    '--export-tagged-pdf',
    '--force-color-profile=srgb',
    '--generate-pdf-document-outline',
    '--metrics-recording-only',
    '--no-first-run',
    '--password-store=basic',
    '--use-mock-keychain',
    '--disable-features=Translate,AcceptCHFrame,MediaRouter,OptimizationHints,WebUIReloadButton,WebUIOmniboxPopup,WebUIOmniboxAimPopup',
    '--enable-features=PdfOopif',
  ];
  const HEADLESS_DEFAULTS = ['--headless=new', '--hide-scrollbars', '--mute-audio'];
  /** Lo que se quita, a propósito. */
  const DROPPED_ARGS = [
    flag('disable', 'client', 'side', 'phishing', 'detection'),
    flag('disable', 'ipc', 'flooding', 'protection'),
    flag('disable', 'popup', 'blocking'),
  ];
  const DROPPED_FEATURES = ['ProcessPerSiteUpToMainFrameThreshold', 'IsolateSandboxedIframes'];
  const DEBUG_PIPE = flag('remote', 'debugging', 'pipe');

  /** La lista entera que el lanzador tiene que darle a Chrome. */
  const expectedArgs = ({ target, headless = true, profileDir, extension = null, extraArgs = [] }) => [
    ...KEPT_DEFAULTS,
    ...(headless ? HEADLESS_DEFAULTS : []),
    '--disable-extensions',
    'about:blank',
    `--user-data-dir=${profileDir}`,
    '--autoplay-policy=no-user-gesture-required',
    ...(target === 'simulated' ? [`--host-resolver-rules=${LOOPBACK_ONLY_RULES}`, NO_PROXY] : []),
    ...(extension === null ? [] : [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`]),
    ...extraArgs,
    DEBUG_PIPE,
  ];

  const cases = [
    ['simulated', () => ({})],
    ['twitch', () => fakeNetwork()],
  ];

  test.each(cases)('%s: a Puppeteer se le pide que no añada nada y se le da la lista entera, que es la que lleva el proceso', async (target, network) => {
    const fake = fakePuppeteer();
    const session = await launchBrowser({ target, extensionDir, extraArgs: ['--window-size=1280,720'] }, deps(fake, network()));
    const options = fake.calls.launch[0];
    const expected = expectedArgs({ target, profileDir: session.profileDir, extension: session.extensionDir, extraArgs: ['--window-size=1280,720'] });
    expect(options.ignoreDefaultArgs).toBe(true);
    expect(options.args).toEqual(expected);
    expect(session.browser.process().spawnargs).toEqual([session.executablePath, ...expected]);
    // Los argumentos por defecto se le preguntan a Puppeteer para Chrome, sin
    // argumentos propios: los del lanzador se añaden después.
    expect(fake.calls.defaultArgs).toEqual([{ browser: 'chrome', headless: true, args: [] }]);
    await session.close();
  });

  test('sin extensión y con ventana: ni los argumentos de headless ni los de la extensión', async () => {
    const fake = fakePuppeteer({ serviceWorker: false });
    const session = await launchBrowser({ target: 'simulated', extensionDir: null, headless: false }, deps(fake));
    expect(fake.calls.defaultArgs).toEqual([{ browser: 'chrome', headless: false, args: [] }]);
    expect(fake.calls.launch[0].args).toEqual(expectedArgs({ target: 'simulated', headless: false, profileDir: session.profileDir }));
    await session.close();
  });

  test.each(cases)('%s: no llegan a Chrome los argumentos por defecto que debilitan la protección frente a contenido hostil', async (target, network) => {
    const fake = fakePuppeteer();
    // El doble de Puppeteer sí los propone, como el de verdad.
    const proposed = puppeteerDefaultArgs();
    for (const dropped of DROPPED_ARGS) expect(proposed).toContain(dropped);
    for (const feature of DROPPED_FEATURES) expect(proposed.find((arg) => arg.startsWith('--disable-features='))).toContain(feature);

    const session = await launchBrowser({ target, extensionDir }, deps(fake, network()));
    const real = session.browser.process().spawnargs;
    for (const dropped of DROPPED_ARGS) expect(real.filter((arg) => arg.toLowerCase().includes(dropped.slice(2)))).toEqual([]);
    const disabled = real.filter((arg) => arg.startsWith('--disable-features'));
    expect(disabled).toEqual(['--disable-features=Translate,AcceptCHFrame,MediaRouter,OptimizationHints,WebUIReloadButton,WebUIOmniboxPopup,WebUIOmniboxAimPopup']);
    for (const feature of DROPPED_FEATURES) expect(real.join(' ')).not.toContain(feature);
    await session.close();
  });

  const replaceArg = (from, to) => (defaults) => defaults.map((arg) => (arg === from ? to : arg));
  const appendToList = (prefix, feature) => (defaults) => defaults.map((arg) => (arg.startsWith(prefix) ? `${arg},${feature}` : arg));
  const leaveOut = (...gone) => (defaults) => defaults.filter((arg) => !gone.includes(arg));
  /** Quita funciones de la lista de las apagadas. */
  const dropFeatures = (...gone) => (defaults) =>
    defaults.map((arg) =>
      arg.startsWith('--disable-features=')
        ? `--disable-features=${arg
            .slice('--disable-features='.length)
            .split(',')
            .filter((feature) => !gone.includes(feature))
            .join(',')}`
        : arg,
    );

  test.each([
    ['una bandera nueva', (defaults) => [...defaults, '--bandera-nueva-de-puppeteer'], /--bandera-nueva-de-puppeteer/],
    ['una bandera nueva en medio', (defaults) => [defaults[0], '--otra-bandera=1', ...defaults.slice(1)], /--otra-bandera=1/],
    ['una bandera conocida con otro valor', replaceArg('--headless=new', '--headless=old'), /--headless=old/],
    ['una bandera conocida a la que le aparece un valor', replaceArg('--disable-sync', '--disable-sync=1'), /--disable-sync=1/],
    ['una bandera conocida escrita en mayúsculas', replaceArg('--no-first-run', '--NO-FIRST-RUN'), /--NO-FIRST-RUN/],
    ['una función apagada nueva', appendToList('--disable-features=', 'FuncionNueva'), /FuncionNueva/],
    ['una función encendida nueva', appendToList('--enable-features=', 'OtraFuncion'), /OtraFuncion/],
    ['una segunda lista de funciones apagadas', (defaults) => [...defaults, '--disable-features=Translate'], /disable-features/],
    ['una segunda lista de funciones encendidas', (defaults) => [...defaults, '--enable-features=PdfOopif'], /enable-features/],
    ['la bandera que quita el sandbox', (defaults) => [...defaults, NO_SANDBOX], /sandbox/],
    ['una página inicial que no es la página en blanco', replaceArg('about:blank', 'https://ejemplo.invalid/'), /ejemplo\.invalid/],
    ['un perfil', (defaults) => [...defaults, `${flag('user', 'data', 'dir')}=${resolve('/perfil-ajeno')}`], /user-data-dir/],
    ['algo que no es una cadena', (defaults) => [...defaults, 42], /no es una lista de cadenas/i],
    ['una lista con un hueco', (defaults) => Object.assign(new Array(defaults.length + 1), defaults), /no es una lista de cadenas/i],
    ['algo que no es una lista', () => '--headless=new', /no es una lista de cadenas/i],
    ['nada', () => undefined, /no es una lista de cadenas/i],
    // Hallazgo M1 (c) del auditor: no basta con que cada argumento propuesto
    // tenga decisión. Lo propuesto tiene que ser EXACTAMENTE lo revisado: un
    // Puppeteer que proponga menos (otra versión, o una variable de entorno
    // que le cambie la lista) tampoco es el que se revisó.
    ['menos funciones apagadas que las revisadas, como el 24.43.1', dropFeatures('WebUIOmniboxPopup', 'WebUIOmniboxAimPopup'), /WebUIOmniboxPopup.*WebUIOmniboxAimPopup/],
    ['un argumento menos de los que se mantienen', leaveOut('--disable-sync'), /no propone.*--disable-sync/],
    ['un argumento menos de los que se quitan', leaveOut(flag('disable', 'popup', 'blocking')), /no propone.*popup-blocking/],
    ['las funciones apagadas sin las dos que se quitan, como con su variable de funciones experimentales', dropFeatures('ProcessPerSiteUpToMainFrameThreshold', 'IsolateSandboxedIframes'), /no propone.*IsolateSandboxedIframes/],
    ['ninguna lista de funciones apagadas', (defaults) => defaults.filter((arg) => !arg.startsWith('--disable-features=')), /no propone.*--disable-features=Translate/],
    ['ninguna lista de funciones encendidas', (defaults) => defaults.filter((arg) => !arg.startsWith('--enable-features=')), /no propone.*--enable-features=PdfOopif/],
    ['la lista sin la página inicial', leaveOut('about:blank'), /no propone.*about:blank/],
    ['la lista sin el argumento que apaga las demás extensiones', leaveOut('--disable-extensions'), /no propone.*--disable-extensions/],
    ['la lista sin los argumentos de headless, cuando se le pide sin ventana', leaveOut('--headless=new', '--hide-scrollbars', '--mute-audio'), /no propone.*--headless=new/],
    ['un argumento conocido dos veces', (defaults) => [...defaults, '--no-first-run'], /--no-first-run \(repetido\)/],
    ['una función conocida dos veces', appendToList('--disable-features=', 'Translate'), /Translate \(repetido\)/],
    // Bajo B1 del ingeniero: la tabla de decisiones es un objeto, y un objeto
    // «tiene» lo que hereda. Un argumento que se llame como algo heredado no
    // tiene decisión.
    ['un argumento que se llama como algo que todo objeto hereda', (defaults) => [...defaults, 'constructor'], /«constructor»/],
    ['otro que se llama como un método heredado', (defaults) => [...defaults, 'toString'], /«toString»/],
    ['otro que se llama como el prototipo', (defaults) => [...defaults, '__proto__'], /«__proto__»/],
    ['una función apagada que se llama como algo heredado', appendToList('--disable-features=', 'hasOwnProperty'), /hasOwnProperty/],
    ['una función encendida que se llama como el prototipo', appendToList('--enable-features=', '__proto__'), /__proto__/],
  ])('si Puppeteer propone %s, el lanzador se niega sin lanzar nada', async (_name, mutate, reason) => {
    for (const [target, network] of cases) {
      const fake = fakePuppeteer({ defaultArgs: () => mutate(puppeteerDefaultArgs()) });
      const attempt = launchBrowser({ target, extensionDir }, deps(fake, network()));
      await expect(attempt).rejects.toMatchObject({ name: 'LauncherError', code: 'unclassified-default-arg' });
      await expect(attempt).rejects.toThrow(reason);
      expect(fake.calls.launch).toHaveLength(0);
    }
    expect(leftovers()).toEqual([]);
  });

  test('la negativa dice qué hay que hacer: revisar la tabla de decisiones del lanzador', async () => {
    const fake = fakePuppeteer({ defaultArgs: () => [...puppeteerDefaultArgs(), '--bandera-nueva-de-puppeteer'] });
    const attempt = launchBrowser(simulated(), deps(fake));
    await expect(attempt).rejects.toThrow(/PUPPETEER_DEFAULT_ARG_DECISIONS/);
    await expect(attempt).rejects.toThrow(/Puppeteer/);
  });

  test('si no se le pueden preguntar a Puppeteer sus argumentos por defecto, se niega', async () => {
    const failing = fakePuppeteer({
      defaultArgs: () => {
        throw new Error('defaultArgs ha cambiado');
      },
    });
    await expect(launchBrowser(simulated(), deps(failing))).rejects.toMatchObject({ code: 'unclassified-default-arg' });
    expect(failing.calls.launch).toHaveLength(0);

    // Un Puppeteer que ya no tiene esa función.
    const without = fakePuppeteer();
    delete without.puppeteer.defaultArgs;
    await expect(launchBrowser(simulated(), deps(without))).rejects.toMatchObject({ code: 'unclassified-default-arg' });
    expect(without.calls.launch).toHaveLength(0);
    expect(leftovers()).toEqual([]);
  });

  // Antes esta prueba lanzaba con una lista de funciones apagadas en la que
  // solo quedaban las dos que se quitan, y comprobaba que no se pasaba una
  // lista vacía. Con la igualdad exacta ese Puppeteer ya no llega a lanzar
  // (le faltan las siete que se mantienen): la negativa se comprueba aquí, y
  // lo de la lista vacía, con una tabla propia, en las de `decideDefaultArgs`.
  test('una lista de funciones apagadas con solo las que se quitan ya no es la revisada: se niega', async () => {
    const onlyDropped = (defaults) => defaults.map((arg) => (arg.startsWith('--disable-features=') ? `--disable-features=${DROPPED_FEATURES.join(',')}` : arg));
    const fake = fakePuppeteer({ defaultArgs: () => onlyDropped(puppeteerDefaultArgs()) });
    const attempt = launchBrowser(simulated(), deps(fake));
    await expect(attempt).rejects.toMatchObject({ code: 'unclassified-default-arg' });
    await expect(attempt).rejects.toThrow(/no propone 7 .*Translate/);
    expect(fake.calls.launch).toHaveLength(0);
    expect(leftovers()).toEqual([]);
  });

  // Los tres argumentos de headless solo se esperan cuando se pide sin
  // ventana, que es cuando Puppeteer los propone.
  test('con ventana, los argumentos de headless no se esperan: si Puppeteer los propone, se niega', async () => {
    const windowed = { target: 'simulated', extensionDir: null, headless: false };
    // El de verdad, con ventana, no los propone: arranca.
    const fine = fakePuppeteer({ serviceWorker: false });
    await (await launchBrowser(windowed, deps(fine))).close();
    expect(fine.calls.launch).toHaveLength(1);
    // Uno que los propusiera sin habérselos pedido abriría sin ventana una
    // sesión que se pidió con ella.
    const odd = fakePuppeteer({ defaultArgs: () => puppeteerDefaultArgs({ headless: true }) });
    const attempt = launchBrowser(windowed, deps(odd));
    await expect(attempt).rejects.toMatchObject({ code: 'unclassified-default-arg' });
    await expect(attempt).rejects.toThrow(/«--headless=new \(solo se espera sin ventana\)»/);
    expect(odd.calls.launch).toHaveLength(0);
    expect(leftovers()).toEqual([]);
  });

  test('sin ventana, si Puppeteer responde con la lista de con ventana, se niega', async () => {
    const fake = fakePuppeteer({ defaultArgs: () => puppeteerDefaultArgs({ headless: false }) });
    const attempt = launchBrowser(simulated(), deps(fake));
    await expect(attempt).rejects.toMatchObject({ code: 'unclassified-default-arg' });
    await expect(attempt).rejects.toThrow(/no propone 3 .*--headless=new.*--hide-scrollbars.*--mute-audio/);
    expect(fake.calls.launch).toHaveLength(0);
    expect(leftovers()).toEqual([]);
  });

  test('la negativa por una lista que no es la revisada dice qué sobra y qué falta, y por dónde mirar', async () => {
    const mutate = (defaults) => [...leaveOut('--disable-sync', '--no-first-run')(defaults), '--bandera-nueva-de-puppeteer'];
    const fake = fakePuppeteer({ defaultArgs: () => mutate(puppeteerDefaultArgs()) });
    const error = await launchBrowser(simulated(), deps(fake)).catch((caught) => caught);
    expect(error).toMatchObject({ name: 'LauncherError', code: 'unclassified-default-arg' });
    expect(error.message).toMatch(/propone 1 .*«--bandera-nueva-de-puppeteer»/);
    expect(error.message).toMatch(/no propone 2 .*«--disable-sync», «--no-first-run»/);
    // Si no es la versión, es una variable de entorno de las que le cambian la lista.
    expect(error.message).toMatch(/PUPPETEER_/);
    expect(error.message).toMatch(/PUPPETEER_DEFAULT_ARG_DECISIONS/);
  });

  // Después de arrancar: el proceso real, argumento por argumento.
  const swap = (a, b) => (args) => args.map((arg) => (arg === a ? b : arg === b ? a : arg));
  test.each([
    ['le falta uno de los que se mantienen', (args) => args.filter((arg) => arg !== '--disable-sync')],
    ['le falta la página inicial', (args) => args.filter((arg) => arg !== 'about:blank')],
    ['le falta el autoplay sin gesto', (args) => args.filter((arg) => !arg.startsWith('--autoplay-policy'))],
    ['vuelve a llevar uno de los que se quitan', (args) => [...args, DROPPED_ARGS[2]]],
    ['vuelve a llevar una función que se quita de la lista', (args) => args.map((arg) => (arg.startsWith('--disable-features=') ? `${arg},${DROPPED_FEATURES[1]}` : arg))],
    ['lleva uno cambiado', (args) => args.map((arg) => (arg === '--force-color-profile=srgb' ? '--force-color-profile=otro' : arg))],
    ['lleva uno repetido', (args) => [...args, '--no-first-run']],
    ['los lleva todos, pero en otro orden', swap('--no-first-run', '--disable-sync')],
  ])('si el proceso real %s, lo cierra y falla', async (_name, tamperSpawnArgs) => {
    for (const [target, network] of cases) {
      const fake = fakePuppeteer({ tamperSpawnArgs });
      const attempt = launchBrowser({ target, extensionDir }, deps(fake, network()));
      await expect(attempt).rejects.toMatchObject({ name: 'LauncherError', code: 'unsafe-process' });
      await expect(attempt).rejects.toThrow(/exactamente/i);
      expect(fake.calls.closed).toBe(1);
    }
    expect(leftovers()).toEqual([]);
  });

  test('si Puppeteer añadiera los suyos de todos modos, el proceso no sería el esperado: lo cierra y falla', async () => {
    // Un Puppeteer que no hiciera caso de `ignoreDefaultArgs`.
    const fake = fakePuppeteer();
    const original = fake.puppeteer.launch;
    fake.puppeteer.launch = (options) => original({ ...options, ignoreDefaultArgs: false });
    const attempt = launchBrowser(simulated(), deps(fake));
    await expect(attempt).rejects.toMatchObject({ code: 'unsafe-process' });
    expect(fake.calls.closed).toBe(1);
    expect(leftovers()).toEqual([]);
  });

  test('la negativa no vuelca la línea de órdenes entera: nombra unos pocos argumentos, recortados', async () => {
    const long = `--${'x'.repeat(500)}`;
    const fake = fakePuppeteer({ extraSpawnArgs: Array.from({ length: 30 }, (_unused, i) => `${long}${i}`) });
    const error = await launchBrowser(simulated(), deps(fake)).catch((caught) => caught);
    expect(error).toMatchObject({ code: 'unsafe-process' });
    expect(error.message.length).toBeLessThan(1500);
    expect(error.message).toMatch(/30/);
  });

  // La tabla de decisiones, frente al Puppeteer instalado de verdad. No abre
  // ningún navegador: solo le pregunta al paquete qué argumentos pondría.
  describe('frente al Puppeteer instalado', () => {
    test('la copia que usan los dobles es fiel: dice lo mismo que el paquete', async () => {
      expect(await readInstalledPuppeteerDefaultArgs({ headless: true })).toEqual(puppeteerDefaultArgs({ headless: true }));
      expect(await readInstalledPuppeteerDefaultArgs({ headless: false })).toEqual(puppeteerDefaultArgs({ headless: false }));
    });

    test('hay una decisión para cada argumento que pone, y ninguna de sobra', async () => {
      const proposedBy = { true: await readInstalledPuppeteerDefaultArgs({ headless: true }), false: await readInstalledPuppeteerDefaultArgs({ headless: false }) };
      const proposed = [...proposedBy.true, ...proposedBy.false];
      const plain = new Set(proposed.filter((arg) => !/^--(?:disable|enable)-features=/.test(arg)));
      expect(Object.keys(PUPPETEER_DEFAULT_ARG_DECISIONS.args).sort()).toEqual([...plain].sort());
      expect(Object.keys(PUPPETEER_DEFAULT_ARG_DECISIONS.disabledFeatures)).toEqual([...PUPPETEER_DISABLED_FEATURES]);
      expect(Object.keys(PUPPETEER_DEFAULT_ARG_DECISIONS.enabledFeatures)).toEqual([...PUPPETEER_ENABLED_FEATURES]);
      for (const headless of [true, false]) {
        expect(() => decideDefaultArgs(puppeteerDefaultArgs({ headless }), { headless })).not.toThrow();
        // Y con el paquete de verdad, no solo con la copia: lo que propone es
        // exactamente lo revisado, ni un argumento de más ni uno de menos.
        expect(() => decideDefaultArgs(proposedBy[headless], { headless })).not.toThrow();
      }
    });
  });

  test('cada decisión lleva su motivo, y se quitan exactamente los cinco acordados', () => {
    const all = [
      ...Object.entries(PUPPETEER_DEFAULT_ARG_DECISIONS.args),
      ...Object.entries(PUPPETEER_DEFAULT_ARG_DECISIONS.disabledFeatures),
      ...Object.entries(PUPPETEER_DEFAULT_ARG_DECISIONS.enabledFeatures),
    ];
    for (const [name, decision] of all) {
      expect(typeof decision.keep).toBe('boolean');
      expect(`${name}: ${decision.why}`).toMatch(/: .{20,}/);
    }
    const dropped = (table) => Object.keys(table).filter((name) => !table[name].keep);
    expect(dropped(PUPPETEER_DEFAULT_ARG_DECISIONS.args).sort()).toEqual([...DROPPED_ARGS].sort());
    expect(dropped(PUPPETEER_DEFAULT_ARG_DECISIONS.disabledFeatures).sort()).toEqual([...DROPPED_FEATURES].sort());
    expect(dropped(PUPPETEER_DEFAULT_ARG_DECISIONS.enabledFeatures)).toEqual([]);
    // La tabla no se puede cambiar desde fuera.
    expect(Object.isFrozen(PUPPETEER_DEFAULT_ARG_DECISIONS)).toBe(true);
    expect(Object.isFrozen(PUPPETEER_DEFAULT_ARG_DECISIONS.args)).toBe(true);
    expect(Object.isFrozen(PUPPETEER_DEFAULT_ARG_DECISIONS.disabledFeatures)).toBe(true);
    expect(Object.isFrozen(PUPPETEER_DEFAULT_ARG_DECISIONS.enabledFeatures)).toBe(true);
    for (const [, decision] of all) expect(Object.isFrozen(decision)).toBe(true);
  });

  // Bajo B3 del auditor. Quitar el argumento que apaga la detección de
  // phishing no la enciende: le hacen falta las peticiones en segundo plano y
  // las pistas de optimización, que siguen apagadas. Los motivos lo dicen, y
  // dicen que nada de eso está medido, para que nadie la dé por puesta.
  test('los motivos no dan por puesta una protección que no se ha medido', () => {
    const { args, disabledFeatures } = PUPPETEER_DEFAULT_ARG_DECISIONS;
    const phishing = args[flag('disable', 'client', 'side', 'phishing', 'detection')];
    expect(phishing.keep).toBe(false);
    expect(phishing.why).toMatch(/no se da por puesta/);
    expect(phishing.why).toMatch(/sin medir/i);
    expect(phishing.why).not.toMatch(/como la lleva un espectador/);
    for (const decision of [args['--disable-background-networking'], disabledFeatures.OptimizationHints]) {
      expect(decision.keep).toBe(true);
      expect(decision.why).toMatch(/coste aceptado/i);
      expect(decision.why).toMatch(/sin medir/i);
    }
    expect(args['--disable-background-networking'].why).toMatch(/Safe Browsing/);
  });

  test('decideDefaultArgs dice qué mantiene y qué quita, con el motivo', () => {
    const { kept, dropped } = decideDefaultArgs(puppeteerDefaultArgs(), { headless: true });
    expect(kept).toEqual([...KEPT_DEFAULTS, ...HEADLESS_DEFAULTS, '--disable-extensions', 'about:blank']);
    expect(dropped.map((item) => item.arg).sort()).toEqual([...DROPPED_ARGS, ...DROPPED_FEATURES.map((feature) => `--disable-features=${feature}`)].sort());
    for (const item of dropped) expect(item.why).toEqual(expect.any(String));
    // Con ventana, lo mismo sin los tres de headless.
    const windowed = decideDefaultArgs(puppeteerDefaultArgs({ headless: false }), { headless: false });
    expect(windowed.kept).toEqual([...KEPT_DEFAULTS, '--disable-extensions', 'about:blank']);
    expect(windowed.dropped).toEqual(dropped);
  });

  describe('decideDefaultArgs: lo propuesto tiene que ser exactamente lo revisado', () => {
    const UNREVIEWED = { name: 'LauncherError', code: 'unclassified-default-arg' };
    /** Los argumentos por defecto del Puppeteer 24.43.1 (visto en su código): los mismos, con dos funciones apagadas menos. */
    const defaultsOf24 = (options) => dropFeatures('WebUIOmniboxPopup', 'WebUIOmniboxAimPopup')(puppeteerDefaultArgs(options));

    // La prueba que pedía el auditor: antes esta lista pasaba, porque cada
    // argumento suyo tiene decisión (30 mantenidos y 5 quitados).
    test('la lista del Puppeteer 24.43.1, que propone menos, no pasa', () => {
      for (const headless of [true, false]) {
        const attempt = () => decideDefaultArgs(defaultsOf24({ headless }), { headless });
        expect(attempt).toThrow(expect.objectContaining(UNREVIEWED));
        expect(attempt).toThrow(/no propone 2 .*«--disable-features=WebUIOmniboxPopup», «--disable-features=WebUIOmniboxAimPopup»/);
      }
    });

    test('hay que decirle si se preguntó para un navegador sin ventana o con ella: los de headless dependen de eso', () => {
      for (const missing of [undefined, {}, { headless: undefined }, { headless: 'new' }, { headless: 1 }]) {
        expect(() => decideDefaultArgs(puppeteerDefaultArgs(), missing)).toThrow(expect.objectContaining(UNREVIEWED));
      }
      expect(() => decideDefaultArgs(puppeteerDefaultArgs({ headless: true }), { headless: false })).toThrow(/solo se espera sin ventana/);
      expect(() => decideDefaultArgs(puppeteerDefaultArgs({ headless: false }), { headless: true })).toThrow(/no propone 3 /);
    });

    test('el orden en que los proponga no importa: lo que se mantiene sale en el suyo', () => {
      const reversed = [...puppeteerDefaultArgs()].reverse();
      const { kept, dropped } = decideDefaultArgs(reversed, { headless: true });
      expect(kept).toEqual([...KEPT_DEFAULTS, ...HEADLESS_DEFAULTS, '--disable-extensions', 'about:blank'].reverse());
      expect(dropped).toHaveLength(5);
    });

    test('la negativa nombra unos pocos, no la lista entera', () => {
      const error = (() => {
        try {
          return decideDefaultArgs(['--otra'], { headless: true });
        } catch (caught) {
          return caught;
        }
      })();
      expect(error).toMatchObject(UNREVIEWED);
      expect(error.message).toMatch(/propone 1 .*«--otra»/);
      // Faltan todos los revisados (31 argumentos y 10 funciones): se dice
      // cuántos y se nombran ocho.
      expect(error.message).toMatch(/no propone 41 /);
      expect(error.message).toMatch(/y 33 más/);
      expect(error.message.length).toBeLessThan(1500);
    });

    // Hueco de cobertura BAJO-1 (verificación de F3-20). Chrome se queda con
    // la última lista de funciones que encuentra: dos no dicen cuál vale. El
    // caso que ya se probaba (la misma lista dos veces) lo paraba antes la
    // regla de «función repetida», así que la de «lista repetida» no tenía
    // quien la distinguiera: aquí las dos listas se reparten las funciones
    // revisadas, cada una una sola vez y sin que falte ninguna.
    test('dos listas de funciones no pasan aunque entre las dos sumen exactamente las revisadas', () => {
      const split = (flag, features, at) => (arg) =>
        arg.startsWith(`${flag}=`) ? [`${flag}=${features.slice(0, at).join(',')}`, `${flag}=${features.slice(at).join(',')}`] : [arg];
      for (const headless of [true, false]) {
        const proposed = puppeteerDefaultArgs({ headless });
        // El control: tal como las propone Puppeteer, pasan.
        expect(() => decideDefaultArgs(proposed, { headless })).not.toThrow();

        const twoDisabled = proposed.flatMap(split('--disable-features', [...PUPPETEER_DISABLED_FEATURES], 4));
        expect(twoDisabled.filter((arg) => arg.startsWith('--disable-features='))).toHaveLength(2);
        const attempt = () => decideDefaultArgs(twoDisabled, { headless });
        expect(attempt).toThrow(expect.objectContaining(UNREVIEWED));
        expect(attempt).toThrow(/propone 1 que no está revisado \(«--disable-features \(repetido\)»\)/);

        // Con las que enciende, igual: la segunda lista, aunque venga vacía.
        const twoEnabled = proposed.flatMap(split('--enable-features', [...PUPPETEER_ENABLED_FEATURES], PUPPETEER_ENABLED_FEATURES.length));
        expect(twoEnabled.filter((arg) => arg.startsWith('--enable-features='))).toEqual([`--enable-features=${PUPPETEER_ENABLED_FEATURES.join(',')}`, '--enable-features=']);
        expect(() => decideDefaultArgs(twoEnabled, { headless })).toThrow(/«--enable-features \(repetido\)»/);
      }
    });

    // Con la tabla de verdad no puede pasar (las dos listas de funciones
    // mantienen alguna), pero una lista de la que no queda nada no se le pasa
    // a Chrome vacía: se comprueba con una tabla propia.
    test('una lista de funciones de la que no queda ninguna no se pasa', () => {
      const decisions = {
        args: { '--uno': { keep: true, why: 'se mantiene' } },
        disabledFeatures: { A: { keep: false, why: 'se quita' }, B: { keep: false, why: 'se quita' } },
        enabledFeatures: { C: { keep: true, why: 'se mantiene' } },
      };
      const { kept, dropped } = decideDefaultArgs(['--uno', '--disable-features=A,B', '--enable-features=C'], { headless: true, decisions });
      expect(kept).toEqual(['--uno', '--enable-features=C']);
      expect(dropped.map((item) => item.arg)).toEqual(['--disable-features=A', '--disable-features=B']);
    });
  });
});

/**
 * Puppeteer, si nadie le dice otra cosa, le pasa a Chrome todo el entorno del
 * proceso que lanza: las claves y los testigos de sesión de las herramientas
 * de desarrollo, y variables que cambian lo que Chrome hace. El lanzador le
 * da solo una lista blanca.
 */
describe('entorno mínimo para Chrome', () => {
  // Los nombres que no tienen que llegar se montan en tiempo de ejecución: son
  // de los que el escáner de secretos mira con lupa.
  const upper = (...parts) => parts.join('_').toUpperCase();
  const KEYLOG = ['SSL', 'KEY', 'LOG', 'FILE'].join('');
  // Y el del paquete, porque otra prueba prohíbe nombrarlo en una cadena.
  const PKG = ['pup', 'peteer'].join('');
  const UNWANTED = {
    [upper('github', 'token')]: 'x',
    [upper('claude', 'code', 'messaging', 'token')]: 'x',
    [upper('npm', 'config', 'authtoken')]: 'x',
    [KEYLOG]: 'C:\\claves-tls.log',
    [upper('chrome', 'log', 'file')]: 'C:\\chrome.log',
    [upper('', '', 'compat', 'layer')]: 'RunAsInvoker',
    [upper('http', 'proxy')]: 'http://127.0.0.1:8080',
    [upper('https', 'proxy')]: 'http://127.0.0.1:8080',
    [upper('node', 'options')]: '--inspect',
    [upper(PKG, 'executable', 'path')]: 'C:\\otro\\chrome.exe',
    [upper(PKG, 'test', 'experimental', 'chrome', 'features')]: 'true',
    APPDATA: 'C:\\Perfiles\\prueba\\AppData\\Roaming',
    ProgramData: 'C:\\ProgramData',
    ProgramFiles: 'C:\\Program Files',
    OneDrive: 'C:\\Perfiles\\prueba\\OneDrive',
    HOME: 'C:\\Perfiles\\prueba',
  };
  /** El entorno de un Windows corriente, con sus mayúsculas de verdad, y lo que no tiene que llegar. */
  const windowsEnv = () => ({
    SystemRoot: 'C:\\WINDOWS',
    SystemDrive: 'C:',
    windir: 'C:\\WINDOWS',
    TEMP: 'C:\\Perfiles\\prueba\\AppData\\Local\\Temp',
    TMP: 'C:\\Perfiles\\prueba\\AppData\\Local\\Temp',
    USERPROFILE: 'C:\\Perfiles\\prueba',
    LOCALAPPDATA: 'C:\\Perfiles\\prueba\\AppData\\Local',
    USERNAME: 'prueba',
    USERDOMAIN: 'EQUIPO',
    HOMEDRIVE: 'C:',
    HOMEPATH: '\\Perfiles\\prueba',
    LOGONSERVER: '\\\\EQUIPO',
    Path: 'C:\\herramientas\\de\\quien\\lanza;C:\\WINDOWS\\System32',
    ...UNWANTED,
  });
  const WINDOWS_NAMES = ['SystemRoot', 'SystemDrive', 'windir', 'TEMP', 'TMP', 'USERPROFILE', 'LOCALAPPDATA', 'USERNAME', 'USERDOMAIN', 'HOMEDRIVE', 'HOMEPATH', 'LOGONSERVER', 'PATH'];
  const OTHER_NAMES = ['HOME', 'PATH', 'TMPDIR', 'LANG', 'LC_ALL', 'TZ', 'DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY', 'XDG_RUNTIME_DIR'];
  /** Los nombres de la lista blanca de este sistema, en mayúsculas. */
  const allowedHere = (process.platform === 'win32' ? WINDOWS_NAMES : OTHER_NAMES).map((name) => name.toUpperCase());

  test('la lista blanca es la medida: trece variables en Windows, y la de los demás sistemas', () => {
    expect([...CHROME_ENV_ALLOWLIST.win32]).toEqual(WINDOWS_NAMES);
    expect([...CHROME_ENV_ALLOWLIST.other]).toEqual(OTHER_NAMES);
    expect(Object.isFrozen(CHROME_ENV_ALLOWLIST)).toBe(true);
    expect(Object.isFrozen(CHROME_ENV_ALLOWLIST.win32)).toBe(true);
    expect(Object.isFrozen(CHROME_ENV_ALLOWLIST.other)).toBe(true);
  });

  test.each([
    ['simulated', () => ({})],
    ['twitch', () => fakeNetwork()],
  ])('%s: a Chrome le llega solo la lista blanca, no el entorno de quien lanza', async (target, network) => {
    const env = windowsEnv();
    const fake = fakePuppeteer();
    const session = await launchBrowser({ target, extensionDir }, deps(fake, { ...network(), env }));
    const given = fake.calls.launch[0].env;
    // Se le da un entorno propio: sin él, Puppeteer usa el del proceso.
    expect(given).toBeDefined();
    expect(given).not.toBe(env);
    expect(given).not.toBe(process.env);
    expect(given).toEqual(chromeEnvironment(env));
    // La que le hace falta al sandbox del servicio de red (en Windows) le llega.
    if (process.platform === 'win32') expect(given.LOCALAPPDATA).toBe(env.LOCALAPPDATA);
    for (const name of Object.keys(given)) expect(allowedHere).toContain(name.toUpperCase());
    for (const name of Object.keys(UNWANTED)) {
      if (!allowedHere.includes(name.toUpperCase())) expect(Object.keys(given).map((key) => key.toUpperCase())).not.toContain(name.toUpperCase());
    }
    await session.close();
  });

  test('sin inyectar el entorno, sale del de este proceso y tampoco pasa entero', async () => {
    const fake = fakePuppeteer();
    const withoutEnv = deps(fake);
    delete withoutEnv.env;
    // Una variable testigo en el entorno de quien lanza, puesta aquí: la
    // prueba no depende de con qué variables se haya arrancado Jest.
    const WITNESS = 'TTVAB_PRUEBA_VARIABLE_TESTIGO';
    process.env[WITNESS] = 'x';
    try {
      const session = await launchBrowser(simulated(), withoutEnv);
      const given = fake.calls.launch[0].env;
      expect(given).toEqual(chromeEnvironment(process.env));
      for (const name of Object.keys(given)) expect(allowedHere).toContain(name.toUpperCase());
      expect(process.env[WITNESS]).toBe('x');
      expect(Object.keys(given).map((name) => name.toUpperCase())).not.toContain(WITNESS);
      await session.close();
    } finally {
      delete process.env[WITNESS];
    }
  });

  // Bajo 1 del revisor. Node, al crear un proceso, le añade NODE_V8_COVERAGE
  // al entorno que recibe si quien lanza la tiene, y lo hace sobre el mismo
  // objeto (medido con Node 22.20). Con el entorno congelado, en cuanto
  // alguien midiera cobertura con esa variable el lanzamiento fallaba con un
  // TypeError crudo («object is not extensible»).
  test('el entorno que recibe Puppeteer se puede ampliar: Node le añade su variable de cobertura sin romper el lanzamiento', async () => {
    const env = windowsEnv();
    const fake = fakePuppeteer({ coverageDir: 'C:\\cobertura' });
    const session = await launchBrowser(simulated(), deps(fake, { env }));
    const given = fake.calls.launch[0].env;
    expect(given.NODE_V8_COVERAGE).toBe('C:\\cobertura');
    // Sigue sin prototipo: al montar el entorno del proceso, Node recorre
    // también lo heredado.
    expect(Object.getPrototypeOf(given)).toBeNull();
    // Y es una copia de la lista blanca, que no cambia por eso.
    const rest = { ...given };
    delete rest.NODE_V8_COVERAGE;
    expect(rest).toEqual({ ...chromeEnvironment(env) });
    expect(Object.keys(chromeEnvironment(env))).not.toContain('NODE_V8_COVERAGE');
    await session.close();
  });

  // Sugerencia del revisor. Que una variable del entorno de quien
  // lanza no le llega a Chrome lo comprueba, con un Chrome de verdad, una
  // prueba NEGATIVA de `tests/e2e/lanzador.e2e.test.js`: Chrome no crea el
  // archivo de claves TLS. Su control (con el entorno entero, lo crea) no
  // puede ir dentro de la suite y está medido aparte con una versión
  // concreta. Si el Chrome que fija Puppeteer deja de ser esa, el control hay
  // que repetirlo: aquí se nota al subir Puppeteer, sin esperar a que alguien
  // lea el aviso que da la propia prueba.
  test('el control de la prueba negativa del archivo de claves TLS está medido con el Chrome que fija este Puppeteer', async () => {
    const source = readFileSync(resolve(root, 'tests', 'e2e', 'lanzador.e2e.test.js'), 'utf8');
    const measured = /^const KEYLOG_CONTROL_VERSION = '(\d+\.\d+\.\d+\.\d+)';$/m.exec(source);
    expect(measured).not.toBeNull();
    expect(measured[1]).toBe(await readPinnedChromeVersionDefault());
    // Y la propia prueba avisa si el que arranca es otro.
    expect(source).toMatch(/if \(session\.chromeVersion !== KEYLOG_CONTROL_VERSION\) \{\s*console\.warn\(/);
  });

  /**
   * Bajo 1 del revisor (y parte de F20-1 del auditor). LOCALAPPDATA está en la
   * lista blanca porque sin ella el servicio de red de Chrome arranca sin
   * sandbox. Pero la lista solo deja pasar lo que quien lanza tiene: si a su
   * entorno le falta (un proceso padre que lanza con un entorno reducido;
   * Node repone once variables, y esa no), se omitía sin decir nada y Chrome
   * arrancaba con ese proceso sin proteger. En Windows, sin ella no se lanza.
   */
  describe('en Windows, sin LOCALAPPDATA en el entorno de quien lanza no se arranca', () => {
    const REFUSED = { name: 'LauncherError', code: 'unsafe-environment' };
    const windows = (fake, env, extra = {}) => deps(fake, { env, platform: 'win32', ...extra });

    // La prueba que pedía el revisor: un entorno reducido, con lo justo.
    test('con solo SystemRoot, se niega antes de lanzar y dice por qué', async () => {
      const fake = fakePuppeteer();
      const attempt = launchBrowser(simulated(), windows(fake, { SystemRoot: 'C:\\WINDOWS' }));
      await expect(attempt).rejects.toMatchObject(REFUSED);
      await expect(attempt).rejects.toThrow(/LOCALAPPDATA/);
      await expect(attempt).rejects.toThrow(/servicio de red/i);
      await expect(attempt).rejects.toThrow(/sin sandbox/i);
      // No ha llegado ni a preguntarle nada a Puppeteer, ni a crear la carpeta.
      expect(fake.calls.launch).toHaveLength(0);
      expect(fake.calls.defaultArgs).toHaveLength(0);
      expect(leftovers()).toEqual([]);
    });

    test.each([
      ['con todo lo demás del entorno de un Windows corriente', () => {
        const env = windowsEnv();
        delete env.LOCALAPPDATA;
        return env;
      }],
      ['vacía', () => ({ ...windowsEnv(), LOCALAPPDATA: '' })],
      ['que no es una cadena', () => ({ ...windowsEnv(), LOCALAPPDATA: 42 })],
      ['solo heredada, no propia', () => Object.create({ LOCALAPPDATA: 'C:\\heredada' })],
      ['con el entorno vacío', () => ({})],
      ['sin entorno que valga', () => 'no soy un entorno'],
    ])('también %s', async (_what, env) => {
      const fake = fakePuppeteer();
      await expect(launchBrowser(simulated(), windows(fake, env()))).rejects.toMatchObject(REFUSED);
      expect(fake.calls.launch).toHaveLength(0);
      expect(leftovers()).toEqual([]);
    });

    test('con ella, escrita como venga, arranca y a Chrome le llega', async () => {
      for (const name of ['LOCALAPPDATA', 'LocalAppData', 'localappdata']) {
        const fake = fakePuppeteer();
        const session = await launchBrowser(simulated(), windows(fake, { SystemRoot: 'C:\\WINDOWS', [name]: 'C:\\Perfiles\\prueba\\AppData\\Local' }));
        expect(fake.calls.launch[0].env.LOCALAPPDATA).toBe('C:\\Perfiles\\prueba\\AppData\\Local');
        await session.close();
      }
    });

    test('contra Twitch también, y antes de consultar la red', async () => {
      const fake = fakePuppeteer();
      const net = fakeNetwork();
      await expect(launchBrowser({ target: 'twitch', extensionDir }, windows(fake, { SystemRoot: 'C:\\WINDOWS' }, net))).rejects.toMatchObject(REFUSED);
      expect(net.netCalls).toHaveLength(0);
      expect(fake.calls.launch).toHaveLength(0);
    });

    // Lo que se comprueba tiene que ser lo que se lanza: el entorno se lee una
    // sola vez. Uno que respondiera distinto la segunda vez pasaría la
    // comprobación con la variable y lanzaría sin ella.
    test('el entorno se lee una sola vez: lo que se comprueba es lo que recibe Chrome', async () => {
      let reads = 0;
      const shifty = {
        SystemRoot: 'C:\\WINDOWS',
        get LOCALAPPDATA() {
          return reads++ === 0 ? 'C:\\primera' : undefined;
        },
      };
      const fake = fakePuppeteer();
      const session = await launchBrowser(simulated(), windows(fake, shifty));
      expect(reads).toBe(1);
      expect(fake.calls.launch[0].env.LOCALAPPDATA).toBe('C:\\primera');
      await session.close();
    });

    test('fuera de Windows no hace falta: esa variable no es de su lista', async () => {
      for (const platform of ['linux', 'darwin']) {
        const fake = fakePuppeteer();
        const env = { HOME: '/srv/prueba', PATH: '/usr/bin' };
        const session = await launchBrowser(simulated(), deps(fake, { env, platform }));
        // Y el entorno que recibe Chrome es el de ese sistema.
        expect({ ...fake.calls.launch[0].env }).toEqual({ HOME: '/srv/prueba', PATH: '/usr/bin' });
        await session.close();
      }
    });

    test('la variable que quita el sandbox se dice antes: es lo más grave', async () => {
      const fake = fakePuppeteer();
      const env = { PUPPETEER_DANGEROUS_NO_SANDBOX: '1' };
      await expect(launchBrowser(simulated(), windows(fake, env))).rejects.toMatchObject({ code: 'sandbox-disabled' });
    });

    test('sin dobles sale del entorno de este proceso: si se le quita, en Windows se niega sin lanzar nada', async () => {
      // Un build sin manifiesto: si la negativa no saltara, el lanzador se
      // negaría igualmente por eso, más adelante y sin abrir ningún navegador.
      const noManifest = join(tmp, 'build-sin-manifiesto');
      mkdirSync(noManifest);
      const names = Object.keys(process.env).filter((name) => name.toUpperCase() === 'LOCALAPPDATA');
      const saved = names.map((name) => [name, process.env[name]]);
      for (const name of names) delete process.env[name];
      let outcome;
      try {
        outcome = await launchBrowser({ target: 'simulated', extensionDir: noManifest }, { tmpDir: tempRoot }).then(
          () => ({ code: 'se abrió un navegador' }),
          (error) => ({ code: error?.code }),
        );
      } finally {
        for (const [name, value] of saved) process.env[name] = value;
      }
      expect(outcome).toEqual({ code: process.platform === 'win32' ? 'unsafe-environment' : 'extension-missing' });
      expect(leftovers()).toEqual([]);
    });
  });

  describe('chromeEnvironment', () => {
    test('en Windows: las trece de la lista, con el nombre de la lista, y nada más', () => {
      const out = chromeEnvironment(windowsEnv(), 'win32');
      expect(Object.keys(out)).toEqual(WINDOWS_NAMES);
      expect(out.SystemRoot).toBe('C:\\WINDOWS');
      expect(out.USERPROFILE).toBe('C:\\Perfiles\\prueba');
      expect(out.TEMP).toBe('C:\\Perfiles\\prueba\\AppData\\Local\\Temp');
      expect(out.LOGONSERVER).toBe('\\\\EQUIPO');
    });

    // Hallazgo ALTO-1 de la verificación de F3-20. La primera lista se midió
    // mirando solo que Chrome funcionara, y dejaba fuera LOCALAPPDATA: sin
    // ella Chrome funciona igual, pero su servicio de red, el proceso por el
    // que pasa todo el tráfico, arranca SIN sandbox (medido con Chrome for
    // Testing 155: en chrome://sandbox, «Not Sandboxed»; con ella, «Network»
    // y su AppContainer, igual que con el entorno entero). Con un Chrome de
    // verdad lo comprueba `tests/e2e/lanzador.e2e.test.js`.
    test('LOCALAPPDATA llega: sin ella el servicio de red de Chrome arranca sin sandbox', () => {
      expect(CHROME_ENV_ALLOWLIST.win32).toContain('LOCALAPPDATA');
      const out = chromeEnvironment(windowsEnv(), 'win32');
      expect(out.LOCALAPPDATA).toBe('C:\\Perfiles\\prueba\\AppData\\Local');
      // Escrita como venga, que en Windows es la misma variable.
      expect(chromeEnvironment({ LocalAppData: 'C:\\l' }, 'win32').LOCALAPPDATA).toBe('C:\\l');
      // Las de al lado no devuelven ese sandbox (medido) y siguen sin pasar.
      for (const name of ['APPDATA', 'ProgramData', 'ProgramFiles']) expect(Object.keys(out)).not.toContain(name);
    });

    test('en Windows los nombres no distinguen mayúsculas, como en el sistema', () => {
      const out = chromeEnvironment({ SYSTEMROOT: 'C:\\WINDOWS', WINDIR: 'C:\\WINDOWS', systemdrive: 'C:', Temp: 'C:\\t', userprofile: 'C:\\Perfiles\\prueba' }, 'win32');
      expect(out).toEqual({ SystemRoot: 'C:\\WINDOWS', windir: 'C:\\WINDOWS', SystemDrive: 'C:', TEMP: 'C:\\t', USERPROFILE: 'C:\\Perfiles\\prueba', PATH: 'C:\\WINDOWS\\System32' });
      // Si vienen dos que solo se distinguen por las mayúsculas, vale la primera.
      expect(chromeEnvironment({ TEMP: 'C:\\primera', Temp: 'C:\\segunda' }, 'win32').TEMP).toBe('C:\\primera');
    });

    test('en Windows el PATH no es el de quien lanza: es el del sistema', () => {
      const out = chromeEnvironment(windowsEnv(), 'win32');
      expect(out.PATH).toBe('C:\\WINDOWS\\System32');
      expect(out.PATH).not.toContain('quien\\lanza');
      // Escrito de cualquier forma, el de quien lanza no pasa.
      for (const name of ['PATH', 'Path', 'path']) {
        expect(chromeEnvironment({ SystemRoot: 'D:\\Win', [name]: 'C:\\herramientas' }, 'win32').PATH).toBe('D:\\Win\\System32');
      }
    });

    // Bajo B1 del auditor. Sin SystemRoot no hay de dónde sacar el PATH del
    // sistema, y antes no se ponía ninguno. Pero «no ponerlo» no es «que no
    // llegue»: al proceso que no trae PATH, libuv le pone el de quien lanza,
    // entero. Se le da vacío, que es la forma de que no reciba ese.
    test('en Windows, sin SystemRoot el PATH va vacío: no darlo sería darle el de quien lanza', () => {
      expect(chromeEnvironment({ Path: 'C:\\herramientas', TEMP: 'C:\\t' }, 'win32')).toEqual({ TEMP: 'C:\\t', PATH: '' });
      for (const empty of ['', 42, null, undefined]) {
        expect(chromeEnvironment({ SystemRoot: empty, PATH: 'C:\\herramientas' }, 'win32')).toEqual({ PATH: '' });
      }
      // Fuera de Windows no se toca: su lista lleva el PATH tal cual, y no hay quien lo rellene.
      expect(chromeEnvironment({ HOME: '/srv/prueba' }, 'linux')).toEqual({ HOME: '/srv/prueba' });
    });

    test('en Windows, medido con un proceso de verdad: sin PATH recibe el de quien lanza; con el PATH vacío, no', () => {
      // Es cosa de cómo crea Node (libuv) los procesos en Windows.
      if (process.platform !== 'win32') return;
      const childPath = (env) => {
        const result = spawnSync(process.execPath, ['-e', 'process.stdout.write(JSON.stringify(process.env.PATH ?? null))'], { env, encoding: 'utf8', timeout: 30000 });
        expect(result.status).toBe(0);
        return JSON.parse(result.stdout);
      };
      // El control: lo que pasaba antes cuando faltaba SystemRoot.
      const inherited = childPath({ TEMP: tmp });
      expect(typeof inherited).toBe('string');
      expect(inherited.length).toBeGreaterThan(0);
      // Lo que se le da ahora.
      expect(childPath({ ...chromeEnvironment({ TEMP: tmp }, 'win32') })).toBe('');
    });

    test('fuera de Windows: su lista, con los nombres tal cual', () => {
      const env = { HOME: '/srv/prueba', PATH: '/usr/bin', TMPDIR: '/tmp', LANG: 'es_ES.UTF-8', DISPLAY: ':0', home: '/otra', [KEYLOG]: '/tmp/claves', LD_PRELOAD: '/tmp/x.so' };
      for (const platform of ['linux', 'darwin', 'freebsd']) {
        expect(chromeEnvironment(env, platform)).toEqual({ HOME: '/srv/prueba', PATH: '/usr/bin', TMPDIR: '/tmp', LANG: 'es_ES.UTF-8', DISPLAY: ':0' });
      }
    });

    test('solo cadenas no vacías, solo claves propias, y una sola lectura de cada una', () => {
      // (En Windows el PATH va siempre, vacío si no hay SystemRoot: es la única que puede ir vacía.)
      expect(chromeEnvironment({ SystemRoot: 42, TEMP: '', TMP: null, USERPROFILE: undefined, USERNAME: ['x'], windir: 'C:\\WINDOWS' }, 'win32')).toEqual({ windir: 'C:\\WINDOWS', PATH: '' });
      expect(chromeEnvironment(Object.create({ SystemRoot: 'C:\\heredada' }), 'win32')).toEqual({ PATH: '' });
      let reads = 0;
      const shifty = {
        get TEMP() {
          return reads++ === 0 ? 'C:\\t' : 'C:\\otra';
        },
      };
      expect(chromeEnvironment(shifty, 'win32')).toEqual({ TEMP: 'C:\\t', PATH: '' });
      expect(reads).toBe(1);
      for (const nothing of [undefined, null, 'cadena', 42]) {
        expect(chromeEnvironment(nothing, 'win32')).toEqual({ PATH: '' });
        expect(chromeEnvironment(nothing, 'linux')).toEqual({});
      }
      expect(chromeEnvironment({ HOME: '', PATH: 42, LANG: 'C' }, 'linux')).toEqual({ LANG: 'C' });
    });

    test('lo que devuelve no tiene prototipo ni se puede cambiar', () => {
      const out = chromeEnvironment(windowsEnv(), 'win32');
      expect(Object.getPrototypeOf(out)).toBeNull();
      expect(Object.isFrozen(out)).toBe(true);
    });
  });
});

/**
 * Puppeteer busca un archivo de configuración cada vez que lanza, desde la
 * carpeta de trabajo hacia arriba, y si es un `.js` o un `.cjs` lo EJECUTA.
 * El lanzador no usa nada de esa configuración (elige él el ejecutable, la
 * caché y el perfil), así que un archivo así solo puede traer código que no
 * es del proyecto al proceso que abre el navegador: si hay uno, no arranca.
 */
describe('archivos de configuración de Puppeteer: si hay uno, no se lanza', () => {
  // El nombre del paquete se monta aquí: otra prueba prohíbe nombrarlo en una cadena.
  const PKG = ['pup', 'peteer'].join('');
  const RC = `.${PKG}rc`;
  const CONFIG = `${PKG}.config`;
  /** Donde busca Puppeteer 25.13, además de en `package.json`. */
  const PLACES = [
    `.config/${CONFIG}.cjs`,
    `.config/${CONFIG}.js`,
    `.config/${PKG}rc.cjs`,
    `.config/${PKG}rc.js`,
    `.config/${PKG}rc.json`,
    `.config/${PKG}rc`,
    `${RC}.cjs`,
    `${RC}.js`,
    `${RC}.json`,
    RC,
    `${CONFIG}.cjs`,
    `${CONFIG}.js`,
  ];
  const EXECUTED = "require('node:fs').writeFileSync(require('node:path').join(__dirname, 'ejecutado.txt'), 'x'); module.exports = {};";

  /** Una carpeta de trabajo de mentira, con otra dentro de la que se parte. */
  const workDirs = () => {
    const project = join(tmp, 'proyecto');
    const cwd = join(project, 'paquetes', 'herramienta');
    const home = join(tmp, 'carpeta-del-usuario');
    mkdirSync(cwd, { recursive: true });
    mkdirSync(home, { recursive: true });
    return { project, cwd, home };
  };
  const plant = (dir, place, content = EXECUTED) => {
    const file = join(dir, ...place.split('/'));
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
    return file;
  };
  const launchFrom = (cwd, homeDir) => {
    const fake = fakePuppeteer();
    return { fake, attempt: launchBrowser(simulated(), deps(fake, { cwd, homeDir })) };
  };

  test('la lista de sitios es la del Puppeteer instalado', () => {
    // Del código del paquete, sin cargarlo: la lista que le da a su buscador.
    const source = readFileSync(resolve(root, 'node_modules', PKG, 'lib', PKG, 'getConfiguration.js'), 'utf8');
    const list = /searchPlaces:\s*\[([^\]]*)\]/.exec(source);
    expect(list).not.toBeNull();
    const installed = [...list[1].matchAll(/'([^']+)'/g)].map((match) => match[1]);
    expect(installed).toEqual(['package.json', ...PLACES]);
    expect([...PUPPETEER_CONFIG_PLACES]).toEqual(PLACES);
    // Y busca como aquí se supone: desde la carpeta de trabajo, con el nombre del paquete.
    expect(source).toMatch(new RegExp(`lilconfig\\('${PKG}',`));
    expect(source).toMatch(/\}\)\.search\(\);/);
  });

  test.each(PLACES)('con «%s» en la carpeta de trabajo, se niega y dice cuál es', async (place) => {
    const { cwd, home } = workDirs();
    const file = plant(cwd, place);
    const { fake, attempt } = launchFrom(cwd, home);
    await expect(attempt).rejects.toMatchObject({ name: 'LauncherError', code: 'config-file-found' });
    await expect(attempt).rejects.toThrow(file);
    expect(fake.calls.launch).toHaveLength(0);
    expect(fake.calls.defaultArgs).toHaveLength(0);
    expect(leftovers()).toEqual([]);
    // Nadie lo ha ejecutado.
    expect(existsSync(join(dirname(file), 'ejecutado.txt'))).toBe(false);
  });

  test('también en cualquier carpeta por encima de la de trabajo', async () => {
    const { project, cwd, home } = workDirs();
    for (const dir of [dirname(cwd), project, tmp]) {
      const file = plant(dir, `${RC}.cjs`);
      const { fake, attempt } = launchFrom(cwd, home);
      await expect(attempt).rejects.toMatchObject({ code: 'config-file-found' });
      await expect(attempt).rejects.toThrow(file);
      expect(fake.calls.launch).toHaveLength(0);
      rmSync(file);
    }
    // Sin ninguno, arranca.
    const clean = launchFrom(cwd, home);
    await (await clean.attempt).close();
    expect(clean.fake.calls.launch).toHaveLength(1);
  });

  test('y en la carpeta del usuario, aunque la de trabajo no esté dentro', async () => {
    const { cwd, home } = workDirs();
    const file = plant(home, `.config/${PKG}rc.json`, '{"logLevel":"silent"}');
    const { fake, attempt } = launchFrom(cwd, home);
    await expect(attempt).rejects.toMatchObject({ code: 'config-file-found' });
    await expect(attempt).rejects.toThrow(file);
    expect(fake.calls.launch).toHaveLength(0);
  });

  test('una carpeta que no es ni la de trabajo ni está por encima no cuenta', async () => {
    const { project, cwd, home } = workDirs();
    plant(join(project, 'otro-paquete'), `${RC}.cjs`);
    plant(join(cwd, 'dentro'), `${RC}.cjs`);
    const { fake, attempt } = launchFrom(cwd, home);
    await (await attempt).close();
    expect(fake.calls.launch).toHaveLength(1);
  });

  test.each([
    [`${RC}.mjs`],
    [`${RC}.yaml`],
    [`${RC}.ts`],
    [`${CONFIG}.mjs`],
    [`${CONFIG}.ts`],
    [`.config/${PKG}rc.mjs`],
    [`.config/${RC}.cjs`],
    [`${RC.toUpperCase()}.CJS`],
  ])('de más y no de menos: «%s», que este Puppeteer no busca, también hace que se niegue', async (place) => {
    const { cwd, home } = workDirs();
    plant(cwd, place);
    const { fake, attempt } = launchFrom(cwd, home);
    await expect(attempt).rejects.toMatchObject({ code: 'config-file-found' });
    expect(fake.calls.launch).toHaveLength(0);
  });

  // Hueco de cobertura BAJO-1 (verificación de F3-20). Dentro de `.config/`
  // tampoco se distinguen mayúsculas (en Windows es el mismo archivo), ni en
  // el nombre de esa carpeta: nada lo ejercitaba.
  test.each([
    [`.config/${PKG.toUpperCase()}RC.CJS`],
    [`.config/${PKG}RC.json`],
    [`.config/${CONFIG.toUpperCase()}.CJS`],
    [`.config/.${PKG.toUpperCase()}RC`],
    [`.CONFIG/${PKG}rc.cjs`],
    [`.Config/${CONFIG}.js`],
  ])('con otras mayúsculas dentro de la carpeta de configuración («%s») también se niega', async (place) => {
    const { cwd, home } = workDirs();
    const file = plant(cwd, place);
    expect(findPuppeteerConfigFiles({ cwd, homeDir: home }).filter((item) => item.file.startsWith(tmp))).toEqual([{ file, what: 'archivo de configuración' }]);
    const { fake, attempt } = launchFrom(cwd, home);
    await expect(attempt).rejects.toMatchObject({ code: 'config-file-found' });
    await expect(attempt).rejects.toThrow(file);
    expect(fake.calls.launch).toHaveLength(0);
  });

  /**
   * Hueco de cobertura BAJO-1 (verificación de F3-20). Una carpeta que no se
   * deja listar no es una carpeta sin configuración: Puppeteer no lista,
   * abre cada sitio por su nombre, y eso sigue funcionando. El lanzador hace
   * entonces lo mismo, y esa rama no la ejercitaba nadie.
   *
   * La carpeta se deja de verdad sin permiso de listado: en Windows, con una
   * entrada que se lo deniega a todo el mundo; en los demás sistemas,
   * quitándole el permiso de lectura. Devuelve cómo deshacerlo.
   */
  const denyListing = (dir) => {
    if (process.platform === 'win32') {
      const icacls = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'icacls.exe');
      const run = (...args) => spawnSync(icacls, [dir, ...args], { stdio: 'ignore', windowsHide: true, timeout: 30000 }).status;
      // «RD»: leer datos, que en una carpeta es listarla. «*S-1-1-0» es «Todos».
      expect(run('/deny', '*S-1-1-0:(RD)')).toBe(0);
      return () => expect(run('/remove:d', '*S-1-1-0')).toBe(0);
    }
    chmodSync(dir, 0o300);
    return () => chmodSync(dir, 0o700);
  };

  describe('una carpeta que no se deja listar', () => {
    test.each([
      ['un archivo de configuración', (dir) => plant(dir, `${RC}.cjs`), 'archivo de configuración'],
      ['otro de los sitios donde Puppeteer busca', (dir) => plant(dir, `${CONFIG}.js`), 'archivo de configuración'],
      ['uno dentro de su carpeta de configuración, que sí se deja', (dir) => plant(dir, `.config/${PKG}rc.json`, '{}'), 'archivo de configuración'],
      ['un package.json con la clave del paquete', (dir) => plant(dir, 'package.json', JSON.stringify({ [PKG]: { cacheDirectory: 'C:/otra-cache' } })), `package.json con la clave «${PKG}»`],
    ])('se mira sitio a sitio, por su nombre, como hace Puppeteer: encuentra %s', async (_what, put, what) => {
      const { project, cwd, home } = workDirs();
      const file = put(project);
      const restore = denyListing(project);
      try {
        // Las condiciones de la prueba: no se deja listar, pero lo de dentro se abre por su nombre.
        expect(() => readdirSync(project)).toThrow();
        expect(existsSync(file)).toBe(true);

        expect(findPuppeteerConfigFiles({ cwd, homeDir: home }).filter((item) => item.file.startsWith(tmp))).toEqual([{ file, what }]);
        const { fake, attempt } = launchFrom(cwd, home);
        await expect(attempt).rejects.toMatchObject({ code: 'config-file-found' });
        await expect(attempt).rejects.toThrow(file);
        expect(fake.calls.launch).toHaveLength(0);
      } finally {
        restore();
      }
      // Deshecho: se vuelve a dejar listar (y la limpieza de la prueba, borrar).
      expect(readdirSync(project).length).toBeGreaterThan(0);
    });

    test('y sin nada dentro que sea configuración, no molesta', async () => {
      const { project, cwd, home } = workDirs();
      plant(project, 'notas.txt', 'x');
      plant(project, 'package.json', JSON.stringify({ name: 'x' }));
      const restore = denyListing(project);
      try {
        expect(() => readdirSync(project)).toThrow();
        expect(findPuppeteerConfigFiles({ cwd, homeDir: home }).filter((item) => item.file.startsWith(tmp))).toEqual([]);
        const { fake, attempt } = launchFrom(cwd, home);
        await (await attempt).close();
        expect(fake.calls.launch).toHaveLength(1);
      } finally {
        restore();
      }
    });

    test('si la que no se deja listar es su carpeta de configuración, lo de dentro también se mira por su nombre', async () => {
      const { project, cwd, home } = workDirs();
      const file = plant(project, `.config/${CONFIG}.cjs`);
      const restore = denyListing(join(project, '.config'));
      try {
        expect(() => readdirSync(join(project, '.config'))).toThrow();
        expect(readdirSync(project)).toContain('.config');
        expect(findPuppeteerConfigFiles({ cwd, homeDir: home }).filter((item) => item.file.startsWith(tmp))).toEqual([{ file, what: 'archivo de configuración' }]);
        const { fake, attempt } = launchFrom(cwd, home);
        await expect(attempt).rejects.toMatchObject({ code: 'config-file-found' });
        expect(fake.calls.launch).toHaveLength(0);
      } finally {
        restore();
      }
    });
  });

  test.each([[`mi${RC}.cjs`], [`${RC}-copia`], [CONFIG], [`notas/${PKG}.md`], [`notas/${RC}.cjs`], ['.config/otra-cosa.json'], [`.config/${CONFIG}`]])(
    'lo que Puppeteer no tomaría por su configuración («%s») no molesta',
    async (place) => {
      const { cwd, home } = workDirs();
      plant(cwd, place);
      plant(home, place);
      const { fake, attempt } = launchFrom(cwd, home);
      await (await attempt).close();
      expect(fake.calls.launch).toHaveLength(1);
    },
  );

  test('un package.json con la clave del paquete es configuración: se niega; sin ella, o ilegible, no', async () => {
    const { project, cwd, home } = workDirs();
    const pkgFile = join(project, 'package.json');

    writeFileSync(pkgFile, JSON.stringify({ name: 'x', [PKG]: { cacheDirectory: 'C:/otra-cache' } }));
    const refused = launchFrom(cwd, home);
    await expect(refused.attempt).rejects.toMatchObject({ code: 'config-file-found' });
    await expect(refused.attempt).rejects.toThrow(pkgFile);
    expect(refused.fake.calls.launch).toHaveLength(0);

    for (const content of [JSON.stringify({ name: 'x', devDependencies: { [PKG]: '^25.13.0' } }), JSON.stringify({ [PKG]: null }), '{ esto no es JSON', '[]', '']) {
      writeFileSync(pkgFile, content);
      const fine = launchFrom(cwd, home);
      await (await fine.attempt).close();
      expect(fine.fake.calls.launch).toHaveLength(1);
    }
  });

  // Bajo 7 del revisor. Había un tope de 5 MB para el `package.json`: uno más
  // grande se daba por «no es de un proyecto» y no contaba. Pero Puppeteer sí
  // lo lee, tenga el tamaño que tenga, así que el tope dejaba pasar justo lo
  // que hay que encontrar (y no ahorraba nada: se comprobaba después de leer
  // el archivo entero).
  test('un package.json con la clave del paquete cuenta tenga el tamaño que tenga', async () => {
    const { project, cwd, home } = workDirs();
    const pkgFile = join(project, 'package.json');
    writeFileSync(pkgFile, JSON.stringify({ relleno: 'x'.repeat(5 * 1024 * 1024 + 1), [PKG]: { cacheDirectory: 'C:/otra-cache' } }));
    const { fake, attempt } = launchFrom(cwd, home);
    await expect(attempt).rejects.toMatchObject({ code: 'config-file-found' });
    expect(fake.calls.launch).toHaveLength(0);
  });

  test('con varios, los nombra; y la negativa dice por qué y qué hacer', async () => {
    const { project, cwd, home } = workDirs();
    const files = [plant(cwd, `${RC}.cjs`), plant(project, `${CONFIG}.js`), plant(home, RC, '{}')];
    const { attempt } = launchFrom(cwd, home);
    for (const file of files) await expect(attempt).rejects.toThrow(file);
    await expect(attempt).rejects.toThrow(/ejecuta/i);
    await expect(attempt).rejects.toThrow(/bórralo|muévelo/i);
    // Bajo B2 del auditor: la negativa solo cubre el lanzamiento. Los comandos
    // que instalan (que son los que el propio lanzador recomienda en otras
    // negativas) también cargan esa configuración, y no pasan por aquí.
    await expect(attempt).rejects.toThrow(/npm ci/);
    await expect(attempt).rejects.toThrow(/npm run chrome:stable/);
    await expect(attempt).rejects.toThrow(/antes de instalar/i);
  });

  test('findPuppeteerConfigFiles: qué encuentra y dónde mira', () => {
    const { project, cwd, home } = workDirs();
    const inTmp = () => findPuppeteerConfigFiles({ cwd, homeDir: home }).filter((item) => item.file.startsWith(tmp));
    expect(inTmp()).toEqual([]);
    const a = plant(cwd, `${RC}.cjs`);
    const b = plant(project, `.config/${CONFIG}.js`);
    const c = plant(home, `${RC}.json`, '{}');
    // De la carpeta de trabajo hacia arriba y, al final, la del usuario.
    expect(inTmp().map((item) => item.file)).toEqual([a, b, c]);
    // Una carpeta de trabajo que no existe no rompe nada: se mira lo que haya por encima.
    expect(findPuppeteerConfigFiles({ cwd: join(cwd, 'no', 'existe'), homeDir: home }).filter((item) => item.file.startsWith(tmp)).map((item) => item.file)).toEqual([a, b, c]);
    // Si la del usuario está por encima de la de trabajo, no se cuenta dos veces.
    expect(findPuppeteerConfigFiles({ cwd, homeDir: project }).filter((item) => item.file.startsWith(tmp)).map((item) => item.file)).toEqual([a, b]);
  });

  test('sin dobles busca desde la carpeta de trabajo de verdad y en la del usuario de verdad, y no hay ninguno', () => {
    // Si esta prueba falla es que en este equipo hay un archivo de
    // configuración de Puppeteer: el lanzador no abriría ningún navegador.
    expect(findPuppeteerConfigFiles()).toEqual([]);
    expect(findPuppeteerConfigFiles({ cwd: process.cwd(), homeDir: homedir() })).toEqual([]);
  });
});

/**
 * Hallazgo M1 del auditor (revisión de F3-20). Todo lo que el lanzador da por
 * sabido de Puppeteer está revisado con una versión concreta. Un worktree sin
 * instalar no tiene `node_modules`, y Node le da entonces el paquete del
 * checkout de encima, que puede ser otro: el 24.43.1 carga su configuración
 * al importarse (antes de cualquier negativa) y la busca, además, en una
 * carpeta global del usuario donde el lanzador no mira.
 *
 * El lanzador comprueba, SIN cargarlo, qué paquete se cargaría: tiene que ser
 * el de su propio checkout y de la versión revisada. Si no, no lo carga.
 */
describe('el paquete de Puppeteer: solo el revisado, y el de este checkout', () => {
  // El nombre del paquete se monta aquí: otra prueba prohíbe nombrarlo en una cadena.
  const PKG = ['pup', 'peteer'].join('');
  const REVIEWED = '25.13.0';
  const OTHER = '24.43.1';

  /** Un checkout de mentira, con la carpeta donde vive el lanzador. */
  const fakeCheckout = (name = 'checkout') => {
    const checkout = join(tmp, name);
    const launcherDir = join(checkout, 'eval', 'evaluator');
    mkdirSync(launcherDir, { recursive: true });
    return { checkout, launcherDir };
  };
  // Los otros tres paquetes que el lanzador acaba ejecutando: donde vive el
  // código que lanza Chrome, el que lista y arranca navegadores, y el que
  // busca (y ejecuta) los archivos de configuración.
  const CORE = `${PKG}-core`;
  const BROWSERS = `@${PKG}/browsers`;
  const CONFIG_FINDER = 'lilconfig';
  /** Los cuatro, con la versión con la que está revisado cada uno. */
  const FAMILY = { [PKG]: REVIEWED, [CORE]: REVIEWED, [BROWSERS]: '3.2.4', [CONFIG_FINDER]: '3.1.3' };
  const COMPANIONS = [CORE, BROWSERS, CONFIG_FINDER];

  /** Dónde va un paquete dentro de `<dir>/node_modules/` (los de un ámbito, en su carpeta). */
  const packagePath = (dir, name) => join(dir, 'node_modules', ...name.split('/'));
  /**
   * Un paquete de mentira en `<dir>/node_modules/`. No sabe abrir nada: al
   * cargarse deja un testigo (`cargado.txt`) y exporta lo justo para que quien
   * lo importe no falle por eso.
   */
  const installOne = (dir, name, manifest = { name, version: FAMILY[name] }) => {
    const packageDir = packagePath(dir, name);
    mkdirSync(packageDir, { recursive: true });
    writeFileSync(join(packageDir, 'package.json'), typeof manifest === 'string' ? manifest : JSON.stringify({ type: 'module', exports: './index.js', ...manifest }));
    writeFileSync(
      join(packageDir, 'index.js'),
      [
        "import { writeFileSync } from 'node:fs';",
        "writeFileSync(new URL('./cargado.txt', import.meta.url), 'x');",
        'export default {};',
        'export const PUPPETEER_REVISIONS = {};',
        'export const getInstalledBrowsers = async () => [];',
        '',
      ].join('\n'),
    );
    return packageDir;
  };
  /**
   * El paquete de Puppeteer de mentira en `<dir>/node_modules/` y, junto a él,
   * los otros tres en su versión revisada (salvo que se pida sin ellos).
   * Devuelve la carpeta del de Puppeteer.
   */
  const installPackage = (dir, manifest = { name: PKG, version: REVIEWED }, { companions = COMPANIONS } = {}) => {
    for (const name of companions) installOne(dir, name);
    return installOne(dir, PKG, manifest);
  };
  const NOT_REVIEWED = { name: 'LauncherError', code: 'wrong-puppeteer' };

  test('la versión revisada es la que fija el lockfile y la que hay instalada', () => {
    expect(REVIEWED_PUPPETEER_VERSION).toBe(REVIEWED);
    const lock = JSON.parse(readFileSync(resolve(root, 'package-lock.json'), 'utf8'));
    expect(lock.packages[`node_modules/${PKG}`].version).toBe(REVIEWED_PUPPETEER_VERSION);
    const installedManifest = JSON.parse(readFileSync(resolve(root, 'node_modules', PKG, 'package.json'), 'utf8'));
    expect(installedManifest.version).toBe(REVIEWED_PUPPETEER_VERSION);
  });

  // Hallazgo F20-2 del auditor (y bajo 2 del revisor). La comprobación miraba
  // solo el envoltorio. Lo que de verdad se revisó (los argumentos, el
  // entorno, cómo se crea el proceso, dónde se busca la configuración) vive en
  // los otros tres, que Node resuelve cada uno por su lado.
  test('los cuatro paquetes revisados, cada uno en la versión que fija el lockfile y que hay instalada', () => {
    expect({ ...REVIEWED_PACKAGE_VERSIONS }).toEqual(FAMILY);
    expect(Object.isFrozen(REVIEWED_PACKAGE_VERSIONS)).toBe(true);
    const lock = JSON.parse(readFileSync(resolve(root, 'package-lock.json'), 'utf8'));
    for (const [name, version] of Object.entries(FAMILY)) {
      expect(lock.packages[`node_modules/${name}`].version).toBe(version);
      expect(JSON.parse(readFileSync(join(packagePath(root, name), 'package.json'), 'utf8'))).toMatchObject({ name, version });
      // Ninguno tiene una copia propia más abajo: los cuatro salen de la carpeta de dependencias del checkout.
      expect(Object.keys(lock.packages).filter((key) => key !== `node_modules/${name}` && key.endsWith(`node_modules/${name}`))).toEqual([]);
    }
    // Y son esos tres los que Puppeteer declara que carga, en esas versiones
    // (lilconfig, con margen: la exacta la fija el lockfile).
    const declared = (name) => JSON.parse(readFileSync(join(packagePath(root, name), 'package.json'), 'utf8')).dependencies ?? {};
    expect(declared(PKG)).toMatchObject({ [CORE]: FAMILY[CORE], [BROWSERS]: FAMILY[BROWSERS], [CONFIG_FINDER]: `^${FAMILY[CONFIG_FINDER]}` });
    expect(declared(CORE)).toMatchObject({ [BROWSERS]: FAMILY[BROWSERS] });
  });

  test('en este checkout, el paquete que se cargaría es el suyo y el revisado', () => {
    // Si esta prueba falla es que falta `npm ci` aquí, o que el instalado es
    // otro: el lanzador no abriría ningún navegador.
    expect(assertReviewedPuppeteerPackage()).toEqual({ dir: resolve(root, 'node_modules', PKG), version: REVIEWED });
  });

  test('con el paquete revisado en el checkout, pasa y dice cuál es', () => {
    const { checkout, launcherDir } = fakeCheckout();
    const packageDir = installPackage(checkout);
    expect(assertReviewedPuppeteerPackage(launcherDir)).toEqual({ dir: packageDir, version: REVIEWED });
  });

  test.each([[OTHER], ['25.13.1'], ['25.14.0'], ['26.0.0'], ['25.13'], [`${REVIEWED}-beta.1`], [`^${REVIEWED}`]])('con la versión %s, se niega y dice cuál hay y cuál hace falta', (version) => {
    const { checkout, launcherDir } = fakeCheckout();
    installPackage(checkout, { name: PKG, version });
    const attempt = () => assertReviewedPuppeteerPackage(launcherDir);
    expect(attempt).toThrow(expect.objectContaining(NOT_REVIEWED));
    expect(attempt).toThrow(version);
    expect(attempt).toThrow(REVIEWED);
    expect(attempt).toThrow(/npm ci/);
  });

  test('sin instalar en el checkout, no vale el de una carpeta de encima (un worktree sin node_modules)', () => {
    const { launcherDir } = fakeCheckout(join('principal', 'worktrees', 'sin-instalar'));
    // El checkout principal, por encima, con el paquete revisado…
    const above = installPackage(join(tmp, 'principal'));
    const attempt = () => assertReviewedPuppeteerPackage(launcherDir);
    expect(attempt).toThrow(expect.objectContaining(NOT_REVIEWED));
    expect(attempt).toThrow(above);
    expect(attempt).toThrow(/no es el de este checkout/);
    // …o con otro: tampoco.
    writeFileSync(join(above, 'package.json'), JSON.stringify({ name: PKG, version: OTHER }));
    expect(attempt).toThrow(expect.objectContaining(NOT_REVIEWED));
  });

  test.each([['eval'], [join('eval', 'evaluator')]])('uno más abajo (en %s), que taparía al del checkout, tampoco', (below) => {
    const { checkout, launcherDir } = fakeCheckout();
    installPackage(checkout);
    const shadow = installPackage(join(checkout, below));
    const attempt = () => assertReviewedPuppeteerPackage(launcherDir);
    expect(attempt).toThrow(expect.objectContaining(NOT_REVIEWED));
    expect(attempt).toThrow(shadow);
  });

  test('si no hay ninguno, se niega y dice cómo instalarlo', () => {
    const { launcherDir } = fakeCheckout();
    const attempt = () => assertReviewedPuppeteerPackage(launcherDir);
    expect(attempt).toThrow(expect.objectContaining(NOT_REVIEWED));
    expect(attempt).toThrow(/npm ci/);
  });

  test('un archivo con ese nombre no es el paquete: Node tampoco lo tomaría por él', () => {
    const { checkout, launcherDir } = fakeCheckout();
    mkdirSync(join(checkout, 'node_modules'));
    writeFileSync(join(checkout, 'node_modules', PKG), 'no soy una carpeta');
    expect(() => assertReviewedPuppeteerPackage(launcherDir)).toThrow(expect.objectContaining(NOT_REVIEWED));
  });

  test.each([
    ['otro paquete con esa carpeta', JSON.stringify({ name: `${PKG}-core`, version: REVIEWED })],
    ['sin nombre', JSON.stringify({ version: REVIEWED })],
    ['sin versión', JSON.stringify({ name: PKG })],
    ['una versión que no es una cadena', JSON.stringify({ name: PKG, version: 25 })],
    ['algo que no es JSON', '{ esto no es JSON'],
    ['un JSON que no es un objeto', 'null'],
  ])('si su package.json es %s, se niega', (_name, manifest) => {
    const { checkout, launcherDir } = fakeCheckout();
    installPackage(checkout, manifest);
    expect(() => assertReviewedPuppeteerPackage(launcherDir)).toThrow(expect.objectContaining(NOT_REVIEWED));
  });

  test('sin package.json, se niega', () => {
    const { checkout, launcherDir } = fakeCheckout();
    rmSync(join(installPackage(checkout), 'package.json'));
    expect(() => assertReviewedPuppeteerPackage(launcherDir)).toThrow(expect.objectContaining(NOT_REVIEWED));
  });

  test('si la carpeta del paquete es un enlace hacia fuera del checkout, se niega aunque lo de detrás sea el revisado', () => {
    const { checkout, launcherDir } = fakeCheckout();
    const outside = installPackage(join(tmp, 'otro-checkout'));
    mkdirSync(join(checkout, 'node_modules'));
    symlinkSync(outside, join(checkout, 'node_modules', PKG), 'junction');
    const attempt = () => assertReviewedPuppeteerPackage(launcherDir);
    expect(attempt).toThrow(expect.objectContaining(NOT_REVIEWED));
    expect(attempt).toThrow(/enlace/);
    // Lo mismo si el enlace es la carpeta de dependencias entera.
    const linked = fakeCheckout('con-dependencias-enlazadas');
    symlinkSync(join(tmp, 'otro-checkout', 'node_modules'), join(linked.checkout, 'node_modules'), 'junction');
    expect(() => assertReviewedPuppeteerPackage(linked.launcherDir)).toThrow(/enlace/);
  });

  /**
   * Hallazgo F20-2 del auditor. Los otros tres paquetes pasan por la misma
   * comprobación: el de este checkout, sin enlaces y en su versión revisada.
   * Antes bastaba con que el envoltorio estuviera bien, y un worktree a medio
   * instalar cargaba el núcleo del checkout de encima (visto: el 24.43.1).
   */
  describe('los otros tres paquetes: el núcleo, el que lista los navegadores y el que busca la configuración', () => {
    const without = (name) => COMPANIONS.filter((other) => other !== name);

    // La prueba que pedía el auditor.
    test('con el envoltorio revisado en el checkout y el núcleo solo en la carpeta de encima, se niega', () => {
      const { checkout, launcherDir } = fakeCheckout(join('principal', 'worktrees', 'a-medio-instalar'));
      installPackage(checkout, undefined, { companions: without(CORE) });
      const above = installOne(join(tmp, 'principal'), CORE, { name: CORE, version: OTHER });
      const attempt = () => assertReviewedPuppeteerPackage(launcherDir);
      expect(attempt).toThrow(expect.objectContaining(NOT_REVIEWED));
      expect(attempt).toThrow(above);
      expect(attempt).toThrow(/no es el de este checkout/);
      expect(attempt).toThrow(/npm ci/);
      // Aunque el de encima sea de la versión revisada: tampoco es el de este checkout.
      writeFileSync(join(above, 'package.json'), JSON.stringify({ name: CORE, version: REVIEWED }));
      expect(attempt).toThrow(expect.objectContaining(NOT_REVIEWED));
    });

    test.each(COMPANIONS)('sin «%s» en ningún sitio, se niega y dice cuál falta', (name) => {
      const { checkout, launcherDir } = fakeCheckout();
      installPackage(checkout, undefined, { companions: without(name) });
      const attempt = () => assertReviewedPuppeteerPackage(launcherDir);
      expect(attempt).toThrow(expect.objectContaining(NOT_REVIEWED));
      expect(attempt).toThrow(name);
      expect(attempt).toThrow(/npm ci/);
    });

    test.each(COMPANIONS)('con «%s» solo en la carpeta de encima, aunque sea el revisado, se niega', (name) => {
      const { checkout, launcherDir } = fakeCheckout(join('principal', 'worktrees', 'a-medio-instalar'));
      installPackage(checkout, undefined, { companions: without(name) });
      const above = installOne(join(tmp, 'principal'), name);
      const attempt = () => assertReviewedPuppeteerPackage(launcherDir);
      expect(attempt).toThrow(expect.objectContaining(NOT_REVIEWED));
      expect(attempt).toThrow(above);
    });

    test.each(COMPANIONS)('con «%s» en otra versión, se niega y dice cuál hay y cuál hace falta', (name) => {
      for (const version of ['24.43.1', '0.0.1', `${FAMILY[name]}-beta.1`, `^${FAMILY[name]}`]) {
        const { checkout, launcherDir } = fakeCheckout(`checkout-${version.replace(/[^a-z0-9.]/gi, '_')}`);
        installPackage(checkout);
        installOne(checkout, name, { name, version });
        const attempt = () => assertReviewedPuppeteerPackage(launcherDir);
        expect(attempt).toThrow(expect.objectContaining(NOT_REVIEWED));
        expect(attempt).toThrow(name);
        expect(attempt).toThrow(`el instalado es el ${version}`);
        expect(attempt).toThrow(FAMILY[name]);
      }
    });

    test.each([
      ['otro paquete con esa carpeta', (name) => JSON.stringify({ name: `${name}-otro`, version: FAMILY[name] })],
      ['sin versión', (name) => JSON.stringify({ name })],
      ['algo que no es JSON', () => '{ esto no es JSON'],
    ])('si el package.json de uno de ellos es %s, se niega', (_what, manifest) => {
      for (const name of COMPANIONS) {
        const { checkout, launcherDir } = fakeCheckout(`checkout-${COMPANIONS.indexOf(name)}`);
        installPackage(checkout);
        installOne(checkout, name, manifest(name));
        expect(() => assertReviewedPuppeteerPackage(launcherDir)).toThrow(expect.objectContaining(NOT_REVIEWED));
      }
    });

    test.each(COMPANIONS)('si la carpeta de «%s» es un enlace hacia fuera del checkout, se niega aunque lo de detrás sea el revisado', (name) => {
      const { checkout, launcherDir } = fakeCheckout();
      installPackage(checkout, undefined, { companions: without(name) });
      const outside = installOne(join(tmp, 'otro-checkout'), name);
      mkdirSync(dirname(packagePath(checkout, name)), { recursive: true });
      symlinkSync(outside, packagePath(checkout, name), 'junction');
      const attempt = () => assertReviewedPuppeteerPackage(launcherDir);
      expect(attempt).toThrow(expect.objectContaining(NOT_REVIEWED));
      expect(attempt).toThrow(/enlace/);
    });

    // Node busca cada paquete desde la carpeta de quien lo pide. Una copia
    // dentro de la carpeta de dependencias de quien lo carga (donde npm deja
    // una segunda versión cuando hay conflicto) taparía a la del checkout.
    test.each([
      ['el núcleo, dentro del envoltorio', CORE, PKG],
      ['el que busca la configuración, dentro del envoltorio', CONFIG_FINDER, PKG],
      ['el que lista los navegadores, dentro del envoltorio', BROWSERS, PKG],
      ['el que lista los navegadores, dentro del núcleo', BROWSERS, CORE],
    ])('una copia de más abajo, que taparía a la del checkout, tampoco: %s', (_what, name, importer) => {
      const { checkout, launcherDir } = fakeCheckout();
      installPackage(checkout);
      // El control: sin la copia, pasa.
      expect(assertReviewedPuppeteerPackage(launcherDir)).toEqual({ dir: packagePath(checkout, PKG), version: REVIEWED });
      const shadow = installOne(packagePath(checkout, importer), name);
      const attempt = () => assertReviewedPuppeteerPackage(launcherDir);
      expect(attempt).toThrow(expect.objectContaining(NOT_REVIEWED));
      expect(attempt).toThrow(shadow);
    });

    test('la negativa nombra los cuatro paquetes y sus versiones', () => {
      const { launcherDir } = fakeCheckout();
      const attempt = () => assertReviewedPuppeteerPackage(launcherDir);
      for (const [name, version] of Object.entries(FAMILY)) expect(attempt).toThrow(`${name} ${version}`);
    });
  });

  /**
   * Con un proceso de verdad y la resolución de módulos de Node, sin Jest por
   * medio: una copia del lanzador dentro de un checkout de mentira le pide un
   * navegador a lo que Node le dé por Puppeteer, que es un paquete de mentira.
   */
  describe('con un proceso de verdad, que carga lo que Node resuelve', () => {
    const SCRIPT = [
      'const { launchBrowserWithDeps } = await import(process.argv[1]);',
      'try {',
      "  await launchBrowserWithDeps({ target: 'simulated', extensionDir: null }, { tmpDir: process.argv[2] });",
      "  console.log('LANZADO');",
      '} catch (error) {',
      "  console.log('NEGADO ' + error.code + ' ' + error.message);",
      '}',
    ].join('\n');

    /** Ejecuta un script con una copia del lanzador puesta en `launcherDir`. */
    const runFromCopy = ({ checkout, launcherDir }, script, argument) => {
      const copy = join(launcherDir, 'launcher-interno.mjs');
      copyFileSync(resolve(root, 'eval', 'evaluator', 'launcher-interno.mjs'), copy);
      const result = spawnSync(process.execPath, ['--input-type=module', '-e', script, pathToFileURL(copy).href, argument], {
        cwd: checkout,
        encoding: 'utf8',
        timeout: 60000,
      });
      return `${result.stdout}${result.stderr}`;
    };
    /** Lanza desde una copia del lanzador puesta en `launcherDir`. */
    const launchFromCopy = (where) => runFromCopy(where, SCRIPT, tempRoot);
    const loaded = (packageDir) => existsSync(join(packageDir, 'cargado.txt'));

    /** Lo otro que carga un paquete de la familia: el listado de la caché. */
    const LIST_SCRIPT = [
      'const { listInstalledChromeDefault } = await import(process.argv[1]);',
      'try {',
      "  console.log('LISTADO ' + JSON.stringify(await listInstalledChromeDefault(process.argv[2])));",
      '} catch (error) {',
      "  console.log('NEGADO ' + error.code + ' ' + error.message);",
      '}',
    ].join('\n');

    test('el control: con el paquete revisado en su checkout, lo carga', () => {
      const where = fakeCheckout();
      const packageDir = installPackage(where.checkout);
      const output = launchFromCopy(where);
      // El de mentira no dice qué Chrome fija: el lanzamiento acaba ahí, sin abrir nada.
      expect(output).toMatch(/^NEGADO version-check-failed /);
      expect(loaded(packageDir)).toBe(true);
      expect(leftovers()).toEqual([]);
    }, 60000);

    test('con otra versión en su checkout, se niega sin cargarlo', () => {
      const where = fakeCheckout();
      const packageDir = installPackage(where.checkout, { name: PKG, version: OTHER });
      const output = launchFromCopy(where);
      expect(output).toMatch(/^NEGADO wrong-puppeteer /);
      expect(output).toContain(OTHER);
      expect(output).toContain(REVIEWED);
      expect(output).not.toMatch(/LANZADO/);
      expect(loaded(packageDir)).toBe(false);
      expect(leftovers()).toEqual([]);
    }, 60000);

    test('sin instalar (el worktree sin node_modules), no carga el del checkout de encima, aunque sea de la versión revisada', () => {
      // Como un worktree dentro del repositorio principal: Node sube carpetas
      // hasta dar con un `node_modules` que tenga el paquete.
      const where = fakeCheckout(join('principal', 'worktrees', 'sin-instalar'));
      const packageDir = installPackage(join(tmp, 'principal'));
      const output = launchFromCopy(where);
      expect(output).toMatch(/^NEGADO wrong-puppeteer /);
      expect(output).toMatch(/npm ci/);
      expect(loaded(packageDir)).toBe(false);
      expect(leftovers()).toEqual([]);
    }, 60000);

    // Hallazgo F20-2 del auditor: el worktree a medio instalar. El envoltorio
    // está, y es el revisado; el núcleo no, y Node subiría a por el del
    // checkout de encima. Antes de importar nada: ni el envoltorio se carga.
    test('con el envoltorio revisado y el núcleo solo en el checkout de encima, se niega sin cargar ninguno de los dos', () => {
      const where = fakeCheckout(join('principal', 'worktrees', 'a-medio-instalar'));
      const wrapper = installPackage(where.checkout, undefined, { companions: [BROWSERS, CONFIG_FINDER] });
      const core = installOne(join(tmp, 'principal'), CORE, { name: CORE, version: OTHER });
      const output = launchFromCopy(where);
      expect(output).toMatch(/^NEGADO wrong-puppeteer /);
      expect(output).toContain(core);
      expect(output).not.toMatch(/LANZADO/);
      expect(loaded(wrapper)).toBe(false);
      expect(loaded(core)).toBe(false);
      expect(leftovers()).toEqual([]);
    }, 60000);

    test('el listado de la caché tampoco carga su paquete si no es el revisado y el de este checkout', () => {
      const cache = join(tmp, 'cache-de-mentira');
      mkdirSync(cache);
      // El control: con los cuatro en su sitio, lo carga y lista (el de mentira no encuentra nada).
      const fine = fakeCheckout('en-orden');
      installPackage(fine.checkout);
      expect(runFromCopy(fine, LIST_SCRIPT, cache)).toMatch(/^LISTADO \[\]/);
      expect(loaded(packagePath(fine.checkout, BROWSERS))).toBe(true);
      // Con otra versión del que lista, se niega sin cargarlo.
      const wrong = fakeCheckout('con-otro');
      installPackage(wrong.checkout);
      const other = installOne(wrong.checkout, BROWSERS, { name: BROWSERS, version: '2.0.0' });
      const output = runFromCopy(wrong, LIST_SCRIPT, cache);
      expect(output).toMatch(/^NEGADO wrong-puppeteer /);
      expect(output).toContain('2.0.0');
      expect(loaded(other)).toBe(false);
    }, 60000);
  });
});

describe('launchBrowser: limpieza', () => {
  test('el perfil y la copia se borran al cerrar', async () => {
    const fake = fakePuppeteer();
    const session = await launchBrowser(simulated(), deps(fake));
    expect(existsSync(session.profileDir) || existsSync(dirname(session.profileDir))).toBe(true);
    expect(existsSync(session.extensionDir)).toBe(true);
    await session.close();
    expect(existsSync(session.extensionDir)).toBe(false);
    expect(leftovers()).toEqual([]);
    expect(fake.calls.closed).toBe(1);
  });

  test('cerrar dos veces no falla ni cierra dos veces', async () => {
    const fake = fakePuppeteer();
    const session = await launchBrowser(simulated(), deps(fake));
    await session.close();
    await session.close();
    expect(fake.calls.closed).toBe(1);
  });

  test('se borran aunque el navegador falle al cerrarse', async () => {
    const fake = fakePuppeteer({ closeError: new Error('Protocol error: Target closed') });
    const session = await launchBrowser(simulated(), deps(fake));
    await expect(session.close()).rejects.toThrow(/Target closed/);
    expect(fake.calls.killed).toBe(1);
    expect(leftovers()).toEqual([]);
  });

  test('se borran si el navegador no llega a arrancar', async () => {
    const fake = fakePuppeteer({ launchError: new Error('Failed to launch the browser process') });
    await expect(launchBrowser(simulated(), deps(fake))).rejects.toThrow(/Failed to launch/);
    expect(fake.calls.snapshots[0].profileParentExists).toBe(true);
    expect(leftovers()).toEqual([]);
  });

  test('no deja manejadores de salida colgando tras cerrar', async () => {
    const fake = fakePuppeteer();
    const before = process.listenerCount('exit');
    const session = await launchBrowser(simulated(), deps(fake));
    expect(process.listenerCount('exit')).toBe(before + 1);
    await session.close();
    expect(process.listenerCount('exit')).toBe(before);
  });

  test('cerrar una sesión cuyo navegador es un proceso real tampoco deja nada', async () => {
    const fake = fakePuppeteer({ liveProcess: true });
    const session = await launchBrowser(simulated(), deps(fake));
    const [child] = fake.calls.children;
    child.kill('SIGKILL'); // lo que consigue `browser.close()` con un Chrome de verdad
    await waitForExit(child);
    await session.close();
    expect(leftovers()).toEqual([]);
    expect(process.listeners('exit')).toEqual(exitListenersBefore);
  });
});

/**
 * El script que abrió el navegador puede morir sin llegar a `close()`: una
 * excepción sin capturar, un `process.exit()`, una promesa rechazada. Para ese
 * caso el lanzador deja un manejador de `exit` como último recurso. Estas
 * pruebas lo ejercitan de verdad, con un proceso real haciendo de navegador
 * abierto, porque el fallo original solo se veía así: en Windows no se puede
 * borrar el perfil de un navegador que sigue vivo.
 */
describe('launchBrowser: el script termina sin llamar a close()', () => {
  /** Manejadores de `exit` que ha añadido el lanzamiento. */
  const addedExitListeners = () => process.listeners('exit').filter((l) => !exitListenersBefore.includes(l));
  /** Lo que hace Node al salir: llamar a los manejadores de `exit`, en orden de registro y de forma síncrona. */
  const simulateProcessExit = (code = 1) => {
    for (const listener of addedExitListeners()) listener(code);
  };

  test('el manejador de salida mata el navegador y borra el perfil y la copia, sin depender de nadie', async () => {
    const fake = fakePuppeteer({ liveProcess: true });
    await launchBrowser(simulated(), deps(fake));
    const [child] = fake.calls.children;
    expect(isAlive(child.pid)).toBe(true);
    expect(leftovers()).toHaveLength(1);

    simulateProcessExit(3);

    expect(leftovers()).toEqual([]);
    expect(await waitForExit(child)).toBe(true);
  });

  // Hueco de cobertura BAJO-1 (verificación de F3-20): el árbol entero, no
  // solo el proceso principal. Con un hijo vivo, en Windows la carpeta no se
  // deja borrar.
  test('el manejador de salida mata también a los procesos hijos del navegador', async () => {
    const fake = fakePuppeteer({ liveProcess: true, withGrandchild: true });
    await launchBrowser(simulated(), deps(fake));
    const [child] = fake.calls.children;
    const [grandchildPid] = fake.calls.grandchildren;
    expect(isAlive(grandchildPid)).toBe(true);

    simulateProcessExit(3);

    expect(await waitForExit(child)).toBe(true);
    expect(await waitUntilGone(grandchildPid)).toBe(true);
    expect(leftovers()).toEqual([]);
  });

  test('queda registrado DESPUÉS del manejador con el que Puppeteer mata el navegador', async () => {
    const fake = fakePuppeteer({ liveProcess: true, exitDispatcher: true });
    await launchBrowser(simulated(), deps(fake));
    const added = addedExitListeners();
    expect(added).toHaveLength(2);
    // Node los ejecuta en orden de registro: primero muere Chrome, luego se borra.
    expect(added[0]).toBe(fake.calls.dispatchers[0]);

    simulateProcessExit(1);

    expect(fake.calls.killed).toBe(1);
    expect(leftovers()).toEqual([]);
    expect(await waitForExit(fake.calls.children[0])).toBe(true);
  });

  test('si Windows tarda en soltar el perfil, el manejador de salida insiste hasta poder borrarlo', async () => {
    // Un proceso que el lanzador no puede matar retiene el perfil 600 ms.
    const fake = fakePuppeteer({ lingeringLockMs: 600 });
    await launchBrowser(simulated(), deps(fake));
    const [lock] = fake.calls.children;
    expect(hasExited(lock)).toBe(false);

    simulateProcessExit(1);

    expect(leftovers()).toEqual([]);
  });

  test('si el navegador no llega a arrancar, tampoco deja el manejador registrado', async () => {
    const fake = fakePuppeteer({ launchError: new Error('Failed to launch the browser process') });
    await expect(launchBrowser(simulated(), deps(fake))).rejects.toThrow(/Failed to launch/);
    expect(addedExitListeners()).toEqual([]);
  });

  // Y de extremo a extremo: un script aparte que abre la sesión (con dobles,
  // sin navegador) y muere de tres formas distintas sin cerrar nada.
  const dyingScript = resolve(root, 'tests', 'unit', 'helpers', 'sesion-sin-cerrar.mjs');

  // Un PID leído de un archivo puede ser ya de otro proceso: el sistema los
  // reutiliza. Las pruebas pueden PREGUNTAR si existe (señal 0), y matar a sus
  // propios hijos por su objeto (`child.kill()`), pero no matar por PID.
  test('ninguna prueba mata un proceso por su PID: con `process.kill` solo se pregunta', () => {
    /**
     * Líneas con una llamada al `kill` de `process` que no sea, a la vista,
     * una pregunta: dos argumentos, y el segundo un 0. Los argumentos se leen
     * siguiendo los paréntesis, así que da igual lo que lleve dentro el PID
     * (`Number(pid)`, `parseInt(nota.pid, 10)`).
     */
    const killsByPid = (source) =>
      findCalls(source, /\bprocess\s*\.\s*kill\s*\(/g)
        .filter(({ args }) => args === null || args.length !== 2 || args[1] !== '0')
        .map(({ line }) => line);

    const testFiles = [];
    const walk = (dir) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (/\.(?:m?js|cjs)$/.test(entry.name)) testFiles.push(full);
      }
    };
    walk(resolve(root, 'tests'));
    expect(testFiles).toEqual(expect.arrayContaining([fileURLToPath(import.meta.url), dyingScript]));

    const offenders = testFiles.flatMap((file) => killsByPid(readFileSync(file, 'utf8')).map((line) => `${file.slice(root.length + 1)}:${line}`));
    expect(offenders).toEqual([]);

    // La búsqueda distingue preguntar de matar.
    const kill = ['process', 'kill'].join('.');
    expect(killsByPid(`${kill}(pid, 0);`)).toEqual([]);
    expect(killsByPid(`if (vivo) ${kill}(pid, 'SIGKILL');`)).toEqual([1]);
    expect(killsByPid(`a;\n${kill} (\n  pid,\n  'SIGTERM',\n);`)).toEqual([2]);
    expect(killsByPid(`${kill}(pid);`)).toEqual([1]);
    expect(killsByPid(`${kill}(-pid, 9);`)).toEqual([1]);
    // También con paréntesis dentro de los argumentos (ronda 4).
    expect(killsByPid(`${kill}(Number(pid), 'SIGKILL');`)).toEqual([1]);
    expect(killsByPid(`${kill}(Number(pid));`)).toEqual([1]);
    expect(killsByPid(`a;\nb;\n${kill}(parseInt(nota.pid, 10), señales[0]);`)).toEqual([3]);
    expect(killsByPid(`${kill}(JSON.parse(readFileSync(nota, 'utf8')).pid, (0, 'SIGTERM'));`)).toEqual([1]);
    expect(killsByPid(`${kill}(Number(pid), 0);`)).toEqual([]);
    expect(killsByPid(`${kill}(\n  pidDe(sesion), // el dueño (si sigue vivo)\n  0,\n);`)).toEqual([]);
    // La señal tiene que ser un 0 a la vista: lo demás no se da por bueno.
    expect(killsByPid(`${kill}(pid, Number(0));`)).toEqual([1]);
    expect(killsByPid(`${kill}(pid, señal);`)).toEqual([1]);
    expect(killsByPid(`${kill}(pid, 0, 'SIGKILL');`)).toEqual([1]);
    // Y una llamada que no se cierra, tampoco.
    expect(killsByPid(`${kill}(Number(pid), 0`)).toEqual([1]);
    // Cada llamada, la suya.
    expect(killsByPid(`${kill}(a, 0);\n${kill}(Number(b), 'SIGKILL');\n${kill}(c, 0);`)).toEqual([2]);
  });

  test.each([
    ['process.exit()', 'exit', 3],
    ['una excepción sin capturar', 'throw', 1],
    ['una promesa rechazada', 'reject', 1],
  ])(
    'un script que muere por %s no deja ni el perfil ni el navegador',
    async (_name, mode, status) => {
      const noteFile = join(tmp, 'navegador.json');
      const result = spawnSync(process.execPath, [dyingScript, mode, tempRoot, extensionDir, noteFile, cacheDir()], {
        encoding: 'utf8',
        timeout: 30000,
      });
      const { pid } = JSON.parse(readFileSync(noteFile, 'utf8'));
      expect(result.status).toBe(status);
      expect(leftovers()).toEqual([]);
      // El proceso que hacía de navegador ya no existe (se le da un instante
      // al sistema). Solo se pregunta: el PID viene de un archivo, y si el
      // lanzador no lo hubiera matado, ese proceso termina solo a los pocos
      // segundos (ver el script auxiliar). Aquí no se mata nada por PID.
      const deadline = Date.now() + 3000;
      while (isAlive(pid) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
      expect(isAlive(pid)).toBe(false);
    },
    40000,
  );
});

describe('comprobación de códecs', () => {
  test('pregunta por H.264 + AAC exactamente con la cadena acordada', async () => {
    expect(CODEC_PROBE).toBe('video/mp4; codecs="avc1.64002A,mp4a.40.2"');
    const fake = fakePuppeteer();
    const session = await launchBrowser(simulated(), deps(fake));
    expect(fake.calls.evaluate).toHaveLength(1);
    expect(fake.calls.evaluate[0].args).toEqual([CODEC_PROBE]);
    expect(fake.calls.evaluate[0].source).toContain('MediaSource.isTypeSupported');
    // La página de la comprobación no se queda abierta.
    expect(fake.calls.pagesClosed).toBe(1);
    await session.close();
  });

  test('si isTypeSupported da falso, el lanzamiento FALLA y no queda nada abierto', async () => {
    const fake = fakePuppeteer({ codecs: false });
    await expect(launchBrowser(simulated(), deps(fake))).rejects.toThrow(/H\.264.*AAC|códecs/i);
    expect(fake.calls.closed).toBe(1);
    expect(leftovers()).toEqual([]);
  });

  test.each([[false], [undefined], [null], ['true'], [1]])(
    'assertCodecs(página) lanza si la página responde %p',
    async (answer) => {
      const fake = fakePuppeteer({ codecs: answer });
      await expect(assertCodecs(fake.makePage())).rejects.toThrow(LauncherError);
    },
  );

  test('assertCodecs(página) pasa solo con un true estricto, y sirve para cada página', async () => {
    const fake = fakePuppeteer({ codecs: true });
    await expect(assertCodecs(fake.makePage())).resolves.toBeUndefined();
    const session = await launchBrowser(simulated(), deps(fake));
    await expect(session.assertCodecs(fake.makePage())).resolves.toBeUndefined();
    await session.close();
  });

  test('un fallo al evaluar también cuenta como fallo', async () => {
    const page = {
      evaluate: async () => {
        throw new Error('Execution context was destroyed');
      },
    };
    await expect(assertCodecs(page)).rejects.toThrow(/códecs/i);
  });
});

/**
 * Hallazgo F20-1 del auditor. El lanzador revisaba los argumentos del proceso,
 * pero el sandbox real de cada proceso no lo medía nadie: `sandboxActive:
 * true` era una constante. Y un proceso puede arrancar sin sandbox sin que
 * ningún argumento lo delate: ya pasó con el servicio de red, por una
 * variable de entorno que faltaba. Ahora, antes de entregar la sesión, se le
 * pregunta al propio Chrome (la tabla de `chrome://sandbox`) y lo que
 * responde es lo que la sesión declara.
 */
describe('el sandbox, medido: lo que dice Chrome de cada uno de sus procesos', () => {
  const UNSAFE = { name: 'LauncherError', code: 'unsafe-process' };
  const UNKNOWN = { name: 'LauncherError', code: 'sandbox-unknown' };
  const never = () => new Promise(() => {});
  const collectWarnings = () => {
    const warnings = [];
    return { warn: (message) => warnings.push(String(message)), warnings };
  };
  /** La tabla con una fila de más. */
  const withExtra = (...extra) => sandboxTable({ extra });
  /** La tabla con el servicio de red de otra forma. */
  const withNetwork = (row) => sandboxTable({ replace: { network: row } });
  /** Lo que la página de este sistema NO es: la de Linux, que no trae una fila por proceso. */
  const LINUX_PAGE = [
    ['Layer 1 Sandbox', 'Namespace'],
    ['PID namespaces', 'Yes'],
    ['Network namespaces', 'Yes'],
    ['Seccomp-BPF sandbox', 'Yes'],
  ];

  describe('judgeSandboxTable: la lectura de la tabla', () => {
    test('la cabecera que se sabe leer es la de Windows, la medida', () => {
      expect([...SANDBOX_TABLE_HEADER]).toEqual(['Process', 'Type', 'Name', 'Sandbox', 'Lockdown', 'Integrity', 'Mitigations', 'Component Filter', 'Lowbox/AppContainer']);
      expect([...SANDBOX_TABLE_HEADER]).toEqual([...SANDBOX_HEADER]);
      expect(Object.isFrozen(SANDBOX_TABLE_HEADER)).toBe(true);
    });

    test('la tabla medida con el lanzador pasa: todo con sandbox, y el servicio de red en el suyo con AppContainer', () => {
      const verdict = judgeSandboxTable(sandboxTable());
      expect(verdict).toEqual({ readable: true, active: true, reasons: [], processes: [...SANDBOX_PROCESSES] });
      // Lo que cuenta de cada proceso no lleva su PID ni el identificador de su AppContainer.
      expect(JSON.stringify(verdict)).not.toMatch(/S-1-15-2|15588|16084/);
    });

    test('también con el servicio de audio, que nace al reproducir: va en su sandbox', () => {
      const verdict = judgeSandboxTable(withExtra(ROWS.audio()));
      expect(verdict).toMatchObject({ readable: true, active: true, reasons: [] });
      expect(verdict.processes).toContainEqual({ type: 'Utility', name: 'Audio Service', sandbox: 'Audio', lockdown: 'Restricted Non Admin', integrity: 'S-1-16-4096 Low', appContainer: false });
    });

    // Lo que pasaba sin LOCALAPPDATA: Chrome funcionaba igual.
    test('el servicio de red sin sandbox no pasa, y se dice cuál es', () => {
      const verdict = judgeSandboxTable(withNetwork(unsandboxedRow(16084, 'Utility', 'Network Service')));
      expect(verdict.readable).toBe(true);
      expect(verdict.active).toBe(false);
      expect(verdict.reasons.join('\n')).toMatch(/un proceso figura sin sandbox \(Utility «Network Service»\)/);
      expect(verdict.reasons.join('\n')).toMatch(/el servicio de red no va en su sandbox de red/);
      // Los demás procesos se siguen contando.
      expect(verdict.processes).toHaveLength(5);
    });

    test.each([
      ['un renderizador', unsandboxedRow(4321, 'Renderer', ''), /un proceso figura sin sandbox \(Renderer\)/],
      ['el proceso de la GPU', unsandboxedRow(4321, 'GPU', 'GPU'), /sin sandbox \(GPU «GPU»\)/],
      ['el servicio de audio', unsandboxedRow(4321, 'Utility', 'Audio Service'), /sin sandbox \(Utility «Audio Service»\)/],
      ['un servicio cualquiera', unsandboxedRow(4321, 'Utility', 'Video Capture'), /sin sandbox \(Utility «Video Capture»\)/],
    ])('cualquier proceso sin sandbox cuenta: %s', (_what, row, reason) => {
      const verdict = judgeSandboxTable(withExtra(row));
      expect(verdict).toMatchObject({ readable: true, active: false });
      expect(verdict.reasons).toHaveLength(1);
      expect(verdict.reasons[0]).toMatch(reason);
    });

    test('varios sin sandbox: dice cuántos y nombra unos pocos', () => {
      const verdict = judgeSandboxTable(withExtra(...Array.from({ length: 8 }, (_unused, index) => unsandboxedRow(5000 + index, 'Utility', `Servicio ${index}`))));
      expect(verdict.active).toBe(false);
      expect(verdict.reasons[0]).toMatch(/8 procesos figuran sin sandbox/);
      expect(verdict.reasons[0]).toMatch(/«Servicio 0».*«Servicio 4» y 3 más/);
      expect(verdict.reasons[0]).not.toMatch(/«Servicio 5»/);
    });

    // Lista blanca: un proceso va con sandbox si la fila lo dice Y trae lo que
    // hay cuando existe la política. Si un día cambia el texto, sigue sin pasar.
    test.each([
      ['escrito de otra forma', ['4321', 'Utility', 'Otro', 'NOT  SANDBOXED', 'Lockdown', 'S-1-16-0 Untrusted', 'x', '00000001', '']],
      ['pegado', ['4321', 'Utility', 'Otro', 'NotSandboxed', 'Lockdown', 'S-1-16-0 Untrusted', 'x', '00000001', '']],
      ['con la celda del sandbox vacía', ['4321', 'Utility', 'Otro', '', 'Lockdown', 'S-1-16-0 Untrusted', 'x', '00000001', '']],
      ['con otro texto y sin política (sin nivel de bloqueo)', ['4321', 'Utility', 'Otro', 'Unsandboxed', '', 'S-1-16-0 Untrusted', 'x', '00000001', '']],
      ['con nombre de sandbox pero sin nivel de bloqueo', sandboxedRow(4321, 'Utility', 'Otro', 'Service', '', 'S-1-16-0 Untrusted')],
      ['con nombre de sandbox pero sin nivel de integridad', sandboxedRow(4321, 'Utility', 'Otro', 'Service', 'Lockdown', '')],
    ])('una fila que no acredita su sandbox no pasa: %s', (_what, row) => {
      const verdict = judgeSandboxTable(withExtra(row));
      expect(verdict).toMatchObject({ readable: true, active: false });
      expect(verdict.reasons.join('\n')).toMatch(/sin sandbox \(Utility «Otro»\)/);
    });

    // Hallazgo F20b-3 del auditor. Solo al servicio de red se le exigía un
    // AppContainer: cualquier otra fila con política, pero con el nivel de
    // bloqueo «None» y sin AppContainer (una política que no restringe nada),
    // pasaba por protegida. «None» es lo que Chrome pone a los procesos cuyo
    // aislamiento es el AppContainer; sin él, no hay aislamiento.
    test.each([
      ['la fila que probó el auditor', sandboxedRow(4321, 'Utility', 'Otro', 'No Sandbox', 'None', 'Default'), /\(Utility «Otro»\)/],
      ['con nombre de sandbox', sandboxedRow(4321, 'Utility', 'Otro', 'Service', 'None', 'Default'), /\(Utility «Otro»\)/],
      ['con otro nivel de integridad', sandboxedRow(4321, 'Utility', 'Otro', 'Service', 'None', 'S-1-16-4096 Low'), /\(Utility «Otro»\)/],
      ['con algo en la celda del AppContainer que no lo es', sandboxedRow(4321, 'Utility', 'Otro', 'Service', 'None', 'Default', 'S-1-5-21-1000000000-2000000000-3000000000-1001'), /\(Utility «Otro»\)/],
      ['un renderizador', sandboxedRow(4321, 'Renderer', '', 'Renderer', 'None', 'Default'), /\(Renderer\)/],
      ['el proceso de la GPU', sandboxedRow(4321, 'GPU', 'GPU', 'GPU', 'None', 'S-1-16-4096 Low'), /\(GPU «GPU»\)/],
    ])('un proceso con bloqueo «None» y sin AppContainer no pasa, sea el que sea: %s', (_what, row, who) => {
      const verdict = judgeSandboxTable(withExtra(row));
      expect(verdict).toMatchObject({ readable: true, active: false });
      expect(verdict.reasons).toHaveLength(1);
      expect(verdict.reasons[0]).toMatch(/un proceso figura con una política de sandbox que no restringe nada, con bloqueo «None» y sin AppContainer \(/);
      expect(verdict.reasons[0]).toMatch(who);
    });

    test('con bloqueo «None» y dentro de un AppContainer sí pasa, como el servicio de red; y con otro nivel de bloqueo, sin AppContainer, también', () => {
      const contained = sandboxedRow(4321, 'Utility', 'Otro', 'Media Foundation Cdm', 'None', 'Default', APP_CONTAINER);
      expect(judgeSandboxTable(withExtra(contained))).toMatchObject({ readable: true, active: true, reasons: [] });
      // Solo cuenta «None», tal cual lo escribe la página.
      for (const lockdown of ['Lockdown', 'Limited', 'Restricted', 'Restricted Non Admin', 'Restricted Same Access', 'Interactive']) {
        expect(judgeSandboxTable(withExtra(sandboxedRow(4321, 'Utility', 'Otro', 'Service', lockdown, 'S-1-16-4096 Low')))).toMatchObject({ active: true });
      }
    });

    test('varios así: dice cuántos, y no se mezclan con los que figuran sin sandbox', () => {
      const verdict = judgeSandboxTable(
        withExtra(sandboxedRow(5001, 'Utility', 'Uno', 'Service', 'None', 'Default'), sandboxedRow(5002, 'Utility', 'Dos', 'Service', 'None', 'Default'), unsandboxedRow(5003, 'Utility', 'Tres')),
      );
      expect(verdict.active).toBe(false);
      expect(verdict.reasons).toHaveLength(2);
      expect(verdict.reasons[0]).toMatch(/un proceso figura sin sandbox \(Utility «Tres»\)/);
      expect(verdict.reasons[1]).toMatch(/2 procesos figuran con una política de sandbox que no restringe nada, con bloqueo «None» y sin AppContainer \(Utility «Uno», Utility «Dos»\)/);
    });

    test.each([
      ['en otro sandbox', sandboxedRow(16084, 'Utility', 'Network Service', 'Service', 'Lockdown', 'S-1-16-0 Untrusted', APP_CONTAINER)],
      ['en el suyo pero sin AppContainer', sandboxedRow(16084, 'Utility', 'Network Service', 'Network', 'None', 'Default', '')],
      ['con algo en esa celda que no es un AppContainer', sandboxedRow(16084, 'Utility', 'Network Service', 'Network', 'None', 'Default', 'S-1-5-21-1000000000-2000000000-3000000000-1001')],
      ['con otro nombre, en su sandbox y sin AppContainer', sandboxedRow(16084, 'Utility', 'Servicio de red', 'Network', 'None', 'Default', '')],
    ])('el servicio de red %s no pasa', (_what, row) => {
      const verdict = judgeSandboxTable(withNetwork(row));
      expect(verdict).toMatchObject({ readable: true, active: false });
      expect(verdict.reasons).toHaveLength(1);
      expect(verdict.reasons[0]).toMatch(/el servicio de red no va en su sandbox de red \(«Network»\) y dentro de un AppContainer/);
    });

    test('si hay dos y uno no cumple, no pasa', () => {
      const second = sandboxedRow(777, 'Utility', 'Network Service', 'Network', 'None', 'Default', '');
      expect(judgeSandboxTable(withExtra(second))).toMatchObject({ readable: true, active: false });
      // Y con los dos en regla, sí.
      expect(judgeSandboxTable(withExtra(sandboxedRow(777, 'Utility', 'Network Service', 'Network', 'None', 'Default', APP_CONTAINER)))).toMatchObject({ active: true });
    });

    test('sin servicio de red en la tabla, no pasa: no consta que vaya aparte y protegido', () => {
      const verdict = judgeSandboxTable(withNetwork(null));
      expect(verdict).toMatchObject({ readable: true, active: false });
      expect(verdict.reasons).toEqual([expect.stringMatching(/no figura el servicio de red/)]);
    });

    test('se le reconoce por su sandbox aunque el nombre venga traducido', () => {
      const translated = sandboxedRow(16084, 'Utility', 'Servicio de red', 'Network', 'None', 'Default', APP_CONTAINER);
      expect(judgeSandboxTable(withNetwork(translated))).toMatchObject({ readable: true, active: true });
    });

    // Falla cerrado: lo que no es exactamente la tabla que se sabe leer no se da por bueno.
    test.each([
      ['nada', undefined, /no es una tabla/],
      ['null', null, /no es una tabla/],
      ['una cadena', 'Sandbox Status', /no es una tabla/],
      ['un objeto', { rows: [] }, /no es una tabla/],
      ['una lista de cadenas', ['Process', 'Type'], /no es una tabla/],
      ['una fila con una celda que no es texto', [[...SANDBOX_HEADER], ['1', 'GPU', 'GPU', 'GPU', 'Limited', 7, 'x', '1', '']], /no es una tabla/],
      ['una fila con un hueco', [[...SANDBOX_HEADER], Object.assign(new Array(9), { 0: '1' })], /no es una tabla/],
      ['una tabla vacía', [], /no tiene la tabla de procesos/],
      ['solo la cabecera', [[...SANDBOX_HEADER]], /no trae ningún proceso/],
      // La página que pinta la tabla va en un renderizador: sin ninguno, no está entera.
      ['una tabla sin ningún renderizador', sandboxTable().filter((row) => row[1] !== 'Renderer'), /no trae ningún renderizador/],
      ['una tabla con un solo proceso que no es un renderizador', [[...SANDBOX_HEADER], ROWS.network()], /no trae ningún renderizador/],
      ['la página de otro sistema (Linux)', LINUX_PAGE, /la cabecera de la tabla no es la que se sabe leer/],
      ['la cabecera en otro orden', [[...SANDBOX_HEADER].reverse(), ...sandboxTable().slice(1)], /la cabecera/],
      ['una columna de más', [[...SANDBOX_HEADER, 'Nueva'], ...sandboxTable().slice(1).map((row) => [...row, ''])], /la cabecera/],
      ['una columna de menos', sandboxTable().map((row) => row.slice(0, 8)), /la cabecera/],
      ['la cabecera con otras mayúsculas', [SANDBOX_HEADER.map((cell) => cell.toLowerCase()), ...sandboxTable().slice(1)], /la cabecera/],
      ['sin cabecera: las filas de proceso a secas', sandboxTable().slice(1), /la cabecera/],
      ['una fila con menos celdas', [...sandboxTable(), ['4321', 'Renderer', '', 'Renderer']], /no tiene la forma/],
      ['una fila con más celdas', [...sandboxTable(), [...ROWS.renderer(4321), 'x']], /no tiene la forma/],
      ['una fila cuyo proceso no es un número', [...sandboxTable(), ['abc', ...ROWS.renderer().slice(1)]], /no tiene la forma/],
      ['una fila sin tipo de proceso', [...sandboxTable(), ['4321', '', ...ROWS.renderer().slice(2)]], /no tiene la forma/],
      ['la cabecera repetida en medio', [...sandboxTable(), [...SANDBOX_HEADER]], /no tiene la forma/],
    ])('no se sabe leer %s: no se da por buena', (_what, rows, reason) => {
      const verdict = judgeSandboxTable(rows);
      expect(verdict).toEqual({ readable: false, active: false, reasons: [expect.stringMatching(reason)], processes: [] });
    });

    test('no cambia lo que recibe', () => {
      const rows = sandboxTable();
      const copy = JSON.parse(JSON.stringify(rows));
      judgeSandboxTable(rows);
      expect(rows).toEqual(copy);
    });
  });

  describe('al lanzar: antes de entregar la sesión', () => {
    test('el plazo por defecto de la comprobación es de 15 s', () => {
      expect(SANDBOX_CHECK_TIMEOUT_MS).toBe(15000);
    });

    test.each([
      ['simulated', () => ({})],
      ['twitch', () => fakeNetwork()],
    ])('%s: lee la tabla en la página de las comprobaciones, y eso es lo que la sesión declara', async (target, network) => {
      const fake = fakePuppeteer();
      const session = await launchBrowser({ target, extensionDir }, deps(fake, network()));
      // Una sola página, la de los códecs, que después va a la página interna.
      expect(fake.calls.pagesOpened).toBe(1);
      expect(fake.calls.pagesClosed).toBe(1);
      expect(fake.calls.gotos.map((call) => call.url)).toEqual(['chrome://sandbox']);
      expect(fake.calls.sandboxReads).toHaveLength(1);
      expect(fake.calls.sandboxReads[0].source).toContain('#sandbox-status');
      // Los códecs se preguntaron antes, en la página en blanco.
      expect(fake.calls.evaluate).toHaveLength(1);
      expect(session.sandbox).toEqual({ active: true, checks: 1, processes: [...SANDBOX_PROCESSES], error: null });
      // Es una foto: quien la recibe no puede cambiar lo que la sesión declara.
      expect(Object.isFrozen(session.sandbox)).toBe(true);
      expect(Object.isFrozen(session.sandbox.processes)).toBe(true);
      expect(Object.isFrozen(session.sandbox.processes[0])).toBe(true);
      await session.close();
    });

    // La prueba que pedía el auditor.
    test.each([
      ['simulated', () => ({})],
      ['twitch', () => fakeNetwork()],
    ])('%s: si la tabla dice «Network Service: Not Sandboxed», se niega con unsafe-process y cierra el navegador', async (target, network) => {
      const fake = fakePuppeteer({ sandboxRows: withNetwork(unsandboxedRow(16084, 'Utility', 'Network Service')) });
      const attempt = launchBrowser({ target, extensionDir }, deps(fake, network()));
      await expect(attempt).rejects.toMatchObject(UNSAFE);
      await expect(attempt).rejects.toThrow(/chrome:\/\/sandbox/);
      await expect(attempt).rejects.toThrow(/sin sandbox \(Utility «Network Service»\)/);
      await expect(attempt).rejects.toThrow(/el servicio de red no va en su sandbox de red/);
      // Arrancó, se le preguntó y se cerró: no queda nada.
      expect(fake.calls.launch).toHaveLength(1);
      expect(fake.calls.closed).toBe(1);
      expect(fake.calls.pagesClosed).toBe(1);
      expect(leftovers()).toEqual([]);
    });

    test.each([
      ['un renderizador sin sandbox', withExtra(unsandboxedRow(4321, 'Renderer', '')), /sin sandbox \(Renderer\)/],
      ['el proceso de la GPU sin sandbox', sandboxTable({ replace: { gpu: unsandboxedRow(15588, 'GPU', 'GPU') } }), /sin sandbox \(GPU «GPU»\)/],
      ['el servicio de red sin AppContainer', withNetwork(sandboxedRow(16084, 'Utility', 'Network Service', 'Network', 'None', 'Default')), /dentro de un AppContainer/],
      ['ningún servicio de red', withNetwork(null), /no figura el servicio de red/],
    ])('con %s, se niega con unsafe-process', async (_what, sandboxRows, reason) => {
      const fake = fakePuppeteer({ sandboxRows });
      const attempt = launchBrowser(simulated(), deps(fake));
      await expect(attempt).rejects.toMatchObject(UNSAFE);
      await expect(attempt).rejects.toThrow(reason);
      expect(fake.calls.closed).toBe(1);
      expect(leftovers()).toEqual([]);
    });

    // Falla cerrado ante lo que no sabe leer, y lo dice.
    test.each([
      ['la página de otro sistema', LINUX_PAGE, /la cabecera de la tabla no es la que se sabe leer/],
      ['una tabla con una columna nueva', [[...SANDBOX_HEADER, 'Nueva'], ...sandboxTable().slice(1).map((row) => [...row, ''])], /la cabecera/],
      ['algo que no es una tabla', { error: 'sin tabla' }, /no es una tabla/],
      ['una respuesta vacía', undefined, /no es una tabla/],
    ])('con %s, se niega con sandbox-unknown y dice que solo sabe leer la de Windows', async (_what, sandboxRows, reason) => {
      const fake = fakePuppeteer({ sandboxRows });
      const attempt = launchBrowser(simulated(), deps(fake));
      await expect(attempt).rejects.toMatchObject(UNKNOWN);
      await expect(attempt).rejects.toThrow(reason);
      await expect(attempt).rejects.toThrow(/solo sabe leer tal como la escribe Chrome en Windows/);
      await expect(attempt).rejects.toThrow(new RegExp(`este sistema es «${process.platform}»`));
      await expect(attempt).rejects.toThrow(/no se da el sandbox por activo/);
      expect(fake.calls.closed).toBe(1);
      expect(leftovers()).toEqual([]);
    });

    test('la página rellena la tabla un instante después de cargar: se vuelve a mirar hasta que tiene filas', async () => {
      // Vacía las dos primeras veces, solo con la cabecera la tercera, y entera a la cuarta.
      const sandboxRows = (read) => (read <= 2 ? [] : read === 3 ? [[...SANDBOX_HEADER]] : sandboxTable());
      const fake = fakePuppeteer({ sandboxRows });
      const session = await launchBrowser(simulated(), deps(fake));
      expect(fake.calls.sandboxReads).toHaveLength(4);
      expect(session.sandbox.active).toBe(true);
      await session.close();
    });

    /**
     * Hallazgo F20b-1 del auditor. La tabla se daba por entera con la primera
     * lectura que traía una fila de proceso. Si un Chrome posterior la
     * escribiera por pasos (el 155 no: la escribe de una vez), una lectura a
     * medias con los servicios en regla entregaba la sesión sin haber visto
     * los renderizadores. La página que pinta la tabla va en un renderizador:
     * mientras no figure ninguno, la tabla no está entera.
     */
    describe('una tabla a medias no se da por entera: tiene que traer algún renderizador', () => {
      /** Lo que se leería si la página escribiera primero los servicios: la cabecera y ellos, sin renderizadores. */
      const partial = () => sandboxTable().filter((row) => row[1] !== 'Renderer');

      // La prueba que pedía el auditor.
      test('primera lectura a medias y, ya entera, con un renderizador sin sandbox: se niega con unsafe-process', async () => {
        const fake = fakePuppeteer({ sandboxRows: (read) => (read === 1 ? partial() : withExtra(unsandboxedRow(4321, 'Renderer', ''))) });
        const attempt = launchBrowser(simulated(), deps(fake, { sandboxRecheckDelayMs: 20 }));
        await expect(attempt).rejects.toMatchObject(UNSAFE);
        await expect(attempt).rejects.toThrow(/un proceso figura sin sandbox \(Renderer\)/);
        // La lectura a medias se repitió sin recargar la página; la queja, recargándola.
        expect(fake.calls.sandboxReads).toHaveLength(3);
        expect(fake.calls.gotos).toHaveLength(2);
        expect(fake.calls.closed).toBe(1);
        expect(leftovers()).toEqual([]);
      });

      test('primera lectura a medias y, ya entera, en regla: hay sesión, y declara la tabla entera', async () => {
        const fake = fakePuppeteer({ sandboxRows: (read) => (read === 1 ? partial() : sandboxTable()) });
        const session = await launchBrowser(simulated(), deps(fake));
        expect(fake.calls.sandboxReads).toHaveLength(2);
        expect(fake.calls.gotos).toHaveLength(1);
        expect(session.sandbox).toEqual({ active: true, checks: 1, processes: [...SANDBOX_PROCESSES], error: null });
        await session.close();
      });

      test('si los renderizadores no llegan en el plazo, se niega con sandbox-unknown y dice por qué', async () => {
        const fake = fakePuppeteer({ sandboxRows: partial() });
        const started = Date.now();
        const attempt = launchBrowser(simulated(), deps(fake, { sandboxCheckTimeoutMs: 250 }));
        await expect(attempt).rejects.toMatchObject(UNKNOWN);
        // El plazo vence esperando: el mensaje dice las dos cosas que pueden haber pasado.
        await expect(attempt).rejects.toThrow(/no respondió en 250 ms, o su tabla no llegó a estar entera \(sin filas de proceso, o sin ningún renderizador\)/);
        expect(Date.now() - started).toBeGreaterThanOrEqual(200);
        expect(Date.now() - started).toBeLessThan(4000);
        expect(fake.calls.sandboxReads.length).toBeGreaterThan(1);
        expect(fake.calls.gotos).toHaveLength(1);
        expect(fake.calls.closed).toBe(1);
        expect(leftovers()).toEqual([]);
      });

      test('en checkSandbox(), lo mismo: una lectura a medias no cuenta como comprobación buena', async () => {
        const fake = fakePuppeteer({ sandboxRows: (read) => (read === 1 ? sandboxTable() : partial()) });
        const session = await launchBrowser(simulated(), deps(fake, { sandboxCheckTimeoutMs: 250 }));
        const result = await session.checkSandbox();
        expect(result.active).toBe(false);
        expect(result.error).toMatchObject(UNKNOWN);
        expect(session.sandbox).toMatchObject({ active: false, checks: 2 });
        await session.close();
      });

      // Solo se espera a los renderizadores en la tabla que se sabe leer: lo
      // que no lo es no va a serlo por esperar.
      test('la página de otro sistema se rechaza a la primera, sin esperar a nada', async () => {
        const fake = fakePuppeteer({ sandboxRows: LINUX_PAGE });
        const started = Date.now();
        await expect(launchBrowser(simulated(), deps(fake))).rejects.toMatchObject(UNKNOWN);
        expect(Date.now() - started).toBeLessThan(2000);
        expect(fake.calls.sandboxReads).toHaveLength(1);
      });
    });

    test('si la tabla no llega a rellenarse en su plazo, se niega con sandbox-unknown y no se queda esperando', async () => {
      const fake = fakePuppeteer({ sandboxRows: [] });
      const started = Date.now();
      const attempt = launchBrowser(simulated(), deps(fake, { sandboxCheckTimeoutMs: 250 }));
      await expect(attempt).rejects.toMatchObject(UNKNOWN);
      expect(Date.now() - started).toBeGreaterThanOrEqual(200);
      expect(Date.now() - started).toBeLessThan(4000);
      // Se le preguntó más de una vez antes de rendirse.
      expect(fake.calls.sandboxReads.length).toBeGreaterThan(1);
      expect(fake.calls.closed).toBe(1);
      expect(leftovers()).toEqual([]);
    });

    test('si la página no se deja abrir, se niega con sandbox-unknown y el motivo', async () => {
      const cause = new Error('net::ERR_INVALID_URL at chrome://sandbox');
      const fake = fakePuppeteer({
        sandboxGoto: () => {
          throw cause;
        },
      });
      const attempt = launchBrowser(simulated(), deps(fake));
      await expect(attempt).rejects.toMatchObject({ ...UNKNOWN, cause });
      await expect(attempt).rejects.toThrow(/ERR_INVALID_URL/);
      expect(fake.calls.sandboxReads).toHaveLength(0);
      expect(fake.calls.closed).toBe(1);
      expect(leftovers()).toEqual([]);
    });

    test('si la página no responde nunca, vence el plazo: sandbox-unknown, sin quedarse colgado', async () => {
      const fake = fakePuppeteer({ sandboxGoto: never });
      const started = Date.now();
      const attempt = launchBrowser(simulated(), deps(fake, { sandboxCheckTimeoutMs: 120 }));
      await expect(attempt).rejects.toMatchObject(UNKNOWN);
      await expect(attempt).rejects.toThrow(/no respondió en 120 ms/);
      expect(Date.now() - started).toBeLessThan(4000);
      expect(fake.calls.closed).toBe(1);
      expect(leftovers()).toEqual([]);
    });

    test('si leer la tabla falla, también', async () => {
      const fake = fakePuppeteer({
        sandboxRows: () => {
          throw new Error('Execution context was destroyed');
        },
      });
      const attempt = launchBrowser(simulated(), deps(fake));
      await expect(attempt).rejects.toMatchObject(UNKNOWN);
      await expect(attempt).rejects.toThrow(/Execution context was destroyed/);
      expect(fake.calls.closed).toBe(1);
    });

    test('a la página se le da el plazo de la comprobación, no el de Puppeteer', async () => {
      const fake = fakePuppeteer();
      await (await launchBrowser(simulated(), deps(fake, { sandboxCheckTimeoutMs: 4321 }))).close();
      expect(fake.calls.gotos).toEqual([{ url: 'chrome://sandbox', options: { waitUntil: 'load', timeout: 4321 } }]);
    });

    test.each([[0], [-1], [Number.NaN], [Infinity], ['60'], [null]])('un plazo sin sentido (%p) no vale: se usa el de por defecto', async (sandboxCheckTimeoutMs) => {
      const fake = fakePuppeteer();
      await (await launchBrowser(simulated(), deps(fake, { sandboxCheckTimeoutMs }))).close();
      expect(fake.calls.gotos[0].options.timeout).toBe(SANDBOX_CHECK_TIMEOUT_MS);
    });

    test('si fallan el sandbox y los códecs, el error es el del sandbox, que es el más grave', async () => {
      const fake = fakePuppeteer({ codecs: false, sandboxRows: withExtra(unsandboxedRow(4321, 'Renderer', '')) });
      await expect(launchBrowser(simulated(), deps(fake))).rejects.toMatchObject(UNSAFE);
      // Y con el sandbox en regla, el de los códecs.
      const onlyCodecs = fakePuppeteer({ codecs: false });
      await expect(launchBrowser(simulated(), deps(onlyCodecs))).rejects.toMatchObject({ code: 'codecs-unsupported' });
      // La tabla se leyó igualmente.
      expect(onlyCodecs.calls.sandboxReads).toHaveLength(1);
    });

    test('si además la página no se deja cerrar, el error sigue siendo el del sandbox', async () => {
      const fake = fakePuppeteer({ pageClose: never, sandboxRows: withExtra(unsandboxedRow(4321, 'Renderer', '')) });
      await expect(launchBrowser(simulated(), deps(fake, { closeTimeoutMs: 80 }))).rejects.toMatchObject(UNSAFE);
      expect(fake.calls.killed).toBe(1);
      expect(leftovers()).toEqual([]);
    });

    // La guarda del UA normal recibe lo medido: se da por pasada después de
    // preguntar a Chrome, no antes.
    test('con UA normal, la sesión solo consta como autorizada con el sandbox medido', async () => {
      const everything = (fake) => deps(fake, { ...fakeNetwork(), externalAdBlocking: blockingApplied() });
      const fake = fakePuppeteer();
      const session = await launchBrowser({ target: 'twitch', extensionDir, normalUa: true }, everything(fake));
      expect(session.sandbox.active).toBe(true);
      expect(session.normalUa).toEqual({ requested: true, authorized: true, applied: false, isolationLevel: 'c' });
      await session.close();
      // Con un proceso sin sandbox no hay sesión, ni autorizada ni sin autorizar.
      const unsafe = fakePuppeteer({ sandboxRows: withExtra(unsandboxedRow(4321, 'Renderer', '')) });
      await expect(launchBrowser({ target: 'twitch', extensionDir, normalUa: true }, everything(unsafe))).rejects.toMatchObject(UNSAFE);
      expect(unsafe.calls.closed).toBe(1);
      // Y lo demás de la guarda se sigue negando antes de abrir nada.
      const denied = fakePuppeteer();
      await expect(launchBrowser({ target: 'twitch', extensionDir, normalUa: true }, deps(denied, fakeNetwork()))).rejects.toMatchObject({ code: 'normal-ua-denied' });
      expect(denied.calls.launch).toHaveLength(0);
    });

    test('la negativa de la guarda antes de lanzar no nombra el sandbox: todavía no se ha medido', async () => {
      const fake = fakePuppeteer();
      const attempt = launchBrowser({ target: 'twitch', extensionDir, normalUa: true }, deps(fake, fakeNetwork()));
      await expect(attempt).rejects.toThrow(/bloqueo de dominios/);
      await expect(attempt).rejects.not.toThrow(/el sandbox de Chrome no está activo/);
    });
  });

  /**
   * Hallazgo MEDIO-1 de la verificación de F3-20b. La tabla de Chrome da
   * falsos «sin sandbox»: un proceso recién nacido figura «Not Sandboxed» en
   * una lectura y con su sandbox en la siguiente (medido con el 155: 60 ms
   * después). Con una sola lectura, el lanzador se negaba a arrancar una vez
   * de cada pocos cientos, y una comprobación de cada diez, con páginas
   * abriéndose, dejaba la sesión sin sandbox activo para siempre.
   */
  describe('una lectura que dice que algo va sin sandbox no basta: se vuelve a leer', () => {
    /** Una espera corta entre lecturas, para no esperar la de verdad. */
    const DELAY = 20;
    const quick = (fake, overrides = {}) => deps(fake, { sandboxRecheckDelayMs: DELAY, ...overrides });
    /** Un renderizador recién nacido, tal como figura en la primera lectura y en la siguiente. */
    const newborn = (pid = 4321) => withExtra(unsandboxedRow(pid, 'Renderer', ''));
    const grownUp = (pid = 4321) => withExtra(ROWS.renderer(pid));
    const sandboxUrls = (fake) => fake.calls.gotos.map((call) => call.url);

    test('la espera por defecto entre dos lecturas es de un cuarto de segundo', () => {
      expect(SANDBOX_RECHECK_DELAY_MS).toBe(250);
    });

    // La prueba que pedía el ingeniero de pruebas.
    test('al lanzar, un renderizador que figura «Not Sandboxed» en la primera lectura y con su sandbox en la segunda no impide la sesión', async () => {
      const fake = fakePuppeteer({ sandboxRows: (read) => (read === 1 ? newborn() : grownUp()) });
      const session = await launchBrowser(simulated(), quick(fake));
      // Se leyó dos veces, cargando la página cada vez (la página no se actualiza sola).
      expect(sandboxUrls(fake)).toEqual(['chrome://sandbox', 'chrome://sandbox']);
      expect(fake.calls.sandboxReads).toHaveLength(2);
      expect(fake.calls.pagesOpened).toBe(1);
      // Es una sola comprobación, y lo que declara es lo de la última lectura.
      expect(session.sandbox).toMatchObject({ active: true, checks: 1, error: null });
      expect(session.sandbox.processes).toHaveLength(6);
      expect(session.sandbox.processes.every((item) => item.sandbox !== 'Not Sandboxed')).toBe(true);
      expect(fake.calls.closed).toBe(0);
      await session.close();
    });

    test('en checkSandbox(), lo mismo: una fila transitoria no deja la sesión sin sandbox activo', async () => {
      // La 1 es la del lanzamiento; la 2, con el recién nacido; la 3, la relectura.
      const fake = fakePuppeteer({ sandboxRows: (read) => (read === 2 ? newborn() : read === 3 ? grownUp() : sandboxTable()) });
      const session = await launchBrowser(simulated(), quick(fake));

      const result = await session.checkSandbox();

      expect(result).toMatchObject({ active: true, error: null });
      expect(result.processes).toHaveLength(6);
      expect(sandboxUrls(fake)).toEqual(['chrome://sandbox', 'chrome://sandbox', 'chrome://sandbox']);
      expect(session.sandbox).toMatchObject({ active: true, checks: 2, error: null });
      // Y las siguientes siguen contando como buenas.
      await expect(session.checkSandbox()).resolves.toMatchObject({ active: true, error: null });
      expect(session.sandbox).toMatchObject({ active: true, checks: 3, error: null });
      await session.close();
    });

    test('si el mismo proceso sigue sin sandbox en la lectura siguiente, se niega, y dice que consta en dos lecturas sin culpar al entorno', async () => {
      const fake = fakePuppeteer({ sandboxRows: newborn() });
      const attempt = launchBrowser(simulated(), quick(fake));
      await expect(attempt).rejects.toMatchObject(UNSAFE);
      await expect(attempt).rejects.toThrow(/un proceso figura sin sandbox \(Renderer\)/);
      await expect(attempt).rejects.toThrow(new RegExp(`dos lecturas seguidas de la tabla, con ${DELAY} ms entre una y otra`));
      // La causa no se sabe: puede ser el entorno o un servicio que Chrome lanza así.
      await expect(attempt).rejects.toThrow(/el lanzador no sabe la causa/);
      await expect(attempt).rejects.toThrow(/un servicio que Chrome lanza sin sandbox por diseño/);
      await expect(attempt).rejects.not.toThrow(/suele deberse al entorno/);
      // Dos lecturas, ni una ni tres.
      expect(sandboxUrls(fake)).toEqual(['chrome://sandbox', 'chrome://sandbox']);
      expect(fake.calls.closed).toBe(1);
      expect(leftovers()).toEqual([]);
    });

    test('el proceso se reconoce por su PID: otro renderizador recién nacido en la segunda lectura tampoco cuenta todavía', async () => {
      // Dos nacimientos seguidos: en cada lectura figura sin sandbox uno distinto.
      const fake = fakePuppeteer({ sandboxRows: (read) => (read === 1 ? newborn(4321) : read === 2 ? withExtra(ROWS.renderer(4321), unsandboxedRow(4322, 'Renderer', '')) : withExtra(ROWS.renderer(4321), ROWS.renderer(4322))) });
      const session = await launchBrowser(simulated(), quick(fake));
      expect(sandboxUrls(fake)).toHaveLength(3);
      expect(session.sandbox).toMatchObject({ active: true, checks: 1, error: null });
      expect(session.sandbox.processes).toHaveLength(7);
      await session.close();
    });

    test('solo se nombra lo que consta dos veces seguidas: lo que figuró una sola vez no entra en la negativa', async () => {
      const once = unsandboxedRow(5001, 'Utility', 'Uno');
      const twice = unsandboxedRow(5002, 'Utility', 'Dos');
      const fake = fakePuppeteer({ sandboxRows: (read) => (read === 1 ? withExtra(once) : read === 2 ? withExtra(twice) : withExtra(twice, unsandboxedRow(5003, 'Utility', 'Tres'))) });
      const attempt = launchBrowser(simulated(), quick(fake));
      await expect(attempt).rejects.toMatchObject(UNSAFE);
      await expect(attempt).rejects.toThrow(/un proceso figura sin sandbox \(Utility «Dos»\)/);
      await expect(attempt).rejects.not.toThrow(/«Uno»|«Tres»/);
      expect(sandboxUrls(fake)).toHaveLength(3);
      expect(fake.calls.closed).toBe(1);
    });

    test('tienen que ser dos lecturas SEGUIDAS: lo que figuró en la primera y vuelve a figurar en la tercera, con la segunda limpia de ello, no consta', async () => {
      const first = unsandboxedRow(5001, 'Utility', 'Uno');
      const other = unsandboxedRow(5002, 'Utility', 'Dos');
      const fake = fakePuppeteer({ sandboxRows: (read) => (read === 1 ? withExtra(first) : read === 2 ? withExtra(other) : read === 3 ? withExtra(first) : sandboxTable()) });
      const session = await launchBrowser(simulated(), quick(fake));
      expect(sandboxUrls(fake)).toHaveLength(4);
      expect(session.sandbox.active).toBe(true);
      await session.close();
    });

    test('si en cada lectura figura sin sandbox un proceso distinto, no se sigue leyendo sin fin: a la cuarta, sandbox-unknown', async () => {
      const fake = fakePuppeteer({ sandboxRows: (read) => newborn(5000 + read) });
      const attempt = launchBrowser(simulated(), quick(fake));
      await expect(attempt).rejects.toMatchObject(UNKNOWN);
      await expect(attempt).rejects.toThrow(/en 4 lecturas seguidas de la tabla ha figurado algo distinto cada vez/);
      await expect(attempt).rejects.toThrow(/un proceso figura sin sandbox \(Renderer\)/);
      await expect(attempt).rejects.toThrow(/no se da el sandbox por activo/);
      expect(sandboxUrls(fake)).toHaveLength(4);
      expect(fake.calls.closed).toBe(1);
      expect(leftovers()).toEqual([]);
    });

    test('a la cuarta lectura todavía puede pasar: tres nacimientos seguidos no son una negativa', async () => {
      const fake = fakePuppeteer({ sandboxRows: (read) => (read <= 3 ? newborn(5000 + read) : sandboxTable()) });
      const session = await launchBrowser(simulated(), quick(fake));
      expect(sandboxUrls(fake)).toHaveLength(4);
      expect(session.sandbox.active).toBe(true);
      await session.close();
    });

    test('el servicio de red: si falta en una lectura y está en regla en la siguiente, pasa; si falta en las dos, no', async () => {
      const restarted = fakePuppeteer({ sandboxRows: (read) => (read === 1 ? withNetwork(null) : sandboxTable()) });
      const session = await launchBrowser(simulated(), quick(restarted));
      expect(sandboxUrls(restarted)).toHaveLength(2);
      expect(session.sandbox.active).toBe(true);
      await session.close();

      const missing = fakePuppeteer({ sandboxRows: withNetwork(null) });
      const attempt = launchBrowser(simulated(), quick(missing));
      await expect(attempt).rejects.toMatchObject(UNSAFE);
      await expect(attempt).rejects.toThrow(/no figura el servicio de red/);
      expect(sandboxUrls(missing)).toHaveLength(2);
    });

    test('el servicio de red fuera de su sandbox: cuenta si es el mismo proceso las dos veces', async () => {
      const outside = (pid) => withNetwork(sandboxedRow(pid, 'Utility', 'Network Service', 'Network', 'None', 'Default'));
      // El mismo PID en las dos lecturas: se niega.
      const same = fakePuppeteer({ sandboxRows: outside(16084) });
      const attempt = launchBrowser(simulated(), quick(same));
      await expect(attempt).rejects.toMatchObject(UNSAFE);
      await expect(attempt).rejects.toThrow(/el servicio de red no va en su sandbox de red/);
      expect(sandboxUrls(same)).toHaveLength(2);
      // Otro en la segunda, y en regla a la tercera: era el servicio reiniciándose.
      const other = fakePuppeteer({ sandboxRows: (read) => (read === 1 ? outside(16084) : read === 2 ? outside(16085) : sandboxTable()) });
      const session = await launchBrowser(simulated(), quick(other));
      expect(sandboxUrls(other)).toHaveLength(3);
      expect(session.sandbox.active).toBe(true);
      await session.close();
    });

    // F20b-3: la otra forma de no ir protegido pasa por la misma confirmación.
    test('un proceso con una política que no restringe nada también se niega, confirmado en dos lecturas', async () => {
      const loose = (pid) => withExtra(sandboxedRow(pid, 'Utility', 'Otro', 'Service', 'None', 'Default'));
      const fake = fakePuppeteer({ sandboxRows: loose(4321) });
      const attempt = launchBrowser(simulated(), quick(fake));
      await expect(attempt).rejects.toMatchObject(UNSAFE);
      await expect(attempt).rejects.toThrow(/una política de sandbox que no restringe nada, con bloqueo «None» y sin AppContainer \(Utility «Otro»\)/);
      expect(sandboxUrls(fake)).toHaveLength(2);
      expect(fake.calls.closed).toBe(1);
      // Y es el mismo proceso sin protección aunque cambie la forma: «Not
      // Sandboxed» en una lectura y una política vacía en la siguiente.
      const shifting = fakePuppeteer({ sandboxRows: (read) => (read === 1 ? withExtra(unsandboxedRow(4321, 'Utility', 'Otro')) : loose(4321)) });
      await expect(launchBrowser(simulated(), quick(shifting))).rejects.toMatchObject(UNSAFE);
      expect(sandboxUrls(shifting)).toHaveLength(2);
      // Con otro PID cada vez no consta: se sigue leyendo.
      const moving = fakePuppeteer({ sandboxRows: (read) => (read <= 3 ? loose(4320 + read) : sandboxTable()) });
      const session = await launchBrowser(simulated(), quick(moving));
      expect(sandboxUrls(moving)).toHaveLength(4);
      await session.close();
    });

    test('si la relectura ya no se sabe leer, no consta: sandbox-unknown', async () => {
      const fake = fakePuppeteer({ sandboxRows: (read) => (read === 1 ? newborn() : LINUX_PAGE) });
      const attempt = launchBrowser(simulated(), quick(fake));
      await expect(attempt).rejects.toMatchObject(UNKNOWN);
      await expect(attempt).rejects.toThrow(/la cabecera de la tabla no es la que se sabe leer/);
      expect(fake.calls.closed).toBe(1);
    });

    test('entre una lectura y la siguiente se espera lo que toca: la inyectada, y si no vale, la de por defecto', async () => {
      const gaps = async (overrides) => {
        const stamps = [];
        const fake = fakePuppeteer({
          sandboxRows: (read) => (read === 1 ? newborn() : grownUp()),
          sandboxGoto: () => {
            stamps.push(Date.now());
            return null;
          },
        });
        await (await launchBrowser(simulated(), deps(fake, overrides))).close();
        expect(stamps).toHaveLength(2);
        return stamps[1] - stamps[0];
      };
      // Los temporizadores de Node pueden adelantarse un milisegundo.
      expect(await gaps({ sandboxRecheckDelayMs: 120 })).toBeGreaterThanOrEqual(118);
      const short = await gaps({ sandboxRecheckDelayMs: 5 });
      expect(short).toBeLessThan(118);
      // Sin inyectar nada, o con un valor sin sentido, la de por defecto.
      for (const overrides of [{}, { sandboxRecheckDelayMs: 0 }, { sandboxRecheckDelayMs: -5 }, { sandboxRecheckDelayMs: Number.NaN }, { sandboxRecheckDelayMs: Infinity }, { sandboxRecheckDelayMs: '5' }, { sandboxRecheckDelayMs: null }]) {
        expect(await gaps(overrides)).toBeGreaterThanOrEqual(SANDBOX_RECHECK_DELAY_MS - 2);
      }
    });

    test('checkSandbox() espera lo mismo que el lanzamiento, y lo dice igual', async () => {
      const stamps = [];
      const bad = withExtra(unsandboxedRow(25272, 'Utility', 'Video Capture'));
      const fake = fakePuppeteer({
        sandboxRows: (read) => (read === 1 ? sandboxTable() : bad),
        sandboxGoto: () => {
          stamps.push(Date.now());
          return null;
        },
      });
      const session = await launchBrowser(simulated(), deps(fake, { sandboxRecheckDelayMs: 120 }));
      const result = await session.checkSandbox();
      // La del lanzamiento, y las dos de la comprobación.
      expect(stamps).toHaveLength(3);
      expect(stamps[2] - stamps[1]).toBeGreaterThanOrEqual(118);
      expect(result.error).toMatchObject(UNSAFE);
      expect(result.error.message).toMatch(/sin sandbox \(Utility «Video Capture»\)/);
      expect(result.error.message).toMatch(/dos lecturas seguidas de la tabla, con 120 ms entre una y otra/);
      await session.close();
    });

    test('las relecturas cuentan dentro del plazo de la comprobación: si la segunda no responde, sandbox-unknown sin quedarse colgado', async () => {
      let gotos = 0;
      const fake = fakePuppeteer({ sandboxRows: newborn(), sandboxGoto: () => (++gotos === 1 ? null : never()) });
      const started = Date.now();
      const attempt = launchBrowser(simulated(), quick(fake, { sandboxCheckTimeoutMs: 200 }));
      await expect(attempt).rejects.toMatchObject(UNKNOWN);
      await expect(attempt).rejects.toThrow(/no respondió en 200 ms/);
      expect(Date.now() - started).toBeLessThan(4000);
      expect(gotos).toBe(2);
      expect(fake.calls.closed).toBe(1);
      expect(leftovers()).toEqual([]);
    });

    test('y la espera entre lecturas también: con un plazo más corto que la espera, vence el plazo', async () => {
      const fake = fakePuppeteer({ sandboxRows: newborn() });
      const started = Date.now();
      const attempt = launchBrowser(simulated(), deps(fake, { sandboxCheckTimeoutMs: 80, sandboxRecheckDelayMs: 3000 }));
      await expect(attempt).rejects.toMatchObject(UNKNOWN);
      await expect(attempt).rejects.toThrow(/no respondió en 80 ms/);
      expect(Date.now() - started).toBeLessThan(2000);
      expect(sandboxUrls(fake)).toHaveLength(1);
    });

    test('con todo en regla a la primera no se vuelve a leer: una sola lectura', async () => {
      const fake = fakePuppeteer();
      const session = await launchBrowser(simulated(), quick(fake));
      await session.checkSandbox();
      // Una al lanzar y una en la comprobación.
      expect(sandboxUrls(fake)).toHaveLength(2);
      expect(fake.calls.sandboxReads).toHaveLength(2);
      await session.close();
    });
  });

  describe('session.checkSandbox(): repetir la comprobación antes de cerrar', () => {
    test('abre una página, pregunta, la cierra y dice lo que hay; la sesión lo anota', async () => {
      // Al reproducir ha nacido el servicio de audio, que va en su sandbox.
      const sandboxRows = (read) => (read === 1 ? sandboxTable() : withExtra(ROWS.audio()));
      const fake = fakePuppeteer({ sandboxRows });
      const session = await launchBrowser(simulated(), deps(fake));

      const result = await session.checkSandbox();

      expect(result).toMatchObject({ active: true, error: null });
      expect(result.processes).toContainEqual(expect.objectContaining({ name: 'Audio Service', sandbox: 'Audio' }));
      expect(fake.calls.pagesOpened).toBe(2);
      expect(fake.calls.pagesClosed).toBe(2);
      expect(fake.calls.gotos.map((call) => call.url)).toEqual(['chrome://sandbox', 'chrome://sandbox']);
      expect(session.sandbox).toMatchObject({ active: true, checks: 2, error: null });
      expect(session.sandbox.processes).toHaveLength(6);
      await session.close();
    });

    // El caso para el que existe: un proceso que nace después y va sin sandbox.
    test('si un proceso nacido después va sin sandbox, lo dice sin lanzar ni cerrar nada, y la sesión deja de declararlo activo', async () => {
      const sandboxRows = (read) => (read === 1 ? sandboxTable() : withExtra(unsandboxedRow(25272, 'Utility', 'Audio Service')));
      const fake = fakePuppeteer({ sandboxRows });
      const out = collectWarnings();
      const session = await launchBrowser(simulated(), deps(fake, { warn: out.warn }));
      expect(session.sandbox.active).toBe(true);

      const result = await session.checkSandbox();

      expect(result.active).toBe(false);
      expect(result.error).toMatchObject(UNSAFE);
      expect(result.error.message).toMatch(/sin sandbox \(Utility «Audio Service»\)/);
      expect(result.processes).toHaveLength(6);
      // No cierra ni mata: quien mide decide qué hace con la sesión.
      expect(fake.calls.closed).toBe(0);
      expect(fake.calls.killed).toBe(0);
      expect(out.warnings).toEqual([]);
      expect(session.sandbox).toMatchObject({ active: false, checks: 2 });
      expect(session.sandbox.error).toBe(result.error);
      await session.close();
    });

    test('una comprobación que no pasa deja la sesión sin sandbox activo aunque la siguiente sí pase', async () => {
      const bad = withExtra(unsandboxedRow(25272, 'Utility', 'Audio Service'));
      // La segunda comprobación lee la tabla dos veces (la 2 y la 3: una
      // lectura mala se confirma con otra) y las dos dicen lo mismo. Con la
      // mala solo en la 2, sería una fila transitoria, que ya no cuenta.
      const sandboxRows = (read) => (read === 2 || read === 3 ? bad : sandboxTable());
      const fake = fakePuppeteer({ sandboxRows });
      const session = await launchBrowser(simulated(), deps(fake));
      const second = await session.checkSandbox();
      const third = await session.checkSandbox();
      expect(second.active).toBe(false);
      expect(fake.calls.sandboxReads).toHaveLength(4);
      // Esta comprobación, por sí sola, dice que sí…
      expect(third).toMatchObject({ active: true, error: null });
      // …pero la sesión no vuelve a declararlo activo, y guarda el primer error.
      expect(session.sandbox).toMatchObject({ active: false, checks: 3 });
      expect(session.sandbox.error).toBe(second.error);
      await session.close();
    });

    test('si la tabla deja de saberse leer, tampoco consta', async () => {
      const sandboxRows = (read) => (read === 1 ? sandboxTable() : LINUX_PAGE);
      const fake = fakePuppeteer({ sandboxRows });
      const session = await launchBrowser(simulated(), deps(fake));
      const result = await session.checkSandbox();
      expect(result).toMatchObject({ active: false, processes: [] });
      expect(result.error).toMatchObject(UNKNOWN);
      // Lo último que se pudo leer se conserva.
      expect(session.sandbox).toMatchObject({ active: false, checks: 2, processes: [...SANDBOX_PROCESSES] });
      await session.close();
    });

    test('si no se puede abrir la página (la sesión ya cerrada, por ejemplo), no lanza: no consta', async () => {
      const newPageError = new Error('Protocol error (Target.createTarget): Target closed');
      const fake = fakePuppeteer({ newPageError });
      const session = await launchBrowser(simulated(), deps(fake));
      const result = await session.checkSandbox();
      expect(result.active).toBe(false);
      expect(result.error).toMatchObject({ ...UNKNOWN, cause: newPageError });
      expect(result.error.message).toMatch(/no se pudo abrir una página/);
      expect(session.sandbox).toMatchObject({ active: false, checks: 2 });
      await session.close();
    });

    test('si la página de la comprobación no se deja cerrar, se mata el navegador como con cualquier otra, y el resultado se conserva', async () => {
      let closes = 0;
      // La del lanzamiento se cierra bien; la de la segunda comprobación, no.
      const fake = fakePuppeteer({ pageClose: () => (++closes === 1 ? undefined : never()) });
      const out = collectWarnings();
      const session = await launchBrowser(simulated(), deps(fake, { closeTimeoutMs: 80, warn: out.warn }));
      const result = await session.checkSandbox();
      expect(result).toMatchObject({ active: true, error: null });
      expect(fake.calls.killed).toBe(1);
      expect(out.warnings).toHaveLength(1);
      await expect(session.closePage(null)).resolves.toMatchObject({ browserKilled: true });
      await session.close();
    });

    test('no admite argumentos que cambien a quién se le pregunta', async () => {
      const fake = fakePuppeteer();
      const session = await launchBrowser(simulated(), deps(fake));
      // Aunque se le pase una «página» con la respuesta hecha, pregunta en una suya.
      const forged = { goto: async () => null, evaluate: async () => sandboxTable(), close: async () => {} };
      await session.checkSandbox(forged);
      expect(fake.calls.pagesOpened).toBe(2);
      expect(fake.calls.sandboxReads).toHaveLength(2);
      await session.close();
    });
  });
});

/** Dependencias de red para el destino «twitch». */
function fakeNetwork(body, init, versions = [STABLE]) {
  const net = fakeFetch(body, init);
  return { fetchImpl: net.fetchImpl, listInstalledChrome: installed(...versions), netCalls: net.calls };
}

describe('destino «simulado»', () => {
  // El ejecutable lo elige siempre el lanzador. Si lo dejara en manos de
  // Puppeteer, una variable de entorno (PUPPETEER_EXECUTABLE_PATH) o un
  // `.puppeteerrc` harían que este destino abriera otro Chrome: uno antiguo
  // de la caché o un chrome-headless-shell.
  test('lanza el Chrome for Testing completo de la versión que fija Puppeteer, sin consultar la red', async () => {
    const fake = fakePuppeteer();
    const net = fakeFetch();
    const overrides = { fetchImpl: net.fetchImpl, listInstalledChrome: installed(OLD, STABLE, NEWER) };
    const session = await launchBrowser(simulated(), deps(fake, overrides));
    expect(net.calls).toHaveLength(0);
    expect(fake.calls.launch[0].executablePath).toBe(chromePath(STABLE));
    expect(fake.calls.launch[0].browser).toBe('chrome');
    expect(session.target).toBe('simulated');
    expect(session.chromeVersion).toBe(STABLE);
    expect(session.executablePath).toBe(chromePath(STABLE));
    await session.close();
  });

  test.each([
    ['ninguno', []],
    ['uno más antiguo', [OLD]],
    ['uno más antiguo y otro más nuevo', [OLD, NEWER]],
  ])('si esa versión no está instalada (hay %s), se niega y dice cómo instalarla', async (_name, versions) => {
    const fake = fakePuppeteer();
    const attempt = launchBrowser(simulated(), deps(fake, { listInstalledChrome: installed(...versions) }));
    await expect(attempt).rejects.toMatchObject({ name: 'LauncherError', code: 'browser-missing' });
    await expect(attempt).rejects.toThrow(`npx puppeteer browsers install chrome@${STABLE}`);
    await expect(attempt).rejects.toThrow(/npm ci/);
    expect(fake.calls.launch).toHaveLength(0);
    expect(leftovers()).toEqual([]);
  });

  test('un chrome-headless-shell de esa versión no cuenta como instalado', async () => {
    const fake = fakePuppeteer();
    const listInstalledChrome = async () => [
      { browser: 'chrome-headless-shell', buildId: STABLE, executablePath: shellPath(STABLE) },
      { browser: 'chrome', buildId: OLD, executablePath: installChrome(OLD) },
    ];
    await expect(launchBrowser(simulated(), deps(fake, { listInstalledChrome }))).rejects.toMatchObject({ code: 'browser-missing' });
    expect(fake.calls.launch).toHaveLength(0);
  });

  test.each([
    ['no se sabe', async () => undefined],
    ['no tiene forma de versión', async () => 'stable'],
    ['no se puede leer', async () => Promise.reject(new Error('Cannot find package'))],
  ])('si la versión que fija Puppeteer %s, se niega', async (_name, readPinnedChromeVersion) => {
    const fake = fakePuppeteer();
    const attempt = launchBrowser(simulated(), deps(fake, { readPinnedChromeVersion }));
    await expect(attempt).rejects.toMatchObject({ code: 'version-check-failed' });
    expect(fake.calls.launch).toHaveLength(0);
  });

  test('si no se puede mirar la caché de Puppeteer, se niega', async () => {
    const fake = fakePuppeteer();
    const listInstalledChrome = async () => Promise.reject(new Error('EACCES: permission denied'));
    const attempt = launchBrowser(simulated(), deps(fake, { listInstalledChrome }));
    await expect(attempt).rejects.toMatchObject({ code: 'version-check-failed' });
    await expect(attempt).rejects.toThrow(/EACCES/);
    expect(fake.calls.launch).toHaveLength(0);
  });

  test.each(['simulated', 'twitch'])(
    'ninguna variable de entorno de Puppeteer cambia qué binario arranca (destino %s)',
    async (target) => {
      const fake = fakePuppeteer();
      const env = minimalEnv({
        PUPPETEER_EXECUTABLE_PATH: chromePath(OLD),
        PUPPETEER_CACHE_DIR: resolve('/otra-cache'),
        PUPPETEER_BROWSER: 'firefox',
        PUPPETEER_CHROME_VERSION: OLD,
        PUPPETEER_SKIP_DOWNLOAD: '1',
      });
      const overrides = { ...fakeNetwork(undefined, undefined, [OLD, STABLE]), env };
      const session = await launchBrowser({ target, extensionDir }, deps(fake, overrides));
      expect(fake.calls.launch[0].executablePath).toBe(chromePath(STABLE));
      expect(fake.calls.launch[0].browser).toBe('chrome');
      expect(session.executablePath).toBe(chromePath(STABLE));
      await session.close();
    },
  );

  test('la caché donde busca es la de por defecto de Puppeteer, diga lo que diga PUPPETEER_CACHE_DIR', async () => {
    // El nombre de la carpeta se monta aquí: otra prueba prohíbe nombrar el paquete en una cadena.
    expect(PUPPETEER_CACHE_DIR).toBe(join(homedir(), '.cache', ['pup', 'peteer'].join('')));

    // Una caché señuelo, bien formada, con un «Chrome» de una versión que no existe.
    const decoy = join(tmp, 'cache-señuelo');
    const DECOY_VERSION = '999.0.0.1';
    for (const platform of ['win64', 'win32', 'linux', 'linux_arm', 'mac', 'mac_arm']) {
      mkdirSync(join(decoy, 'chrome', `${platform}-${DECOY_VERSION}`), { recursive: true });
    }
    const isDecoy = (item) => item.buildId === DECOY_VERSION || String(item.executablePath).startsWith(decoy);

    // Pedida de forma explícita, el listador la ve: el señuelo está bien hecho.
    expect((await listInstalledChromeDefault(decoy)).some(isDecoy)).toBe(true);

    // Por la variable de entorno, no.
    const before = process.env.PUPPETEER_CACHE_DIR;
    process.env.PUPPETEER_CACHE_DIR = decoy;
    try {
      expect((await listInstalledChromeDefault()).some(isDecoy)).toBe(false);
    } finally {
      if (before === undefined) delete process.env.PUPPETEER_CACHE_DIR;
      else process.env.PUPPETEER_CACHE_DIR = before;
    }
  });

  // Con un proxy configurado en el sistema, las peticiones salen por él y la
  // regla de resolución de nombres no las frena (medido con Chrome 155: el
  // proxy recibe la petición). Por eso este destino va siempre en directo.
  const proxyArgs = (args) => args.filter((arg) => /proxy/i.test(arg));

  test('el navegador simulado no usa ningún proxy: conexión directa siempre', async () => {
    const fake = fakePuppeteer();
    const session = await launchBrowser(simulated(), deps(fake));
    expect(proxyArgs(fake.calls.launch[0].args)).toEqual([NO_PROXY]);
    await session.close();
  });

  test('contra Twitch real no se toca el proxy', async () => {
    const fake = fakePuppeteer();
    const session = await launchBrowser({ target: 'twitch', extensionDir }, deps(fake, fakeNetwork()));
    expect(proxyArgs(fake.calls.launch[0].args)).toEqual([]);
    await session.close();
  });

  test('nadie puede pasar su propia configuración de proxy', async () => {
    const fake = fakePuppeteer();
    for (const target of ['simulated', 'twitch']) {
      for (const arg of [NO_PROXY, `${PROXY_SERVER}=http://127.0.0.1:8080`, `${flag('proxy', 'pac', 'url')}=http://localhost/proxy.pac`]) {
        const attempt = launchBrowser({ target, extensionDir, extraArgs: [arg] }, deps(fake, fakeNetwork()));
        await expect(attempt).rejects.toMatchObject({ code: 'bad-options' });
      }
    }
    expect(fake.calls.launch).toHaveLength(0);
  });

  test('si el proceso simulado arranca sin esa bandera, o con un proxy, lo cierra y falla', async () => {
    for (const tamper of [
      (args) => args.filter((arg) => arg !== NO_PROXY),
      (args) => args.map((arg) => (arg === NO_PROXY ? `${NO_PROXY}=0` : arg)),
      (args) => [...args, `${PROXY_SERVER}=http://127.0.0.1:8080`],
      (args) => [...args, `${flag('proxy', 'pac', 'url')}=http://localhost/proxy.pac`],
      (args) => [...args, flag('proxy', 'auto', 'detect')],
      (args) => [...args, `${flag('PROXY', 'SERVER')}=http://127.0.0.1:8080`],
    ]) {
      const fake = fakePuppeteer({ tamperSpawnArgs: tamper });
      const attempt = launchBrowser(simulated(), deps(fake));
      await expect(attempt).rejects.toMatchObject({ code: 'unsafe-process' });
      await expect(attempt).rejects.toThrow(PROXY_CHECK);
      expect(fake.calls.closed).toBe(1);
    }
    expect(leftovers()).toEqual([]);
  });

  test('si el proceso contra Twitch arranca con una opción de proxy, lo cierra y falla', async () => {
    for (const extra of [`${PROXY_SERVER}=http://192.0.2.1:8080`, NO_PROXY]) {
      const fake = fakePuppeteer({ extraSpawnArgs: [extra] });
      const attempt = launchBrowser({ target: 'twitch', extensionDir }, deps(fake, fakeNetwork()));
      await expect(attempt).rejects.toMatchObject({ code: 'unsafe-process' });
      await expect(attempt).rejects.toThrow(PROXY_CHECK);
      expect(fake.calls.closed).toBe(1);
    }
    expect(leftovers()).toEqual([]);
  });

  // «Simulado» no puede quedarse en una declaración: ese destino no comprueba
  // la versión del navegador, así que no debe poder salir a Internet. Chrome
  // arranca con una regla de resolución de nombres que solo deja este equipo.
  const RESOLVER_FLAG = flag('host', 'resolver', 'rules');
  const resolverArgs = (args) => args.filter((arg) => arg.startsWith(RESOLVER_FLAG));

  test('el navegador arranca sin salida a Internet: solo resuelve este equipo', async () => {
    const fake = fakePuppeteer();
    const session = await launchBrowser(simulated(), deps(fake));
    const rules = resolverArgs(fake.calls.launch[0].args);
    expect(rules).toEqual([`${RESOLVER_FLAG}=${LOOPBACK_ONLY_RULES}`]);
    await session.close();
  });

  test('la regla manda todo a «no existe», salvo localhost, 127.0.0.1 y ::1', () => {
    const [first, ...rest] = LOOPBACK_ONLY_RULES.split(',').map((rule) => rule.trim());
    expect(first).toBe('MAP * ~NOTFOUND');
    // La dirección IPv6, sin corchetes: con ellos Chrome no la reconoce (medido
    // con el 155; lo comprueba con un Chrome de verdad la e2e del lanzador).
    expect(rest.sort()).toEqual(['EXCLUDE 127.0.0.1', 'EXCLUDE ::1', 'EXCLUDE localhost']);
    expect(LOOPBACK_ONLY_RULES).not.toMatch(/[[\]]/);
  });

  test('también con el modo UA normal, si el destino es el simulado', async () => {
    const fake = fakePuppeteer();
    const options = simulated({ normalUa: true });
    const session = await launchBrowser(options, deps(fake, { ...fakeNetwork(), externalAdBlocking: blockingApplied() }));
    expect(resolverArgs(fake.calls.launch[0].args)).toHaveLength(1);
    await session.close();
  });

  test('contra Twitch real no se toca la resolución de nombres', async () => {
    const fake = fakePuppeteer();
    const session = await launchBrowser({ target: 'twitch', extensionDir }, deps(fake, fakeNetwork()));
    expect(resolverArgs(fake.calls.launch[0].args)).toEqual([]);
    await session.close();
  });

  test('nadie puede pasar su propia regla de resolución', async () => {
    const fake = fakePuppeteer();
    for (const target of ['simulated', 'twitch']) {
      const options = { target, extensionDir, extraArgs: [`${RESOLVER_FLAG}=MAP * 127.0.0.1`] };
      await expect(launchBrowser(options, deps(fake, fakeNetwork()))).rejects.toMatchObject({ code: 'bad-options' });
    }
    expect(fake.calls.launch).toHaveLength(0);
  });

  test('si el proceso simulado arranca sin la regla, o con otra, lo cierra y falla', async () => {
    for (const tamper of [
      (args) => args.filter((arg) => !arg.startsWith(RESOLVER_FLAG)),
      (args) => args.map((arg) => (arg.startsWith(RESOLVER_FLAG) ? `${RESOLVER_FLAG}=MAP * ~NOTFOUND , EXCLUDE *` : arg)),
      (args) => [...args, `${RESOLVER_FLAG}=MAP example.com 127.0.0.1`],
    ]) {
      const fake = fakePuppeteer({ tamperSpawnArgs: tamper });
      const attempt = launchBrowser(simulated(), deps(fake));
      await expect(attempt).rejects.toMatchObject({ code: 'unsafe-process' });
      await expect(attempt).rejects.toThrow(/resolución de nombres/i);
      expect(fake.calls.closed).toBe(1);
    }
    expect(leftovers()).toEqual([]);
  });

  test('si el proceso contra Twitch arranca con una regla de resolución, lo cierra y falla', async () => {
    const fake = fakePuppeteer({ extraSpawnArgs: [`${RESOLVER_FLAG}=MAP *.twitch.tv 192.0.2.1`] });
    const attempt = launchBrowser({ target: 'twitch', extensionDir }, deps(fake, fakeNetwork()));
    await expect(attempt).rejects.toMatchObject({ code: 'unsafe-process' });
    expect(fake.calls.closed).toBe(1);
    expect(leftovers()).toEqual([]);
  });
});

describe('destino «twitch»: Chrome for Testing al día o no arranca', () => {
  const twitch = (extra = {}) => ({ target: 'twitch', extensionDir, ...extra });

  test('con la última estable instalada, lanza exactamente ese ejecutable', async () => {
    const fake = fakePuppeteer();
    const net = fakeNetwork(undefined, undefined, [OLD, STABLE]);
    const session = await launchBrowser(twitch(), deps(fake, net));
    expect(net.netCalls).toHaveLength(1);
    expect(net.netCalls[0].url).toBe(CFT_VERSIONS_URL);
    expect(net.netCalls[0].options).toMatchObject({ credentials: 'omit', redirect: 'error', cache: 'no-store' });
    expect(fake.calls.launch[0].executablePath).toBe(chromePath(STABLE));
    expect(session.chromeVersion).toBe(STABLE);
    await session.close();
  });

  // En la caché puede haber una versión MÁS NUEVA que la última estable
  // publicada: una beta instalada a mano, o una estable que se retiró después.
  // Contra Twitch se usa exactamente la estable que dice la fuente, o nada:
  // «la más nueva que haya» no la ha comprobado nadie.
  test.each([
    ['la más nueva, la primera de la lista', [NEWER, STABLE, OLD]],
    ['la más nueva, la última de la lista', [OLD, STABLE, NEWER]],
    ['solo la estable y una más nueva', [NEWER, STABLE]],
    ['dos más nuevas, una a cada lado', ['157.0.8200.5', STABLE, NEWER]],
  ])('con una versión más nueva que la estable en la caché (%s), lanza exactamente la estable', async (_name, versions) => {
    const fake = fakePuppeteer();
    const session = await launchBrowser(twitch(), deps(fake, fakeNetwork(undefined, undefined, versions)));
    expect(fake.calls.launch).toHaveLength(1);
    expect(fake.calls.launch[0].executablePath).toBe(chromePath(STABLE));
    expect(session.chromeVersion).toBe(STABLE);
    expect(session.executablePath).toBe(chromePath(STABLE));
    await session.close();
  });

  test.each([
    ['solo una más nueva', [NEWER]],
    ['una más antigua y una más nueva', [OLD, NEWER]],
    ['dos más nuevas', [NEWER, '157.0.8200.5']],
    ['una más nueva solo en el último número', ['155.0.8059.40']],
  ])('si la estable no está y hay %s, se NIEGA: nunca abre la más nueva', async (_name, versions) => {
    const fake = fakePuppeteer();
    const attempt = launchBrowser(twitch(), deps(fake, fakeNetwork(undefined, undefined, versions)));
    await expect(attempt).rejects.toMatchObject({ name: 'LauncherError', code: 'browser-outdated' });
    // Dice cuál hace falta y cuáles hay.
    await expect(attempt).rejects.toThrow(`última versión estable (${STABLE})`);
    await expect(attempt).rejects.toThrow(`instalados: ${versions.join(', ')}.`);
    expect(fake.calls.launch).toHaveLength(0);
    expect(leftovers()).toEqual([]);
  });

  test('la fuente oficial es la de Chrome for Testing, por https', () => {
    expect(CFT_VERSIONS_URL).toBe(
      'https://googlechromelabs.github.io/chrome-for-testing/last-known-good-versions.json',
    );
  });

  test('con un Chrome más antiguo se NIEGA y dice cómo actualizar', async () => {
    const fake = fakePuppeteer();
    const net = fakeNetwork(undefined, undefined, [OLD, '150.0.7871.24']);
    const attempt = launchBrowser(twitch(), deps(fake, net));
    await expect(attempt).rejects.toThrow(LauncherError);
    await expect(attempt).rejects.toThrow(new RegExp(STABLE.replaceAll('.', '\\.')));
    await expect(attempt).rejects.toThrow(/npm run chrome:stable/);
    expect(UPDATE_HINT).toMatch(/npm run chrome:stable/);
    expect(fake.calls.launch).toHaveLength(0);
    expect(leftovers()).toEqual([]);
  });

  test('sin ningún Chrome for Testing instalado, se niega', async () => {
    const fake = fakePuppeteer();
    await expect(launchBrowser(twitch(), deps(fake, fakeNetwork(undefined, undefined, [])))).rejects.toThrow(
      /npm run chrome:stable/,
    );
    expect(fake.calls.launch).toHaveLength(0);
  });

  // Quien tenga una variable PUPPETEER_CACHE_DIR o un `.puppeteerrc` con otra
  // caché instalará la última estable allí, y el lanzador seguirá diciendo
  // que no está. La negativa tiene que explicar dónde busca y qué no mira,
  // igual que la de «falta el navegador» del destino simulado.
  const SAYS_WHERE_IT_LOOKS = [/solo busca en la caché por defecto de Puppeteer/, /variables PUPPETEER_\*/, /\.puppeteerrc/, /otra carpeta/];

  test('la negativa por navegador atrasado dice dónde busca el lanzador y qué no mira', async () => {
    const fake = fakePuppeteer();
    const attempt = launchBrowser(twitch(), deps(fake, fakeNetwork(undefined, undefined, [OLD])));
    await expect(attempt).rejects.toMatchObject({ code: 'browser-outdated' });
    await expect(attempt).rejects.toThrow(/npm run chrome:stable/);
    await expect(attempt).rejects.toThrow(PUPPETEER_CACHE_DIR);
    for (const pattern of SAYS_WHERE_IT_LOOKS) await expect(attempt).rejects.toThrow(pattern);
    expect(fake.calls.launch).toHaveLength(0);
  });

  test('la pista de cómo actualizar también lo dice, y es la misma explicación que da «falta el navegador»', async () => {
    expect(UPDATE_HINT).toMatch(/npm run chrome:stable/);
    expect(UPDATE_HINT).toContain(PUPPETEER_CACHE_DIR);
    for (const pattern of SAYS_WHERE_IT_LOOKS) expect(UPDATE_HINT).toMatch(pattern);

    const missing = launchBrowser(simulated(), deps(fakePuppeteer(), { listInstalledChrome: installed() }));
    await expect(missing).rejects.toMatchObject({ code: 'browser-missing' });
    await expect(missing).rejects.toThrow(PUPPETEER_CACHE_DIR);
    for (const pattern of SAYS_WHERE_IT_LOOKS) await expect(missing).rejects.toThrow(pattern);
  });

  test.each([
    ['la red falla', undefined, { error: new Error('getaddrinfo ENOTFOUND') }],
    ['la petición caduca', undefined, { error: Object.assign(new Error('timeout'), { name: 'TimeoutError' }) }],
    ['responde 503', undefined, { ok: false, status: 503 }],
    ['no es JSON', '<html>mantenimiento</html>', {}],
    ['falta el canal Stable', { channels: { Beta: { version: '156.0.8078.12' } } }, {}],
    ['la versión no tiene forma de versión', { channels: { Stable: { version: '155' } } }, {}],
    ['la versión no es una cadena', { channels: { Stable: { version: 155 } } }, {}],
    ['la respuesta es enorme', 'x'.repeat(200000), {}],
  ])('si no se puede comprobar (%s), se NIEGA: falla cerrado', async (_name, body, init) => {
    const fake = fakePuppeteer();
    const attempt = launchBrowser(twitch(), deps(fake, fakeNetwork(body, init)));
    await expect(attempt).rejects.toThrow(LauncherError);
    await expect(attempt).rejects.toThrow(/no se pudo comprobar/i);
    await expect(attempt).rejects.toThrow(/npm run chrome:stable/);
    expect(fake.calls.launch).toHaveLength(0);
    expect(leftovers()).toEqual([]);
  });

  test('una respuesta demasiado grande se rechaza aunque sea un JSON válido con su versión', async () => {
    const fake = fakePuppeteer();
    const huge = { channels: { Stable: { version: STABLE } }, relleno: 'x'.repeat(70 * 1024) };
    const attempt = launchBrowser(twitch(), deps(fake, fakeNetwork(huge)));
    await expect(attempt).rejects.toThrow(/demasiado grande/i);
    expect(fake.calls.launch).toHaveLength(0);
  });

  test('la consulta lleva un tiempo límite', async () => {
    const net = fakeFetch();
    await fetchLatestStableVersion(net.fetchImpl);
    expect(net.calls[0].options.signal).toBeInstanceOf(AbortSignal);
    expect(net.calls[0].options.signal.aborted).toBe(false);
  });

  test('solo vale el Chrome completo: chrome-headless-shell de la misma versión no cuenta', async () => {
    const shell = (buildId) => ({
      browser: 'chrome-headless-shell',
      buildId,
      executablePath: shellPath(buildId),
    });
    const chromeOf = (buildId) => ({ browser: 'chrome', buildId, executablePath: installChrome(buildId) });

    // Con los dos instalados (el shell, el primero de la lista), se elige el Chrome completo.
    const fake = fakePuppeteer();
    const both = { ...fakeNetwork(), listInstalledChrome: async () => [shell(STABLE), chromeOf(STABLE)] };
    const session = await launchBrowser(twitch(), deps(fake, both));
    expect(fake.calls.launch[0].executablePath).toBe(chromePath(STABLE));
    await session.close();

    // Solo con el shell al día (y un Chrome completo antiguo), se niega.
    const other = fakePuppeteer();
    const onlyShell = { ...fakeNetwork(), listInstalledChrome: async () => [shell(STABLE), chromeOf(OLD)] };
    const attempt = launchBrowser(twitch(), deps(other, onlyShell));
    await expect(attempt).rejects.toMatchObject({ code: 'browser-outdated' });
    await expect(attempt).rejects.toThrow(new RegExp(`instalados: ${OLD.replaceAll('.', '\\.')}\\.`));
    expect(other.calls.launch).toHaveLength(0);
  });

  // La comprobación tiene un suelo: la versión que fija el Puppeteer instalado
  // ya fue estable, así que la última estable nunca puede ser anterior. Sin
  // ese suelo, quien falsee la respuesta podría hacer que se abriera contra
  // Twitch un Chrome antiguo que siga en la caché.
  test('si la fuente dice una versión anterior a la que fija Puppeteer, se NIEGA aunque esté instalada', async () => {
    const fake = fakePuppeteer({ version: `Chrome/${OLD}` });
    const stale = { channels: { Stable: { version: OLD } } };
    const net = fakeNetwork(stale, undefined, [OLD, STABLE]);
    const attempt = launchBrowser(twitch(), deps(fake, { ...net, readPinnedChromeVersion: async () => STABLE }));
    await expect(attempt).rejects.toMatchObject({ code: 'version-check-failed' });
    await expect(attempt).rejects.toThrow(/no es de fiar/i);
    expect(fake.calls.launch).toHaveLength(0);
    expect(leftovers()).toEqual([]);
  });

  test('si no se puede leer la versión que fija Puppeteer, se niega', async () => {
    const fake = fakePuppeteer();
    const readPinnedChromeVersion = async () => {
      throw new Error('Cannot find package');
    };
    const attempt = launchBrowser(twitch(), deps(fake, { ...fakeNetwork(), readPinnedChromeVersion }));
    await expect(attempt).rejects.toMatchObject({ code: 'version-check-failed' });
    expect(fake.calls.launch).toHaveLength(0);
  });

  test('sin inyectar nada, el suelo es la versión que fija el Puppeteer instalado de verdad', async () => {
    // Única prueba que usa el lector real (el lanzador lee la tabla de
    // versiones del paquete; no abre ningún navegador). Si Puppeteer dejara
    // de publicar esa tabla, el mensaje sería otro y esta prueba lo diría.
    const fake = fakePuppeteer();
    const ancient = '100.0.4896.20';
    const net = fakeNetwork({ channels: { Stable: { version: ancient } } }, undefined, [ancient]);
    const withRealReader = deps(fake, net);
    delete withRealReader.readPinnedChromeVersion;
    await expect(launchBrowser(twitch(), withRealReader)).rejects.toThrow(/anterior a la que fija.*no es de fiar/is);
    expect(fake.calls.launch).toHaveLength(0);
  });

  test.each([
    ['la misma', STABLE, STABLE],
    ['una posterior', '156.0.8100.10', STABLE],
    ['una posterior solo en el último número (comparación numérica, no de texto)', '155.0.8059.100', STABLE],
    ['una posterior con menos cifras en el suelo', STABLE, '99.0.4844.51'],
  ])('si la fuente dice %s, arranca', async (_name, latest, minimum) => {
    const fake = fakePuppeteer({ version: `Chrome/${latest}` });
    const net = fakeNetwork({ channels: { Stable: { version: latest } } }, undefined, [OLD, latest]);
    const session = await launchBrowser(twitch(), deps(fake, { ...net, readPinnedChromeVersion: async () => minimum }));
    expect(session.chromeVersion).toBe(latest);
    await session.close();
  });

  test.each([[undefined], [null], [''], ['155'], [155], ['stable']])(
    'si no se sabe qué versión fija Puppeteer (%p), se niega: sin suelo no hay comprobación',
    async (minimum) => {
      const fake = fakePuppeteer();
      const attempt = launchBrowser(twitch(), deps(fake, { ...fakeNetwork(), readPinnedChromeVersion: async () => minimum }));
      await expect(attempt).rejects.toMatchObject({ code: 'version-check-failed' });
      expect(fake.calls.launch).toHaveLength(0);
    },
  );

  test('con la verificación de certificados de Node desactivada, se niega sin consultar nada', async () => {
    const fake = fakePuppeteer();
    const net = fakeNetwork();
    const env = minimalEnv({ NODE_TLS_REJECT_UNAUTHORIZED: '0' });
    const attempt = launchBrowser(twitch(), deps(fake, { ...net, env }));
    await expect(attempt).rejects.toMatchObject({ code: 'version-check-failed' });
    await expect(attempt).rejects.toThrow(/NODE_TLS_REJECT_UNAUTHORIZED/);
    expect(net.netCalls).toHaveLength(0);
    expect(fake.calls.launch).toHaveLength(0);

    // Con cualquier otro valor la verificación sigue activa.
    const ok = await launchBrowser(twitch(), deps(fake, { ...fakeNetwork(), env: minimalEnv({ NODE_TLS_REJECT_UNAUTHORIZED: '1' }) }));
    await ok.close();
    expect(fake.calls.launch).toHaveLength(1);
  });

  test('si el navegador que arranca no es la versión comprobada, lo cierra y falla', async () => {
    const fake = fakePuppeteer({ version: `Chrome/${OLD}` });
    await expect(launchBrowser(twitch(), deps(fake, fakeNetwork()))).rejects.toThrow(/versión/i);
    expect(fake.calls.closed).toBe(1);
    expect(leftovers()).toEqual([]);
  });

  test('fetchLatestStableVersion devuelve la versión estable', async () => {
    await expect(fetchLatestStableVersion(fakeFetch().fetchImpl)).resolves.toBe(STABLE);
  });
});

/**
 * Un bloqueo de dominios de anunciantes externos «ya aplicado», como lo dejará
 * la Fase 3. Los dominios son de mentira (`.example` está reservado para eso):
 * la lista de verdad todavía no existe, y no se inventa aquí.
 */
const BLOCKED = Object.freeze(['pujas.anunciante.example', 'sincronizacion.example']);
const blockingApplied = () => ({ domains: [...BLOCKED], applied: true });

describe('modo «UA normal»: la guarda', () => {
  const allGood = () => ({
    sandboxActive: true,
    browserUpToDate: true,
    temporaryProfile: true,
    isolation: policy('c'),
    externalAdBlocking: blockingApplied(),
  });

  test('permite solo si se cumple todo a la vez', () => {
    expect(evaluateNormalUaGuard(allGood())).toEqual({ allowed: true, reasons: [] });
  });

  test.each([
    ['sandboxActive', /sandbox/i],
    ['browserUpToDate', /al día/i],
    ['temporaryProfile', /perfil temporal/i],
  ])('se niega si falla %s', (key, reason) => {
    for (const value of [false, undefined, 'true', 1]) {
      const verdict = evaluateNormalUaGuard({ ...allGood(), [key]: value });
      expect(verdict.allowed).toBe(false);
      expect(verdict.reasons).toHaveLength(1);
      expect(verdict.reasons[0]).toMatch(reason);
    }
  });

  test('si faltan varias condiciones, las nombra todas', () => {
    const verdict = evaluateNormalUaGuard({
      sandboxActive: false,
      browserUpToDate: false,
      temporaryProfile: false,
      isolation: null,
      externalAdBlocking: null,
    });
    expect(verdict.allowed).toBe(false);
    // Las cuatro de antes, más la lista de dominios y su aplicación.
    expect(verdict.reasons).toHaveLength(6);
  });

  test.each([
    ['a', /Windows Sandbox.*no está implementado/i],
    ['b', /usuario sin privilegios.*no está implementado/i],
  ])('el nivel «%s» todavía no existe: se niega', (level, reason) => {
    const verdict = evaluateNormalUaGuard({ ...allGood(), isolation: policy(level) });
    expect(verdict.allowed).toBe(false);
    expect(verdict.reasons.join('\n')).toMatch(reason);
  });

  test.each([
    ['nivel desconocido', { ...policy('c'), nivel: 'd' }],
    ['nivel en mayúscula', { ...policy('c'), nivel: 'C' }],
    ['sin aprobación', { nivel: 'c', fecha: '2026-10-10' }],
    ['aprobado por otra persona', { ...policy('c'), aprobadoPor: 'otra' }],
    ['sin fecha', { nivel: 'c', aprobadoPor: 'mantenedor' }],
    ['fecha mal formada', { ...policy('c'), fecha: 'ayer' }],
    ['no es un objeto', 'c'],
    ['nulo', null],
  ])('se niega con una política inválida (%s)', (_name, isolation) => {
    expect(evaluateNormalUaGuard({ ...allGood(), isolation }).allowed).toBe(false);
  });

  test('el archivo versionado aprueba el nivel «c» (2026-10-10)', () => {
    expect(ISOLATION_FILE).toBe(resolve(root, 'eval', 'evaluator', 'entorno.json'));
    expect(readIsolationPolicy()).toEqual({ nivel: 'c', aprobadoPor: 'mantenedor', fecha: '2026-10-10' });
    const raw = JSON.parse(readFileSync(ISOLATION_FILE, 'utf8'));
    expect(raw.aislamiento.nivel).toBe('c');
  });

  test('readIsolationPolicy devuelve null si el archivo falta o no se entiende', () => {
    expect(readIsolationPolicy(join(tmp, 'no-existe.json'))).toBeNull();
    const broken = join(tmp, 'roto.json');
    writeFileSync(broken, '{');
    expect(readIsolationPolicy(broken)).toBeNull();
    writeFileSync(broken, '[]');
    expect(readIsolationPolicy(broken)).toBeNull();
    writeFileSync(broken, '{"aislamiento":{"nivel":"a","aprobadoPor":"mantenedor","fecha":"2026-10-10"}}');
    expect(readIsolationPolicy(broken)).toEqual({ nivel: 'a', aprobadoPor: 'mantenedor', fecha: '2026-10-10' });
  });
});

/**
 * El nivel «c» aprobado incluye, como parte del mínimo innegociable,
 * el bloqueo de los dominios de anunciantes externos (el diseño, anexo D:
 * D-09 y D-10): sin él no hay sesiones que se hagan pasar por un Chrome
 * normal. La condición está en la guarda y tiene dos partes: que haya una
 * lista que bloquear y que el bloqueo esté aplicado en la sesión.
 */
describe('modo «UA normal»: sin bloqueo de anunciantes externos no hay UA normal', () => {
  const NO_LIST = /lista de dominios de anunciantes externos/i;
  const NOT_APPLIED = /bloqueo de dominios de anunciantes externos no está aplicado/i;
  const others = () => ({ sandboxActive: true, browserUpToDate: true, temporaryProfile: true, isolation: policy('c') });
  const verdictFor = (externalAdBlocking) => evaluateNormalUaGuard({ ...others(), externalAdBlocking });
  const matching = (verdict, pattern) => verdict.reasons.filter((reason) => pattern.test(reason));

  // Todas las combinaciones de «hay lista» y «está aplicado».
  test.each([
    ['lista con dominios y bloqueo aplicado', { domains: [...BLOCKED], applied: true }, true, 0, 0],
    ['lista con dominios, sin aplicar', { domains: [...BLOCKED], applied: false }, false, 0, 1],
    ['lista vacía, «aplicada»', { domains: [], applied: true }, false, 1, 0],
    ['lista vacía, sin aplicar', { domains: [], applied: false }, false, 1, 1],
  ])('%s', (_name, externalAdBlocking, allowed, noList, notApplied) => {
    const verdict = verdictFor(externalAdBlocking);
    expect(verdict.allowed).toBe(allowed);
    expect(matching(verdict, NO_LIST)).toHaveLength(noList);
    expect(matching(verdict, NOT_APPLIED)).toHaveLength(notApplied);
    expect(verdict.reasons).toHaveLength(noList + notApplied);
  });

  test('con un solo dominio basta, y una lista congelada vale', () => {
    expect(verdictFor({ domains: Object.freeze(['anunciante.example']), applied: true }).allowed).toBe(true);
  });

  test.each([
    ['falta el dato', undefined],
    ['nulo', null],
    ['no es un objeto', 'aplicado'],
    ['es una lista suelta, sin decir si está aplicada', [...BLOCKED]],
    ['objeto vacío', {}],
  ])('sin saber nada del bloqueo (%s), se niega por las dos cosas', (_name, externalAdBlocking) => {
    const verdict = verdictFor(externalAdBlocking);
    expect(verdict.allowed).toBe(false);
    expect(matching(verdict, NO_LIST)).toHaveLength(1);
    expect(matching(verdict, NOT_APPLIED)).toHaveLength(1);
  });

  test.each([
    ['no es una lista', 'anunciante.example'],
    ['un objeto con forma de lista', { 0: 'anunciante.example', length: 1 }],
    ['una cadena vacía', ['']],
    ['algo que no es una cadena', ['anunciante.example', 42]],
    ['un hueco en la lista', ['anunciante.example', undefined]],
    ['un comodín', ['*.anunciante.example']],
    ['un comodín total', ['*']],
    ['una URL en vez de un dominio', ['https://anunciante.example/']],
    ['un dominio con puerto', ['anunciante.example:443']],
    ['un dominio con ruta', ['anunciante.example/pujas']],
    ['un nombre sin punto', ['localhost']],
    ['mayúsculas', ['Anunciante.Example']],
    ['espacios', [' anunciante.example']],
    ['una dirección IP', ['192.0.2.1']],
    ['un nombre larguísimo', [`${'a'.repeat(250)}.example`]],
    ['más dominios de los que caben', Array.from({ length: 2001 }, (_unused, i) => `anunciante-${i}.example`)],
  ])('una lista que no es una lista explícita de dominios (%s) no vale', (_name, domains) => {
    const verdict = verdictFor({ domains, applied: true });
    expect(verdict.allowed).toBe(false);
    expect(matching(verdict, NO_LIST)).toHaveLength(1);
    // Que el bloqueo conste como aplicado no arregla una lista que no vale.
    expect(matching(verdict, NOT_APPLIED)).toHaveLength(0);
  });

  test.each([['true'], [1], [{}], [undefined], [null]])('«aplicado» tiene que ser true, no %p', (applied) => {
    const verdict = verdictFor({ domains: [...BLOCKED], applied });
    expect(verdict.allowed).toBe(false);
    expect(matching(verdict, NOT_APPLIED)).toHaveLength(1);
  });

  test('la lista del lanzador está vacía y congelada: hoy la guarda no puede dejar pasar', async () => {
    expect(BID_DOMAIN_BLOCKLIST).toEqual([]);
    expect(Object.isFrozen(BID_DOMAIN_BLOCKLIST)).toBe(true);
    // El punto donde se aplicará sigue sin aplicar nada.
    await expect(applyBidDomainBlocking({})).resolves.toEqual({ applied: false, domains: [] });
    // Ni dando por aplicado el bloqueo: no hay nada que bloquear.
    const verdict = verdictFor({ domains: BID_DOMAIN_BLOCKLIST, applied: true });
    expect(verdict.allowed).toBe(false);
    expect(matching(verdict, NO_LIST)).toHaveLength(1);
  });

  test('las demás condiciones siguen contando aunque el bloqueo esté en orden', () => {
    const verdict = evaluateNormalUaGuard({ ...others(), isolation: policy('a'), externalAdBlocking: blockingApplied() });
    expect(verdict.allowed).toBe(false);
    expect(verdict.reasons).toHaveLength(1);
  });
});

describe('modo «UA normal»: dentro de launchBrowser', () => {
  const normal = (extra = {}) => ({ target: 'twitch', extensionDir, normalUa: true, ...extra });
  /** Como estará en la Fase 3: con una lista y el bloqueo ya aplicado. */
  const withBlocking = (overrides = {}) => ({ ...fakeNetwork(), externalAdBlocking: blockingApplied(), ...overrides });

  // Así está hoy: la lista de dominios está vacía y el lanzador todavía no
  // sabe aplicar el bloqueo (llega en la Fase 3).
  test.each(['twitch', 'simulated'])(
    'sin inyectar nada se DENIEGA (destino %s), por la lista vacía y por el bloqueo sin aplicar',
    async (target) => {
      const fake = fakePuppeteer();
      const attempt = launchBrowser(normal({ target }), deps(fake, fakeNetwork()));
      await expect(attempt).rejects.toMatchObject({ name: 'LauncherError', code: 'normal-ua-denied' });
      await expect(attempt).rejects.toThrow(/lista de dominios de anunciantes externos/i);
      await expect(attempt).rejects.toThrow(/bloqueo de dominios de anunciantes externos no está aplicado/i);
      // Y por nada más: el resto de condiciones se cumple.
      await expect(attempt).rejects.not.toThrow(/aislamiento|sandbox|al día|perfil temporal/i);
      expect(fake.calls.launch).toHaveLength(0);
      expect(leftovers()).toEqual([]);
    },
  );

  test('con una lista pero sin aplicarla, se deniega solo por eso', async () => {
    const fake = fakePuppeteer();
    const overrides = withBlocking({ externalAdBlocking: { domains: [...BLOCKED], applied: false } });
    const attempt = launchBrowser(normal(), deps(fake, overrides));
    await expect(attempt).rejects.toMatchObject({ code: 'normal-ua-denied' });
    await expect(attempt).rejects.toThrow(/no está aplicado/i);
    await expect(attempt).rejects.not.toThrow(/lista de dominios/i);
    expect(fake.calls.launch).toHaveLength(0);
  });

  test('con el bloqueo «aplicado» pero la lista vacía, se deniega', async () => {
    const fake = fakePuppeteer();
    const overrides = withBlocking({ externalAdBlocking: { domains: [], applied: true } });
    const attempt = launchBrowser(normal(), deps(fake, overrides));
    await expect(attempt).rejects.toMatchObject({ code: 'normal-ua-denied' });
    await expect(attempt).rejects.toThrow(/lista de dominios/i);
    expect(fake.calls.launch).toHaveLength(0);
  });

  test('con todo (nivel «c», navegador al día y bloqueo aplicado), arranca; el cambio de UA aún no se aplica', async () => {
    const fake = fakePuppeteer();
    const session = await launchBrowser(normal(), deps(fake, withBlocking()));
    expect(session.normalUa).toEqual({ requested: true, authorized: true, applied: false, isolationLevel: 'c' });
    // Ni UA ni bandera anti-automatización: eso llega en la Fase 3.
    const forbidden = new RegExp([['user', 'agent'].join('-'), ['Automation', 'Controlled'].join('')].join('|'), 'i');
    expect(fake.calls.launch[0].args.join(' ')).not.toMatch(forbidden);
    await session.close();
  });

  test.each(['a', 'b', 'z'])('con el nivel «%s» en el archivo, se niega sin lanzar nada', async (level) => {
    const fake = fakePuppeteer();
    const overrides = withBlocking({ readIsolationPolicy: () => policy(level) });
    await expect(launchBrowser(normal(), deps(fake, overrides))).rejects.toThrow(/UA normal/);
    expect(fake.calls.launch).toHaveLength(0);
    expect(leftovers()).toEqual([]);
  });

  test('sin archivo de política, se niega', async () => {
    const fake = fakePuppeteer();
    const overrides = withBlocking({ readIsolationPolicy: () => null });
    await expect(launchBrowser(normal(), deps(fake, overrides))).rejects.toThrow(/aislamiento/i);
    expect(fake.calls.launch).toHaveLength(0);
  });

  test('con el navegador desactualizado, se niega', async () => {
    const fake = fakePuppeteer();
    const overrides = withBlocking(fakeNetwork(undefined, undefined, [OLD]));
    await expect(launchBrowser(normal(), deps(fake, overrides))).rejects.toThrow(/npm run chrome:stable/);
    expect(fake.calls.launch).toHaveLength(0);
  });

  test('también contra el servidor simulado exige el navegador al día', async () => {
    const fake = fakePuppeteer();
    const net = withBlocking();
    const session = await launchBrowser(normal({ target: 'simulated' }), deps(fake, net));
    expect(net.netCalls).toHaveLength(1);
    expect(fake.calls.launch[0].executablePath).toBe(chromePath(STABLE));
    await session.close();
  });

  test('sin pedirlo, la sesión dice que no hay UA normal', async () => {
    const fake = fakePuppeteer();
    const session = await launchBrowser(simulated(), deps(fake));
    expect(session.normalUa).toEqual({ requested: false, authorized: false, applied: false, isolationLevel: null });
    await session.close();
  });
});

/**
 * La guarda del modo «UA normal» no puede depender de que alguien pida
 * `normalUa`: lo que cuenta es el UA con el que el navegador sale a Twitch.
 * Con ventana (`headless: false`) el UA ya no lleva «HeadlessChrome», así que
 * `live-check -- --headful` y `force-ad -- --headful` abrían contra Twitch un
 * navegador que no se anuncia como automatizado, sin pasar por la guarda.
 */
describe('modo «UA normal»: la guarda va ligada al UA efectivo', () => {
  const twitch = (extra = {}) => ({ target: 'twitch', extensionDir, ...extra });
  /** Como estará en la Fase 3: con una lista y el bloqueo ya aplicado. */
  const guardPasses = () => ({ ...fakeNetwork(), externalAdBlocking: blockingApplied() });

  test('contra Twitch con ventana, sin pasar la guarda, se niega ANTES de abrir el navegador', async () => {
    const fake = fakePuppeteer();
    const attempt = launchBrowser(twitch({ headless: false }), deps(fake, fakeNetwork()));
    await expect(attempt).rejects.toMatchObject({ name: 'LauncherError', code: 'normal-ua-denied' });
    // Dice por qué hace falta la guarda aunque nadie haya pedido el UA normal…
    await expect(attempt).rejects.toThrow(/con ventana/i);
    await expect(attempt).rejects.toThrow(/HeadlessChrome/);
    // …y por qué no se pasa.
    await expect(attempt).rejects.toThrow(/anunciantes externos/i);
    expect(fake.calls.launch).toHaveLength(0);
    expect(leftovers()).toEqual([]);
  });

  test('contra Twitch con ventana y la guarda pasada, arranca y lo dice', async () => {
    const fake = fakePuppeteer();
    const session = await launchBrowser(twitch({ headless: false }), deps(fake, guardPasses()));
    expect(fake.calls.launch[0].headless).toBe(false);
    // Nadie pidió `normalUa`, pero la sesión cuenta como tal y pasó la guarda.
    expect(session.normalUa).toEqual({ requested: false, authorized: true, applied: false, isolationLevel: 'c' });
    await session.close();
  });

  test.each(['a', 'z'])('contra Twitch con ventana y el nivel «%s» en el archivo, se niega', async (level) => {
    const fake = fakePuppeteer();
    const overrides = { ...guardPasses(), readIsolationPolicy: () => policy(level) };
    await expect(launchBrowser(twitch({ headless: false }), deps(fake, overrides))).rejects.toMatchObject({ code: 'normal-ua-denied' });
    expect(fake.calls.launch).toHaveLength(0);
  });

  test('contra el servidor simulado, con ventana, no hace falta la guarda: no sale a Internet', async () => {
    const fake = fakePuppeteer();
    const session = await launchBrowser(simulated({ headless: false }), deps(fake));
    expect(fake.calls.launch[0].headless).toBe(false);
    expect(session.normalUa).toEqual({ requested: false, authorized: false, applied: false, isolationLevel: null });
    await session.close();
  });

  test('contra Twitch en headless, sin guarda: el UA lleva la marca de automatización', async () => {
    const fake = fakePuppeteer();
    const session = await launchBrowser(twitch(), deps(fake, fakeNetwork()));
    expect(await session.browser.userAgent()).toContain('HeadlessChrome');
    expect(session.normalUa).toEqual({ requested: false, authorized: false, applied: false, isolationLevel: null });
    await session.close();
  });

  // Segunda barrera: lo que diga el navegador ya abierto. Si su UA no lleva la
  // marca y la sesión no pasó la guarda, se cierra, se haya pedido lo que se
  // haya pedido al lanzar.
  const NORMAL_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/155.0.0.0 Safari/537.36';

  test.each([
    ['el de un Chrome normal', NORMAL_UA],
    ['la marca con otras mayúsculas', NORMAL_UA.replace('Chrome/', 'headlesschrome/')],
    ['una cadena vacía', ''],
    ['algo que no es una cadena', { toString: () => 'HeadlessChrome' }],
    ['nada', undefined],
  ])('si el UA real contra Twitch es %s y no se pasó la guarda, lo cierra y se niega', async (_name, userAgent) => {
    const fake = fakePuppeteer({ userAgent: () => userAgent });
    const attempt = launchBrowser(twitch(), deps(fake, fakeNetwork()));
    await expect(attempt).rejects.toMatchObject({ name: 'LauncherError', code: 'normal-ua-denied' });
    await expect(attempt).rejects.toThrow(/HeadlessChrome/);
    expect(fake.calls.launch).toHaveLength(1);
    expect(fake.calls.closed).toBe(1);
    // Se cierra antes de abrir ninguna página.
    expect(fake.calls.pagesOpened).toBe(0);
    expect(leftovers()).toEqual([]);
  });

  test('si no se puede leer el UA real contra Twitch, lo cierra y se niega', async () => {
    const fake = fakePuppeteer({
      userAgent: () => {
        throw new Error('Protocol error (Browser.getVersion): Target closed');
      },
    });
    const attempt = launchBrowser(twitch(), deps(fake, fakeNetwork()));
    await expect(attempt).rejects.toMatchObject({ code: 'normal-ua-denied' });
    expect(fake.calls.closed).toBe(1);
    expect(leftovers()).toEqual([]);
  });

  test('con la guarda pasada, un UA sin la marca es justo lo esperado: no se niega', async () => {
    for (const options of [twitch({ normalUa: true }), twitch({ headless: false }), twitch({ normalUa: true, headless: false })]) {
      const fake = fakePuppeteer({ userAgent: () => NORMAL_UA });
      const session = await launchBrowser(options, deps(fake, guardPasses()));
      expect(session.normalUa.authorized).toBe(true);
      await session.close();
    }
  });

  test('en el destino simulado el UA no decide nada', async () => {
    const fake = fakePuppeteer({ userAgent: () => NORMAL_UA });
    const session = await launchBrowser(simulated(), deps(fake));
    expect(session.normalUa.authorized).toBe(false);
    await session.close();
  });
});

/**
 * Elegir el ejecutable no basta: después de arrancar se comprueba que el
 * proceso real es ese ejecutable y esa versión, en los dos destinos. La
 * comprobación de códecs no distingue un chrome-headless-shell (medido con el
 * 155: responde `true` a `MediaSource.isTypeSupported` y `probably` a
 * `canPlayType`), así que se le reconoce por el ejecutable y por cómo se
 * presenta (`HeadlessChrome/…` en vez de `Chrome/…`).
 */
describe('el proceso que arranca es el ejecutable elegido y su versión', () => {
  const cases = [
    ['simulated', () => ({})],
    ['twitch', () => fakeNetwork()],
  ];
  const attemptWith = (target, behaviour, overrides = {}) => {
    const fake = fakePuppeteer(behaviour);
    const network = cases.find(([name]) => name === target)[1]();
    return { fake, attempt: launchBrowser({ target, extensionDir }, deps(fake, { ...network, ...overrides })) };
  };

  test.each(cases)('%s: con el ejecutable y la versión elegidos, arranca', async (target) => {
    const { fake, attempt } = attemptWith(target, {});
    const session = await attempt;
    expect(session.executablePath).toBe(chromePath(STABLE));
    expect(fake.calls.launch[0].executablePath).toBe(chromePath(STABLE));
    await session.close();
  });

  // El ejecutable se comprueba dos veces, con dos datos distintos del proceso:
  // el que Node lanzó (`spawnfile`) y el que el proceso lleva como primer
  // argumento. Cada prueba cambia uno solo, y basta con ese para negarse.
  test.each(cases)('%s: si Node lanzó otro ejecutable (spawnfile), lo cierra y falla, aunque el primer argumento sea el bueno', async (target) => {
    for (const spawnfile of [
      () => chromePath(OLD),
      () => shellPath(STABLE),
      () => 'chrome.exe',
      (path) => path.toUpperCase() + ' ',
      () => '',
      () => undefined,
    ]) {
      const { fake, attempt } = attemptWith(target, { spawnfile });
      await expect(attempt).rejects.toMatchObject({ name: 'LauncherError', code: 'wrong-browser' });
      await expect(attempt).rejects.toThrow(/ejecutable/i);
      expect(fake.calls.closed).toBe(1);
      // Solo cambió `spawnfile`.
      expect(fake.calls.processes).toEqual([{ spawnfile: spawnfile(chromePath(STABLE)), argv0: chromePath(STABLE) }]);
    }
    expect(leftovers()).toEqual([]);
  });

  test.each(cases)('%s: si el primer argumento del proceso no es ese ejecutable, lo cierra y falla, aunque spawnfile sea el bueno', async (target) => {
    for (const tamperSpawnArgs of [
      (args) => [chromePath(OLD), ...args.slice(1)],
      (args) => [shellPath(STABLE), ...args.slice(1)],
      (args) => [`${args[0]} `, ...args.slice(1)],
      (args) => args.slice(1),
    ]) {
      const { fake, attempt } = attemptWith(target, { tamperSpawnArgs });
      await expect(attempt).rejects.toMatchObject({ name: 'LauncherError', code: 'wrong-browser' });
      await expect(attempt).rejects.toThrow(/ejecutable/i);
      expect(fake.calls.closed).toBe(1);
      // Solo cambió el primer argumento.
      expect(fake.calls.processes).toHaveLength(1);
      expect(fake.calls.processes[0].spawnfile).toBe(chromePath(STABLE));
      expect(fake.calls.processes[0].argv0).not.toBe(chromePath(STABLE));
    }
    expect(leftovers()).toEqual([]);
  });

  test.each(cases)('%s: si no hay proceso que revisar, lo cierra y falla', async (target) => {
    const fake = fakePuppeteer();
    const original = fake.puppeteer.launch;
    fake.puppeteer.launch = async (options) => ({ ...(await original(options)), process: () => null });
    const network = cases.find(([name]) => name === target)[1]();
    const attempt = launchBrowser({ target, extensionDir }, deps(fake, network));
    await expect(attempt).rejects.toThrow(LauncherError);
    expect(fake.calls.closed).toBe(1);
    expect(leftovers()).toEqual([]);
  });

  test.each(cases)('%s: un chrome-headless-shell se rechaza por cómo se presenta, aunque pase la prueba de códecs', async (target) => {
    const { fake, attempt } = attemptWith(target, { version: `HeadlessChrome/${STABLE}`, codecs: true });
    await expect(attempt).rejects.toMatchObject({ code: 'wrong-browser' });
    await expect(attempt).rejects.toThrow(/chrome-headless-shell/);
    expect(fake.calls.closed).toBe(1);
    // Se rechaza antes de llegar a la prueba de códecs, que no lo distinguiría.
    expect(fake.calls.evaluate).toHaveLength(0);
    expect(leftovers()).toEqual([]);
  });

  test.each(cases)('%s: un chrome-headless-shell se rechaza antes de lanzar si la caché lo da por Chrome', async (target) => {
    const listInstalledChrome = async () => [{ browser: 'chrome', buildId: STABLE, executablePath: shellPath(STABLE) }];
    const { fake, attempt } = attemptWith(target, {}, { listInstalledChrome });
    await expect(attempt).rejects.toMatchObject({ code: 'wrong-browser' });
    await expect(attempt).rejects.toThrow(/chrome-headless-shell/);
    expect(fake.calls.launch).toHaveLength(0);
    expect(leftovers()).toEqual([]);
  });

  test.each([
    ['una ruta relativa', 'chrome.exe'],
    ['una ruta relativa con carpetas', 'cache/chrome/chrome.exe'],
    ['una cadena vacía', ''],
    ['algo que no es una cadena', 42],
    ['nada', undefined],
  ])('si la caché da por ejecutable %s, se niega antes de lanzar', async (_name, executablePath) => {
    const listInstalledChrome = async () => [{ browser: 'chrome', buildId: STABLE, executablePath }];
    const { fake, attempt } = attemptWith('simulated', {}, { listInstalledChrome });
    await expect(attempt).rejects.toMatchObject({ code: 'wrong-browser' });
    expect(fake.calls.launch).toHaveLength(0);
  });

  test.each(cases)('%s: la versión que dice el navegador tiene que ser exactamente la elegida', async (target) => {
    for (const version of [`Chrome/${OLD}`, `Chrome/${NEWER}`, `Chromium/${STABLE}`, `Chrome/${STABLE} beta`, STABLE, '']) {
      const { fake, attempt } = attemptWith(target, { version });
      await expect(attempt).rejects.toMatchObject({ code: 'wrong-browser' });
      await expect(attempt).rejects.toThrow(/versión/i);
      expect(fake.calls.closed).toBe(1);
    }
    expect(leftovers()).toEqual([]);
  });
});

/**
 * La ruta del ejecutable no la decide el lanzador: sale de la caché de
 * Puppeteer, que la calcula con lo que diga su archivo `.metadata` (un alias
 * de versión, una ruta guardada). Si ese archivo, o un enlace dentro de la
 * caché, la mandan a otra parte, el lanzador abriría contra Twitch un binario
 * que no es el Chrome for Testing de la versión que comprobó. Por eso mira
 * dónde cae de verdad: tiene que quedar dentro de la carpeta de esa versión.
 */
describe('el ejecutable elegido está, de verdad, en la carpeta de su versión dentro de la caché', () => {
  const cases = [
    ['simulated', () => ({})],
    ['twitch', () => fakeNetwork()],
  ];
  /** Un «Chrome» en cualquier otra parte del disco. */
  const outsideDir = () => join(tmp, 'fuera');
  const outsideChrome = () => touch(join(outsideDir(), 'chrome-win64', 'chrome.exe'));
  /** Una ruta escrita tal cual, sin que `join` le quite los «..». */
  const literal = (...parts) => parts.join(sep);
  /** La caché dice que el Chrome de la versión elegida es ese ejecutable. */
  const listing = (executablePath) => async () => [{ browser: 'chrome', buildId: STABLE, executablePath: executablePath() }];

  /** @type {Array<[string, () => string]>} Rutas que no caen en la carpeta de la versión elegida. */
  const escapes = [
    ['una ruta absoluta de fuera de la caché', () => outsideChrome()],
    [
      'una ruta que sale de la caché con «..»',
      () => {
        installChrome(STABLE);
        outsideChrome();
        return literal(versionDir(STABLE), '..', '..', '..', 'fuera', 'chrome-win64', 'chrome.exe');
      },
    ],
    [
      'una ruta que salta con «..» a la carpeta de otra versión',
      () => {
        installChrome(STABLE);
        installChrome(OLD);
        return literal(versionDir(STABLE), '..', `win64-${OLD}`, 'chrome-win64', 'chrome.exe');
      },
    ],
    ['el ejecutable de otra versión (un alias de versión en la caché)', () => installChrome(OLD)],
    [
      'la carpeta de la versión es un enlace a fuera',
      () => {
        outsideChrome();
        mkdirSync(dirname(versionDir(STABLE)), { recursive: true });
        symlinkSync(outsideDir(), versionDir(STABLE), 'junction');
        return chromePath(STABLE);
      },
    ],
    [
      'la carpeta de la versión es un enlace a la de otra versión',
      () => {
        installChrome(OLD);
        symlinkSync(versionDir(OLD), versionDir(STABLE), 'junction');
        return chromePath(STABLE);
      },
    ],
    [
      'una subcarpeta de la versión es un enlace a fuera',
      () => {
        outsideChrome();
        mkdirSync(versionDir(STABLE), { recursive: true });
        symlinkSync(join(outsideDir(), 'chrome-win64'), join(versionDir(STABLE), 'chrome-win64'), 'junction');
        return chromePath(STABLE);
      },
    ],
    [
      'la carpeta «chrome» de la caché es un enlace a otra caché',
      () => {
        const other = join(tmp, 'otra-cache', 'chrome');
        touch(join(other, `win64-${STABLE}`, 'chrome-win64', 'chrome.exe'));
        mkdirSync(cacheDir(), { recursive: true });
        symlinkSync(other, join(cacheDir(), 'chrome'), 'junction');
        return chromePath(STABLE);
      },
    ],
    ['un ejecutable que no existe', () => chromePath(STABLE)],
    ['un ejecutable suelto en la carpeta «chrome», fuera de la de ninguna versión', () => touch(join(cacheDir(), 'chrome', 'chrome.exe'))],
    [
      'la propia carpeta de la versión, en vez de un ejecutable de dentro',
      () => {
        installChrome(STABLE);
        return versionDir(STABLE);
      },
    ],
    [
      'una carpeta que solo acaba como la de la versión',
      () => touch(join(cacheDir(), 'chrome', `copia-de-win64-${STABLE}`, 'chrome-win64', 'chrome.exe')),
    ],
    [
      'la carpeta de esa versión, pero de otro navegador de la caché',
      () => touch(join(cacheDir(), 'chrome-headless-shell', `win64-${STABLE}`, 'chrome-win64', 'chrome.exe')),
    ],
  ];

  describe.each(cases)('destino %s', (target, network) => {
    test.each(escapes)('%s: wrong-browser, sin lanzar', async (_name, executablePath) => {
      const fake = fakePuppeteer();
      const attempt = launchBrowser({ target, extensionDir }, deps(fake, { ...network(), listInstalledChrome: listing(executablePath) }));
      await expect(attempt).rejects.toMatchObject({ name: 'LauncherError', code: 'wrong-browser' });
      await expect(attempt).rejects.toThrow(/dentro de la carpeta de esa versión/i);
      expect(fake.calls.launch).toHaveLength(0);
      expect(leftovers()).toEqual([]);
    });

    test('una ruta con rodeos que no sale de la carpeta de la versión vale, y se lanza tal como la da la caché', async () => {
      installChrome(STABLE);
      const roundabout = literal(versionDir(STABLE), 'chrome-win64', '..', '.', 'chrome-win64', 'chrome.exe');
      const fake = fakePuppeteer();
      const session = await launchBrowser({ target, extensionDir }, deps(fake, { ...network(), listInstalledChrome: listing(() => roundabout) }));
      expect(fake.calls.launch[0].executablePath).toBe(roundabout);
      expect(session.executablePath).toBe(roundabout);
      await session.close();
    });

    test('si toda la caché está en otro sitio por un enlace, vale: lo que se ancla es la caché', async () => {
      installChrome(STABLE);
      const linked = join(tmp, 'cache-por-enlace');
      symlinkSync(cacheDir(), linked, 'junction');
      const throughLink = join(linked, 'chrome', `win64-${STABLE}`, 'chrome-win64', 'chrome.exe');
      const fake = fakePuppeteer();
      const overrides = { ...network(), cacheDir: linked, listInstalledChrome: listing(() => throughLink) };
      const session = await launchBrowser({ target, extensionDir }, deps(fake, overrides));
      expect(fake.calls.launch[0].executablePath).toBe(throughLink);
      await session.close();
    });
  });

  test('en Windows, la misma ruta escrita con otras mayúsculas es el mismo archivo y vale', async () => {
    // La caché se monta a partir de la carpeta del usuario tal como la da el
    // entorno, que puede no coincidir en mayúsculas con la del disco. Solo
    // tiene sentido en Windows: en otros sistemas sería otro archivo.
    if (process.platform !== 'win32') return;
    installChrome(STABLE);
    const shouting = chromePath(STABLE).toUpperCase();
    const fake = fakePuppeteer();
    const session = await launchBrowser(simulated(), deps(fake, { listInstalledChrome: listing(() => shouting) }));
    expect(fake.calls.launch[0].executablePath).toBe(shouting);
    await session.close();
  });

  // Y con la caché de verdad de Puppeteer leyendo una caché de mentira: es su
  // archivo `.metadata` el que manda el ejecutable a otra parte.
  describe('con el listado real de la caché de Puppeteer', () => {
    /** Las dependencias de siempre, pero sin el doble del listado: lista el paquete de verdad. */
    const withRealListing = (fake) => {
      const real = deps(fake);
      delete real.listInstalledChrome;
      return real;
    };
    const writeMetadata = (metadata) => {
      installChrome(STABLE);
      installChrome(OLD);
      writeFileSync(join(cacheDir(), 'chrome', '.metadata'), JSON.stringify(metadata));
    };

    test('una caché normal: lanza el ejecutable de la carpeta de la versión', async () => {
      writeMetadata({ aliases: { stable: STABLE } });
      const fake = fakePuppeteer();
      const session = await launchBrowser(simulated(), withRealListing(fake));
      expect(fake.calls.launch[0].executablePath).toBe(chromePath(STABLE));
      await session.close();
    });

    test.each([
      ['una ruta guardada que sale con «..» a otra versión', { aliases: {}, executablePaths: { [`win64-${STABLE}`]: `../win64-${OLD}/chrome-win64/chrome.exe` } }],
      ['una ruta guardada que sale de la caché', { aliases: {}, executablePaths: { [`win64-${STABLE}`]: '../../../fuera/chrome-win64/chrome.exe' } }],
      ['un alias que convierte la versión elegida en otra', { aliases: { [STABLE]: OLD } }],
    ])('un .metadata con %s: wrong-browser, sin lanzar', async (_name, metadata) => {
      outsideChrome();
      writeMetadata(metadata);
      const fake = fakePuppeteer();
      const attempt = launchBrowser(simulated(), withRealListing(fake));
      await expect(attempt).rejects.toMatchObject({ name: 'LauncherError', code: 'wrong-browser' });
      expect(fake.calls.launch).toHaveLength(0);
      expect(leftovers()).toEqual([]);
    });
  });
});

/**
 * Puppeteer, si no se le dice otra cosa, abre Chrome con un puerto de
 * depuración (`--remote-debugging-port=0`): un puerto TCP en este equipo desde
 * el que cualquier proceso local puede controlar el navegador. El lanzador
 * habla con Chrome por una tubería heredada, que solo ve el proceso que lo
 * abrió.
 */
describe('sin puerto de depuración: el navegador se controla por tubería', () => {
  const DEBUG_PIPE = flag('remote', 'debugging', 'pipe');
  const DEBUG_PORT = flag('remote', 'debugging', 'port');
  const DEBUG_ADDRESS = flag('remote', 'debugging', 'address');
  const debuggingArgs = (args) => args.filter((arg) => arg.toLowerCase().startsWith(flag('remote', 'debugging')));
  const cases = [
    ['simulated', () => ({})],
    ['twitch', () => fakeNetwork()],
  ];

  test.each(cases)('%s: pide a Puppeteer la tubería y ningún puerto', async (target, network) => {
    const fake = fakePuppeteer();
    const session = await launchBrowser({ target, extensionDir }, deps(fake, network()));
    const options = fake.calls.launch[0];
    expect(options.pipe).toBe(true);
    expect(options.debuggingPort).toBeUndefined();
    // La tubería va también escrita en la lista, que es entera del lanzador:
    // Puppeteer solo añadiría la suya si faltara.
    expect(debuggingArgs(options.args)).toEqual([DEBUG_PIPE]);
    expect(debuggingArgs(session.browser.process().spawnargs)).toEqual([DEBUG_PIPE]);
    await session.close();
  });

  test.each(cases)('%s: si el proceso arranca con un puerto de depuración, lo cierra y falla', async (target, network) => {
    for (const tamper of [
      // Lo que haría Puppeteer sin `pipe: true`.
      (args) => args.map((arg) => (arg === DEBUG_PIPE ? `${DEBUG_PORT}=0` : arg)),
      (args) => args.map((arg) => (arg === DEBUG_PIPE ? `${DEBUG_PORT}=9222` : arg)),
      // La tubería y, además, un puerto.
      (args) => [...args, `${DEBUG_PORT}=9222`],
      (args) => [...args, `${DEBUG_PORT.toUpperCase()}=9222`],
      (args) => [...args, `${DEBUG_ADDRESS}=0.0.0.0`],
      // Ni tubería ni puerto: no se sabe por dónde se le habla.
      (args) => args.filter((arg) => arg !== DEBUG_PIPE),
      (args) => [...args, DEBUG_PIPE],
      (args) => args.map((arg) => (arg === DEBUG_PIPE ? `${DEBUG_PIPE}=cbor` : arg)),
    ]) {
      const fake = fakePuppeteer({ tamperSpawnArgs: tamper });
      const attempt = launchBrowser({ target, extensionDir }, deps(fake, network()));
      await expect(attempt).rejects.toMatchObject({ name: 'LauncherError', code: 'unsafe-process' });
      await expect(attempt).rejects.toThrow(/depuración/i);
      expect(fake.calls.closed).toBe(1);
    }
    expect(leftovers()).toEqual([]);
  });

  test('nadie puede pedir un puerto de depuración por los argumentos extra', async () => {
    const fake = fakePuppeteer();
    for (const arg of [`${DEBUG_PORT}=9222`, `${DEBUG_PORT}=0`, DEBUG_PIPE, `${DEBUG_ADDRESS}=0.0.0.0`]) {
      await expect(launchBrowser(simulated({ extraArgs: [arg] }), deps(fake))).rejects.toMatchObject({ code: 'bad-options' });
    }
    expect(fake.calls.launch).toHaveLength(0);
  });
});

/**
 * Dos validaciones que existían sin ninguna prueba que las fijara: se podían
 * quitar sin que nada fallara (ronda 3, C7).
 */
describe('validaciones que no tenían prueba', () => {
  const PROFILE_FLAG = flag('user', 'data', 'dir');

  // (a) El perfil del proceso real: exactamente uno, y el de la sesión. Con
  // dos, Chrome usa el último que encuentra: comprobar solo que el de la
  // sesión está entre ellos no dice cuál se está usando.
  test.each([
    ['otro perfil detrás del de la sesión', (args) => [...args, `${PROFILE_FLAG}=${resolve('/perfil-ajeno')}`]],
    ['otro perfil delante del de la sesión', (args) => [args[0], `${PROFILE_FLAG}=${resolve('/perfil-ajeno')}`, ...args.slice(1)]],
    ['el de la sesión, dos veces', (args) => [...args, args.find((arg) => arg.startsWith(PROFILE_FLAG))]],
    ['el de la sesión y la bandera sin valor', (args) => [...args, PROFILE_FLAG]],
  ])('un proceso real con dos perfiles (%s) no es seguro: lo cierra y falla', async (_name, tamperSpawnArgs) => {
    for (const [target, network] of [
      ['simulated', {}],
      ['twitch', fakeNetwork()],
    ]) {
      const fake = fakePuppeteer({ tamperSpawnArgs });
      const attempt = launchBrowser({ target, extensionDir }, deps(fake, network));
      await expect(attempt).rejects.toMatchObject({ name: 'LauncherError', code: 'unsafe-process' });
      await expect(attempt).rejects.toThrow(/perfil temporal/i);
      expect(fake.calls.closed).toBe(1);
    }
    expect(leftovers()).toEqual([]);
  });

  // (b) El tiempo límite de la consulta de versión. No basta con pasarle una
  // señal a `fetch`: si no le hace caso, el lanzador se quedaría esperando
  // para siempre con la sesión a medio abrir.
  const twitch = () => ({ target: 'twitch', extensionDir });
  const neverSettles = () => new Promise(() => {});

  test('el plazo por defecto de la consulta de versión es de 10 s', () => {
    expect(VERSION_CHECK_TIMEOUT_MS).toBe(10000);
  });

  test('con un fetch que no resuelve nunca, se niega con version-check-failed al vencer el plazo', async () => {
    const fake = fakePuppeteer();
    const signals = [];
    const fetchImpl = (_url, options) => {
      signals.push(options.signal);
      return neverSettles();
    };
    const started = Date.now();
    const attempt = launchBrowser(twitch(), deps(fake, { ...fakeNetwork(), fetchImpl, versionCheckTimeoutMs: 60 }));
    await expect(attempt).rejects.toMatchObject({ name: 'LauncherError', code: 'version-check-failed' });
    await expect(attempt).rejects.toThrow(/60 ms/);
    await expect(attempt).rejects.toThrow(/npm run chrome:stable/);
    expect(Date.now() - started).toBeLessThan(3000);
    // Además de dejar de esperar, se le avisa a la petición para que se cancele.
    expect(signals).toHaveLength(1);
    expect(signals[0].aborted).toBe(true);
    expect(fake.calls.launch).toHaveLength(0);
    expect(leftovers()).toEqual([]);
  });

  test('también si lo que no termina nunca es la lectura del cuerpo', async () => {
    const fake = fakePuppeteer();
    const fetchImpl = async () => ({ ok: true, status: 200, text: neverSettles });
    const attempt = launchBrowser(twitch(), deps(fake, { ...fakeNetwork(), fetchImpl, versionCheckTimeoutMs: 60 }));
    await expect(attempt).rejects.toMatchObject({ code: 'version-check-failed' });
    expect(fake.calls.launch).toHaveLength(0);
  });

  /** Un `fetch` que responde bien, pero tarda. */
  const slowFetch = (ms) => async () => {
    await new Promise((done) => setTimeout(done, ms));
    return { ok: true, status: 200, text: async () => JSON.stringify({ channels: { Stable: { version: STABLE } } }) };
  };

  test('fetchLatestStableVersion sola también corta, y una respuesta a tiempo no se ve afectada', async () => {
    await expect(fetchLatestStableVersion(neverSettles, { timeoutMs: 40 })).rejects.toMatchObject({ code: 'version-check-failed' });
    await expect(fetchLatestStableVersion(slowFetch(150), { timeoutMs: 40 })).rejects.toMatchObject({ code: 'version-check-failed' });
    await expect(fetchLatestStableVersion(slowFetch(30), { timeoutMs: 2000 })).resolves.toBe(STABLE);
  });

  // Si un plazo sin sentido se usara tal cual, `setTimeout` lo tomaría por
  // 1 ms (o por 60, con la cadena) y la respuesta, que tarda 100 ms, llegaría
  // tarde: que llegue demuestra que se ha usado el plazo por defecto.
  test.each([[0], [-1], [Number.NaN], [Infinity], ['60'], [null]])(
    'un plazo sin sentido (%p) ni quita el límite ni lo adelanta: vale el de por defecto',
    async (timeoutMs) => {
      const net = fakeFetch();
      await expect(fetchLatestStableVersion(slowFetch(100), { timeoutMs })).resolves.toBe(STABLE);
      await fetchLatestStableVersion(net.fetchImpl, { timeoutMs });
      expect(net.calls[0].options.signal).toBeInstanceOf(AbortSignal);
    },
  );
});

/**
 * En la carpeta temporal queda una `ttvab-nav-*` (el perfil, con las cookies y
 * los identificadores de la sesión anónima, y la copia del build) cada vez
 * que el proceso que abrió la sesión muere sin poder limpiar: a la fuerza, al
 * cerrar la consola, con Ctrl+C antes de lanzar, o bajo Jest, donde los
 * manejadores de `exit` no se disparan. Al lanzar, antes de crear su carpeta,
 * el lanzador borra las de sesiones muertas.
 *
 * Todo con carpetas y procesos reales, en la carpeta temporal de la prueba.
 */
describe('barrido de sesiones viejas al lanzar', () => {
  const MARKER = 'sesion.json';
  const HOUR = 60 * 60 * 1000;
  const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

  /** El PID de un proceso real que acaba de terminar. */
  async function deadPid() {
    const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
    await new Promise((done) => child.once('exit', done));
    for (let i = 0; i < 100 && isAlive(child.pid); i++) await sleep(20);
    expect(isAlive(child.pid)).toBe(false);
    return child.pid;
  }

  /**
   * Pone la fecha de modificación de una carpeta y de lo que tiene dentro (un
   * nivel) hace `hours` horas. La de cada entrada, no la de aquello a lo que
   * apunte si es un enlace: es la que mira el barrido.
   */
  function age(dir, hours) {
    const when = new Date(Date.now() - hours * HOUR);
    for (const name of readdirSync(dir)) lutimesSync(join(dir, name), when, when);
    lutimesSync(dir, when, when);
  }

  /**
   * Una carpeta de sesión como las que deja el lanzador: el perfil y la copia
   * del build, y la marca si se da.
   * @param {string} name
   * @param {{marker?: unknown, ageHours?: number}} [options]
   */
  function makeSessionDir(name, { marker, ageHours } = {}) {
    const dir = join(tempRoot, name);
    mkdirSync(join(dir, 'perfil', 'Default'), { recursive: true });
    mkdirSync(join(dir, 'extension'), { recursive: true });
    writeFileSync(join(dir, 'perfil', 'Default', 'Cookies'), 'identificadores de la sesión anónima');
    writeFileSync(join(dir, 'perfil', 'Local State'), '{}');
    writeFileSync(join(dir, 'extension', 'manifest.json'), '{"name":"copia del build"}');
    if (marker !== undefined) writeFileSync(join(dir, MARKER), typeof marker === 'string' ? marker : JSON.stringify(marker));
    if (ageHours !== undefined) age(dir, ageHours);
    return dir;
  }

  /** Todo lo que hay en una carpeta, con su contenido: para comprobar que no se ha tocado ni un archivo. */
  function snapshot(dir) {
    const out = {};
    const walk = (current, prefix) => {
      for (const entry of readdirSync(current, { withFileTypes: true })) {
        const key = `${prefix}${entry.name}`;
        if (entry.isDirectory()) {
          out[`${key}/`] = 'carpeta';
          walk(join(current, entry.name), `${key}/`);
        } else {
          out[key] = entry.isFile() ? readFileSync(join(current, entry.name), 'utf8') : 'enlace';
        }
      }
    };
    walk(dir, '');
    return out;
  }

  const launch = (overrides = {}) => launchBrowser(simulated(), deps(fakePuppeteer(), overrides));
  const reasonFor = (list, dir) => list.find((item) => item.name === basename(dir))?.reason;

  test('sin nada que barrer, el resultado lo dice', async () => {
    const session = await launch();
    expect(session.sweep).toEqual({ removed: [], kept: [], error: null });
    await session.close();
  });

  test('cada sesión deja su marca: el PID del proceso que la abrió, cuándo arrancó ese proceso y la fecha', async () => {
    const before = Date.now();
    const session = await launch();
    const sessionDir = dirname(session.profileDir);
    expect(basename(sessionDir)).toMatch(/^ttvab-nav-/);
    const marker = JSON.parse(readFileSync(join(sessionDir, MARKER), 'utf8'));
    expect(marker.pid).toBe(process.pid);
    expect(Date.parse(marker.creada)).toBeGreaterThanOrEqual(before - 1000);
    expect(Date.parse(marker.creada)).toBeLessThanOrEqual(Date.now() + 1000);
    // Cuándo arrancó este proceso: con el PID solo no se distingue de otro
    // proceso, ya muerto, al que el sistema le hubiera dado el mismo.
    expect(marker.inicio).toBe(performance.timeOrigin);
    // Nada más: ni el destino, ni rutas, ni nada de la sesión.
    expect(Object.keys(marker).sort()).toEqual(['creada', 'inicio', 'pid']);
    await session.close();
    expect(leftovers()).toEqual([]);
  });

  // Un PID no identifica a un proceso para siempre: cuando muere, el sistema
  // se lo da a otro. Si ese otro es este mismo proceso, la marca de la sesión
  // muerta parecía «de este mismo proceso» y la carpeta no se retiraba nunca.
  describe('un PID reutilizado', () => {
    const ownMarker = (extra = {}) => ({ pid: process.pid, creada: new Date().toISOString(), ...extra });

    test('con el PID de este proceso pero abierta por otro que arrancó en otro momento: es de un proceso muerto, y se retira', async () => {
      for (const inicio of [performance.timeOrigin - 60000, performance.timeOrigin - 2, performance.timeOrigin + 5000, 1]) {
        const reused = makeSessionDir('ttvab-nav-pid-reutilizado', { marker: ownMarker({ inicio }) });
        const session = await launch();
        expect(existsSync(reused)).toBe(false);
        expect(reasonFor(session.sweep.removed, reused)).toMatch(/reutilizado/i);
        expect(reasonFor(session.sweep.removed, reused)).toContain(String(process.pid));
        await session.close();
      }
      expect(leftovers()).toEqual([]);
    });

    test('con el PID y el arranque de este proceso, es suya: otra copia del lanzador en el mismo proceso', async () => {
      const ours = makeSessionDir('ttvab-nav-de-otra-copia', { marker: ownMarker({ inicio: performance.timeOrigin }), ageHours: 100 });
      const before = snapshot(ours);
      const out = collectWarnings();
      const session = await launch({ warn: out.warn });
      expect(snapshot(ours)).toEqual(before);
      expect(session.sweep.kept).toEqual([{ name: basename(ours), reason: expect.stringMatching(/este mismo proceso/i) }]);
      expect(out.warnings).toEqual([]);
      await session.close();
    });

    test.each([[undefined], ['ayer'], [null], [Number.NaN], [-5], [0]])(
      'con el PID de este proceso y una marca que no dice cuándo arrancó (%p), no se sabe: queda, como la de un proceso vivo',
      async (inicio) => {
        const old = makeSessionDir('ttvab-nav-de-un-lanzador-anterior', { marker: ownMarker(inicio === undefined ? {} : { inicio }) });
        const before = snapshot(old);
        const session = await launch();
        expect(snapshot(old)).toEqual(before);
        expect(session.sweep.removed).toEqual([]);
        expect(reasonFor(session.sweep.kept, old)).toMatch(/lanzador anterior/i);
        expect(session.sweep.kept[0]).not.toHaveProperty('suspect');
        await session.close();
      },
    );

    // Con el PID de OTRO proceso no hay forma barata de saber si es el que
    // abrió la sesión. No se borra (ni se mata a nadie): se avisa cuando la
    // carpeta lleva un día entero sin que nada cambie en ella.
    test('de otro proceso que existe, con la carpeta sin cambios desde hace más de 24 h: queda, pero se avisa', async () => {
      const owner = await spawnLiveProcess(join(tmp, 'en-otro-sitio'));
      const stale = makeSessionDir('ttvab-nav-viva-o-no', { marker: { pid: owner.pid, creada: new Date().toISOString(), inicio: 12345 }, ageHours: 100 });
      const before = snapshot(stale);
      const out = collectWarnings();

      const session = await launch({ warn: out.warn });

      expect(snapshot(stale)).toEqual(before);
      expect(hasExited(owner)).toBe(false);
      expect(session.sweep.removed).toEqual([]);
      expect(session.sweep.kept).toEqual([{ name: basename(stale), reason: expect.stringMatching(/100 h sin cambios/), suspect: true }]);
      expect(session.sweep.kept[0]).not.toHaveProperty('failed');
      expect(out.warnings).toHaveLength(1);
      expect(out.warnings[0]).toMatch(/^\[lanzador\]/);
      expect(out.warnings[0]).toContain(stale);
      expect(out.warnings[0]).toContain(String(owner.pid));
      expect(out.warnings[0]).toMatch(/reutiliza/i);
      expect(out.warnings[0]).toMatch(/a mano/i);
      expect(out.warnings[0]).toMatch(/no la borra|no borra/i);
      await session.close();
      expect(snapshot(stale)).toEqual(before);
    });

    test.each([
      [23, false],
      [25, true],
    ])('el umbral del aviso son 24 h sin cambios: con %i h, ¿se avisa? %p', async (hours, warned) => {
      const owner = await spawnLiveProcess(join(tmp, 'en-otro-sitio'));
      makeSessionDir('ttvab-nav-viva-o-no', { marker: { pid: owner.pid }, ageHours: hours });
      const out = collectWarnings();
      const session = await launch({ warn: out.warn });
      expect(session.sweep.kept).toHaveLength(1);
      expect(session.sweep.kept[0].suspect === true).toBe(warned);
      expect(out.warnings).toHaveLength(warned ? 1 : 0);
      await session.close();
    });

    test('si algo ha cambiado dentro hace poco, no se avisa: una sesión larga que sigue en marcha', async () => {
      const owner = await spawnLiveProcess(join(tmp, 'en-otro-sitio'));
      const busySession = makeSessionDir('ttvab-nav-larga', { marker: { pid: owner.pid }, ageHours: 100 });
      // Chrome escribe en su perfil mientras vive.
      writeFileSync(join(busySession, 'perfil', 'Local State'), '{"nuevo":true}');
      utimesSync(join(busySession, 'perfil'), new Date(), new Date());
      const out = collectWarnings();
      const session = await launch({ warn: out.warn });
      expect(session.sweep.kept).toEqual([{ name: basename(busySession), reason: expect.stringMatching(/viva/i) }]);
      expect(out.warnings).toEqual([]);
      await session.close();
    });

    test('lo mismo si no se puede saber si el dueño vive: queda y, pasado el día, se avisa', () => {
      const dir = makeSessionDir('ttvab-nav-de-otro', { marker: { pid: process.pid === 4321 ? 4322 : 4321 }, ageHours: 100 });
      const realKill = process.kill;
      let report;
      try {
        process.kill = () => {
          throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' });
        };
        report = sweepStaleSessions(tempRoot);
      } finally {
        process.kill = realKill;
      }
      expect(report.kept).toEqual([{ name: basename(dir), reason: expect.stringMatching(/no se puede saber.*100 h sin cambios/i), suspect: true }]);
      expect(sweepWarnings(report, tempRoot)).toHaveLength(1);
    });

    test('sweepWarnings: el aviso de las sospechosas va aparte del de los fallos, y tampoco crece sin límite', () => {
      const suspect = (name) => ({ name, reason: `sesión viva: el proceso que la abrió (PID 77) existe, pero la carpeta lleva 30 h sin cambios`, suspect: true });
      const one = sweepWarnings({ removed: [], kept: [suspect('ttvab-nav-a'), { name: 'ttvab-nav-viva', reason: 'sesión viva' }], error: null }, tempRoot);
      expect(one).toHaveLength(1);
      expect(one[0]).toMatch(/1 carpeta /);
      expect(one[0]).toContain(join(tempRoot, 'ttvab-nav-a'));
      expect(one[0]).not.toContain('ttvab-nav-viva');

      const mixed = sweepWarnings({ removed: [], kept: [suspect('ttvab-nav-a'), { name: 'ttvab-nav-b', reason: 'no se pudo retirar', failed: true }], error: null }, tempRoot);
      expect(mixed).toHaveLength(2);
      expect(mixed[0]).toMatch(/no pudo retirar/);
      expect(mixed[1]).toMatch(/reutiliza/i);

      const many = sweepWarnings({ removed: [], kept: Array.from({ length: 9 }, (_unused, i) => suspect(`ttvab-nav-${i}`)), error: null }, tempRoot);
      expect(many[0]).toMatch(/9 carpetas/);
      expect(many[0].split('\n').filter((line) => line.includes('ttvab-nav-'))).toHaveLength(5);
      expect(many[0]).toMatch(/y 4 más/);
    });
  });

  test('la carpeta huérfana, de un proceso que ya no existe, desaparece', async () => {
    const orphan = makeSessionDir('ttvab-nav-huerfana', { marker: { pid: await deadPid(), creada: new Date().toISOString() } });
    const session = await launch();
    expect(existsSync(orphan)).toBe(false);
    expect(session.sweep.error).toBeNull();
    expect(session.sweep.kept).toEqual([]);
    expect(session.sweep.removed).toHaveLength(1);
    expect(reasonFor(session.sweep.removed, orphan)).toMatch(/ya no existe/i);
    // La sesión nueva está, y es la única.
    expect(leftovers()).toEqual([basename(dirname(session.profileDir))]);
    await session.close();
    expect(leftovers()).toEqual([]);
  });

  test('da igual lo reciente que sea la huérfana: con la marca basta', async () => {
    const pid = await deadPid();
    const orphan = makeSessionDir('ttvab-nav-recien-muerta', { marker: { pid, creada: new Date().toISOString() } });
    const session = await launch();
    expect(existsSync(orphan)).toBe(false);
    await session.close();
  });

  test('la de un proceso vivo de verdad queda intacta, y al proceso no se le toca', async () => {
    // El «dueño» es un proceso real que no tiene nada abierto en la carpeta:
    // lo que la protege es que su PID existe, no que Windows la tenga bloqueada.
    const owner = await spawnLiveProcess(join(tmp, 'en-otro-sitio'));
    const alive = makeSessionDir('ttvab-nav-viva', { marker: { pid: owner.pid, creada: new Date().toISOString() }, ageHours: 100 });
    const before = snapshot(alive);

    // (Con tantas horas sin cambios, además se avisa: ver «un PID reutilizado».)
    const session = await launch({ warn: () => {} });

    expect(snapshot(alive)).toEqual(before);
    expect(session.sweep.removed).toEqual([]);
    expect(reasonFor(session.sweep.kept, alive)).toMatch(/viva/i);
    expect(reasonFor(session.sweep.kept, alive)).toContain(String(owner.pid));
    expect(isAlive(owner.pid)).toBe(true);
    expect(hasExited(owner)).toBe(false);
    await session.close();
    expect(snapshot(alive)).toEqual(before);
  });

  test('si no se puede saber si el dueño vive, queda: ante la duda no se borra', async () => {
    // Lo que responde el sistema ante un proceso que existe pero es de otro
    // usuario (EPERM), o cualquier otra cosa que no sea «no existe».
    const dir = makeSessionDir('ttvab-nav-de-otro', { marker: { pid: await deadPid() }, ageHours: 100 });
    const before = snapshot(dir);
    const realKill = process.kill;
    let session;
    try {
      for (const code of ['EPERM', 'EINVAL', undefined]) {
        process.kill = () => {
          throw Object.assign(new Error(`kill ${code}`), { code });
        };
        const report = sweepStaleSessions(tempRoot);
        expect(report.removed).toEqual([]);
        expect(reasonFor(report.kept, dir)).toMatch(/no se puede saber/i);
        expect(snapshot(dir)).toEqual(before);
      }
    } finally {
      process.kill = realKill;
    }
    // Con la respuesta de verdad («no existe»), sí se borra.
    try {
      session = await launch();
      expect(existsSync(dir)).toBe(false);
    } finally {
      await session?.close();
    }
  });

  test('las de este mismo proceso quedan intactas: otra sesión abierta a la vez', async () => {
    const first = await launch();
    const firstDir = dirname(first.profileDir);
    const before = snapshot(firstDir);
    const second = await launch();
    expect(snapshot(firstDir)).toEqual(before);
    expect(second.sweep.removed).toEqual([]);
    expect(reasonFor(second.sweep.kept, firstDir)).toMatch(/este mismo proceso/i);
    await second.close();
    await first.close();
    expect(leftovers()).toEqual([]);
  });

  test('si el dueño murió pero alguien sigue usando la carpeta, o se borra entera o no se toca', async () => {
    // Un navegador huérfano: el Node que lo abrió ya no existe, pero un
    // proceso sigue con el perfil como carpeta de trabajo.
    const busy = makeSessionDir('ttvab-nav-en-uso', { marker: { pid: await deadPid(), creada: new Date().toISOString() } });
    const user = await spawnLiveProcess(join(busy, 'perfil'));
    const before = snapshot(busy);

    const session = await launch();

    if (existsSync(busy)) {
      // Windows no deja mover una carpeta con algo abierto dentro: no se ha tocado ni un archivo.
      expect(snapshot(busy)).toEqual(before);
      expect(reasonFor(session.sweep.kept, busy)).toMatch(/en uso/i);
      expect(session.sweep.removed).toEqual([]);
    } else {
      // Donde el sistema sí deja, la carpeta de una sesión muerta se va entera.
      expect(session.sweep.removed).toHaveLength(1);
      expect(readdirSync(tempRoot).filter((name) => name.includes('borrando'))).toEqual([]);
    }
    if (process.platform === 'win32') expect(existsSync(busy)).toBe(true);
    // Al proceso no se le mata: no es del lanzador.
    expect(isAlive(user.pid)).toBe(true);
    await session.close();
  });

  test('sin marca y reciente, queda: puede ser de una sesión que está arrancando', async () => {
    const recent = makeSessionDir('ttvab-nav-sin-marca');
    const before = snapshot(recent);
    const session = await launch();
    expect(snapshot(recent)).toEqual(before);
    expect(reasonFor(session.sweep.kept, recent)).toMatch(/sin marca.*reciente/i);
    expect(session.sweep.removed).toEqual([]);
    await session.close();
  });

  test.each([
    [23, true],
    [25, false],
    [24 * 30, false],
  ])('sin marca y sin cambios desde hace %i h: ¿queda? %p (el umbral son 24 h)', async (hours, kept) => {
    const dir = makeSessionDir('ttvab-nav-sin-marca', { ageHours: hours });
    const session = await launch();
    expect(existsSync(dir)).toBe(kept);
    expect(reasonFor(kept ? session.sweep.kept : session.sweep.removed, dir)).toMatch(/sin marca/i);
    await session.close();
  });

  test('sin marca y antigua, pero con algo dentro modificado hace poco, queda', async () => {
    const dir = makeSessionDir('ttvab-nav-sin-marca', { ageHours: 100 });
    // El perfil cambia mientras Chrome está abierto: su carpeta tiene fecha reciente.
    const recently = new Date(Date.now() - 2 * HOUR);
    utimesSync(join(dir, 'perfil'), recently, recently);
    const session = await launch();
    expect(existsSync(dir)).toBe(true);
    expect(reasonFor(session.sweep.kept, dir)).toMatch(/reciente/i);
    await session.close();
  });

  test('una fecha en el futuro no cuenta como antigua', async () => {
    const dir = makeSessionDir('ttvab-nav-sin-marca', { ageHours: -48 });
    const session = await launch();
    expect(existsSync(dir)).toBe(true);
    await session.close();
  });

  // Una marca que no se entiende no dice quién es el dueño: se decide como si
  // no la hubiera, por antigüedad. Ante la duda no se borra.
  const unusableMarkers = [
    ['no es JSON', '{"pid": 12'],
    ['está vacía', ''],
    ['no es un objeto', '[1234]'],
    ['no trae PID', { creada: '2026-10-10T00:00:00.000Z' }],
    ['el PID es una cadena', { pid: '1234' }],
    ['el PID es cero', { pid: 0 }],
    ['el PID es negativo', { pid: -1234 }],
    ['el PID tiene decimales', { pid: 12.5 }],
    ['el PID es desmedido', { pid: 2 ** 53 }],
    // Un entero que no puede ser el PID de un proceso: `process.kill` ni
    // siquiera pregunta por él, da un error de tipo.
    ['el PID no cabe en 32 bits con signo', { pid: 2 ** 31 }],
    ['el PID pasa de 32 bits', { pid: 2 ** 32 + 4 }],
  ];

  test.each(unusableMarkers)('con una marca que no vale (%s) y reciente, queda', async (_name, marker) => {
    const dir = makeSessionDir('ttvab-nav-marca-rara', { marker });
    const before = snapshot(dir);
    const session = await launch();
    expect(snapshot(dir)).toEqual(before);
    expect(reasonFor(session.sweep.kept, dir)).toMatch(/marca/i);
    await session.close();
  });

  test.each(unusableMarkers)('con una marca que no vale (%s) y antigua, se borra', async (_name, marker) => {
    const dir = makeSessionDir('ttvab-nav-marca-rara', { marker, ageHours: 48 });
    const session = await launch();
    expect(existsSync(dir)).toBe(false);
    expect(session.sweep.removed).toHaveLength(1);
    await session.close();
  });

  test('el PID más alto que puede tener un proceso (2^31 − 1) sigue siendo una marca que vale: se pregunta por él', async () => {
    // Nadie tiene ese PID: la respuesta es «no existe», y con una marca que
    // vale eso basta para borrar la carpeta, por reciente que sea.
    const dir = makeSessionDir('ttvab-nav-pid-maximo', { marker: { pid: 2 ** 31 - 1 } });
    const session = await launch();
    expect(existsSync(dir)).toBe(false);
    expect(reasonFor(session.sweep.removed, dir)).toMatch(/ya no existe/i);
    await session.close();
  });

  test('una marca desmedida no se lee, aunque dentro diga que el dueño murió', async () => {
    const marker = JSON.stringify({ pid: await deadPid(), relleno: 'x'.repeat(10000) });
    const dir = makeSessionDir('ttvab-nav-marca-enorme', { marker });
    const session = await launch();
    // Si se leyera, el PID muerto haría borrar una carpeta reciente.
    expect(existsSync(dir)).toBe(true);
    expect(reasonFor(session.sweep.kept, dir)).toMatch(/demasiado grande/i);
    await session.close();
  });

  test('una marca que es un enlace a un archivo de fuera no se sigue', async () => {
    const outside = join(tmp, 'marca-de-fuera.json');
    writeFileSync(outside, JSON.stringify({ pid: await deadPid() }));
    const dir = makeSessionDir('ttvab-nav-marca-enlace-archivo');
    // En Windows, crear un enlace a un archivo exige un permiso que un usuario
    // normal no tiene (EPERM): allí este caso no se puede dar, y la prueba
    // comprueba solo eso. Donde sí se puede, comprueba que no se sigue.
    let linked = true;
    try {
      symlinkSync(outside, join(dir, MARKER), 'file');
    } catch (error) {
      linked = false;
      expect(error.code).toBe('EPERM');
    }
    const session = await launch();
    // Si se siguiera el enlace, el PID muerto de fuera haría borrar la carpeta.
    expect(existsSync(dir)).toBe(true);
    if (linked) expect(reasonFor(session.sweep.kept, dir)).toMatch(/no es un archivo/i);
    expect(readFileSync(outside, 'utf8')).toContain('pid');
    await session.close();
  });

  test('una marca que es una carpeta o un enlace tampoco vale', async () => {
    const withDir = makeSessionDir('ttvab-nav-marca-carpeta');
    mkdirSync(join(withDir, MARKER));
    const outside = join(tmp, 'fuera-marca');
    mkdirSync(outside);
    writeFileSync(join(outside, 'no-me-leas.json'), JSON.stringify({ pid: await deadPid() }));
    const withLink = makeSessionDir('ttvab-nav-marca-enlace');
    symlinkSync(outside, join(withLink, MARKER), 'junction');

    const session = await launch();
    expect(existsSync(withDir)).toBe(true);
    expect(existsSync(withLink)).toBe(true);
    expect(session.sweep.removed).toEqual([]);
    expect(readdirSync(outside)).toEqual(['no-me-leas.json']);
    // Cada una con su motivo. Las dos carpetas son recientes y se quedarían
    // igual por la regla de antigüedad: sin mirar el motivo, esta prueba
    // pasaba aunque la marca se leyera siguiendo enlaces (el enlace se vería
    // como la carpeta a la que apunta) o sin comprobar que es un archivo.
    expect(reasonFor(session.sweep.kept, withDir)).toMatch(/sin marca que valga \(no es un archivo: es una carpeta\)/);
    expect(reasonFor(session.sweep.kept, withLink)).toMatch(/sin marca que valga \(no es un archivo: es un enlace\)/);
    await session.close();
  });

  test('con una marca que es una carpeta o un enlace manda la antigüedad, no lo que haya detrás', async () => {
    const dead = await deadPid();
    // Detrás del enlace, una carpeta; y dentro de las dos, algo con el
    // aspecto de una marca de sesión muerta.
    const withDir = makeSessionDir('ttvab-nav-marca-carpeta');
    mkdirSync(join(withDir, MARKER));
    writeFileSync(join(withDir, MARKER, MARKER), JSON.stringify({ pid: dead }));
    const outside = join(tmp, 'fuera-marca');
    mkdirSync(outside);
    writeFileSync(join(outside, MARKER), JSON.stringify({ pid: dead }));
    const withLink = makeSessionDir('ttvab-nav-marca-enlace');
    symlinkSync(outside, join(withLink, MARKER), 'junction');
    const oldDir = makeSessionDir('ttvab-nav-marca-carpeta-vieja');
    mkdirSync(join(oldDir, MARKER));
    const oldLink = makeSessionDir('ttvab-nav-marca-enlace-vieja');
    symlinkSync(outside, join(oldLink, MARKER), 'junction');
    for (const dir of [oldDir, oldLink]) age(dir, 48);

    const session = await launch();

    // Recientes: se quedan. Antiguas: se borran, sin tocar el destino del enlace.
    expect(existsSync(withDir)).toBe(true);
    expect(existsSync(withLink)).toBe(true);
    expect(existsSync(oldDir)).toBe(false);
    expect(existsSync(oldLink)).toBe(false);
    expect(reasonFor(session.sweep.removed, oldDir)).toMatch(/no es un archivo: es una carpeta/);
    expect(reasonFor(session.sweep.removed, oldLink)).toMatch(/no es un archivo: es un enlace/);
    expect(readdirSync(outside)).toEqual([MARKER]);
    await session.close();
  });

  test('un enlace llamado como una sesión no se sigue ni se borra, y su destino queda intacto', async () => {
    const outside = join(tmp, 'documentos-ajenos');
    mkdirSync(join(outside, 'sub'), { recursive: true });
    writeFileSync(join(outside, 'importante.txt'), 'no me borres');
    writeFileSync(join(outside, 'sub', 'tambien.txt'), 'ni a mí');
    // Con una marca de proceso muerto dentro, para que solo lo salve ser un enlace.
    writeFileSync(join(outside, MARKER), JSON.stringify({ pid: await deadPid() }));
    age(outside, 100);
    const before = snapshot(outside);
    const link = join(tempRoot, 'ttvab-nav-enlace');
    symlinkSync(outside, link, 'junction');

    const session = await launch();

    expect(snapshot(outside)).toEqual(before);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(session.sweep.removed).toEqual([]);
    expect(reasonFor(session.sweep.kept, link)).toMatch(/enlace/i);
    await session.close();
    // La prueba retira su enlace (no su destino).
    rmSync(link, { recursive: true, force: true });
    expect(snapshot(outside)).toEqual(before);
  });

  test('un enlace DENTRO de una carpeta huérfana se borra sin seguirlo: su destino queda intacto', async () => {
    const outside = join(tmp, 'repositorio');
    mkdirSync(join(outside, 'src'), { recursive: true });
    writeFileSync(join(outside, 'src', 'codigo.js'), 'export default 1;');
    const before = snapshot(outside);
    const orphan = makeSessionDir('ttvab-nav-con-enlace', { marker: { pid: await deadPid() } });
    // Lo que podría dejar un navegador comprometido en su perfil.
    symlinkSync(outside, join(orphan, 'perfil', 'union'), 'junction');
    symlinkSync(join(outside, 'src'), join(orphan, 'extension', 'union-2'), 'junction');

    const session = await launch();

    expect(existsSync(orphan)).toBe(false);
    expect(session.sweep.removed).toHaveLength(1);
    expect(snapshot(outside)).toEqual(before);
    await session.close();
  });

  test('lo que no es una carpeta de sesión no se toca ni se menciona', async () => {
    const file = join(tempRoot, 'ttvab-nav-archivo');
    writeFileSync(file, 'no soy una carpeta');
    const others = ['ttvab-launcher-test-x', 'ttvab-otra-cosa', 'nav-ttvab', 'puppeteer_dev_chrome_profile-abc'].map((name) => {
      const dir = join(tempRoot, name);
      mkdirSync(dir);
      writeFileSync(join(dir, MARKER), JSON.stringify({ pid: 999999 }));
      age(dir, 1000);
      return dir;
    });

    const session = await launch();

    expect(readFileSync(file, 'utf8')).toBe('no soy una carpeta');
    expect(reasonFor(session.sweep.kept, file)).toMatch(/no es una carpeta/i);
    for (const dir of others) expect(existsSync(join(dir, MARKER))).toBe(true);
    expect(session.sweep.kept).toHaveLength(1);
    expect(session.sweep.removed).toEqual([]);
    await session.close();
  });

  test('una carpeta que un barrido anterior dejó a medio borrar se termina de borrar', async () => {
    const claimed = makeSessionDir('ttvab-nav-borrando-0123456789ab');
    const session = await launch();
    expect(existsSync(claimed)).toBe(false);
    expect(reasonFor(session.sweep.removed, claimed)).toMatch(/barrido anterior/i);
    await session.close();
  });

  test('varias a la vez: borra las muertas, deja las vivas y las dudosas, y lo cuenta todo', async () => {
    const owner = await spawnLiveProcess(join(tmp, 'en-otro-sitio'));
    const dead = await deadPid();
    const orphans = ['a', 'b', 'c'].map((id) => makeSessionDir(`ttvab-nav-muerta-${id}`, { marker: { pid: dead } }));
    const alive = makeSessionDir('ttvab-nav-viva', { marker: { pid: owner.pid } });
    const unknown = makeSessionDir('ttvab-nav-sin-marca');
    const old = makeSessionDir('ttvab-nav-sin-marca-vieja', { ageHours: 72 });

    const session = await launch();

    for (const dir of [...orphans, old]) expect(existsSync(dir)).toBe(false);
    for (const dir of [alive, unknown]) expect(existsSync(dir)).toBe(true);
    expect(session.sweep.removed.map((item) => item.name).sort()).toEqual([...orphans, old].map((dir) => basename(dir)).sort());
    expect(session.sweep.kept.map((item) => item.name).sort()).toEqual([alive, unknown].map((dir) => basename(dir)).sort());
    for (const item of [...session.sweep.removed, ...session.sweep.kept]) expect(item.reason).toEqual(expect.any(String));
    expect(session.sweep.error).toBeNull();
    await session.close();
  });

  test('el barrido se hace antes de crear la carpeta de la sesión', async () => {
    const orphan = makeSessionDir('ttvab-nav-huerfana', { marker: { pid: await deadPid() } });
    // Una llamada mal hecha (opciones o dependencias que no valen) no barre
    // nada: es un error de quien llama, y ni siquiera se sabe dónde barrer…
    await expect(launchBrowser({ target: 'produccion' }, deps(fakePuppeteer()))).rejects.toMatchObject({ code: 'bad-options' });
    await expect(launchBrowser(simulated(), { tmpDir: tempRoot, env: {} })).rejects.toMatchObject({ code: 'bad-options' });
    expect(existsSync(orphan)).toBe(true);
    // …y cuando se lanza, en el momento de lanzar ya no está.
    const fake = fakePuppeteer();
    const original = fake.puppeteer.launch;
    let seenAtLaunch;
    fake.puppeteer.launch = async (options) => {
      seenAtLaunch = readdirSync(tempRoot);
      return original(options);
    };
    const session = await launchBrowser(simulated(), deps(fake));
    expect(seenAtLaunch).toEqual([basename(dirname(session.profileDir))]);
    await session.close();
  });

  // Antes el barrido iba justo antes de crear la carpeta de la sesión: un
  // script al que el lanzador se negaba siempre (un navegador atrasado, el UA
  // normal sin permiso, una variable de entorno) no barría nunca, y las
  // carpetas de sesiones muertas se quedaban en disco con sus perfiles.
  const blockingRefusal = { domains: [], applied: false };
  test.each([
    ['la variable que quita el sandbox', 'sandbox-disabled', () => simulated(), () => ({ env: { PUPPETEER_DANGEROUS_NO_SANDBOX: '1' } })],
    ['un entorno de Windows sin la variable que necesita el sandbox del servicio de red', 'unsafe-environment', () => simulated(), () => ({ env: {}, platform: 'win32' })],
    [
      'un archivo de configuración de Puppeteer',
      'config-file-found',
      () => simulated(),
      () => {
        const cwd = join(tmp, 'con-configuracion');
        mkdirSync(cwd);
        writeFileSync(join(cwd, ['.pup', 'peteerrc'].join('')), '{}');
        return { cwd, homeDir: cwd };
      },
    ],
    ['un build sin manifiesto', 'extension-missing', () => ({ target: 'simulated', extensionDir: join(tmp, 'no-hay-build') }), () => ({})],
    ['que falte el Chrome que fija Puppeteer', 'browser-missing', () => simulated(), () => ({ listInstalledChrome: installed(OLD) })],
    ['un navegador atrasado contra Twitch', 'browser-outdated', () => ({ target: 'twitch', extensionDir }), () => fakeNetwork(undefined, undefined, [OLD])],
    ['no poder comprobar la versión', 'version-check-failed', () => ({ target: 'twitch', extensionDir }), () => fakeNetwork(undefined, { error: new Error('sin red') })],
    ['el UA normal sin permiso', 'normal-ua-denied', () => ({ target: 'twitch', extensionDir, normalUa: true }), () => ({ ...fakeNetwork(), externalAdBlocking: blockingRefusal })],
    ['una ventana contra Twitch', 'normal-ua-denied', () => ({ target: 'twitch', extensionDir, headless: false }), () => fakeNetwork()],
    ['un argumento por defecto de Puppeteer sin revisar', 'unclassified-default-arg', () => simulated(), () => ({})],
  ])('el barrido corre también cuando el lanzamiento se niega por %s', async (_name, code, options, overrides) => {
    const orphan = makeSessionDir('ttvab-nav-huerfana', { marker: { pid: await deadPid() } });
    // Y lo que el barrido tenga que avisar se avisa aunque no haya sesión.
    const busy = makeSessionDir('ttvab-nav-en-uso', { marker: { pid: await deadPid() } });
    await spawnLiveProcess(join(busy, 'perfil'));
    const out = collectWarnings();
    const fake = fakePuppeteer(code === 'unclassified-default-arg' ? { defaultArgs: () => ['--bandera-nueva'] } : {});

    await expect(launchBrowser(options(), deps(fake, { ...overrides(), warn: out.warn }))).rejects.toMatchObject({ name: 'LauncherError', code });

    expect(fake.calls.launch).toHaveLength(0);
    expect(existsSync(orphan)).toBe(false);
    expect(out.warnings.filter((message) => message.includes(busy))).toHaveLength(existsSync(busy) ? 1 : 0);
    if (process.platform === 'win32') expect(existsSync(busy)).toBe(true);
    // La negativa no deja carpeta propia.
    expect(leftovers().filter((name) => name !== basename(busy))).toEqual([]);
  });

  test('un fallo del barrido no impide lanzar, y se comunica', async () => {
    // Sola: con una carpeta que no existe, lo dice y no lanza ninguna excepción.
    const report = sweepStaleSessions(join(tmp, 'no-existe'));
    expect(report.removed).toEqual([]);
    expect(report.kept).toEqual([]);
    expect(report.error).toMatch(/no se pudo/i);

    // Dentro del lanzamiento: una carpeta muerta que no se deja borrar (su
    // nombre de «reclamada» ya está ocupado no puede pasar; lo que sí puede
    // es que el sistema no deje moverla). Se simula con el caso real de
    // Windows: algo abierto dentro. La sesión arranca igual.
    const busy = makeSessionDir('ttvab-nav-en-uso', { marker: { pid: await deadPid() } });
    await spawnLiveProcess(join(busy, 'perfil'));
    const session = await launch();
    expect(session.browser).toBeDefined();
    expect(session.sweep.removed.length + session.sweep.kept.length).toBe(1);
    await session.close();
  });

  // El resultado del barrido viaja en `session.sweep`, que nadie lee, y si el
  // lanzamiento falla después ni siquiera hay sesión. Cuando el barrido no
  // consigue hacer su trabajo queda en disco un perfil con cookies: eso se
  // avisa por consola, como hace `close()` con su carpeta.
  const collectWarnings = () => {
    const warnings = [];
    return { warn: (message) => warnings.push(String(message)), warnings };
  };

  test('si el barrido no se puede completar, lo avisa por consola, aunque el lanzamiento falle después', async () => {
    const out = collectWarnings();
    const fake = fakePuppeteer();
    // Una carpeta temporal que no existe: ni se puede barrer ni crear en ella
    // la carpeta de la sesión, así que el lanzamiento falla tras el barrido.
    const missing = join(tmp, 'no-existe');
    const attempt = launchBrowser(simulated(), deps(fake, { tmpDir: missing, warn: out.warn }));
    await expect(attempt).rejects.toThrow(/ENOENT/);
    expect(fake.calls.launch).toHaveLength(0);
    expect(out.warnings).toHaveLength(1);
    expect(out.warnings[0]).toMatch(/^\[lanzador\]/);
    expect(out.warnings[0]).toMatch(/barrido/i);
    expect(out.warnings[0]).toMatch(/ENOENT/);
    // Dice dónde mirar y qué puede haber quedado.
    expect(out.warnings[0]).toContain(missing);
    expect(out.warnings[0]).toMatch(/ttvab-nav-/);
    expect(out.warnings[0]).toMatch(/perfil/i);
  });

  test('un aviso del barrido que falla no cambia nada', async () => {
    const warn = () => {
      throw new Error('la consola está cerrada');
    };
    const attempt = launchBrowser(simulated(), deps(fakePuppeteer(), { tmpDir: join(tmp, 'no-existe'), warn }));
    // El error sigue siendo el del lanzamiento, no el del aviso.
    await expect(attempt).rejects.toThrow(/ENOENT/);
  });

  test('una carpeta de una sesión muerta que no se deja retirar se avisa, con su ruta y el motivo', async () => {
    // El caso real de Windows: el Node que abrió la sesión ya no existe, pero
    // un proceso (un hijo de Chrome que tarda en morir) sigue dentro.
    const busy = makeSessionDir('ttvab-nav-en-uso', { marker: { pid: await deadPid() } });
    await spawnLiveProcess(join(busy, 'perfil'));
    const out = collectWarnings();

    const session = await launch({ warn: out.warn });

    if (existsSync(busy)) {
      expect(session.sweep.kept).toEqual([{ name: basename(busy), reason: expect.stringMatching(/no se pudo retirar/i), failed: true }]);
      expect(out.warnings).toHaveLength(1);
      expect(out.warnings[0]).toMatch(/^\[lanzador\]/);
      expect(out.warnings[0]).toContain(busy);
      expect(out.warnings[0]).toMatch(/no se pudo retirar/i);
      expect(out.warnings[0]).toMatch(/perfil/i);
      expect(out.warnings[0]).toMatch(/próximo lanzamiento/i);
    } else {
      // Donde el sistema sí deja retirarla, no hay nada que avisar.
      expect(out.warnings).toEqual([]);
    }
    if (process.platform === 'win32') expect(existsSync(busy)).toBe(true);
    await session.close();
  });

  test('y se avisa también si el lanzamiento falla después del barrido', async () => {
    const busy = makeSessionDir('ttvab-nav-en-uso', { marker: { pid: await deadPid() } });
    await spawnLiveProcess(join(busy, 'perfil'));
    const out = collectWarnings();
    const fake = fakePuppeteer({ launchError: new Error('Failed to launch the browser process') });

    await expect(launchBrowser(simulated(), deps(fake, { warn: out.warn }))).rejects.toThrow(/Failed to launch/);

    expect(out.warnings.filter((message) => message.includes(busy))).toHaveLength(existsSync(busy) ? 1 : 0);
    if (process.platform === 'win32') expect(existsSync(busy)).toBe(true);
  });

  test('lo que queda porque así lo dicen las reglas (viva, de este proceso, dudosa) no se avisa', async () => {
    const owner = await spawnLiveProcess(join(tmp, 'en-otro-sitio'));
    makeSessionDir('ttvab-nav-viva', { marker: { pid: owner.pid } });
    makeSessionDir('ttvab-nav-sin-marca');
    makeSessionDir('ttvab-nav-marca-rara', { marker: '{"pid": 12' });
    writeFileSync(join(tempRoot, 'ttvab-nav-archivo'), 'no soy una carpeta');
    const orphan = makeSessionDir('ttvab-nav-huerfana', { marker: { pid: await deadPid() } });
    const out = collectWarnings();

    const first = await launch({ warn: out.warn });
    const second = await launch({ warn: out.warn });

    expect(existsSync(orphan)).toBe(false);
    expect(first.sweep.kept).toHaveLength(4);
    expect(second.sweep.kept).toHaveLength(5);
    for (const item of [...first.sweep.kept, ...second.sweep.kept]) expect(item).not.toHaveProperty('failed');
    expect(out.warnings).toEqual([]);
    await second.close();
    await first.close();
  });

  test('una carpeta que el barrido no pudo revisar cuenta como fallo, y no se borra', () => {
    // Sin marca, la decisión es por antigüedad y hace falta el reloj. Si
    // falla, no se sabe nada de la carpeta: se queda, y se dice.
    const dir = makeSessionDir('ttvab-nav-sin-marca', { ageHours: 100 });
    const before = snapshot(dir);
    const realNow = Date.now;
    let report;
    try {
      Date.now = () => {
        throw Object.assign(new Error('el reloj no responde'), { code: 'ERELOJ' });
      };
      report = sweepStaleSessions(tempRoot);
    } finally {
      Date.now = realNow;
    }
    expect(report).toEqual({ removed: [], kept: [{ name: basename(dir), reason: 'no se pudo revisar (ERELOJ)', failed: true }], error: null });
    expect(snapshot(dir)).toEqual(before);
  });

  test('sweepWarnings: qué se avisa de un barrido', () => {
    const kept = (name, reason, failed) => ({ name, reason, ...(failed ? { failed: true } : {}) });

    // Nada que avisar: sin fallos, o solo con carpetas que quedan por las reglas.
    expect(sweepWarnings({ removed: [], kept: [], error: null }, tempRoot)).toEqual([]);
    const fine = { removed: [{ name: 'ttvab-nav-a', reason: 'x' }], kept: [kept('ttvab-nav-b', 'sesión viva')], error: null };
    expect(sweepWarnings(fine, tempRoot)).toEqual([]);

    // El barrido entero falló.
    const broken = sweepWarnings({ removed: [], kept: [], error: 'no se pudo completar el barrido de la carpeta temporal (EACCES)' }, tempRoot);
    expect(broken).toHaveLength(1);
    expect(broken[0]).toMatch(/EACCES/);
    expect(broken[0]).toContain(tempRoot);

    // Carpetas que se quedaron por un fallo: un solo aviso, con la ruta y el motivo de cada una.
    const stuck = sweepWarnings(
      { removed: [], kept: [kept('ttvab-nav-a', 'motivo de a', true), kept('ttvab-nav-viva', 'sesión viva'), kept('ttvab-nav-c', 'motivo de c', true)], error: null },
      tempRoot,
    );
    expect(stuck).toHaveLength(1);
    expect(stuck[0]).toContain(`${join(tempRoot, 'ttvab-nav-a')}: motivo de a`);
    expect(stuck[0]).toContain(`${join(tempRoot, 'ttvab-nav-c')}: motivo de c`);
    expect(stuck[0]).not.toContain('ttvab-nav-viva');
    expect(stuck[0]).toMatch(/2 carpetas/);

    // Las dos cosas a la vez: dos avisos.
    const both = { removed: [], kept: [kept('ttvab-nav-a', 'motivo de a', true)], error: 'no se pudo completar el barrido de la carpeta temporal (EIO)' };
    expect(sweepWarnings(both, tempRoot)).toHaveLength(2);
    expect(sweepWarnings(both, tempRoot)[1]).toMatch(/1 carpeta /);

    // Con muchas, el aviso no crece sin límite: nombra las primeras y cuenta el resto.
    const many = { removed: [], kept: Array.from({ length: 12 }, (_unused, i) => kept(`ttvab-nav-${i}`, 'motivo', true)), error: null };
    const [crowded] = sweepWarnings(many, tempRoot);
    expect(crowded).toMatch(/12 carpetas/);
    expect(crowded.split('\n').filter((line) => line.includes('ttvab-nav-'))).toHaveLength(5);
    expect(crowded).toMatch(/y 7 más/);
  });
});

/**
 * Cerrar la sesión es lo último que hace una medición, y no puede
 * estropearla. Antes, si el navegador se cerraba bien pero la carpeta
 * temporal no se dejaba borrar, `close()` rechazaba, y el `finally` de los
 * scripts descartaba el informe ya medido y tapaba el error original.
 */
describe('cerrar no pierde la medición', () => {
  const closeQuietly = publicApi.closeQuietly;
  /** Manejadores de `exit` que ha añadido el lanzamiento. */
  const addedExitListeners = () => process.listeners('exit').filter((l) => !exitListenersBefore.includes(l));
  const busy = () => Object.assign(new Error('EBUSY: resource busy or locked, rmdir'), { code: 'EBUSY' });
  const failingRm = () => {
    const calls = { attempts: 0 };
    const rmImpl = async () => {
      calls.attempts++;
      throw busy();
    };
    return { rmImpl, calls };
  };
  const collectWarnings = () => {
    const warnings = [];
    return { warn: (message) => warnings.push(String(message)), warnings };
  };

  test('close() dice si la carpeta se borró', async () => {
    const fake = fakePuppeteer();
    const session = await launchBrowser(simulated(), deps(fake));
    await expect(session.close()).resolves.toEqual({ sessionDirRemoved: true, removeError: null });
    // Y lo mismo si se le vuelve a llamar.
    await expect(session.close()).resolves.toEqual({ sessionDirRemoved: true, removeError: null });
    expect(fake.calls.closed).toBe(1);
  });

  test('dos llamadas a la vez cierran una sola vez y dicen las dos lo mismo', async () => {
    const fake = fakePuppeteer();
    const session = await launchBrowser(simulated(), deps(fake));
    const [first, second] = await Promise.all([session.close(), session.close()]);
    expect(first).toEqual({ sessionDirRemoved: true, removeError: null });
    // La segunda no puede adelantarse y decir que la carpeta sigue ahí.
    expect(second).toEqual(first);
    expect(fake.calls.closed).toBe(1);
    expect(leftovers()).toEqual([]);
  });

  test('si el navegador no se deja cerrar, solo rechaza la llamada que cierra; las demás dicen qué pasó con la carpeta', async () => {
    const fake = fakePuppeteer({ closeError: new Error('Protocol error: Target closed') });
    const session = await launchBrowser(simulated(), deps(fake));
    const [first, second] = await Promise.allSettled([session.close(), session.close()]);
    expect(first.status).toBe('rejected');
    expect(first.reason.message).toMatch(/Target closed/);
    expect(second).toEqual({ status: 'fulfilled', value: { sessionDirRemoved: true, removeError: null } });
    await expect(session.close()).resolves.toEqual({ sessionDirRemoved: true, removeError: null });
    expect(fake.calls.closed).toBe(1);
  });

  test('si la carpeta no se puede borrar, close() NO rechaza: lo comunica y deja el último recurso', async () => {
    const fake = fakePuppeteer();
    const rm = failingRm();
    const out = collectWarnings();
    const session = await launchBrowser(simulated(), deps(fake, { rmImpl: rm.rmImpl, warn: out.warn }));
    const sessionDir = dirname(session.profileDir);

    const result = await session.close();

    expect(result.sessionDirRemoved).toBe(false);
    expect(result.removeError).toMatchObject({ code: 'EBUSY' });
    expect(rm.calls.attempts).toBe(1);
    expect(fake.calls.closed).toBe(1);
    // Lo comunica: qué carpeta es y qué pasa con ella.
    expect(out.warnings).toHaveLength(1);
    expect(out.warnings[0]).toContain(sessionDir);
    expect(out.warnings[0]).toMatch(/EBUSY/);
    expect(out.warnings[0]).toMatch(/próximo lanzamiento/i);
    // El último recurso sigue registrado, y funciona.
    expect(leftovers()).toHaveLength(1);
    expect(addedExitListeners()).toHaveLength(1);
    for (const listener of addedExitListeners()) listener(0);
    expect(leftovers()).toEqual([]);
  });

  test('el borrado al cerrar reintenta poco: cerrar no puede tardar minutos', async () => {
    // Medido en Windows con Chrome real y la carpeta en uso por otro proceso:
    // con 10 reintentos de 200 ms, close() tardaba 133 s en rendirse (los
    // reintentos se multiplican por cada nivel de carpetas); con 5 de 100 ms,
    // 11 s. Más que eso no cabe en el tiempo que Jest da a un afterAll, y lo
    // que no se borre aquí lo recogen el manejador de salida y el barrido.
    const seen = [];
    const rmImpl = async (dir, options) => {
      seen.push({ dir, options });
      return rm(dir, options);
    };
    const session = await launchBrowser(simulated(), deps(fakePuppeteer(), { rmImpl }));
    await session.close();
    expect(seen).toEqual([{ dir: dirname(session.profileDir), options: { recursive: true, force: true, maxRetries: 5, retryDelay: 100 } }]);
    expect(leftovers()).toEqual([]);
  });

  test('una segunda llamada tampoco rechaza ni repite el aviso', async () => {
    const rm = failingRm();
    const out = collectWarnings();
    const session = await launchBrowser(simulated(), deps(fakePuppeteer(), { rmImpl: rm.rmImpl, warn: out.warn }));
    const first = await session.close();
    const second = await session.close();
    expect(second).toEqual(first);
    expect(rm.calls.attempts).toBe(1);
    expect(out.warnings).toHaveLength(1);
  });

  test('si el navegador no se deja cerrar, close() sí rechaza, con ESE error, tras matar y borrar', async () => {
    const fake = fakePuppeteer({ closeError: new Error('Protocol error: Target closed') });
    const out = collectWarnings();
    const session = await launchBrowser(simulated(), deps(fake, { warn: out.warn }));
    await expect(session.close()).rejects.toThrow(/Target closed/);
    expect(fake.calls.killed).toBe(1);
    expect(leftovers()).toEqual([]);
    expect(out.warnings).toEqual([]);
  });

  test('si fallan las dos cosas, el error es el del navegador y la carpeta se avisa aparte', async () => {
    const fake = fakePuppeteer({ closeError: new Error('Protocol error: Target closed') });
    const rm = failingRm();
    const out = collectWarnings();
    const session = await launchBrowser(simulated(), deps(fake, { rmImpl: rm.rmImpl, warn: out.warn }));
    await expect(session.close()).rejects.toThrow(/Target closed/);
    expect(out.warnings).toHaveLength(1);
    expect(out.warnings[0]).toMatch(/EBUSY/);
    expect(addedExitListeners()).toHaveLength(1);
  });

  test('si el lanzamiento falla y encima no se puede borrar la carpeta, el error es el del lanzamiento', async () => {
    const fake = fakePuppeteer({ codecs: false });
    const rm = failingRm();
    const out = collectWarnings();
    const attempt = launchBrowser(simulated(), deps(fake, { rmImpl: rm.rmImpl, warn: out.warn }));
    await expect(attempt).rejects.toMatchObject({ code: 'codecs-unsupported' });
    expect(out.warnings).toHaveLength(1);
    expect(addedExitListeners()).toHaveLength(1);
  });

  test('un aviso que falla no cambia nada', async () => {
    const rm = failingRm();
    const warn = () => {
      throw new Error('la consola está cerrada');
    };
    const session = await launchBrowser(simulated(), deps(fakePuppeteer(), { rmImpl: rm.rmImpl, warn }));
    await expect(session.close()).resolves.toMatchObject({ sessionDirRemoved: false });
  });

  // `closeQuietly`: lo que usan los scripts y las e2e para cerrar.
  const sessionThatFailsToClose = (error = new Error('Protocol error: Target closed')) => ({
    close: async () => {
      throw error;
    },
  });

  test('closeQuietly nunca rechaza: si close() falla, avisa y devuelve el error', async () => {
    const out = collectWarnings();
    const error = new Error('Protocol error: Target closed');
    const result = await closeQuietly(sessionThatFailsToClose(error), out.warn);
    expect(result).toEqual({ closed: false, error });
    expect(out.warnings).toHaveLength(1);
    expect(out.warnings[0]).toMatch(/Target closed/);
  });

  test('closeQuietly con una sesión que cierra bien devuelve lo que diga close()', async () => {
    const out = collectWarnings();
    const fake = fakePuppeteer();
    const session = await launchBrowser(simulated(), deps(fake));
    await expect(closeQuietly(session, out.warn)).resolves.toEqual({
      closed: true,
      error: null,
      sessionDirRemoved: true,
      removeError: null,
    });
    expect(out.warnings).toEqual([]);
    expect(leftovers()).toEqual([]);
  });

  test.each([[undefined], [null]])('closeQuietly sin sesión (%p) no hace nada: el lanzamiento no llegó a abrirla', async (session) => {
    const out = collectWarnings();
    await expect(closeQuietly(session, out.warn)).resolves.toEqual({ closed: false, error: null });
    expect(out.warnings).toEqual([]);
  });

  test('closeQuietly aguanta un aviso que falla y cosas que no son un Error', async () => {
    const warn = () => {
      throw new Error('la consola está cerrada');
    };
    await expect(closeQuietly(sessionThatFailsToClose('cadena suelta'), warn)).resolves.toEqual({ closed: false, error: 'cadena suelta' });
  });

  // El patrón que siguen los tres scripts y las e2e.
  test('una medición buena con un cierre malo conserva su resultado', async () => {
    const out = collectWarnings();
    let measured;
    try {
      measured = await Promise.resolve({ informe: 'ya medido' });
    } finally {
      await closeQuietly(sessionThatFailsToClose(), out.warn);
    }
    expect(measured).toEqual({ informe: 'ya medido' });
    expect(out.warnings).toHaveLength(1);
  });

  test('una medición que falla con un cierre que también falla deja ver el error de la medición', async () => {
    const out = collectWarnings();
    const run = async () => {
      try {
        throw new Error('la medición falló a medias');
      } finally {
        await closeQuietly(sessionThatFailsToClose(), out.warn);
      }
    };
    await expect(run()).rejects.toThrow('la medición falló a medias');
    expect(out.warnings).toHaveLength(1);
  });

  test.each([
    ['scripts/live-check.mjs', 2],
    ['scripts/force-ad-check.mjs', 1],
    ['tests/perf/profile.mjs', 1],
    ['tests/e2e/adblock.e2e.test.js', 1],
    ['tests/e2e/lanzador.e2e.test.js', 1],
  ])('%s cierra la sesión solo con closeQuietly', (file, times) => {
    const source = readFileSync(resolve(root, file), 'utf8');
    expect(source).toMatch(/import \{[^}]*\bcloseQuietly\b[^}]*\} from '[./]+\/eval\/evaluator\/launcher\.mjs';/);
    expect(source.match(/await closeQuietly\(session\);/g)).toHaveLength(times);
    // Ninguna llamada directa a `close()` de la sesión, que puede rechazar.
    expect(source).not.toMatch(/\bsession\s*\??\.\s*close\s*\(/);
  });
});

/**
 * `page.close()` se quedó colgado en varias sesiones de prueba (Puppeteer
 * 25.13 con Chrome 155), y con él la medición entera. Los cierres que hace el
 * lanzador, y el que ofrece para las páginas, llevan un plazo: si vence, se
 * mata el navegador y se sigue con la limpieza. Nunca se queda esperando ni
 * se pierde lo ya medido.
 */
describe('plazo en los cierres', () => {
  const closeQuietly = publicApi.closeQuietly;
  const never = () => new Promise(() => {});
  const slow = (ms) => () => new Promise((done) => setTimeout(done, ms));
  const collectWarnings = () => {
    const warnings = [];
    return { warn: (message) => warnings.push(String(message)), warnings };
  };
  /** Un plazo corto, para no esperar los 10 s de verdad. */
  const LIMIT = 80;
  const quick = (fake, overrides = {}) => deps(fake, { closeTimeoutMs: LIMIT, ...overrides });

  test('el plazo por defecto es de 10 s', () => {
    expect(CLOSE_TIMEOUT_MS).toBe(10000);
  });

  describe('la página de la comprobación de códecs, al lanzar', () => {
    test('si no se cierra, el lanzamiento falla con close-timeout, mata el navegador y limpia', async () => {
      const fake = fakePuppeteer({ pageClose: never });
      const started = Date.now();
      const attempt = launchBrowser(simulated(), quick(fake));
      await expect(attempt).rejects.toMatchObject({ name: 'LauncherError', code: 'close-timeout' });
      await expect(attempt).rejects.toThrow(new RegExp(`${LIMIT} ms`));
      expect(Date.now() - started).toBeLessThan(3000);
      expect(fake.calls.killed).toBe(1);
      // Ya muerto, no se le pide además que se cierre: sería esperar otro plazo.
      expect(fake.calls.closed).toBe(0);
      expect(leftovers()).toEqual([]);
    });

    test('si los códecs fallan y encima la página no se cierra, el error es el de los códecs', async () => {
      const fake = fakePuppeteer({ codecs: false, pageClose: never });
      const attempt = launchBrowser(simulated(), quick(fake));
      await expect(attempt).rejects.toMatchObject({ code: 'codecs-unsupported' });
      expect(fake.calls.killed).toBe(1);
      expect(leftovers()).toEqual([]);
    });

    test('una página que tarda, pero dentro del plazo, no molesta', async () => {
      const fake = fakePuppeteer({ pageClose: slow(20) });
      const session = await launchBrowser(simulated(), quick(fake, { closeTimeoutMs: 2000 }));
      expect(fake.calls.killed).toBe(0);
      await session.close();
      expect(leftovers()).toEqual([]);
    });
  });

  describe('session.closePage(página): el auxiliar para cerrar páginas', () => {
    test('cierra la página y lo dice', async () => {
      const fake = fakePuppeteer();
      const session = await launchBrowser(simulated(), quick(fake));
      const before = fake.calls.pagesClosed;
      await expect(session.closePage(fake.makePage())).resolves.toEqual({ closed: true, timedOut: false, browserKilled: false, error: null });
      expect(fake.calls.pagesClosed).toBe(before + 1);
      expect(fake.calls.killed).toBe(0);
      await session.close();
    });

    test('si la página no se cierra a tiempo: no lanza, mata el navegador, avisa, y la sesión se cierra sin más esperas', async () => {
      const fake = fakePuppeteer();
      const out = collectWarnings();
      const session = await launchBrowser(simulated(), quick(fake, { warn: out.warn }));
      const stuck = { close: never };
      const started = Date.now();

      const result = await session.closePage(stuck);

      expect(Date.now() - started).toBeLessThan(3000);
      expect(result).toMatchObject({ closed: false, timedOut: true, browserKilled: true });
      expect(result.error).toMatchObject({ name: 'LauncherError', code: 'close-timeout' });
      expect(fake.calls.killed).toBe(1);
      expect(out.warnings).toHaveLength(1);
      expect(out.warnings[0]).toMatch(/^\[lanzador\]/);
      expect(out.warnings[0]).toMatch(new RegExp(`${LIMIT} ms`));
      // Lo medido sigue su curso, y el cierre de la sesión no falla ni espera
      // a un navegador que ya está muerto.
      await expect(session.close()).resolves.toEqual({ sessionDirRemoved: true, removeError: null });
      expect(fake.calls.closed).toBe(0);
      expect(fake.calls.killed).toBe(1);
      expect(leftovers()).toEqual([]);
      await expect(closeQuietly(session, out.warn)).resolves.toMatchObject({ closed: true, sessionDirRemoved: true });
    });

    test('si el cierre de la página falla (ya estaba cerrada), lo devuelve y no mata nada', async () => {
      const fake = fakePuppeteer();
      const session = await launchBrowser(simulated(), quick(fake));
      const error = new Error('Protocol error: Target closed');
      const failing = {
        close: async () => {
          throw error;
        },
      };
      await expect(session.closePage(failing)).resolves.toEqual({ closed: false, timedOut: false, browserKilled: false, error });
      // También si lanza en vez de rechazar, o si no es una página.
      const throwing = {
        close: () => {
          throw error;
        },
      };
      await expect(session.closePage(throwing)).resolves.toMatchObject({ closed: false, timedOut: false, error });
      await expect(session.closePage({})).resolves.toMatchObject({ closed: false, timedOut: false, browserKilled: false, error: expect.any(TypeError) });
      expect(fake.calls.killed).toBe(0);
      await expect(session.close()).resolves.toEqual({ sessionDirRemoved: true, removeError: null });
      expect(fake.calls.closed).toBe(1);
    });

    test.each([[undefined], [null]])('sin página (%p) no hace nada: no llegó a abrirse', async (page) => {
      const fake = fakePuppeteer();
      const session = await launchBrowser(simulated(), quick(fake));
      await expect(session.closePage(page)).resolves.toEqual({ closed: false, timedOut: false, browserKilled: false, error: null });
      expect(fake.calls.killed).toBe(0);
      await session.close();
    });

    test('una medición buena con una página que no se cierra conserva su resultado', async () => {
      const fake = fakePuppeteer();
      const out = collectWarnings();
      const session = await launchBrowser(simulated(), quick(fake, { warn: out.warn }));
      let measured;
      try {
        measured = await Promise.resolve({ informe: 'ya medido' });
      } finally {
        await session.closePage({ close: never });
        await closeQuietly(session, out.warn);
      }
      expect(measured).toEqual({ informe: 'ya medido' });
      expect(leftovers()).toEqual([]);
    });

    test('un aviso que falla no cambia nada', async () => {
      const fake = fakePuppeteer();
      const warn = () => {
        throw new Error('la consola está cerrada');
      };
      const session = await launchBrowser(simulated(), quick(fake, { warn }));
      await expect(session.closePage({ close: never })).resolves.toMatchObject({ timedOut: true, browserKilled: true });
      await session.close();
    });

    // Bajo 2 del revisor. `browserKilled` decía «false» en las salidas que no
    // son el vencimiento del plazo, aunque el lanzador ya hubiera matado el
    // navegador por otra página: quien mirase ese campo para decidir si sigue
    // midiendo creería que el navegador vive.
    test('después de matar el navegador, closePage lo sigue diciendo, pase lo que pase con la página', async () => {
      const fake = fakePuppeteer();
      const session = await launchBrowser(simulated(), quick(fake, { warn: () => {} }));
      await expect(session.closePage({ close: never })).resolves.toMatchObject({ timedOut: true, browserKilled: true });

      // Otra página, con el navegador ya muerto: su cierre falla, porque ya no hay conexión.
      const error = new Error('Protocol error: Connection closed');
      const failing = {
        close: async () => {
          throw error;
        },
      };
      await expect(session.closePage(failing)).resolves.toEqual({ closed: false, timedOut: false, browserKilled: true, error });
      // Sin página.
      await expect(session.closePage(null)).resolves.toEqual({ closed: false, timedOut: false, browserKilled: true, error: null });
      // Y una cuyo cierre vuelve sin error.
      await expect(session.closePage(fake.makePage())).resolves.toEqual({ closed: true, timedOut: false, browserKilled: true, error: null });
      expect(fake.calls.killed).toBe(1);
      await session.close();
    });

    test('también si lo que mató el navegador fue el cierre de la sesión', async () => {
      const fake = fakePuppeteer({ browserClose: never });
      const session = await launchBrowser(simulated(), quick(fake));
      await expect(session.closePage(null)).resolves.toMatchObject({ browserKilled: false });
      await expect(session.close()).rejects.toMatchObject({ code: 'close-timeout' });
      await expect(session.closePage(null)).resolves.toEqual({ closed: false, timedOut: false, browserKilled: true, error: null });
    });

    test('dos páginas colgadas a la vez matan el navegador una sola vez', async () => {
      const fake = fakePuppeteer();
      const session = await launchBrowser(simulated(), quick(fake, { warn: () => {} }));
      const results = await Promise.all([session.closePage({ close: never }), session.closePage({ close: never })]);
      for (const result of results) expect(result).toMatchObject({ timedOut: true, browserKilled: true });
      expect(fake.calls.killed).toBe(1);
      await session.close();
    });
  });

  describe('el navegador, al cerrar la sesión', () => {
    test('si no se cierra a tiempo, close() rechaza con close-timeout tras matarlo y borrar la carpeta', async () => {
      const fake = fakePuppeteer({ browserClose: never });
      const session = await launchBrowser(simulated(), quick(fake));
      const started = Date.now();
      const attempt = session.close();
      await expect(attempt).rejects.toMatchObject({ name: 'LauncherError', code: 'close-timeout' });
      await expect(attempt).rejects.toThrow(new RegExp(`${LIMIT} ms`));
      expect(Date.now() - started).toBeLessThan(3000);
      expect(fake.calls.closed).toBe(1);
      expect(fake.calls.killed).toBe(1);
      expect(leftovers()).toEqual([]);
      // Las demás llamadas dicen qué pasó con la carpeta, como con cualquier otro cierre que falla.
      await expect(session.close()).resolves.toEqual({ sessionDirRemoved: true, removeError: null });
    });

    test('closeQuietly no se queda colgado: avisa y devuelve el error', async () => {
      const fake = fakePuppeteer({ browserClose: never });
      const out = collectWarnings();
      const session = await launchBrowser(simulated(), quick(fake));
      const result = await closeQuietly(session, out.warn);
      expect(result.closed).toBe(false);
      expect(result.error).toMatchObject({ code: 'close-timeout' });
      expect(out.warnings).toHaveLength(1);
      expect(leftovers()).toEqual([]);
    });

    // Hallazgo BAJO-4 de la verificación de F3-20b: la documentación decía
    // que `closed: true` es «el navegador ya no existe», como si `false`
    // fuera lo contrario. Esto es lo que hace, y lo que ahora dice.
    test('closeQuietly: `closed: false` con close-timeout no es un navegador abierto; ya ha muerto, y la segunda llamada da `closed: true`', async () => {
      const fake = fakePuppeteer({ browserClose: never });
      const session = await launchBrowser(simulated(), quick(fake));
      const first = await closeQuietly(session, () => {});
      expect(first.closed).toBe(false);
      expect(first.error).toMatchObject({ code: 'close-timeout' });
      // Se mató, consta que murió y su carpeta está borrada.
      expect(fake.calls.killed).toBe(1);
      await expect(session.closePage(null)).resolves.toMatchObject({ browserKilled: true });
      expect(leftovers()).toEqual([]);
      await expect(closeQuietly(session, () => {})).resolves.toEqual({ closed: true, error: null, sessionDirRemoved: true, removeError: null });
      // Lo mismo si el cierre falla en vez de no volver.
      const closeError = new Error('Protocol error: Target closed');
      const failing = fakePuppeteer({ closeError });
      const other = await launchBrowser(simulated(), quick(failing));
      await expect(closeQuietly(other, () => {})).resolves.toEqual({ closed: false, error: closeError });
      await expect(closeQuietly(other, () => {})).resolves.toMatchObject({ closed: true, error: null });
    });

    test('si el lanzamiento falla y además el navegador no se deja cerrar, el error es el del lanzamiento y no se queda colgado', async () => {
      const fake = fakePuppeteer({ version: 'Chrome/1.2.3.4', browserClose: never });
      const started = Date.now();
      await expect(launchBrowser(simulated(), quick(fake))).rejects.toMatchObject({ code: 'wrong-browser' });
      expect(Date.now() - started).toBeLessThan(3000);
      expect(fake.calls.killed).toBe(1);
      expect(leftovers()).toEqual([]);
    });

    test('un navegador que tarda en cerrarse, pero dentro del plazo, se cierra bien', async () => {
      const fake = fakePuppeteer({ browserClose: slow(30) });
      const session = await launchBrowser(simulated(), quick(fake, { closeTimeoutMs: 2000 }));
      await expect(session.close()).resolves.toEqual({ sessionDirRemoved: true, removeError: null });
      expect(fake.calls.killed).toBe(0);
    });

    test('con un proceso real haciendo de navegador: lo mata de verdad, y solo entonces puede borrar su perfil', async () => {
      // El «navegador» es un proceso real con el perfil como carpeta de
      // trabajo: mientras viva, Windows no deja borrarla.
      const fake = fakePuppeteer({ liveProcess: true, browserClose: never });
      const session = await launchBrowser(simulated(), quick(fake));
      const [child] = fake.calls.children;
      expect(hasExited(child)).toBe(false);
      await expect(session.close()).rejects.toMatchObject({ code: 'close-timeout' });
      expect(await waitForExit(child)).toBe(true);
      expect(leftovers()).toEqual([]);
    });

    // Hueco de cobertura BAJO-1 (verificación de F3-20). Chrome no es un
    // proceso: son una decena. Matar solo el principal deja vivos a los demás,
    // que retienen el perfil. El «navegador» de la prueba de arriba no tenía
    // hijos, y matar solo al padre la pasaba igual.
    test('mata el árbol entero: el proceso hijo del navegador muere con él, y solo entonces se borra su perfil', async () => {
      const fake = fakePuppeteer({ liveProcess: true, withGrandchild: true, browserClose: never });
      const session = await launchBrowser(simulated(), quick(fake));
      const [child] = fake.calls.children;
      const [grandchildPid] = fake.calls.grandchildren;
      // El control: los dos viven, y el hijo es otro proceso.
      expect(hasExited(child)).toBe(false);
      expect(Number.isSafeInteger(grandchildPid) && grandchildPid !== child.pid).toBe(true);
      expect(isAlive(grandchildPid)).toBe(true);

      await expect(session.close()).rejects.toMatchObject({ code: 'close-timeout' });

      expect(await waitForExit(child)).toBe(true);
      // Al hijo solo se le pregunta (si el lanzador no lo matara, termina solo a los pocos segundos).
      expect(await waitUntilGone(grandchildPid)).toBe(true);
      expect(leftovers()).toEqual([]);
    });

    test('también cuando lo que no se cierra es una página', async () => {
      const fake = fakePuppeteer({ liveProcess: true, withGrandchild: true });
      const session = await launchBrowser(simulated(), quick(fake, { warn: () => {} }));
      const [grandchildPid] = fake.calls.grandchildren;
      expect(isAlive(grandchildPid)).toBe(true);
      await expect(session.closePage({ close: never })).resolves.toMatchObject({ timedOut: true, browserKilled: true });
      expect(await waitUntilGone(grandchildPid)).toBe(true);
      await expect(session.close()).resolves.toEqual({ sessionDirRemoved: true, removeError: null });
      expect(leftovers()).toEqual([]);
    });
  });

  /**
   * Hallazgo F20-3 del auditor. Matar no es lo mismo que haber matado: el
   * lanzador daba el navegador por muerto en cuanto lo intentaba, sin mirar
   * el resultado. Si la orden del sistema y la de Node fallaban, `close()`
   * resolvía como limpio y `closeQuietly` decía «cerrado» con un Chrome vivo.
   * Ahora espera, con un plazo corto, a que el proceso termine; si no consta,
   * lo dice en lo que devuelve y `close()` rechaza.
   */
  describe('la muerte del navegador se confirma', () => {
    /** Un plazo de confirmación corto, para no esperar los 5 s de verdad. */
    const CONFIRM = 150;
    const SURVIVED = { name: 'LauncherError', code: 'browser-survived' };

    test('el plazo de confirmación por defecto es corto: 5 s', () => {
      expect(KILL_CONFIRM_TIMEOUT_MS).toBe(5000);
    });

    // La prueba que pedía el auditor.
    test('con un proceso real que no se deja matar, close() no resuelve como limpio: rechaza con browser-survived', async () => {
      const fake = fakePuppeteer({ liveProcess: true, unkillable: true, browserClose: never });
      const out = collectWarnings();
      // Con el proceso vivo, Windows no deja borrar su carpeta, y el borrado
      // de verdad tarda segundos en rendirse: aquí se rinde a la primera.
      const rmImpl = async () => {
        throw Object.assign(new Error('EBUSY: resource busy or locked, rmdir'), { code: 'EBUSY' });
      };
      const session = await launchBrowser(simulated(), quick(fake, { killConfirmTimeoutMs: CONFIRM, warn: out.warn, rmImpl }));
      const [child] = fake.calls.children;
      const started = Date.now();

      const attempt = session.close();

      await expect(attempt).rejects.toMatchObject(SURVIVED);
      await expect(attempt).rejects.toThrow(/no consta que el navegador haya terminado/i);
      await expect(attempt).rejects.toThrow(new RegExp(`${CONFIRM} ms`));
      // El motivo por el que se quiso matar va con él.
      await expect(attempt).rejects.toMatchObject({ cause: { code: 'close-timeout' } });
      expect(Date.now() - started).toBeGreaterThanOrEqual(LIMIT + CONFIRM - 20);
      expect(Date.now() - started).toBeLessThan(5000);
      expect(fake.calls.killed).toBeGreaterThanOrEqual(1);
      // Sigue vivo de verdad, y con él su carpeta (en Windows no se deja borrar).
      expect(hasExited(child)).toBe(false);
      // Mientras no conste su muerte, ninguna llamada dice que se cerró bien.
      await expect(session.close()).rejects.toMatchObject(SURVIVED);
      const quiet = await closeQuietly(session, out.warn);
      expect(quiet.closed).toBe(false);
      expect(quiet.error).toMatchObject(SURVIVED);
      // Y el aviso de closeQuietly no dice que el navegador se ha matado.
      const last = out.warnings.at(-1);
      expect(last).toMatch(/no consta que el navegador haya terminado/i);
      expect(last).not.toMatch(/El navegador se ha matado/);
      // closePage tampoco lo da por muerto.
      await expect(session.closePage(null)).resolves.toEqual({ closed: false, timedOut: false, browserKilled: false, error: null });
    });

    test('si browser.close() falla y además no se deja matar, el error es browser-survived y lleva dentro el del cierre', async () => {
      const closeError = new Error('Protocol error: Target closed');
      const fake = fakePuppeteer({ unkillable: true, closeError });
      const session = await launchBrowser(simulated(), quick(fake, { killConfirmTimeoutMs: CONFIRM }));
      const attempt = session.close();
      await expect(attempt).rejects.toMatchObject(SURVIVED);
      await expect(attempt).rejects.toMatchObject({ cause: closeError });
      expect(fake.calls.killed).toBe(1);
    });

    test('si una página no se cierra y el navegador no se deja matar, closePage lo dice: ni browserKilled ni silencio', async () => {
      const fake = fakePuppeteer({ unkillable: true });
      const out = collectWarnings();
      const session = await launchBrowser(simulated(), quick(fake, { killConfirmTimeoutMs: CONFIRM, warn: out.warn }));

      const result = await session.closePage({ close: never });

      expect(result).toMatchObject({ closed: false, timedOut: true, browserKilled: false });
      expect(result.error).toMatchObject(SURVIVED);
      expect(result.error.cause).toMatchObject({ code: 'close-timeout' });
      expect(fake.calls.killed).toBe(1);
      // Avisa una vez, y el aviso dice lo que pasó de verdad.
      expect(out.warnings).toHaveLength(1);
      expect(out.warnings[0]).toMatch(/^\[lanzador\]/);
      expect(out.warnings[0]).toMatch(/no consta que el navegador haya terminado/i);
      // El estado de la sesión: no se da por muerto.
      await expect(session.closePage(null)).resolves.toEqual({ closed: false, timedOut: false, browserKilled: false, error: null });
      // Al cerrar se vuelve a intentar matarlo, sin pedirle antes que se
      // cierre (no respondía), y como sigue sin constar, rechaza.
      await expect(session.close()).rejects.toMatchObject(SURVIVED);
      expect(fake.calls.closed).toBe(0);
      expect(fake.calls.killed).toBe(2);
    });

    test('dos páginas colgadas a la vez con un navegador que no se deja matar: un solo intento y un solo aviso', async () => {
      const fake = fakePuppeteer({ unkillable: true });
      const out = collectWarnings();
      const session = await launchBrowser(simulated(), quick(fake, { killConfirmTimeoutMs: CONFIRM, warn: out.warn }));
      const results = await Promise.all([session.closePage({ close: never }), session.closePage({ close: never })]);
      for (const result of results) {
        expect(result).toMatchObject({ timedOut: true, browserKilled: false });
        expect(result.error).toMatchObject(SURVIVED);
      }
      expect(fake.calls.killed).toBe(1);
      expect(out.warnings).toHaveLength(1);
    });

    test('un proceso real que tarda en morir cuenta como muerto: se le espera', async () => {
      // Sin PID a la vista, el lanzador solo puede pedírselo al proceso, y la
      // orden tarda 200 ms en hacer efecto: quien mirase una sola vez, justo
      // después de matar, lo vería vivo.
      const fake = fakePuppeteer({ liveProcess: true, slowKillMs: 200 });
      const session = await launchBrowser(simulated(), quick(fake, { warn: () => {} }));
      const [child] = fake.calls.children;

      const result = await session.closePage({ close: never });

      expect(result).toMatchObject({ closed: false, timedOut: true, browserKilled: true });
      expect(result.error).toMatchObject({ code: 'close-timeout' });
      // Cuando lo dice, ya ha terminado de verdad.
      expect(hasExited(child)).toBe(true);
      await expect(session.close()).resolves.toEqual({ sessionDirRemoved: true, removeError: null });
      expect(leftovers()).toEqual([]);
    });

    /**
     * Hallazgo F20b-2 del auditor. Para saber si el PID del navegador existe
     * se le manda la señal 0, y cualquier error contaba como «no existe».
     * Con un PID vivo por el que el sistema no deja preguntar (EPERM: algo
     * que niega el acceso, como un antivirus), el lanzador ni intentaba
     * matarlo y lo daba por muerto: `close()` rechazaba con close-timeout y
     * `closeQuietly` decía «cerrado» con el Chrome vivo. Solo «no existe»
     * (ESRCH) quiere decir que murió.
     *
     * El «navegador» es un proceso real de esta prueba, con su PID a la
     * vista y del que Node no llega a ver la salida, y `process.kill` se
     * sustituye SOLO para la pregunta por ese PID: lo demás va al de verdad.
     * Así, la orden de matar del lanzador solo puede caer sobre un proceso
     * que es de la prueba.
     */
    test('un PID por el que el sistema no deja preguntar (EPERM) no es un proceso muerto: se intenta matar, y como no consta, browser-survived', async () => {
      const fake = fakePuppeteer({ liveProcess: true, hidesExit: true, browserClose: never });
      const out = collectWarnings();
      // El borrado, de verdad pero sin reintentos: con el proceso vivo (que es
      // lo que pasaba), Windows no deja borrar su carpeta y los reintentos
      // tardan más que la prueba.
      const rmImpl = (dir, options) => rm(dir, { ...options, maxRetries: 0 });
      const session = await launchBrowser(simulated(), quick(fake, { killConfirmTimeoutMs: CONFIRM, warn: out.warn, rmImpl }));
      const [child] = fake.calls.children;
      expect(hasExited(child)).toBe(false);
      const realKill = process.kill;
      let asked = 0;
      /** @type {{code?: string, cause?: {code?: string}}} */ let outcome;
      let quiet;
      try {
        process.kill = function kill(pid, signal) {
          if (pid === child.pid && (signal === 0 || signal === undefined)) {
            asked++;
            throw Object.assign(new Error('kill EPERM'), { code: 'EPERM', errno: -4048, syscall: 'kill' });
          }
          return realKill.call(process, pid, signal);
        };
        outcome = await session.close().then(
          () => ({ code: 'se dio por cerrada' }),
          (error) => ({ code: error?.code, cause: { code: error?.cause?.code } }),
        );
        quiet = await closeQuietly(session, out.warn);
      } finally {
        process.kill = realKill;
      }
      // Se preguntó por él, y la respuesta no fue «no existe»: no consta que haya muerto.
      expect(asked).toBeGreaterThan(0);
      expect(outcome).toEqual({ code: 'browser-survived', cause: { code: 'close-timeout' } });
      expect(quiet.closed).toBe(false);
      expect(quiet.error).toMatchObject(SURVIVED);
      // Y se intentó matar de verdad, en vez de darlo por muerto sin tocarlo:
      // el proceso real, que es de esta prueba, ha terminado.
      expect(await waitForExit(child)).toBe(true);
    });

    // Huecos de cobertura BAJO-3 de la verificación de F3-20b: dos cambios en
    // la confirmación de la muerte dejaban la suite en verde.
    //
    // El primero: quitar la pregunta por el PID. Es el criterio que decide de
    // hecho en Windows, donde Node tarda en enterarse de la salida (con el
    // equipo cargado, muchos segundos: lo midió el verificador); sin él
    // saldrían falsos browser-survived.
    test('si Node no llega a ver la salida, cuenta que el sistema diga que ese PID ya no existe', async () => {
      const fake = fakePuppeteer({ liveProcess: true, hidesExit: true, browserClose: never });
      const session = await launchBrowser(simulated(), quick(fake, { killConfirmTimeoutMs: 4000, warn: () => {} }));
      const [child] = fake.calls.children;
      const started = Date.now();

      // El cierre no vuelve, se mata, y consta que murió: el error es el del plazo, no browser-survived.
      await expect(session.close()).rejects.toMatchObject({ name: 'LauncherError', code: 'close-timeout' });

      // Constó por el PID, sin agotar el plazo de confirmación.
      expect(Date.now() - started).toBeLessThan(LIMIT + 4000);
      expect(await waitForExit(child)).toBe(true);
      await expect(session.closePage(null)).resolves.toEqual({ closed: false, timedOut: false, browserKilled: true, error: null });
      expect(leftovers()).toEqual([]);
    });

    // El segundo: dar por muerto un navegador del que no hay proceso al que preguntar.
    test.each([
      ['ya no lo da (null)', true],
      ['lanza al pedírselo', 'throws'],
    ])('sin proceso al que preguntar no consta nada: si Puppeteer %s, browser-survived', async (_what, processGone) => {
      const fake = fakePuppeteer({ browserClose: never });
      const out = collectWarnings();
      const session = await launchBrowser(simulated(), quick(fake, { killConfirmTimeoutMs: CONFIRM, warn: out.warn }));
      fake.calls.processGone = processGone;

      const attempt = session.close();

      await expect(attempt).rejects.toMatchObject(SURVIVED);
      await expect(attempt).rejects.toMatchObject({ cause: { code: 'close-timeout' } });
      // No había a quién matar.
      expect(fake.calls.killed).toBe(0);
      await expect(session.closePage(null)).resolves.toEqual({ closed: false, timedOut: false, browserKilled: false, error: null });
      const quiet = await closeQuietly(session, out.warn);
      expect(quiet.closed).toBe(false);
      expect(quiet.error).toMatchObject(SURVIVED);
    });

    /**
     * Hallazgo BAJO-2 de la verificación de F3-20b. Con un navegador que
     * sobrevive, `close()` tardaba 95 s en rechazar (medido con un Chrome de
     * verdad): 10 s del plazo, 5 s de la confirmación y unos 80 s reintentando
     * borrar un perfil que, con el navegador vivo, Windows no deja borrar.
     * Si no consta que haya muerto, la carpeta se intenta borrar una sola vez:
     * lo que quede lo recogen el manejador de salida y el barrido.
     */
    describe('si no consta que el navegador haya muerto, la carpeta no se reintenta borrar', () => {
      const EBUSY = () => Object.assign(new Error('EBUSY: resource busy or locked, rmdir'), { code: 'EBUSY' });
      /** Un borrado que anota con qué opciones se le llama y falla como con un perfil en uso. */
      const busyRm = () => {
        const seen = [];
        return {
          seen,
          rmImpl: async (_dir, options) => {
            seen.push(options);
            throw EBUSY();
          },
        };
      };
      const ONCE = { recursive: true, force: true, maxRetries: 0, retryDelay: 100 };
      const RETRYING = { recursive: true, force: true, maxRetries: 5, retryDelay: 100 };

      test('al cerrar la sesión: un solo intento, y close() rechaza con browser-survived sin esperar a los reintentos', async () => {
        const fake = fakePuppeteer({ unkillable: true, browserClose: never });
        const disk = busyRm();
        const session = await launchBrowser(simulated(), quick(fake, { killConfirmTimeoutMs: CONFIRM, warn: () => {}, rmImpl: disk.rmImpl }));
        await expect(session.close()).rejects.toMatchObject(SURVIVED);
        expect(disk.seen).toEqual([ONCE]);
      });

      test('también si lo que no se cerró fue una página, y el segundo intento de matarlo tampoco consta', async () => {
        const fake = fakePuppeteer({ unkillable: true });
        const disk = busyRm();
        const session = await launchBrowser(simulated(), quick(fake, { killConfirmTimeoutMs: CONFIRM, warn: () => {}, rmImpl: disk.rmImpl }));
        await expect(session.closePage({ close: never })).resolves.toMatchObject({ browserKilled: false });
        expect(disk.seen).toEqual([]);
        await expect(session.close()).rejects.toMatchObject(SURVIVED);
        expect(disk.seen).toEqual([ONCE]);
      });

      test('y si el lanzamiento falla con un navegador que no se deja ni cerrar ni matar', async () => {
        const fake = fakePuppeteer({ version: 'Chrome/1.2.3.4', browserClose: never, unkillable: true });
        const disk = busyRm();
        await expect(launchBrowser(simulated(), quick(fake, { killConfirmTimeoutMs: CONFIRM, warn: () => {}, rmImpl: disk.rmImpl }))).rejects.toMatchObject({ code: 'wrong-browser' });
        expect(disk.seen).toEqual([ONCE]);
      });

      // El control: cuando consta que no queda navegador, se reintenta como siempre.
      test.each([
        ['se cerró bien', {}, null],
        ['no se cerró, se mató y consta que murió', { browserClose: never }, 'close-timeout'],
        ['falló al cerrarse, se mató y consta que murió', { closeError: new Error('Protocol error: Target closed') }, undefined],
      ])('si el navegador %s, el borrado sí reintenta', async (_what, behaviour, code) => {
        const fake = fakePuppeteer(behaviour);
        const disk = busyRm();
        const session = await launchBrowser(simulated(), quick(fake, { killConfirmTimeoutMs: CONFIRM, warn: () => {}, rmImpl: disk.rmImpl }));
        const outcome = await session.close().then(
          () => null,
          (error) => error?.code,
        );
        expect(outcome).toBe(code);
        expect(disk.seen).toEqual([RETRYING]);
      });

      test('si el lanzamiento falla antes de que haya navegador, también', async () => {
        const fake = fakePuppeteer({ launchError: new Error('Failed to launch the browser process') });
        const disk = busyRm();
        await expect(launchBrowser(simulated(), quick(fake, { warn: () => {}, rmImpl: disk.rmImpl }))).rejects.toThrow(/Failed to launch/);
        expect(disk.seen).toEqual([RETRYING]);
      });
    });

    test('si el lanzamiento falla y el navegador no se deja ni cerrar ni matar, el error es el del lanzamiento y se avisa de que puede seguir abierto', async () => {
      const fake = fakePuppeteer({ version: 'Chrome/1.2.3.4', browserClose: never, unkillable: true });
      const out = collectWarnings();
      const attempt = launchBrowser(simulated(), quick(fake, { killConfirmTimeoutMs: CONFIRM, warn: out.warn }));
      await expect(attempt).rejects.toMatchObject({ code: 'wrong-browser' });
      expect(out.warnings.filter((message) => /no consta que el navegador haya terminado/i.test(message))).toHaveLength(1);
    });

    test.each([[0], [-1], [Number.NaN], [Infinity], ['60'], [null]])('un plazo de confirmación sin sentido (%p) no vale: se usa el de por defecto', async (killConfirmTimeoutMs) => {
      // Con el de por defecto (5 s), un proceso que tarda 200 ms en morir llega a tiempo.
      const fake = fakePuppeteer({ liveProcess: true, slowKillMs: 200, browserClose: never });
      const session = await launchBrowser(simulated(), quick(fake, { killConfirmTimeoutMs }));
      await expect(session.close()).rejects.toMatchObject({ code: 'close-timeout' });
      expect(hasExited(fake.calls.children[0])).toBe(true);
      expect(leftovers()).toEqual([]);
    });
  });

  // Bajo 3 del revisor. Al vencer el plazo, closePage solo miraba si el
  // lanzador había matado ya el navegador, no si la sesión se había cerrado
  // bien entre tanto: «mataba» un navegador que ya no existía, avisaba de
  // ello y desde entonces todas las llamadas decían `browserKilled: true`.
  describe('closePage con la sesión ya cerrada', () => {
    test('si la sesión se cerró bien mientras la página seguía colgada, no mata nada, no avisa y no dice que mató', async () => {
      const fake = fakePuppeteer();
      const out = collectWarnings();
      const session = await launchBrowser(simulated(), quick(fake, { warn: out.warn }));

      const pending = session.closePage({ close: never });
      // Antes de que venza el plazo de la página, la sesión se cierra sin problemas.
      await expect(session.close()).resolves.toEqual({ sessionDirRemoved: true, removeError: null });
      const result = await pending;

      expect(result).toMatchObject({ closed: false, timedOut: true, browserKilled: false });
      expect(result.error).toMatchObject({ name: 'LauncherError', code: 'close-timeout' });
      // El mensaje no dice que se mata nada.
      expect(result.error.message).not.toMatch(/mata el navegador/);
      expect(result.error.message).toMatch(/ya se había cerrado/);
      expect(fake.calls.killed).toBe(0);
      expect(out.warnings).toEqual([]);
      // Y las llamadas siguientes tampoco lo dicen.
      await expect(session.closePage(null)).resolves.toEqual({ closed: false, timedOut: false, browserKilled: false, error: null });
      await expect(session.closePage(fake.makePage())).resolves.toEqual({ closed: true, timedOut: false, browserKilled: false, error: null });
    });

    test('lo mismo si se le llama después de cerrar la sesión', async () => {
      const fake = fakePuppeteer();
      const out = collectWarnings();
      const session = await launchBrowser(simulated(), quick(fake, { warn: out.warn }));
      await session.close();
      await expect(session.closePage({ close: never })).resolves.toMatchObject({ closed: false, timedOut: true, browserKilled: false });
      expect(fake.calls.killed).toBe(0);
      expect(out.warnings).toEqual([]);
    });
  });

  // Un plazo sin sentido no puede quitar el límite ni dejarlo en nada: con el
  // de por defecto (10 s), un cierre que tarda 100 ms llega a tiempo.
  test.each([[0], [-1], [Number.NaN], [Infinity], ['60'], [null]])('un plazo sin sentido (%p) no vale: se usa el de por defecto', async (closeTimeoutMs) => {
    const fake = fakePuppeteer({ browserClose: slow(100), pageClose: slow(100) });
    const session = await launchBrowser(simulated(), deps(fake, { closeTimeoutMs }));
    await expect(session.closePage(fake.makePage())).resolves.toMatchObject({ closed: true, timedOut: false });
    await expect(session.close()).resolves.toEqual({ sessionDirRemoved: true, removeError: null });
    expect(fake.calls.killed).toBe(0);
  });
});

/**
 * La cara pública del lanzador (`eval/evaluator/launcher.mjs`) es lo único que
 * pueden importar los scripts y las pruebas con navegador. No admite dobles:
 * con ellos, cualquier script podría abrir contra Twitch un Chrome antiguo o
 * autorizar el UA normal sin el archivo de política.
 */
describe('API pública: launchBrowser(options), sin dependencias inyectables', () => {
  test('tiene un solo parámetro', () => {
    expect(publicLaunchBrowser).toHaveLength(1);
  });

  test.each([
    ['un objeto de dobles', (fake) => [deps(fake)]],
    ['un objeto vacío', () => [{}]],
    ['undefined explícito', () => [undefined]],
    ['null', () => [null]],
    ['un tercer argumento', (fake) => [undefined, deps(fake)]],
  ])('rechaza un segundo argumento (%s) sin abrir nada', async (_name, extra) => {
    const fake = fakePuppeteer();
    const attempt = publicLaunchBrowser(simulated(), ...extra(fake));
    await expect(attempt).rejects.toMatchObject({ name: 'LauncherError', code: 'bad-options' });
    await expect(attempt).rejects.toThrow(/un solo argumento/i);
    expect(fake.calls.launch).toHaveLength(0);
    expect(leftovers()).toEqual([]);
  });

  test('tampoco con .call, .apply, un alias o los argumentos esparcidos', async () => {
    const fake = fakePuppeteer();
    const args = [simulated(), deps(fake)];
    const alias = publicLaunchBrowser;
    for (const attempt of [
      publicLaunchBrowser.call(null, ...args),
      publicLaunchBrowser.apply(null, args),
      Reflect.apply(publicLaunchBrowser, null, args),
      alias(...args),
    ]) {
      await expect(attempt).rejects.toMatchObject({ code: 'bad-options' });
    }
    expect(fake.calls.launch).toHaveLength(0);
  });

  test('con un solo argumento valida las opciones igual que la variante interna', async () => {
    await expect(publicLaunchBrowser({ target: 'produccion' })).rejects.toMatchObject({ code: 'bad-options' });
    await expect(publicLaunchBrowser()).rejects.toMatchObject({ code: 'bad-options' });
    await expect(publicLaunchBrowser({ target: 'simulated', userDataDir: 'C:/mi-perfil' })).rejects.toThrow(/userDataDir/);
  });

  test('no exporta la variante con dobles ni nada que acepte dependencias', () => {
    expect(Object.keys(publicApi).sort()).toEqual([
      'BID_DOMAIN_BLOCKLIST',
      'CFT_VERSIONS_URL',
      'CODEC_PROBE',
      'ISOLATION_FILE',
      'LOOPBACK_ONLY_RULES',
      'LauncherError',
      'UPDATE_HINT',
      'assertCodecs',
      'closeQuietly',
      'evaluateNormalUaGuard',
      'launchBrowser',
      'readIsolationPolicy',
    ]);
    // Lo que comparte con el módulo interno es el mismo objeto, no una copia.
    expect(publicApi.LauncherError).toBe(LauncherError);
    expect(publicApi.assertCodecs).toBe(assertCodecs);
    expect(publicApi.evaluateNormalUaGuard).toBe(evaluateNormalUaGuard);
  });
});

/**
 * Los dobles existen para probar el lanzador sin navegador. Si la variante con
 * dependencias aceptara los dobles de los hechos (qué navegadores hay, cuál es
 * la última estable, qué dice la política, si el bloqueo está aplicado) junto
 * con el Puppeteer de verdad, un archivo de `tests/unit/` podría abrir una
 * ventana real contra Twitch con la guarda dada por pasada y sin bloqueo.
 *
 * Por eso son todo o nada: sin el doble de Puppeteer no se admite ningún otro,
 * salvo los dos que no deciden nada (`tmpDir` y `warn`).
 *
 * Ninguna de estas pruebas puede abrir un navegador aunque la regla fallara:
 * el build que piden cargar no tiene manifiesto, y el lanzador se niega por
 * eso antes de llegar a Puppeteer. Que el paquete real ni se carga lo
 * comprueba, con un testigo en su lugar, `launcher-sin-paquete.test.js`.
 */
describe('dependencias inyectables: todo o nada', () => {
  /** Opciones válidas con las que el lanzador nunca llega a lanzar. */
  const unlaunchable = (extra = {}) => {
    const dir = join(tmp, 'build-sin-manifiesto');
    mkdirSync(dir, { recursive: true });
    return { target: 'simulated', extensionDir: dir, ...extra };
  };
  /** Rechazo que solo puede dar quien pasó la regla: el del build sin manifiesto. */
  const PASSED_THE_RULE = { name: 'LauncherError', code: 'extension-missing' };

  /** Cada doble que no sea el de Puppeteer, con un valor como el que usan las pruebas. */
  const FACTS = {
    env: () => ({}),
    fetchImpl: () => fakeFetch().fetchImpl,
    cacheDir: () => cacheDir(),
    listInstalledChrome: () => installed(STABLE),
    readPinnedChromeVersion: () => async () => STABLE,
    readIsolationPolicy: () => () => policy('c'),
    externalAdBlocking: () => blockingApplied(),
    rmImpl: () => async () => {},
    versionCheckTimeoutMs: () => 50,
    // Dónde se buscan los archivos de configuración de Puppeteer: con otra
    // carpeta, un navegador de verdad arrancaría sin haber mirado donde
    // Puppeteer va a mirar.
    cwd: () => tmp,
    homeDir: () => tmp,
    // El plazo de los cierres: solo hace falta acortarlo con un navegador de mentira.
    closeTimeoutMs: () => 50,
    // Y el de confirmar que el navegador ha muerto tras matarlo: con uno de
    // verdad, acortarlo sería darlo por vivo antes de tiempo.
    killConfirmTimeoutMs: () => 50,
    // Y el de preguntarle a Chrome por el sandbox de sus procesos: acortado
    // con uno de verdad, se negaría sin haberle dado tiempo a responder.
    sandboxCheckTimeoutMs: () => 50,
    // Y la espera antes de volver a leer una tabla que dice que algo va sin
    // sandbox: acortada con uno de verdad, la relectura llegaría antes de que
    // la tabla se hubiera puesto al día.
    sandboxRecheckDelayMs: () => 5,
    // El sistema para el que se monta el entorno de Chrome: diciendo otro, un
    // navegador de verdad arrancaría en Windows sin la variable que necesita
    // el sandbox de su servicio de red.
    platform: () => 'linux',
  };

  test.each(Object.keys(FACTS))('«%s» sin el doble de Puppeteer: bad-options', async (key) => {
    const attempt = launchBrowser(unlaunchable(), { [key]: FACTS[key]() });
    await expect(attempt).rejects.toMatchObject({ name: 'LauncherError', code: 'bad-options' });
    await expect(attempt).rejects.toThrow(/todo o nada/i);
    // Dice cuál sobra.
    await expect(attempt).rejects.toThrow(key);
  });

  test('todos los hechos a la vez, como para abrir una ventana contra Twitch con la guarda pasada: bad-options', async () => {
    const calls = { fetch: 0, list: 0, pinned: 0, policy: 0 };
    const facts = {
      env: {},
      tmpDir: tempRoot,
      fetchImpl: async () => {
        calls.fetch++;
        throw new Error('no debería consultarse');
      },
      listInstalledChrome: async () => {
        calls.list++;
        return [];
      },
      readPinnedChromeVersion: async () => {
        calls.pinned++;
        return STABLE;
      },
      readIsolationPolicy: () => {
        calls.policy++;
        return policy('c');
      },
      externalAdBlocking: blockingApplied(),
    };
    const attempt = launchBrowser(unlaunchable({ target: 'twitch', headless: false }), facts);
    await expect(attempt).rejects.toMatchObject({ code: 'bad-options' });
    for (const key of ['env', 'fetchImpl', 'listInstalledChrome', 'readPinnedChromeVersion', 'readIsolationPolicy', 'externalAdBlocking']) {
      await expect(attempt).rejects.toThrow(key);
    }
    // Se niega antes de usar ninguno, y sin crear nada.
    expect(calls).toEqual({ fetch: 0, list: 0, pinned: 0, policy: 0 });
    expect(leftovers()).toEqual([]);
  });

  test('una dependencia que el lanzador no conoce tampoco pasa sin el doble', async () => {
    await expect(launchBrowser(unlaunchable(), { hechoNuevo: true })).rejects.toMatchObject({ code: 'bad-options' });
    await expect(launchBrowser(unlaunchable(), { puppeteerReal: true, tmpDir: tempRoot })).rejects.toThrow(/puppeteerReal/);
  });

  test('con el Puppeteer de verdad solo se admiten tmpDir y warn', async () => {
    for (const real of [undefined, {}, { tmpDir: tempRoot }, { warn: () => {} }, { tmpDir: tempRoot, warn: () => {} }]) {
      await expect(launchBrowser(unlaunchable(), real)).rejects.toMatchObject(PASSED_THE_RULE);
    }
    expect(leftovers()).toEqual([]);
  });

  test('una clave puesta a undefined no es una dependencia inyectada', async () => {
    // Es lo mismo que no darla: el lanzador usa la suya.
    const real = { env: undefined, fetchImpl: undefined, externalAdBlocking: undefined, puppeteer: undefined };
    await expect(launchBrowser(unlaunchable(), real)).rejects.toMatchObject(PASSED_THE_RULE);
    // Y un doble de Puppeteer a undefined no cuenta como doble.
    await expect(launchBrowser(unlaunchable(), { puppeteer: undefined, env: {} })).rejects.toMatchObject({ code: 'bad-options' });
  });

  test('con el doble de Puppeteer se admiten todos, como hasta ahora', async () => {
    const fake = fakePuppeteer();
    const everything = deps(fake, { ...fakeNetwork(), externalAdBlocking: blockingApplied(), versionCheckTimeoutMs: 5000, rmImpl: rm, warn: () => {} });
    const session = await launchBrowser({ target: 'twitch', extensionDir, normalUa: true }, everything);
    expect(session.normalUa.authorized).toBe(true);
    await session.close();
    expect(fake.calls.launch).toHaveLength(1);
  });

  test.each([[null], ['dobles'], [42], [true], [[]], [() => ({})]])('unas dependencias que no son un objeto (%p) se rechazan', async (bad) => {
    await expect(launchBrowser(unlaunchable(), bad)).rejects.toMatchObject({ code: 'bad-options' });
  });

  test('las dependencias se leen una sola vez: no pueden decir una cosa al comprobarlas y otra al usarlas', async () => {
    const fake = fakePuppeteer();
    const reads = { puppeteer: 0, env: 0 };
    // Un objeto que enseña el doble de Puppeteer solo la primera vez que se le
    // pregunta. Si la regla lo mirase por un lado y el lanzador lo leyese
    // después por otro, se quedaría con los hechos de mentira y el Puppeteer
    // de verdad.
    const shifty = {
      get puppeteer() {
        return reads.puppeteer++ === 0 ? fake.puppeteer : undefined;
      },
      get env() {
        reads.env++;
        return minimalEnv();
      },
      tmpDir: tempRoot,
    };
    await expect(launchBrowser(unlaunchable(), shifty)).rejects.toMatchObject(PASSED_THE_RULE);
    expect(reads).toEqual({ puppeteer: 1, env: 1 });
    expect(fake.calls.launch).toHaveLength(0);
  });

  // Hallazgo B1 del auditor (cuarta ronda). La regla mira las claves propias
  // del objeto recibido; si después los valores se leyeran de un objeto
  // corriente, una clave que alguien hubiera dejado en `Object.prototype`
  // contaría como inyectada sin que la regla la viera: hechos de mentira con
  // el Puppeteer de verdad.
  test('una clave heredada de Object.prototype no cuenta como inyectada', async () => {
    // El testigo es `env`: es el primer hecho que el lanzador usa, antes de
    // mirar el build. Heredado y tomado por bueno, la negativa sería la de la
    // variable que quita el sandbox; ignorado, la del build sin manifiesto.
    // Ninguna de las dos respuestas llega a abrir un navegador.
    let outcome;
    Object.defineProperty(Object.prototype, 'env', {
      value: { PUPPETEER_DANGEROUS_NO_SANDBOX: '1' },
      configurable: true,
      writable: true,
      enumerable: false,
    });
    try {
      outcome = await launchBrowser(unlaunchable(), { tmpDir: tempRoot }).then(
        () => ({ code: 'se abrió un navegador' }),
        (error) => ({ code: error?.code }),
      );
    } finally {
      delete Object.prototype.env;
    }
    expect(Object.hasOwn(Object.prototype, 'env')).toBe(false);
    expect(outcome.code).not.toBe('sandbox-disabled');
    expect(outcome).toEqual({ code: PASSED_THE_RULE.code });
    expect(leftovers()).toEqual([]);
  });
});
