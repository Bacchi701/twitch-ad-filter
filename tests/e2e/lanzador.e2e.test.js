/**
 * El lanzador, con un Chrome de verdad.
 *
 * Las pruebas unitarias del lanzador usan dobles: fijan qué pide y qué revisa,
 * pero no pueden saber cómo se comporta Chrome con lo que se le pide. Aquí se
 * abre el navegador del destino «simulated» (sin extensión, para ir rápido) y
 * se comprueba lo que solo Chrome puede decir: a dónde llega con su regla de
 * resolución de nombres, qué proceso es el que arrancó y por dónde se le
 * controla.
 *
 * Todo en este equipo: unos servidores locales, que solo escuchan en las
 * direcciones de bucle, y nombres que no existen en Internet (`.test` y
 * `.invalid` están reservados para eso).
 */

import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { networkInterfaces, tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { closeQuietly, launchBrowser } from '../../eval/evaluator/launcher.mjs';

/** @type {Awaited<ReturnType<typeof launchBrowser>>} */ let session;

/**
 * Una variable del entorno de quien lanza que Chrome obedece, para ver si le
 * llega: con ella, Chrome crea al arrancar el archivo que nombra, para volcar
 * en él las claves de sus conexiones TLS (medido con el 155). El nombre se
 * monta aquí para no dejarlo escrito junto a una ruta.
 */
const KEYLOG_VARIABLE = ['SSL', 'KEY', 'LOG', 'FILE'].join('');
/** @type {string} */ let keyLogDir;
/** @type {string} */ let keyLogFile;

/**
 * La versión de Chrome for Testing con la que está medido el CONTROL de la
 * prueba de esa variable.
 *
 * La prueba es negativa: comprueba que Chrome NO crea el archivo. Una prueba
 * así solo dice algo mientras conste que, si la variable le llegara, lo
 * crearía. Ese control no puede ir dentro de la suite, porque el lanzador no
 * sabe abrir un Chrome con el entorno entero (y nadie más abre navegadores):
 * se mide aparte, quitándole al lanzador la opción `env` de su llamada a
 * Puppeteer y viendo que entonces esta prueba FALLA, porque Chrome crea el
 * archivo al arrancar, sin haber abierto ninguna conexión TLS (la prueba solo
 * carga HTTP sin cifrar, y con eso basta).
 *
 * Medido así el 11 de octubre de 2026 con la versión de abajo (Windows 11,
 * sin ventana, destino simulado). Si el Chrome que arranca es otro, la prueba
 * avisa: hay que repetir el control con él y cambiar esta constante. Si esa
 * versión ya no creara el archivo, la prueba pasaría sin probar nada y habría
 * que buscar otra variable que Chrome obedezca. Una prueba unitaria
 * (`tests/unit/launcher.test.js`) compara esta versión con la que fija el
 * Puppeteer instalado, para que una subida no pase sin repetirlo.
 */
const KEYLOG_CONTROL_VERSION = '155.0.8059.39';

/**
 * Un servidor HTTP mínimo, todavía sin escuchar. Dónde escucha lo dice quien
 * llama, con la dirección escrita a la vista: una prueba estática
 * (`tests/unit/no-sandbox-flag.test.js`) comprueba que todo `listen` de las
 * pruebas lleva una dirección de bucle. Aquí no se escucha en ninguna otra:
 * un servidor en todas las interfaces quedaría visible desde la red local
 * mientras corre la suite.
 * @param {string} name  Lo que responde, para saber a cuál se ha llegado.
 */
function localServer(name) {
  return createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(`servidor local en ${name}`);
  });
}

/**
 * Espera a que un servidor recién mandado a escuchar lo consiga. Devuelve
 * `null` si este equipo no tiene esa dirección (un sistema sin IPv6, por
 * ejemplo).
 * @param {import('node:http').Server} server
 * @returns {Promise<{port:number, server:import('node:http').Server}|null>}
 */
