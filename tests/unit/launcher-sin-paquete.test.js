/**
 * Hechos de confianza, todo o nada: lo que pasa con el paquete de Puppeteer.
 *
 * La variante del lanzador con dependencias inyectables usa el Puppeteer de
 * verdad cuando no se le da un doble. Si a la vez aceptara los dobles de los
 * hechos que deciden la confianza (el bloqueo de anunciantes aplicado, la
 * política de aislamiento, la última estable, los navegadores instalados), un
 * archivo de `tests/unit/` podría abrir una ventana real contra Twitch con la
 * guarda del UA normal dada por pasada.
 *
 * Aquí el paquete está sustituido por un testigo, para todo el archivo: no se
 * puede abrir ningún navegador, pase lo que pase, y se ve si el lanzador llega
 * a cargarlo y si llega a pedirle que lance. El nombre del paquete se monta en
 * tiempo de ejecución porque otra prueba (`no-sandbox-flag.test.js`) prohíbe
 * nombrarlo en una cadena fuera del lanzador; aquí no se importa: se tapa.
 */

import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const PKG = ['pup', 'peteer'].join('');
const STABLE = '155.0.8059.39';

/**
 * Lo que ha visto el testigo. `loaded` cuenta las veces que se ha cargado el
 * paquete, y el paquete se carga una sola vez por archivo de pruebas: después
 * de la primera, ya no se puede ver si alguien lo vuelve a pedir. Por eso EL
 * ORDEN DE LAS PRUEBAS DE ESTE ARCHIVO IMPORTA: las que comprueban que no se
 * ha cargado van antes del control que sí lo carga. Cambiarlas de sitio las
 * hace fallar, no pasar.
 */
const witness = { loaded: 0, launches: [] };

import.meta.jest.unstable_mockModule(PKG, () => {
  witness.loaded++;
  return {
    default: {
      async launch(options) {
        witness.launches.push(options);
        throw new Error('el testigo no abre navegadores');
      },
    },
    PUPPETEER_REVISIONS: { chrome: STABLE },
  };
});

// Después de tapar el paquete: el lanzador lo carga, si lo carga, al lanzar.
const { launchBrowserWithDeps } = await import('../../eval/evaluator/launcher-interno.mjs');

/** @type {string} */ let tmp;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'ttvab-launcher-test-'));
});

afterEach(async () => {
  import.meta.jest.restoreAllMocks();
  await rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

// Hallazgo M1 del auditor (revisión de F3-20). El lanzador cargaba el paquete
// antes de mirar si había un archivo de configuración. Con Puppeteer 25.13 no
// pasaba nada, porque ese no lee su configuración hasta que se le pide un
// navegador; pero uno que la lea al cargarse (el 24.43.1 lo hace) ejecutaría
// el archivo antes de la negativa. La negativa va antes de tocar el paquete,
// sea el que sea.
test('con un archivo de configuración en la carpeta de trabajo, el lanzador se niega sin haber cargado el paquete', async () => {
  const sessions = join(tmp, 'sesiones');
  mkdirSync(sessions);
  // La carpeta de trabajo es la de este proceso, que no se puede inyectar sin
  // el doble de Puppeteer: se le hace decir otra, sin cambiarla de verdad.
  const workDir = join(tmp, 'carpeta-de-trabajo');
  mkdirSync(workDir);
  const configFile = join(workDir, `.${PKG}rc.cjs`);
  writeFileSync(configFile, "require('node:fs').writeFileSync(require('node:path').join(__dirname, 'ejecutado.txt'), 'x'); module.exports = {};");
  import.meta.jest.spyOn(process, 'cwd').mockReturnValue(workDir);

  const attempt = launchBrowserWithDeps({ target: 'simulated', extensionDir: null }, { tmpDir: sessions });

  await expect(attempt).rejects.toMatchObject({ name: 'LauncherError', code: 'config-file-found' });
  await expect(attempt).rejects.toThrow(configFile);
  // El paquete no ha llegado a cargarse, y nadie ha ejecutado el archivo.
  expect(witness.loaded).toBe(0);
  expect(witness.launches).toEqual([]);
  expect(existsSync(join(workDir, 'ejecutado.txt'))).toBe(false);
  expect(readdirSync(sessions)).toEqual([]);
});

test('con hechos inyectados y sin el doble de Puppeteer, el lanzador se niega sin cargar el paquete real', async () => {
  // Todo lo que haría falta para abrir una ventana contra Twitch con la guarda
  // del UA normal pasada, salvo el doble de Puppeteer.
  const sessions = join(tmp, 'sesiones');
  mkdirSync(sessions);
  const facts = {
    env: {},
    tmpDir: sessions,
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ channels: { Stable: { version: STABLE } } }) }),
    listInstalledChrome: async () => [
      { browser: 'chrome', buildId: STABLE, executablePath: resolve(tmp, 'cache', 'chrome', `win64-${STABLE}`, 'chrome-win64', 'chrome.exe') },
    ],
    readPinnedChromeVersion: async () => STABLE,
    readIsolationPolicy: () => ({ nivel: 'c', aprobadoPor: 'mantenedor', fecha: '2026-10-10' }),
    externalAdBlocking: { domains: ['pujas.anunciante.example'], applied: true },
  };

  const attempt = launchBrowserWithDeps({ target: 'twitch', extensionDir: null, headless: false }, facts);

  await expect(attempt).rejects.toMatchObject({ name: 'LauncherError', code: 'bad-options' });
  await expect(attempt).rejects.toThrow(/todo o nada/i);
  // Ni se le pidió lanzar, ni se llegó a cargar el paquete, ni se creó nada.
  expect(witness.launches).toEqual([]);
  expect(witness.loaded).toBe(0);
  expect(readdirSync(sessions)).toEqual([]);

  // El control: sin hechos inyectados el lanzador sí carga el paquete, y el
  // testigo lo ve. (Con un build sin manifiesto, para que se niegue antes de
  // pedirle nada.)
  const noManifest = join(tmp, 'build-sin-manifiesto');
  mkdirSync(noManifest);
  const control = launchBrowserWithDeps({ target: 'simulated', extensionDir: noManifest }, { tmpDir: sessions });
  await expect(control).rejects.toMatchObject({ code: 'extension-missing' });
  expect(witness.loaded).toBe(1);
  expect(witness.launches).toEqual([]);
});
