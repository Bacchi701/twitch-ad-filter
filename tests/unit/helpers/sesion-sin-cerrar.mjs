/**
 * Script auxiliar de `tests/unit/launcher.test.js`: abre una sesión con el
 * lanzador y MUERE sin llamar a `session.close()`, que es lo que le pasa a un
 * script de pruebas cuando algo falla a medias.
 *
 * No abre ningún navegador. Puppeteer es un doble, y el «navegador» es un
 * proceso real e inofensivo (un Node que no hace nada) con su carpeta de
 * trabajo dentro del perfil de la sesión: mientras viva, Windows no deja
 * borrar esa carpeta, igual que con el perfil de un Chrome abierto.
 *
 * Uso: node sesion-sin-cerrar.mjs <exit|throw|reject> <tmpDir> <extensionDir> <notaJson> <cacheDir>
 * Deja en <notaJson> el PID del «navegador», para que la prueba compruebe que
 * ya no existe. La prueba solo pregunta por ese PID; no lo mata.
 */

import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { launchBrowserWithDeps } from '../../../eval/evaluator/launcher-interno.mjs';
import { chromeArgsLikePuppeteer, puppeteerDefaultArgs } from './argumentos-puppeteer.mjs';
import { sandboxTable } from './tabla-sandbox.mjs';

const [mode, tmpDir, extensionDir, noteFile, cacheDir] = process.argv.slice(2);

/**
 * El «Chrome» de mentira que el lanzador cree que abre: un archivo vacío en
 * una caché de mentira, donde lo dejaría Puppeteer (el lanzador comprueba que
 * el ejecutable está, de verdad, en la carpeta de su versión).
 */
const VERSION = '155.0.8059.39';
const EXECUTABLE = join(cacheDir, 'chrome', `win64-${VERSION}`, 'chrome-win64', 'chrome.exe');
mkdirSync(dirname(EXECUTABLE), { recursive: true });
writeFileSync(EXECUTABLE, '');

/**
 * Cuánto vive, como mucho, el proceso que hace de navegador. Lo tiene que
 * matar el lanzador, al morir este script; si no lo hiciera, la prueba lo
 * vería vivo y fallaría, y el proceso terminaría solo pasado este tiempo. Así
 * la prueba no tiene que matar a nadie por un PID leído de un archivo.
 */
const BROWSER_LIFETIME_MS = 20000;

/** @param {string} cwd */
function spawnLiveProcess(cwd) {
  mkdirSync(cwd, { recursive: true });
  return new Promise((resolveSpawn, rejectSpawn) => {
    const child = spawn(process.execPath, ['-e', `process.stdout.write('listo'); setTimeout(() => {}, ${BROWSER_LIFETIME_MS});`], {
      cwd,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    child.once('error', rejectSpawn);
    child.stdout.once('data', () => resolveSpawn(child));
  });
}

const puppeteer = {
  // Lo que el lanzador le pregunta antes de lanzar: sus argumentos por defecto.
  defaultArgs: async (options) => puppeteerDefaultArgs({ headless: options?.headless !== false }),
  async launch(options) {
    const child = await spawnLiveProcess(options.userDataDir);
    // Ni la tubería ni el proceso deben retener a este script: tiene que poder
    // morir con el «navegador» abierto.
    child.stdout.destroy();
    child.unref();
    writeFileSync(noteFile, JSON.stringify({ pid: child.pid }));
    return {
      process: () => ({
        pid: child.pid,
        spawnfile: options.executablePath,
        // Como Puppeteer: los argumentos que se le dan y, si faltan, la
        // tubería (o un puerto) y un perfil.
        spawnargs: [options.executablePath, ...chromeArgsLikePuppeteer(options, join(tmpDir, 'perfil-que-crearia-puppeteer'))],
        get exitCode() {
          return child.exitCode;
        },
        get signalCode() {
          return child.signalCode;
        },
        kill: (signal) => child.kill(signal),
      }),
      version: async () => `Chrome/${VERSION}`,
      userAgent: async () => 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) HeadlessChrome/155.0.0.0',
      waitForTarget: async () => ({
        type: () => 'service_worker',
        url: () => 'chrome-extension://abcdefghijklmnopabcdefghijklmnop/background/service-worker.js',
      }),
      // La página de las comprobaciones del lanzamiento: los códecs y, en la
      // página interna del sandbox, la tabla de un navegador que va entero
      // con sandbox.
      newPage: async () => {
        let url = 'about:blank';
        return {
          goto: async (to) => {
            url = to;
            return null;
          },
          evaluate: async () => (url === 'chrome://sandbox' ? sandboxTable() : true),
          close: async () => {},
        };
      },
      close: async () => {},
    };
  },
};

await launchBrowserWithDeps(
  { target: 'simulated', extensionDir },
  {
    puppeteer,
    // Lo mínimo con lo que el lanzador arranca en Windows: la variable que
    // necesita el sandbox del servicio de red de Chrome.
    env: { LOCALAPPDATA: join(tmpDir, 'AppData', 'Local') },
    tmpDir,
    cacheDir,
    // Ni la caché de Puppeteer ni su versión son las reales: no se abre nada.
    readPinnedChromeVersion: async () => VERSION,
    listInstalledChrome: async () => [{ browser: 'chrome', buildId: VERSION, executablePath: EXECUTABLE }],
  },
);

if (mode === 'exit') process.exit(3);
if (mode === 'throw') {
  setTimeout(() => {
    throw new Error('fallo sin capturar a mitad de la prueba');
  }, 0);
} else if (mode === 'reject') {
  await Promise.reject(new Error('promesa rechazada a mitad de la prueba'));
} else {
  throw new Error(`modo desconocido: ${mode}`);
}