function listening(server) {
  return new Promise((resolve, reject) => {
    const onError = (error) => (error.code === 'EADDRNOTAVAIL' || error.code === 'EAFNOSUPPORT' ? resolve(null) : reject(error));
    server.once('error', onError);
    server.once('listening', () => {
      server.off('error', onError);
      resolve({ port: server.address().port, server });
    });
  });
}

/** @param {{server:import('node:http').Server}|null} local */
async function stop(local) {
  if (!local) return;
  local.server.closeAllConnections?.();
  await new Promise((done) => local.server.close(done));
}

/**
 * Intenta cargar una URL en una página nueva.
 * @param {string} url
 * @returns {Promise<string>} El texto de la página, o el error de red de Chrome.
 */
async function load(url) {
  const page = await session.browser.newPage();
  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 15000 });
    return await page.evaluate(() => document.body.innerText);
  } catch (error) {
    return String(error.message).split('\n')[0];
  } finally {
    // Con plazo: `page.close()` a secas puede no volver nunca.
    await session.closePage(page);
  }
}

/**
 * Lo que dice Chrome de sus propios procesos: la tabla de `chrome://sandbox`,
 * con una fila por proceso y el sandbox que lleva cada uno. Es una página
 * interna del navegador: no sale a ningún sitio.
 *
 * @returns {Promise<string[][]>} Las filas, la cabecera la primera; cada una, el texto de sus celdas.
 */
async function sandboxTable() {
  const page = await session.browser.newPage();
  try {
    await page.goto('chrome://sandbox', { waitUntil: 'load', timeout: 15000 });
    const read = () =>
      page.evaluate(() => [...document.querySelectorAll('#sandbox-status tr')].map((row) => [...row.children].map((cell) => cell.innerText.trim())));
    // La página rellena la tabla después de cargar: se espera a que tenga
    // procesos, y un momento más por si llegan en varias tandas.
    const deadline = Date.now() + 10000;
    let rows = await read();
    while (rows.length < 2 && Date.now() < deadline) {
      await new Promise((done) => setTimeout(done, 100));
      rows = await read();
    }
    await new Promise((done) => setTimeout(done, 500));
    return await read();
  } finally {
    await session.closePage(page);
  }
}

/** @type {Awaited<ReturnType<typeof listening>>} */ let ipv4;
/** @type {Awaited<ReturnType<typeof listening>>} */ let ipv6;
/** @type {number} Un puerto de este equipo en el que no escucha nadie. */ let closedPort;

beforeAll(async () => {
  ipv4 = await listening(localServer('127.0.0.1').listen(0, '127.0.0.1'));
  ipv6 = await listening(localServer('::1').listen(0, '::1'));
  // El puerto sin servidor: uno que el sistema acaba de dar por libre, y que
  // se suelta enseguida.
  const spare = await listening(localServer('nadie').listen(0, '127.0.0.1'));
  closedPort = spare.port;
  await stop(spare);
  // Antes de lanzar: el entorno de este proceso lleva la variable.
  keyLogDir = mkdtempSync(join(tmpdir(), 'lanzador-e2e-'));
  keyLogFile = join(keyLogDir, 'claves-tls.log');
  process.env[KEYLOG_VARIABLE] = keyLogFile;
  session = await launchBrowser({ target: 'simulated', extensionDir: null });
}, 120000);

