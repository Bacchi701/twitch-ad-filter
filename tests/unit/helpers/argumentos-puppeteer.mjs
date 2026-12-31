/**
 * Lo que hace Puppeteer 25.13 con la línea de órdenes de Chrome, copiado para
 * los dobles de las pruebas unitarias del lanzador (que no abren ningún
 * navegador ni cargan el paquete).
 *
 * Es una copia a mano de su lanzador de Chrome. Para que no se quede atrás,
 * una prueba de `launcher.test.js` la compara con lo que responde el paquete
 * instalado: si una subida de Puppeteer cambia sus argumentos por defecto,
 * esa prueba falla y hay que revisar la copia y la tabla de decisiones del
 * lanzador.
 */

/** Las funciones de Chrome que Puppeteer apaga por defecto, en su orden. */
export const PUPPETEER_DISABLED_FEATURES = Object.freeze([
  'Translate',
  'AcceptCHFrame',
  'MediaRouter',
  'OptimizationHints',
  'WebUIReloadButton',
  'WebUIOmniboxPopup',
  'WebUIOmniboxAimPopup',
  'ProcessPerSiteUpToMainFrameThreshold',
  'IsolateSandboxedIframes',
]);

/** Y las que enciende. */
export const PUPPETEER_ENABLED_FEATURES = Object.freeze(['PdfOopif']);

/**
 * Los argumentos por defecto de Puppeteer para Chrome cuando no se le dan
 * argumentos propios, ni perfil, ni se le pide que active las extensiones:
 * lo que el lanzador le pregunta.
 *
 * @param {{headless?: boolean}} [options]
 * @returns {string[]}
 */
export function puppeteerDefaultArgs({ headless = true } = {}) {
  return [
    '--allow-pre-commit-input',
    '--disable-background-networking',
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-breakpad',
    '--disable-client-side-phishing-detection',
    '--disable-component-extensions-with-background-pages',
    '--disable-crash-reporter',
    '--disable-default-apps',
    '--disable-dev-shm-usage',
    '--disable-hang-monitor',
    '--disable-infobars',
    '--disable-ipc-flooding-protection',
    '--disable-popup-blocking',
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
    `--disable-features=${PUPPETEER_DISABLED_FEATURES.join(',')}`,
    `--enable-features=${PUPPETEER_ENABLED_FEATURES.join(',')}`,
    ...(headless ? ['--headless=new', '--hide-scrollbars', '--mute-audio'] : []),
    '--disable-extensions',
    'about:blank',
  ];
}

/**
 * Los argumentos con los que Puppeteer arranca Chrome, dadas las opciones de
 * `launch` (sin el ejecutable).
 *
 * Con `ignoreDefaultArgs: true` usa los que se le dan y nada más, salvo dos
 * cosas que añade si faltan: por dónde se le habla al navegador (la tubería,
 * si se le pide, o un puerto) y un perfil. Sin esa opción antepone los suyos
 * y el perfil que se le haya dado.
 *
 * @param {{args?: string[], ignoreDefaultArgs?: unknown, pipe?: boolean, debuggingPort?: number, userDataDir?: string, headless?: boolean}} options
 * @param {string} fallbackProfile  El perfil temporal que crearía Puppeteer si nadie le da uno.
 * @returns {string[]}
 */
export function chromeArgsLikePuppeteer(options, fallbackProfile) {
  const own = options.args ?? [];
  const args =
    options.ignoreDefaultArgs === true
      ? [...own]
      : [
          ...puppeteerDefaultArgs({ headless: options.headless !== false }).filter((arg) => arg !== 'about:blank'),
          ...(options.userDataDir ? [`--user-data-dir=${options.userDataDir}`] : []),
          ...(own.every((arg) => arg.startsWith('-')) ? ['about:blank'] : []),
          ...own,
        ];
  if (!args.some((arg) => arg.startsWith('--remote-debugging-'))) {
    args.push(options.pipe === true ? '--remote-debugging-pipe' : `--remote-debugging-port=${options.debuggingPort ?? 0}`);
  }
  if (!args.some((arg) => arg.startsWith('--user-data-dir'))) args.push(`--user-data-dir=${fallbackProfile}`);
  return args;
}