afterAll(async () => {
  await closeQuietly(session);
  await stop(ipv4);
  await stop(ipv6);
  delete process.env[KEYLOG_VARIABLE];
  if (keyLogDir) rmSync(keyLogDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}, 30000);

describe('destino «simulated»: el navegador no sale de este equipo', () => {
  test('llega a este equipo por localhost y por 127.0.0.1', async () => {
    expect(ipv4).not.toBeNull();
    expect(await load(`http://127.0.0.1:${ipv4.port}/`)).toBe('servidor local en 127.0.0.1');
    expect(await load(`http://localhost:${ipv4.port}/`)).toBe('servidor local en 127.0.0.1');
  }, 60000);

  test('y por [::1], la dirección IPv6 de este equipo', async () => {
    // Si el equipo no tiene IPv6 no hay servidor al que llegar: no se puede
    // comprobar, y se dice así en vez de dar la prueba por buena en silencio.
    if (ipv6 === null) {
      console.warn('Este equipo no tiene la dirección ::1: no se comprueba el acceso por IPv6.');
      return;
    }
    expect(await load(`http://[::1]:${ipv6.port}/`)).toBe('servidor local en ::1');
    expect(await load(`http://localhost:${ipv6.port}/`)).toBe('servidor local en ::1');
  }, 60000);

  test('un nombre de fuera no resuelve', async () => {
    for (const url of ['http://anunciante.test/', 'https://anunciante.test/', 'http://ejemplo.invalid/pagina']) {
      expect(await load(url)).toMatch(/ERR_NAME_NOT_RESOLVED/);
    }
  }, 60000);

  test('una dirección IP que no sea la de bucle tampoco, ni la de este equipo en su red', async () => {
    // El control: en este equipo, un puerto sin servidor SÍ resuelve, y lo que
    // falla es la conexión. Es lo que se vería con la IP de la red local si la
    // regla de resolución de nombres no la frenara.
    expect(await load(`http://127.0.0.1:${closedPort}/`)).toMatch(/ERR_CONNECTION_REFUSED/);

    // 192.0.2.1 es una dirección de documentación: no hay nada ahí.
    expect(await load('http://192.0.2.1/')).toMatch(/ERR_NAME_NOT_RESOLVED/);

    // La de este equipo en su red, contra ese mismo puerto sin servidor: no
    // hace falta que nadie escuche ahí para ver que ni se intenta la conexión.
    const lan = Object.values(networkInterfaces())
      .flat()
      .find((address) => address && address.family === 'IPv4' && !address.internal)?.address;
    // Sin red no hay dirección que probar: se dice, en vez de dar la prueba
    // por buena en silencio.
    if (!lan) {
      console.warn('Este equipo no tiene una dirección IPv4 en ninguna red: no se comprueba la IP de la red local.');
      return;
    }
    expect(await load(`http://${lan}:${closedPort}/`)).toMatch(/ERR_NAME_NOT_RESOLVED/);
  }, 60000);
});

describe('el proceso real del navegador', () => {
  test('es el Chrome for Testing completo que eligió el lanzador, y de su versión', async () => {
    const child = session.browser.process();
    expect(child.spawnfile).toBe(session.executablePath);
    expect(child.spawnargs[0]).toBe(session.executablePath);
    expect(basename(session.executablePath)).not.toMatch(/headless/i);
    expect(session.chromeVersion).toMatch(/^\d+\.\d+\.\d+\.\d+$/);
    // El Chrome completo se presenta como «Chrome/…» también en headless; un
    // chrome-headless-shell diría «HeadlessChrome/…».
    expect(await session.browser.version()).toBe(`Chrome/${session.chromeVersion}`);
  });

  test('se controla por tubería: no hay puerto de depuración abierto', () => {
    const debugging = session.browser.process().spawnargs.filter((arg) => arg.startsWith('--remote-debugging'));
    expect(debugging).toEqual(['--remote-debugging-pipe']);
    // Sin puerto no hay dirección a la que conectarse.
    expect(session.browser.wsEndpoint()).toBe('');
  });

  test('va sin proxy y con la resolución de nombres limitada', () => {
    const args = session.browser.process().spawnargs;
    expect(args.filter((arg) => /proxy/i.test(arg))).toEqual(['--no-proxy-server']);
    expect(args.filter((arg) => arg.startsWith('--host-resolver-rules'))).toHaveLength(1);
  });

  // La línea de órdenes es del lanzador, entera: lo que queda de los
  // argumentos por defecto de Puppeteer 25.13 y lo que pone él. Si una subida
  // de Puppeteer cambia los suyos, el lanzador se niega a arrancar antes de
  // llegar aquí; esta lista es la que se revisó con Chrome for Testing 155.
  test('lleva exactamente los argumentos del lanzador: ni uno de más ni uno de menos', () => {
    expect(session.browser.process().spawnargs).toEqual([
      session.executablePath,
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
      '--headless=new',
      '--hide-scrollbars',
      '--mute-audio',
      '--disable-extensions',
      'about:blank',
      `--user-data-dir=${session.profileDir}`,
      '--autoplay-policy=no-user-gesture-required',
      '--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE localhost , EXCLUDE 127.0.0.1 , EXCLUDE ::1',
      '--no-proxy-server',
      '--remote-debugging-pipe',
    ]);
  });

  test('no lleva los argumentos por defecto de Puppeteer que debilitan la protección frente a contenido hostil', () => {
    const args = session.browser.process().spawnargs;
    expect(args.filter((arg) => /popup-blocking|phishing-detection|ipc-flooding/i.test(arg))).toEqual([]);
    expect(args.filter((arg) => /IsolateSandboxedIframes|ProcessPerSiteUpToMainFrameThreshold/i.test(arg))).toEqual([]);
  });

  // El entorno de Chrome es una lista blanca. No se puede leer desde fuera el
  // entorno de otro proceso, pero sí ver lo que Chrome hace con una variable
  // que obedece: si le hubiera llegado, el archivo estaría creado desde el
  // arranque. El control, sin lista blanca, se mide aparte y vale para una
  // versión de Chrome (ver `KEYLOG_CONTROL_VERSION`).
  test('una variable del entorno de quien lanza no le llega: Chrome no crea el archivo de claves TLS', async () => {
    // Con otra versión no consta que Chrome siga creando ese archivo: la
    // prueba podría estar pasando sin probar nada, y se dice.
    if (session.chromeVersion !== KEYLOG_CONTROL_VERSION) {
      console.warn(
        `El control de la prueba del archivo de claves TLS está medido con Chrome for Testing ${KEYLOG_CONTROL_VERSION} y el que ha arrancado es el ` +
          `${session.chromeVersion}. Es una prueba negativa: sin repetir el control con esta versión (quitar la opción «env» del lanzador y ver que ` +
          'falla) no consta que siga probando algo. Repítelo y actualiza KEYLOG_CONTROL_VERSION en tests/e2e/lanzador.e2e.test.js.',
      );
    }
    expect(process.env[KEYLOG_VARIABLE]).toBe(keyLogFile);
    // Con el navegador ya en marcha y habiendo cargado algo por la red.
    expect(await load(`http://127.0.0.1:${ipv4.port}/`)).toBe('servidor local en 127.0.0.1');
    expect(existsSync(keyLogFile)).toBe(false);
  }, 60000);

  // Que Chrome arranque y funcione no dice que vaya protegido. Con la primera
  // lista blanca del entorno funcionaba todo, y su servicio de red (el proceso
  // por el que pasa todo el tráfico) iba SIN sandbox: le faltaba LOCALAPPDATA.
  // Los argumentos no lo delatan; lo dice el propio Chrome en esta página, y
  // con el entorno entero dice lo mismo que aquí se exige (medido con Chrome
  // for Testing 155 en Windows 11).
  test('según el propio Chrome (chrome://sandbox), todos sus procesos llevan sandbox, también el servicio de red', async () => {
    // La página que se sabe leer es la de Windows, que es donde se ha medido.
    if (process.platform !== 'win32') {
      console.warn('La tabla de chrome://sandbox solo se sabe leer en Windows: en este sistema no se comprueba el sandbox de cada proceso.');
      return;
    }
    // Con el servicio de red ya en uso.
    expect(await load(`http://127.0.0.1:${ipv4.port}/`)).toBe('servidor local en 127.0.0.1');

    const [header, ...rows] = await sandboxTable();
    // Si Chrome cambia la tabla, que se note: no se da por bueno lo que no se entiende.
    expect(header).toEqual(['Process', 'Type', 'Name', 'Sandbox', 'Lockdown', 'Integrity', 'Mitigations', 'Component Filter', 'Lowbox/AppContainer']);
    const processes = rows.map(([, type, name, sandbox, lockdown, integrity, , , container]) => ({ type, name, sandbox, lockdown, integrity, container }));

    // Ninguno sin sandbox, sea el proceso que sea.
    expect(processes.filter((item) => !item.sandbox || /not sandboxed/i.test(item.sandbox))).toEqual([]);

    // El servicio de red, en su sandbox y dentro de un AppContainer.
    const network = processes.filter((item) => item.name === 'Network Service');
    expect(network).toHaveLength(1);
    expect(network[0]).toMatchObject({ type: 'Utility', sandbox: 'Network' });
    expect(network[0].container).toMatch(/S-1-15-2-\d+/);

    // Los renderizadores, que son los que ejecutan el contenido de las páginas.
    const renderers = processes.filter((item) => item.type === 'Renderer');
    expect(renderers.length).toBeGreaterThan(0);
    for (const renderer of renderers) {
      expect(renderer).toMatchObject({ sandbox: 'Renderer', lockdown: 'Lockdown', integrity: expect.stringMatching(/Untrusted/) });
    }

    // Y el proceso de la GPU.
    const gpu = processes.filter((item) => item.type === 'GPU');
    expect(gpu.length).toBeGreaterThan(0);
    for (const item of gpu) expect(item).toMatchObject({ sandbox: 'GPU', lockdown: 'Limited', integrity: expect.stringMatching(/Low/) });
  }, 60000);

  // La barrera en ejecución. Lo de arriba lo comprueba esta prueba a mano; el
  // lanzador hace esa misma lectura antes de entregar cada sesión, se niega
  // si algo va sin sandbox, y lo que leyó es lo que la sesión declara. Si no
  // supiera leer la tabla (otro sistema, otro formato), no habría sesión: el
  // lanzamiento de arriba habría fallado.
  test('la sesión declara el sandbox activo porque el lanzador lo ha medido al lanzar', () => {
    expect(session.sandbox.active).toBe(true);
    expect(session.sandbox.error).toBeNull();
    expect(session.sandbox.checks).toBeGreaterThanOrEqual(1);
    const { processes } = session.sandbox;
    // Lo que cuenta de cada proceso es lo que dice la tabla, sin PID ni identificadores.
    expect(processes.filter((item) => item.type === 'GPU')).toEqual([
      { type: 'GPU', name: 'GPU', sandbox: 'GPU', lockdown: 'Limited', integrity: expect.stringMatching(/Low/), appContainer: false },
    ]);
    expect(processes.filter((item) => item.name === 'Network Service')).toEqual([
      { type: 'Utility', name: 'Network Service', sandbox: 'Network', lockdown: expect.any(String), integrity: expect.any(String), appContainer: true },
    ]);
    expect(processes.filter((item) => item.type === 'Renderer').length).toBeGreaterThan(0);
    for (const item of processes) {
      expect(Object.keys(item).sort()).toEqual(['appContainer', 'integrity', 'lockdown', 'name', 'sandbox', 'type']);
      expect(item.sandbox).not.toMatch(/not sandboxed/i);
    }
    expect(JSON.stringify(session.sandbox)).not.toMatch(/S-1-15-2/);
  });

  // Hay procesos que nacen después de lanzar. El servicio de audio arranca
  // cuando una página reproduce sonido, y en la primera comprobación no
  // estaba: la sesión deja repetirla. (Sin ventana Chrome silencia la salida,
  // pero el servicio arranca igual: medido con el 155.)
  test('repetida con el servicio de audio ya nacido, lo ve y sigue activo', async () => {
    expect(session.sandbox.processes.filter((item) => item.name === 'Audio Service')).toEqual([]);
    const page = await session.browser.newPage();
    try {
      await page.goto('data:text/html;charset=utf-8,<title>sonido</title>', { waitUntil: 'load', timeout: 15000 });
      // Un tono, hasta que el reloj del audio avanza: entonces ya hay quien lo reproduce.
      const playing = await page.evaluate(async () => {
        const context = new AudioContext();
        const tone = context.createOscillator();
        tone.connect(context.destination);
        tone.start();
        await context.resume();
        const deadline = Date.now() + 10000;
        while (context.currentTime < 0.2 && Date.now() < deadline) await new Promise((done) => setTimeout(done, 50));
        return { state: context.state, time: context.currentTime };
      });
      expect(playing.state).toBe('running');
      expect(playing.time).toBeGreaterThanOrEqual(0.2);

      const checksBefore = session.sandbox.checks;
      const result = await session.checkSandbox();

      expect(result).toMatchObject({ active: true, error: null });
      expect(result.processes.filter((item) => item.name === 'Audio Service')).toEqual([
        { type: 'Utility', name: 'Audio Service', sandbox: 'Audio', lockdown: expect.stringMatching(/\S/), integrity: expect.stringMatching(/Low/), appContainer: false },
      ]);
      expect(session.sandbox).toMatchObject({ active: true, checks: checksBefore + 1, error: null });
      expect(session.sandbox.processes).toEqual(result.processes);
    } finally {
      await session.closePage(page);
    }
  }, 60000);

  test('en headless, su UA lleva la marca de automatización', async () => {
    expect(await session.browser.userAgent()).toContain('HeadlessChrome/');
  });

  test('el barrido de sesiones viejas no ha fallado', () => {
    expect(session.sweep.error).toBeNull();
  });
});

const launcherUrl = pathToFileURL(resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'eval', 'evaluator', 'launcher.mjs')).href;
/** Lo que hace un proceso aparte: pedirle un navegador al lanzador y decir qué pasó. */
const SCRIPT = [
  'const { closeQuietly, launchBrowser } = await import(process.argv[1]);',
  'try {',
  "  const abierta = await launchBrowser({ target: 'simulated', extensionDir: null });",
  '  await closeQuietly(abierta);',
  "  console.log('LANZADO');",
  '} catch (error) {',
  "  console.log('NEGADO ' + error.code + ' ' + error.message);",
  '}',
].join('\n');

/**
 * Ejecuta `SCRIPT` en un proceso aparte, con el Puppeteer instalado y sin dobles.
 * @param {import('node:child_process').ExecFileOptions} options  La carpeta de trabajo o el entorno de ese proceso.
 * @returns {Promise<string>} Lo que escribió.
 */
const launchInAnotherProcess = (options) =>
  new Promise((done, fail) => {
    execFile(process.execPath, ['--input-type=module', '-e', SCRIPT, launcherUrl], { timeout: 90000, ...options }, (error, out, err) =>
      error ? fail(new Error(`${error.message}\n${err}`)) : done(String(out)),
    );
  });

/**
 * Puppeteer ejecuta su archivo de configuración al lanzar. Aquí se comprueba
 * con el Puppeteer instalado, sin dobles: un proceso aparte, con una carpeta
 * de trabajo temporal en la que hay uno, le pide un navegador al lanzador.
 * El archivo deja constancia si alguien lo ejecuta.
 */
describe('con un archivo de configuración de Puppeteer en la carpeta de trabajo', () => {
  test('el lanzador se niega antes de que Puppeteer llegue a ejecutarlo', async () => {
    const workDir = mkdtempSync(join(tmpdir(), 'lanzador-e2e-'));
    try {
      const configFile = join(workDir, '.puppeteerrc.cjs');
      const witness = join(workDir, 'ejecutado.txt');
      writeFileSync(configFile, "require('node:fs').writeFileSync(require('node:path').join(__dirname, 'ejecutado.txt'), 'x');\nmodule.exports = {};\n");

      const stdout = await launchInAnotherProcess({ cwd: workDir });

      expect(stdout).toMatch(/^NEGADO config-file-found /);
      expect(stdout).toContain(configFile);
      expect(stdout).not.toMatch(/LANZADO/);
      // Nadie lo ha ejecutado: ni el lanzador ni Puppeteer.
      expect(existsSync(witness)).toBe(false);
    } finally {
      rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }, 120000);
});

/**
 * La lista blanca del entorno deja pasar LOCALAPPDATA porque sin ella el
 * servicio de red de Chrome arranca sin sandbox. Si a quien lanza le falta,
 * no hay nada que dejar pasar: el lanzador se niega antes de abrir nada. Con
 * el lanzador de verdad y un proceso aparte, cuyo entorno es el de este menos
 * esa variable (Node no la repone: no es de las once que añade).
 */
describe('con un entorno al que le falta LOCALAPPDATA', () => {
  test('en Windows, el lanzador se niega antes de abrir el navegador', async () => {
    if (process.platform !== 'win32') {
      console.warn('La variable LOCALAPPDATA solo cuenta en Windows: en este sistema no se comprueba esa negativa.');
      return;
    }
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toUpperCase() !== 'LOCALAPPDATA'));
    // El control: este proceso sí la tiene, y con ella lanzó la sesión de arriba.
    expect(Object.keys(process.env).map((name) => name.toUpperCase())).toContain('LOCALAPPDATA');

    const stdout = await launchInAnotherProcess({ env });

    expect(stdout).toMatch(/^NEGADO unsafe-environment /);
    expect(stdout).toMatch(/LOCALAPPDATA/);
    expect(stdout).not.toMatch(/LANZADO/);
  }, 120000);
});

/**
 * Lo que cambia en Chrome al quitar esos argumentos, visto desde una página.
 * Las páginas son `data:`: no hace falta ningún servidor.
 */
describe('las protecciones de Chrome que Puppeteer apagaba por defecto vuelven a estar puestas', () => {
  const dataPage = (html) => `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;

  test('una ventana emergente que la página abre por su cuenta, sin que nadie haga clic, se bloquea', async () => {
    const before = (await session.browser.pages()).length;
    const page = await session.browser.newPage();
    try {
      // El script corre al cargar la página, sin gesto del usuario. (Con
      // `page.evaluate` no valdría: Puppeteer lo ejecuta como si lo hubiera.)
      await page.goto(dataPage('<title>pendiente</title><script>document.title = window.open("about:blank") === null ? "bloqueada" : "abierta";</script>'), {
        waitUntil: 'load',
        timeout: 15000,
      });
      expect(await page.title()).toBe('bloqueada');
      expect((await session.browser.pages()).length).toBe(before + 1);
    } finally {
      await session.closePage(page);
    }
  }, 60000);

  test('un iframe con sandbox va en un proceso aparte del de la página que lo contiene', async () => {
    const page = await session.browser.newPage();
    try {
      // Un marco que va en otro proceso se ve por CDP como un destino propio,
      // al que la sesión de la página se puede adjuntar.
      const client = await page.createCDPSession();
      const attached = [];
      client.on('Target.attachedToTarget', (event) => attached.push(event.targetInfo.type));
      await client.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
      await page.goto(dataPage('<title>marco</title><iframe sandbox srcdoc="<p>contenido de terceros</p>"></iframe>'), {
        waitUntil: 'load',
        timeout: 15000,
      });
      const deadline = Date.now() + 5000;
      while (!attached.includes('iframe') && Date.now() < deadline) await new Promise((done) => setTimeout(done, 50));
      expect(attached).toContain('iframe');
      // Y Puppeteer lo sigue viendo como un marco de la página.
      expect(page.frames()).toHaveLength(2);
    } finally {
      await session.closePage(page);
    }
  }, 60000);
});

/**
 * Los cierres llevan un plazo. Con dobles se prueba cada caso; aquí, que con
 * un Chrome de verdad el auxiliar cierra las páginas y que, cuando vence el
 * plazo, el navegador muere de verdad y su carpeta se puede borrar.
 */
describe('cerrar páginas sin quedarse colgado', () => {
  /**
   * Cuánto se espera a que Node avise de la salida de un Chrome que el
   * lanzador ya ha matado. Es paciencia de la prueba, no un plazo del
   * lanzador: lo que se exige sigue siendo que el proceso haya terminado.
   * Cabe en los 120 s de la prueba: lanzar, los 10 s del plazo del cierre y,
   * como mucho, los 5 s de la confirmación van por delante.
   */
  const EXIT_NOTICE_TIMEOUT_MS = 60000;

  test('session.closePage cierra la página y lo dice', async () => {
    const before = (await session.browser.pages()).length;
    const page = await session.browser.newPage();
    expect((await session.browser.pages()).length).toBe(before + 1);
    expect(await session.closePage(page)).toEqual({ closed: true, timedOut: false, browserKilled: false, error: null });
    expect(page.isClosed()).toBe(true);
    expect((await session.browser.pages()).length).toBe(before);
  }, 60000);

  test('si una página no se deja cerrar, al vencer el plazo se mata el navegador y la sesión se limpia', async () => {
    // El aviso sale por consola: se recoge para comprobarlo y no ensuciar la salida.
    const warnings = [];
    const realWarn = console.warn;
    console.warn = (message) => warnings.push(String(message));
    // En otra sesión: esta se va a quedar sin navegador.
    let other;
    try {
      other = await launchBrowser({ target: 'simulated', extensionDir: null });
      const child = other.browser.process();
      await other.browser.newPage();
      expect(child.exitCode).toBeNull();

      // Una página cuyo cierre no vuelve nunca, como las que se colgaron.
      const started = Date.now();
      const result = await other.closePage({ close: () => new Promise(() => {}) });
      const elapsed = Date.now() - started;

      expect(result).toMatchObject({ closed: false, timedOut: true, browserKilled: true });
      expect(result.error.code).toBe('close-timeout');
      // El plazo de verdad: 10 s.
      expect(elapsed).toBeGreaterThanOrEqual(9500);
      expect(elapsed).toBeLessThan(25000);
      expect(warnings.filter((message) => /no se cerró en 10000 ms/.test(message))).toHaveLength(1);

      // El Chrome de verdad ha muerto… El lanzador ya lo ha constatado por su
      // PID; aquí se espera a que lo vea también Node, por su aviso de
      // salida. En reposo son décimas de segundo, pero con el equipo cargado
      // Node tarda mucho más en atenderlo (lo midió el verificador de F3-20b:
      // de 6 a más de 20 s, también antes de F3-20b), y con los 5 s que se le
      // daban esta comprobación fallaba a ratos sin que hubiera nada roto.
      const exited =
        child.exitCode !== null ||
        child.signalCode !== null ||
        (await new Promise((done) => {
          const timer = setTimeout(() => done(false), EXIT_NOTICE_TIMEOUT_MS);
          child.once('exit', () => {
            clearTimeout(timer);
            done(true);
          });
        }));
      expect(exited).toBe(true);
      // …y cerrar la sesión ya solo es borrar su carpeta.
      expect(await closeQuietly(other)).toMatchObject({ closed: true, error: null, sessionDirRemoved: true });
      expect(existsSync(dirname(other.profileDir))).toBe(false);
    } finally {
      await closeQuietly(other);
      console.warn = realWarn;
    }
  }, 120000);
});
