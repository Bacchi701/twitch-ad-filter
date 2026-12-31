/**
 * Lanzador común del navegador de pruebas: la implementación.
 *
 * MÓDULO INTERNO. Los scripts y las pruebas con navegador importan
 * `launcher.mjs`, que solo ofrece `launchBrowser(options)`. Este archivo
 * exporta además la variante con dependencias inyectables
 * (`launchBrowserWithDeps`), y con ellas se puede abrir contra Twitch un
 * Chrome antiguo o autorizar el UA normal sin el archivo de política: por eso
 * solo lo pueden importar `launcher.mjs` y las pruebas unitarias
 * (`tests/unit/`). Lo vigila, por ruta de importación,
 * `tests/unit/no-sandbox-flag.test.js`.
 *
 * Todas las pruebas y scripts que abren un Chrome (e2e, perfilado, live-check,
 * force-ad y, desde la Fase 3, el evaluador) acaban aquí, para que las
 * medidas de seguridad de F1 no dependan de que cada
 * script se acuerde de aplicarlas:
 *
 *   - El sandbox de Chrome y la seguridad web nunca se desactivan: los
 *     argumentos extra van por lista blanca, se rechaza la variable de entorno
 *     con la que Puppeteer añade la bandera por su cuenta y, una vez arrancado,
 *     se revisan los argumentos reales del proceso, vengan escritos con dos
 *     guiones, con uno o con una barra.
 *   - Y se mide: que el proceso lleve los argumentos del lanzador no dice
 *     que vaya protegido. Antes de entregar la sesión se le pregunta al
 *     propio Chrome con qué sandbox va cada uno de sus procesos (la tabla de
 *     `chrome://sandbox`), y si alguno figura sin él, o el servicio de red no
 *     va en el suyo y dentro de un AppContainer, se cierra. Una sola lectura
 *     no basta para decirlo: la tabla pinta sin sandbox, un instante, a los
 *     procesos recién nacidos, así que se vuelve a leer y cuenta lo que sigue
 *     igual. Si la tabla no se sabe leer (otro sistema, otro formato),
 *     tampoco se sigue. Eso es lo que la sesión declara como sandbox activo,
 *     y se puede volver a preguntar (`session.checkSandbox()`) por los
 *     procesos que nacen después. En Windows, además, no se lanza si a quien
 *     lanza le falta la variable de entorno sin la que el servicio de red
 *     arranca sin sandbox.
 *   - La línea de órdenes de Chrome es del lanzador, entera. Parte de los
 *     argumentos que Puppeteer pone por defecto, con una decisión escrita
 *     sobre cada uno: los que debilitan la protección frente a contenido
 *     hostil se quitan, y si aparece uno sin revisar (una versión nueva de
 *     Puppeteer) no se arranca. Una vez arrancado, el proceso real tiene que
 *     llevar exactamente esa lista: un argumento de más o de menos lo cierra.
 *   - El entorno de Chrome también es una lista blanca: de las variables del
 *     proceso que lanza solo le llegan las que el sistema necesita y la que
 *     necesita el sandbox de su servicio de red, y el PATH es el del sistema.
 *     Ni claves ni testigos de sesión de las herramientas de desarrollo, ni
 *     variables que cambien lo que Chrome hace.
 *   - Perfil temporal por sesión, fuera del repositorio, que se borra al cerrar
 *     aunque algo falle. Nunca un perfil personal. Si el proceso muere sin
 *     poder borrarlo, lo retira el siguiente lanzamiento, que lo primero que
 *     hace, acabe arrancando o negándose, es barrer las carpetas de sesiones
 *     muertas sin tocar las de las vivas. Avisa por consola si alguna no se
 *     deja retirar, o si lleva un día sin cambios y solo sigue ahí porque el
 *     PID de su marca existe (el sistema reutiliza los PID). Nunca mata un
 *     proceso por un PID leído de disco.
 *   - Se carga una COPIA del build de la extensión. Chrome escribe dentro de la
 *     carpeta que carga (`_metadata/`), y un navegador comprometido no debe
 *     poder tocar `dist/`, que es lo que se carga en el Chrome de diario.
 *   - Autoplay sin gesto y descargas denegadas.
 *   - El navegador se controla por una tubería que hereda el proceso, no por
 *     un puerto de depuración al que podría conectarse cualquier otro proceso
 *     de este equipo.
 *   - El ejecutable lo elige siempre el lanzador: el Chrome for Testing
 *     completo, de una versión concreta, de la caché de Puppeteer. Ni las
 *     variables de entorno ni los archivos de configuración de Puppeteer
 *     cambian cuál arranca; y como Puppeteer ejecuta su archivo de
 *     configuración al lanzar, si hay uno donde lo buscaría (de la carpeta
 *     de trabajo hacia arriba o en la del usuario) el lanzador se niega a
 *     arrancar. Antes de arrancar se comprueba que el archivo
 *     está, de verdad, en la carpeta de esa versión dentro de la caché, y
 *     después de arrancar, que el proceso real es ese ejecutable y esa
 *     versión. Un chrome-headless-shell se rechaza ahí, por su ejecutable y
 *     por cómo se presenta.
 *   - El paquete de Puppeteer que se carga es el de la versión con la que
 *     está revisado todo esto y el instalado en este checkout, y lo mismo los
 *     tres en los que vive lo revisado (su núcleo, el que crea el proceso y
 *     lista la caché, y el que busca la configuración). Se comprueba sin
 *     cargar ninguno, y después de mirar si hay archivos de configuración:
 *     uno de otra versión, o el del checkout de encima (lo que Node le daría
 *     a un worktree sin instalar o a medio instalar), no llega a ejecutar
 *     nada.
 *   - Los cierres llevan un plazo. Si una página (con `session.closePage`) o
 *     el navegador no se cierran a tiempo, se mata el navegador con todos sus
 *     procesos y se sigue con la limpieza: ni la sesión se queda colgada ni
 *     se pierde lo ya medido.
 *   - Códecs: si el navegador no reproduce H.264 + AAC (Chromium de código
 *     abierto), la ejecución FALLA en vez de medir un reproductor que no puede
 *     reproducir. Esta comprobación NO distingue un chrome-headless-shell:
 *     medido con el 155, responde `true` a `MediaSource.isTypeSupported` y
 *     `probably` a `canPlayType`.
 *   - Contra Twitch real, solo con el Chrome for Testing de la última versión
 *     estable, comprobada al arrancar contra la fuente oficial. Si es más
 *     antiguo o no se puede comprobar, no arranca (falla cerrado).
 *   - Contra el servidor simulado se usa la versión que fija Puppeteer, sin
 *     comprobar si es la última, y a cambio el navegador no tiene salida a
 *     Internet: solo resuelve este equipo y no usa ningún proxy.
 *   - El modo «UA normal» (hacerse pasar por un Chrome normal para recibir
 *     anuncios reales) solo con todo lo anterior, el nivel de aislamiento que
 *     el proyecto aprueba, que se lee de `entorno.json`, y el bloqueo de los dominios
 *     de anunciantes externos aplicado. Hoy la lista de dominios está vacía y
 *     el lanzador no sabe aplicarla, así que ese modo está denegado. Cuenta
 *     como tal toda sesión contra Twitch cuyo UA no delate la automatización,
 *     se haya pedido o no: también la que abre una ventana.
 *
 * Las dependencias externas (Puppeteer, red, lista de navegadores instalados,
 * entorno) se pueden inyectar en `launchBrowserWithDeps`: las pruebas
 * unitarias usan dobles y no abren ningún navegador. Son todo o nada: sin el
 * doble de Puppeteer no se admite el de ningún hecho, para que nadie pueda
 * abrir un navegador de verdad con los hechos de mentira.
 */

import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));

/** Lo que tiene que saber reproducir el navegador: H.264 High 4.2 + AAC-LC en MP4. */
export const CODEC_PROBE = 'video/mp4; codecs="avc1.64002A,mp4a.40.2"';

/** Fuente oficial de la última versión estable de Chrome for Testing. */
export const CFT_VERSIONS_URL =
  'https://googlechromelabs.github.io/chrome-for-testing/last-known-good-versions.json';

/** Archivo versionado con el nivel de aislamiento aprobado. */
export const ISOLATION_FILE = resolve(here, 'entorno.json');

/**
 * Dominios de anunciantes externos (pujas y sincronización de terceros) que
 * se bloquearán por CDP en las sesiones con UA normal. Lista explícita y
 * versionada; no incluye los dominios que usa Twitch para entregar sus
 * anuncios, que los detectores necesitan ver.
 *
 * VACÍA A PROPÓSITO. Se rellena en la Fase 3, con la comprobación previa 9
 * del plan, que mide si
 * con el bloqueo siguen llegando anuncios suficientes. Mientras esté vacía,
 * la guarda deniega el modo «UA normal»: el bloqueo es parte del mínimo y no
 * hay sesiones sin él. El punto donde se aplicará es `applyBidDomainBlocking`.
 *
 * @type {readonly string[]}
 */
export const BID_DOMAIN_BLOCKLIST = Object.freeze([]);

/**
 * Regla de resolución de nombres del destino `simulated`: todo nombre (y toda
 * IP escrita a mano) da «no existe», salvo este equipo. Así ese destino, que
 * usa el Chrome que fija Puppeteer sin comprobar si está al día, no puede
 * llegar a Twitch ni a ningún otro sitio de Internet aunque un script navegue
 * hacia allí.
 *
 * La dirección IPv6 de este equipo va sin corchetes. Medido con Chrome for
 * Testing 155: con `EXCLUDE [::1]` la exclusión no casa y `http://[::1]:…/`
 * da ERR_NAME_NOT_RESOLVED; con `EXCLUDE ::1`, carga. `localhost` resuelve a
 * las dos direcciones de bucle, y una IP de la red local queda fuera. Lo
 * comprueba, con un Chrome de verdad, `tests/e2e/lanzador.e2e.test.js`.
 */
export const LOOPBACK_ONLY_RULES = 'MAP * ~NOTFOUND , EXCLUDE localhost , EXCLUDE 127.0.0.1 , EXCLUDE ::1';
const RESOLVER_RULES_FLAG = '--host-resolver-rules';

/**
 * Conexión directa siempre, también en el destino `simulated`. La regla de
 * resolución de nombres no frena lo que sale por un proxy, porque entonces el
 * nombre lo resuelve el proxy: medido con Chrome 155, con un proxy configurado
 * la petición a un nombre «que no existe» le llega al proxy. Esta bandera
 * manda sobre cualquier otra configuración de proxy (medido también: con ella
 * y un `--proxy-server` a la vez, el proxy no recibe nada).
 */
const NO_PROXY_FLAG = '--no-proxy-server';
/** Cualquier opción de proxy de Chrome (`--proxy-server`, `--proxy-pac-url`, `--no-proxy-server`…). */
const PROXY_FLAG_SHAPE = /^--(?:no-)?proxy-/i;

/**
 * El lanzador habla con Chrome por una tubería que hereda el proceso
 * (`pipe: true` en Puppeteer), no por un puerto. Puppeteer, por defecto, abre
 * `--remote-debugging-port=0`: un puerto TCP en este equipo, sin
 * autenticación, desde el que cualquier otro proceso local podría controlar
 * el navegador de pruebas.
 */
const DEBUG_PIPE_FLAG = '--remote-debugging-pipe';
/** Cualquier opción de depuración remota (`…-pipe`, `…-port`, `…-address`…). */
const DEBUG_FLAG_SHAPE = /^--remote-debugging/i;

/** El perfil del navegador: siempre el temporal de la sesión, que crea el lanzador. */
const PROFILE_FLAG = '--user-data-dir';

const TARGETS = Object.freeze(['simulated', 'twitch']);
const OPTION_KEYS = Object.freeze(['target', 'extensionDir', 'headless', 'normalUa', 'extraArgs']);

/** Variable con la que Puppeteer añade por su cuenta la bandera que quita el sandbox. */
const NO_SANDBOX_ENV = 'PUPPETEER_DANGEROUS_NO_SANDBOX';

/** Variable con la que Node deja de verificar los certificados TLS (valor `0`). */
const TLS_VERIFICATION_ENV = 'NODE_TLS_REJECT_UNAUTHORIZED';

// Los nombres van sin los dos guiones para que ninguna bandera prohibida
// aparezca escrita en el repositorio (lo vigila una prueba).
const dashed = (name) => `--${name}`;

/** Banderas que no pueden estar en el proceso del navegador, lleguen por donde lleguen. */
const FORBIDDEN_PROCESS_FLAGS = Object.freeze(
  [
    'no-sandbox',
    'disable-setuid-sandbox',
    'disable-gpu-sandbox',
    'disable-seccomp-filter-sandbox',
    'disable-namespace-sandbox',
    'no-zygote',
    'single-process',
    'disable-web-security',
    'disable-site-isolation-trials',
    'allow-running-insecure-content',
    'ignore-certificate-errors',
    'allow-file-access-from-files',
  ].map(dashed),
);

/**
 * Argumentos extra admitidos, por destino. Lista blanca: lo que no esté aquí
 * no llega a Chrome. `--js-flags=--expose-gc` (que da a las páginas una función
 * `gc()`) solo vale contra el servidor simulado, para el perfilado de memoria.
 */
const EXTRA_ARG_RULES = Object.freeze([
  { test: (arg) => arg === '--mute-audio', targets: TARGETS },
  { test: (arg) => /^--window-size=\d{3,4},\d{3,4}$/.test(arg), targets: TARGETS },
  { test: (arg) => arg === '--js-flags=--expose-gc', targets: Object.freeze(['simulated']) },
]);

/**
 * Qué hace el lanzador con cada argumento que Puppeteer le pone a Chrome por
 * defecto. La línea de órdenes de Chrome es del lanzador: a Puppeteer se le
 * pide que no añada nada (`ignoreDefaultArgs: true`) y se le da la lista
 * entera. Esa lista parte de los argumentos por defecto del Puppeteer
 * instalado, y cada uno tiene que estar aquí, con lo que se hace con él
 * (`keep`: se mantiene; si no, se quita) y por qué. Y al revés: cada uno de
 * los de aquí tiene que estar entre los que Puppeteer propone. Lo propuesto y
 * lo revisado tienen que ser lo mismo, y cualquier diferencia es una negativa
 * a arrancar (`decideDefaultArgs`): así una subida de Puppeteer que añada,
 * quite o cambie un argumento obliga a revisarlo antes de que llegue a un
 * navegador.
 *
 * Se casa el argumento entero, con su valor: `--headless=new` está
 * clasificado, otro valor de `--headless` no. Las dos listas de funciones
 * (`--disable-features` y `--enable-features`) se clasifican función a
 * función. Los que llevan `headlessOnly` solo los propone cuando se le pide
 * un navegador sin ventana.
 *
 * Revisado con Puppeteer 25.13 (`REVIEWED_PUPPETEER_VERSION`, el único que el
 * lanzador carga) y Chrome for Testing 155. Se quitan los que
 * debilitan la protección frente a contenido hostil (decisión de la sesión
 * principal, 11 de octubre de 2026): la extensión se mide contra páginas con
 * anuncios de terceros. Lo demás se mantiene, para no cambiar más de la cuenta
 * el navegador con el que se ha medido hasta ahora. El efecto contra Twitch
 * real de lo que se quita y de lo que cambia lo medido (la familia «segundo
 * plano») se comprueba más adelante, en las comprobaciones previas.
 *
 * Mantener tampoco es gratis para la protección, y quitar un argumento no
 * enciende por sí solo lo que apagaba: con las peticiones en segundo plano y
 * las pistas de optimización apagadas, lo previsible es que ni Safe Browsing
 * ni la detección de phishing del lado del cliente hagan nada, aunque ya no
 * se apague esta última a propósito. Es un coste aceptado y sin medir, y
 * queda escrito en el motivo de cada uno; las barreras que este navegador sí
 * lleva son el sandbox, el aislamiento de sitios y de iframes, el bloqueo de
 * ventanas emergentes y el límite de mensajes.
 */
export const PUPPETEER_DEFAULT_ARG_DECISIONS = Object.freeze({
  args: freezeDecisions({
    '--allow-pre-commit-input': {
      keep: true,
      why: 'Deja que la página reciba clics y teclas antes de pintar su primer fotograma; sin él, la entrada automática a una página recién cargada puede perderse. No toca el sandbox ni el aislamiento.',
    },
    '--disable-background-networking': {
      keep: true,
      why:
        'Corta las peticiones que Chrome hace por su cuenta (componentes, listas, variaciones): el navegador de pruebas solo habla con lo que la prueba le pide. ' +
        'Coste aceptado, y sin medir: según la revisión de seguridad, que se apoya en la documentación de Chromium, con ello tampoco ' +
        'se ponen al día las listas de Safe Browsing ni los componentes (entre ellos, la lista de revocaciones de certificados).',
    },
    '--disable-background-timer-throttling': {
      keep: true,
      why: 'Sin él, Chrome frena los temporizadores de las pestañas en segundo plano y lo medido dependería de qué pestaña tiene el foco. Cambia lo medido, no la protección.',
    },
    '--disable-backgrounding-occluded-windows': {
      keep: true,
      why: 'Una ventana tapada por otra no pasa a segundo plano: misma familia que el anterior. Cambia lo medido, no la protección.',
    },
    '--disable-breakpad': { keep: true, why: 'Sin volcados de fallos ni su envío.' },
    '--disable-client-side-phishing-detection': {
      keep: false,
      why:
        'Apaga la detección de phishing del lado del cliente, una protección frente a contenido hostil. Se quita para no apagarla a propósito, ' +
        'pero no se da por puesta: lo previsible es que siga sin detectar nada, porque le hacen falta las peticiones en segundo plano y las ' +
        'pistas de optimización (OptimizationHints), que siguen apagadas. Sin medir: queda para las comprobaciones previas.',
    },
    '--disable-component-extensions-with-background-pages': {
      keep: true,
      why: 'No carga las extensiones internas de Chrome que tienen página de fondo: menos código ajeno corriendo junto a la extensión que se mide.',
    },
    '--disable-crash-reporter': { keep: true, why: 'Sin informes de fallos (Chrome for Testing no los envía).' },
    '--disable-default-apps': { keep: true, why: 'No instala las aplicaciones por defecto en el perfil temporal.' },
    '--disable-dev-shm-usage': { keep: true, why: 'Solo cuenta en Linux (dónde va la memoria compartida); en Windows no hace nada.' },
    '--disable-hang-monitor': {
      keep: true,
      why: 'Sin el diálogo de «la página no responde», que en una sesión automática nadie puede atender.',
    },
    '--disable-infobars': { keep: true, why: 'Sin barras de aviso sobre la página, que moverían lo que se mide.' },
    '--disable-ipc-flooding-protection': {
      keep: false,
      why: 'Apaga el límite con que Chrome frena a una página que inunda de mensajes al navegador (navegaciones, diálogos). Es una protección frente a contenido hostil: se quita.',
    },
    '--disable-popup-blocking': {
      keep: false,
      why: 'Apaga el bloqueo de ventanas emergentes: con anuncios de terceros en la página, es una protección. Se quita.',
    },
    '--disable-prompt-on-repost': { keep: true, why: 'Sin el diálogo de «reenviar el formulario» al recargar.' },
    '--disable-renderer-backgrounding': {
      keep: true,
      why: 'El proceso de una pestaña en segundo plano no baja de prioridad: misma familia «segundo plano». Cambia lo medido, no la protección.',
    },
    '--disable-search-engine-choice-screen': { keep: true, why: 'Sin la pantalla de elegir buscador del primer arranque.' },
    '--disable-sync': { keep: true, why: 'Sin sincronización con una cuenta de Google: el perfil es temporal y anónimo.' },
    '--enable-automation': {
      keep: true,
      why: 'Chrome se declara automatizado (aviso en la ventana y navigator.webdriver). Es lo honesto mientras no haya modo «UA normal»; ese modo tendrá que decidir sobre él dentro del lanzador.',
    },
    '--export-tagged-pdf': { keep: true, why: 'Solo cambia cómo se imprime a PDF, que las pruebas no usan.' },
    '--force-color-profile=srgb': { keep: true, why: 'El mismo perfil de color en cualquier pantalla: las capturas son comparables.' },
    '--generate-pdf-document-outline': { keep: true, why: 'Solo cambia cómo se imprime a PDF, que las pruebas no usan.' },
    '--metrics-recording-only': { keep: true, why: 'Las métricas de uso de Chrome se registran pero no se envían.' },
    '--no-first-run': { keep: true, why: 'Sin los asistentes del primer arranque en un perfil recién creado.' },
    '--password-store=basic': { keep: true, why: 'No toca el almacén de credenciales del sistema (cuenta en Linux).' },
    '--use-mock-keychain': { keep: true, why: 'No toca el llavero del sistema (cuenta en macOS).' },
    // Solo en headless: se esperan, y se admiten, cuando se le pregunta para
    // un navegador sin ventana, y solo entonces.
    '--headless=new': { keep: true, headlessOnly: true, why: 'El headless moderno: el Chrome completo sin ventana, no chrome-headless-shell.' },
    '--hide-scrollbars': { keep: true, headlessOnly: true, why: 'En headless, capturas sin barras de desplazamiento.' },
    '--mute-audio': {
      keep: true,
      headlessOnly: true,
      why: 'En headless, sin sonido en el equipo. Silencia la salida, no el elemento de vídeo: la página sigue viendo su audio.',
    },
    // Lo añade Puppeteer cuando no se le pide que active las extensiones.
    '--disable-extensions': {
      keep: true,
      why: 'Ninguna extensión salvo la que el lanzador carga a propósito, que va con --disable-extensions-except y manda sobre este (medido: carga).',
    },
    // Lo añade cuando no se le da ninguna URL.
    'about:blank': { keep: true, why: 'La página con la que abre: en blanco.' },
  }),
  disabledFeatures: freezeDecisions({
    Translate: { keep: true, why: 'Sin la barra de traducción ni sus peticiones.' },
    AcceptCHFrame: {
      keep: true,
      why: 'Puppeteer la apaga por un fallo de Chrome (crbug.com/1348106). Afecta a cómo se negocian los client hints: lo revisa el modo «UA normal».',
    },
    MediaRouter: { keep: true, why: 'Sin buscar dispositivos de emisión (Cast) en la red local.' },
    OptimizationHints: {
      keep: true,
      why:
        'Sin descargar de Google pistas de optimización de páginas. Coste aceptado, y sin medir: según la revisión de seguridad, ' +
        'por ahí le llega también su modelo a la detección de phishing del lado del cliente.',
    },
    WebUIReloadButton: { keep: true, why: 'Variante de la interfaz del propio Chrome; no toca las páginas.' },
    WebUIOmniboxPopup: { keep: true, why: 'Variante de la interfaz del propio Chrome; no toca las páginas.' },
    WebUIOmniboxAimPopup: { keep: true, why: 'Variante de la interfaz del propio Chrome; no toca las páginas.' },
    ProcessPerSiteUpToMainFrameThreshold: {
      keep: false,
      why: 'Puppeteer la apaga (crbug.com/1492053) para que cada pestaña del mismo sitio vaya en su proceso. Se quita de la lista a propósito: Chrome reparte los procesos como lo hace el de un espectador.',
    },
    IsolateSandboxedIframes: {
      keep: false,
      why: 'Apagarla deja los iframes con sandbox en el proceso de la página que los contiene. Es aislamiento frente a contenido hostil (los anuncios van en iframes): se quita de la lista y Chrome los aísla.',
    },
  }),
  enabledFeatures: freezeDecisions({
    PdfOopif: { keep: true, why: 'El visor de PDF en un proceso aparte; las pruebas no abren PDF.' },
  }),
});

/**
 * Las variables de entorno con las que arranca Chrome, por sistema. Lista
 * blanca: de las del proceso que lanza, a Chrome solo le llegan estas.
 *
 * Puppeteer, si no se le dice otra cosa, le pasa a Chrome todo el entorno de
 * quien lanza. Las claves y los testigos de sesión que haya en él (los de las
 * herramientas de desarrollo, los de una integración continua) quedarían en
 * la memoria del navegador y de cada uno de sus procesos, también de los que
 * ejecutan contenido de terceros. Y hay variables que cambian lo que Chrome
 * hace: medido con el 155, si le llega SSLKEYLOGFILE crea ese archivo para
 * volcar en él las claves de sus conexiones TLS.
 *
 * Windows, medido con Chrome for Testing 155 y Node 22: Chrome arranca, carga
 * la extensión y funciona (páginas, workers, sesiones CDP, Fetch) sin que se
 * le dé ninguna variable. Pero nunca arranca sin ninguna: al crear un proceso,
 * Node (libuv) le añade once que el sistema necesita, tomadas de su propio
 * entorno, si no se le han dado: HOMEDRIVE, HOMEPATH, LOGONSERVER, PATH,
 * SYSTEMDRIVE, SYSTEMROOT, TEMP, USERDOMAIN, USERNAME, USERPROFILE y WINDIR.
 * La lista blanca son esas, escritas aquí para que lo que llega sea lo que
 * pone, más TMP, la pareja de TEMP, y LOCALAPPDATA.
 *
 * LOCALAPPDATA no hace falta para que Chrome funcione, y por eso la primera
 * versión de esta lista la dejaba fuera. Hace falta para que vaya protegido:
 * sin ella el servicio de red, el proceso por el que pasa todo el tráfico,
 * arranca SIN sandbox (`chrome://sandbox` dice «Not Sandboxed»); con ella va
 * en su sandbox («Network») y dentro de un AppContainer, igual que con el
 * entorno entero. Con APPDATA, ProgramData y otras de alrededor no vuelve.
 * La medida de esta lista no es, por tanto, «Chrome funciona», sino que la
 * tabla de `chrome://sandbox` y sus políticas sean las mismas que con el
 * entorno entero (lo son, comparadas proceso a proceso), y lo vigila con un
 * Chrome de verdad `tests/e2e/lanzador.e2e.test.js`. Lo demás (APPDATA,
 * ProgramFiles…) sigue sin hacer falta para ninguna de las dos cosas.
 *
 * PATH es la excepción: está en la lista, pero no se copia (ver
 * `chromeEnvironment`).
 *
 * Otros sistemas: SIN MEDIR, porque el equipo de pruebas es Windows. Es lo
 * que un Chrome suele necesitar para arrancar, con ventana o sin ella.
 */
export const CHROME_ENV_ALLOWLIST = Object.freeze({
  win32: Object.freeze([
    'SystemRoot',
    'SystemDrive',
    'windir',
    'TEMP',
    'TMP',
    'USERPROFILE',
    'LOCALAPPDATA',
    'USERNAME',
    'USERDOMAIN',
    'HOMEDRIVE',
    'HOMEPATH',
    'LOGONSERVER',
    'PATH',
  ]),
  other: Object.freeze(['HOME', 'PATH', 'TMPDIR', 'LANG', 'LC_ALL', 'TZ', 'DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY', 'XDG_RUNTIME_DIR']),
});

/**
 * El entorno con el que arranca Chrome: de `env`, solo las variables de la
 * lista blanca de este sistema, y solo las que son una cadena no vacía.
 *
 * En Windows los nombres no distinguen mayúsculas (`Path`, `PATH` y `path`
 * son la misma variable): se busca así, y sale escrita como en la lista. Y
 * PATH no se copia. Chrome no lo necesita (medido: funciona igual con uno que
 * no existe), pero si no se le da ninguno libuv le pone el de quien lanza,
 * con sus carpetas escribibles por el usuario: se le da el del sistema
 * (`System32`), que sale de SystemRoot. Y se le da SIEMPRE: si no hay
 * SystemRoot de donde sacarlo (un entorno anómalo), va vacío, que es la única
 * forma de que no reciba el de quien lanza (medido con Node 22.20: con el
 * PATH vacío, el proceso lo ve vacío; sin PATH, ve el de su padre entero).
 *
 * @param {unknown} env  El entorno de quien lanza (`process.env`).
 * @param {string} [platform]
 * @returns {Readonly<Record<string, string>>}  Sin prototipo y congelado.
 */
export function chromeEnvironment(env, platform = process.platform) {
  const windows = platform === 'win32';
  const source = /** @type {Record<string, unknown>} */ (env !== null && typeof env === 'object' ? env : {});
  const names = Object.keys(source);
  /** @type {Record<string, string>} */
  const out = Object.create(null);
  for (const name of windows ? CHROME_ENV_ALLOWLIST.win32 : CHROME_ENV_ALLOWLIST.other) {
    if (windows && name === 'PATH') continue;
    const key = windows ? names.find((candidate) => candidate.toUpperCase() === name.toUpperCase()) : names.find((candidate) => candidate === name);
    const value = key === undefined ? undefined : source[key];
    if (typeof value === 'string' && value !== '') out[name] = value;
  }
  if (windows) out.PATH = out.SystemRoot !== undefined ? win32.join(out.SystemRoot, 'System32') : '';
  return Object.freeze(out);
}

/** La variable sin la que, en Windows, el servicio de red de Chrome arranca sin sandbox. */
const NETWORK_SANDBOX_ENV = 'LOCALAPPDATA';

/**
 * Se niega a seguir si al entorno que va a recibir Chrome le falta lo que su
 * sandbox necesita.
 *
 * La lista blanca solo deja pasar lo que quien lanza tiene. Si a su entorno
 * le falta LOCALAPPDATA (un proceso padre que lanza con un entorno reducido:
 * Node repone once variables del sistema, y esa no está entre ellas), Chrome
 * arrancaría igual y funcionaría igual, con su servicio de red sin sandbox
 * (medido con Chrome for Testing 155; ver `CHROME_ENV_ALLOWLIST`), y ningún
 * argumento lo delataría. Es la primera de dos barreras: la segunda lo mide
 * con el navegador ya abierto, y esta evita llegar a abrirlo.
 *
 * Solo en Windows, que es donde está medido. Que la variable esté no dice que
 * apunte a una carpeta que sirva: eso lo ve la segunda barrera.
 *
 * @param {Readonly<Record<string, string>>} chromeEnv  Lo que devuelve `chromeEnvironment`.
 * @param {string} platform
 */
function assertEnvironmentKeepsSandbox(chromeEnv, platform) {
  if (platform !== 'win32' || typeof chromeEnv[NETWORK_SANDBOX_ENV] === 'string') return;
  throw new LauncherError(
    'unsafe-environment',
    `Al entorno de quien lanza le falta la variable ${NETWORK_SANDBOX_ENV} (o está vacía). Sin ella Chrome arranca y funciona, pero ` +
      'su servicio de red, el proceso por el que pasa todo el tráfico, va sin sandbox, y ningún argumento lo delata. El lanzador se ' +
      'niega a arrancar. Suele faltar cuando el proceso que lanza Node lo hace con un entorno reducido: lánzalo con el entorno completo ' +
      'del usuario, o al menos con esa variable.',
  );
}

/**
 * Congela una tabla de decisiones y cada una de sus decisiones: nadie que
 * importe el módulo puede cambiar lo que se mantiene y lo que se quita.
 *
 * @template {Record<string, {keep:boolean, why:string, headlessOnly?:true}>} T
 * @param {T} table
 * @returns {Readonly<T>}
 */
function freezeDecisions(table) {
  for (const decision of Object.values(table)) Object.freeze(decision);
  return Object.freeze(table);
}

const DISABLE_FEATURES_FLAG = '--disable-features';
const ENABLE_FEATURES_FLAG = '--enable-features';

/** Cuántos argumentos sin clasificar nombra, como mucho, la negativa. */
const UNCLASSIFIED_MAX_LISTED = 8;

/** Error del lanzador: siempre significa «no se arranca» o «no se sigue». */
export class LauncherError extends Error {
  /**
   * @param {string} code     Identificador estable del motivo.
   * @param {string} message
   * @param {{cause?: unknown}} [options]
   */
  constructor(code, message, options) {
    super(message, options);
    this.name = 'LauncherError';
    this.code = code;
  }
}

/* -------------------------------------------------------------------------- */
/* Códecs                                                                     */
/* -------------------------------------------------------------------------- */

/**
 * Comprueba en la página que el navegador reproduce H.264 + AAC. Falla si la
 * respuesta no es exactamente `true` o si no se puede preguntar.
 *
 * Se llama al arrancar y se puede llamar en cada página de una prueba.
 *
 * @param {{evaluate: Function}} page  Página de Puppeteer.
 * @returns {Promise<void>}
 */
export async function assertCodecs(page) {
  let supported;
  try {
    supported = await page.evaluate(
      (type) => typeof MediaSource === 'function' && MediaSource.isTypeSupported(type),
      CODEC_PROBE,
    );
  } catch (cause) {
    throw new LauncherError(
      'codecs-unknown',
      `No se pudo comprobar los códecs del navegador (${String(cause?.message ?? cause).slice(0, 200)}).`,
      { cause },
    );
  }
  if (supported !== true) {
    throw new LauncherError(
      'codecs-unsupported',
      `El navegador no reproduce H.264 + AAC (MediaSource.isTypeSupported('${CODEC_PROBE}') no es true). ` +
        'Las pruebas necesitan el Chrome for Testing completo: Chromium de código abierto no trae esos códecs.',
    );
  }
}

/* -------------------------------------------------------------------------- */
/* El sandbox, medido                                                         */
/* -------------------------------------------------------------------------- */

/**
 * La página interna en la que Chrome dice con qué sandbox va cada uno de sus
 * procesos. No sale a ningún sitio: la sirve el propio navegador.
 */
const SANDBOX_PAGE_URL = 'chrome://sandbox';

/**
 * La cabecera de la tabla de esa página en Windows, que es la única que el
 * lanzador sabe leer (medida con Chrome for Testing 155.0.8059.39 en Windows
 * 11; el código de la página la escribe tal cual, en inglés, sea cual sea el
 * idioma del sistema). Con cualquier otra no se da nada por bueno.
 */
export const SANDBOX_TABLE_HEADER = Object.freeze([
  'Process',
  'Type',
  'Name',
  'Sandbox',
  'Lockdown',
  'Integrity',
  'Mitigations',
  'Component Filter',
  'Lowbox/AppContainer',
]);

/**
 * ¿Es esta fila la cabecera de la tabla que se sabe leer, celda a celda?
 * @param {unknown} row
 * @returns {boolean}
 */
const isKnownSandboxHeader = (row) =>
  Array.isArray(row) && row.length === SANDBOX_TABLE_HEADER.length && SANDBOX_TABLE_HEADER.every((cell, index) => row[index] === cell);

/** Lo que pone la página en la columna «Sandbox» de un proceso para el que Chrome no tiene política de sandbox. */
const NOT_SANDBOXED_SHAPE = /not\s*sandboxed/i;
/** El sandbox del servicio de red, y cómo se llama ese proceso en la tabla. */
const NETWORK_SANDBOX = 'Network';
const NETWORK_SERVICE_NAME = 'Network Service';
/** El tipo con el que la tabla nombra a los renderizadores (la página lo escribe tal cual, en inglés). */
const RENDERER_TYPE = 'Renderer';
/**
 * El nivel de bloqueo de un proceso al que la política no le restringe la
 * ficha de acceso. Es el del servicio de red (medido con el 155), cuyo
 * aislamiento es el AppContainer: sin AppContainer, ese nivel es no tener
 * ninguno.
 */
const NO_LOCKDOWN = 'None';
/** El identificador de un AppContainer de Windows (los de esa familia empiezan así). */
const APP_CONTAINER_SHAPE = /S-1-15-2-\d+/;

/** Cuántos procesos nombra, como mucho, una negativa por el sandbox. */
const SANDBOX_MAX_LISTED = 5;

/**
 * Cuánto se espera, como mucho, a que Chrome diga con qué sandbox va cada
 * proceso: abrir la página y leer su tabla. Medido con el 155 en Windows, la
 * tabla está escrita, entera, a las dos décimas de segundo de pedir la
 * página, y el lanzamiento entero tarda con la comprobación unos 0,13 s más
 * (mediana de siete lanzamientos con ella y siete sin ella, destino simulado:
 * 0,73 s frente a 0,60 s). Si no responde en este plazo, no se da nada por
 * bueno.
 */
export const SANDBOX_CHECK_TIMEOUT_MS = 15000;

/** Cada cuánto se vuelve a mirar si la página ha escrito ya su tabla. */
const SANDBOX_TABLE_POLL_MS = 100;

/**
 * Cuánto se espera antes de volver a leer la tabla cuando dice que algo va
 * sin sandbox.
 *
 * La tabla da falsos «sin sandbox». La página cruza dos listas que Chrome
 * saca por separado: los procesos que hay y las políticas de sandbox que
 * lleva su intermediario. Un proceso recién nacido puede estar ya en la
 * primera y todavía no en la segunda, y entonces la página lo pinta «Not
 * Sandboxed» aunque haya arrancado con su sandbox. Medido con Chrome for
 * Testing 155 en Windows 11 (destino simulado, abriendo una página nueva
 * mientras se lee la tabla sin parar): en 2280 lecturas, 29 renderizadores
 * figuraron así; todos en una sola lectura, y en la siguiente, que llegó de
 * 58 a 169 ms después, ya con su sandbox («Renderer | Lockdown»). La espera
 * es mayor que el mayor de esos huecos.
 *
 * Tampoco conviene alargarla: a un proceso que de verdad va sin sandbox y
 * dura menos que la espera no se le ve dos veces. Los que Chrome lanza así
 * por diseño y se han visto (ver `inspectSandbox`) viven desde menos de una
 * décima de segundo hasta unos dos.
 */
export const SANDBOX_RECHECK_DELAY_MS = 250;

/**
 * Cuántas veces seguidas se lee la tabla, como mucho, en una comprobación. Si
 * en cada una figura sin sandbox algo distinto (procesos que nacen uno detrás
 * de otro), no se sigue leyendo sin fin: no consta, y no se da por bueno.
 */
const SANDBOX_MAX_READINGS = 4;

/**
 * Juzga la tabla de `chrome://sandbox`: ¿van todos los procesos con sandbox,
 * y el servicio de red en el suyo y dentro de un AppContainer?
 *
 * Que Chrome arranque con los argumentos del lanzador no dice que vaya
 * protegido: un proceso puede arrancar sin sandbox sin que ningún argumento
 * lo delate (pasó con el servicio de red, por una variable de entorno que
 * faltaba). Lo dice el propio Chrome, proceso a proceso, en esa página.
 *
 * Cómo la escribe (visto en el código de la página del 155): la cabecera y
 * una fila por proceso, todas de una vez. De un proceso con política de
 * sandbox pone su tipo de sandbox, su nivel de bloqueo, su nivel de
 * integridad, sus mitigaciones y, si lo tiene, su AppContainer; de uno sin
 * política, «Not Sandboxed» y el resto de las celdas vacías.
 *
 * Se lee por lista blanca y falla cerrado:
 *
 *   - Si no es exactamente esa tabla (otra cabecera, una fila con otra forma,
 *     ninguna fila de proceso: otro sistema operativo, otra versión que la
 *     haya cambiado), no se sabe leer y no se da por buena (`readable:
 *     false`). Tampoco si no trae ningún renderizador: la página que la
 *     pinta va en uno, así que una tabla sin ellos está a medias.
 *   - Un proceso va con sandbox solo si su fila lo dice y además trae nivel
 *     de bloqueo y de integridad, que es lo que hay cuando existe la
 *     política. Así, si un día cambiara el texto de «Not Sandboxed», la fila
 *     seguiría sin pasar.
 *   - Tampoco pasa, sea el proceso que sea, una política que no restringe
 *     nada: nivel de bloqueo «None» y sin AppContainer. Ese nivel es el de
 *     los procesos cuyo aislamiento es el AppContainer.
 *   - El servicio de red tiene que estar, en el sandbox `Network` y con un
 *     AppContainer. Se le reconoce por el nombre o por el sandbox: una fila
 *     con ese nombre en otro sandbox, o en ese sandbox sin AppContainer,
 *     tampoco pasa.
 *
 * LÍMITES. Es lo que Chrome dice de sí mismo: un navegador ya comprometido
 * podría mentir. Y es una foto: los procesos que nazcan después (el servicio
 * de audio, al reproducir) no están en ella; por eso la sesión deja repetir
 * la comprobación. No se juzga el nivel de cada sandbox (que un renderizador
 * vaya en «Lockdown»): eso lo vigila, con un Chrome de verdad,
 * `tests/e2e/lanzador.e2e.test.js`; aquí solo se mira el nivel que equivale
 * a no tener ninguno. Y juzga UNA lectura: la tabla da falsos
 * «sin sandbox» con los procesos recién nacidos, y quien pregunta a Chrome
 * (`inspectSandbox`) no se queda con una sola.
 *
 * @param {unknown} rows  Las filas de la tabla, la cabecera la primera; cada una, el texto de sus celdas.
 * @returns {{
 *   readable: boolean,
 *   active: boolean,
 *   reasons: string[],
 *   processes: Array<{type:string, name:string, sandbox:string, lockdown:string, integrity:string, appContainer:boolean}>,
 * }}
 *   `readable`: la tabla es la que se sabe leer. `active`: además, todo va
 *   con sandbox. `reasons`: por qué no. `processes`: lo que dice de cada
 *   proceso, sin su PID ni el identificador de su AppContainer.
 */
export function judgeSandboxTable(rows) {
  const table = assessSandboxTable(rows);
  if (!table.readable) return { readable: false, active: false, reasons: [table.reason], processes: [] };
  const reasons = sandboxFaultReasons(table.faults);
  return { readable: true, active: reasons.length === 0, reasons, processes: table.processes };
}

/**
 * Lo que una lectura de la tabla dice de un proceso, o del servicio de red,
 * que no va como debe.
 *
 * `key` dice de quién se habla, para saber si dos lecturas seguidas se quejan
 * de lo mismo: lleva el PID del proceso, que no sale de este módulo (lo que
 * el lanzador cuenta de cada proceso va sin él).
 *
 * @typedef {{type:string, name:string, sandbox:string, lockdown:string, integrity:string, appContainer:boolean}} SandboxProcess
 * @typedef {{key:string, kind:'unsandboxed'|'unrestricted'|'network-missing'|'network-misplaced', item:SandboxProcess|null}} SandboxFault
 */

/**
 * Lee una tabla de `chrome://sandbox` y saca de qué se queja, queja a queja
 * (ver `judgeSandboxTable`, que es quien dice las reglas y da el veredicto de
 * una lectura).
 *
 * @param {unknown} rows
 * @returns {{readable:false, reason:string}|{readable:true, processes:SandboxProcess[], faults:SandboxFault[]}}
 */
function assessSandboxTable(rows) {
  const unreadable = (reason) => ({ readable: /** @type {const} */ (false), reason });
  const isRow = (row) => Array.isArray(row) && Array.from(row).every((cell) => typeof cell === 'string');
  if (!Array.isArray(rows) || !Array.from(rows).every(isRow)) return unreadable('lo que devuelve la página no es una tabla de texto');
  if (rows.length === 0) return unreadable('la página no tiene la tabla de procesos, o está vacía');
  const [header, ...body] = Array.from(rows, (row) => Array.from(row));
  if (!isKnownSandboxHeader(header)) {
    return unreadable(`la cabecera de la tabla no es la que se sabe leer («${header.join(' | ').slice(0, 160)}»)`);
  }
  if (body.length === 0) return unreadable('la tabla no trae ningún proceso');
  if (body.some((row) => row.length !== header.length || !/^\d+$/.test(row[0]) || row[1] === '')) {
    return unreadable('alguna fila de la tabla no tiene la forma de la de un proceso');
  }
  // La página que pinta la tabla va en un renderizador, y los escribe los
  // últimos: una tabla sin ninguno no está entera.
  if (!body.some((row) => row[1] === RENDERER_TYPE)) {
    return unreadable('la tabla no trae ningún renderizador, y la página que la pinta va en uno: no está entera');
  }

  const entries = body.map(([pid, type, name, sandbox, lockdown, integrity, , , container]) => ({
    pid,
    item: { type, name, sandbox, lockdown, integrity, appContainer: APP_CONTAINER_SHAPE.test(container) },
  }));
  /** @type {SandboxFault[]} */
  const faults = [];

  /** @param {SandboxProcess} item */
  const isNetworkService = (item) => item.name === NETWORK_SERVICE_NAME || item.sandbox === NETWORK_SANDBOX;
  for (const { pid, item } of entries) {
    if (item.sandbox === '' || NOT_SANDBOXED_SHAPE.test(item.sandbox) || item.lockdown === '' || item.integrity === '') {
      faults.push({ key: `sin-sandbox:${pid}`, kind: 'unsandboxed', item });
    } else if (item.lockdown === NO_LOCKDOWN && !item.appContainer && !isNetworkService(item)) {
      // La misma clave que el de arriba: es el mismo proceso sin protección,
      // lo pinte la tabla de una forma o de la otra. Del servicio de red se
      // queja su propia regla, que le exige el AppContainer y además su
      // sandbox.
      faults.push({ key: `sin-sandbox:${pid}`, kind: 'unrestricted', item });
    }
  }

  const network = entries.filter(({ item }) => isNetworkService(item));
  if (network.length === 0) faults.push({ key: 'red-ausente', kind: 'network-missing', item: null });
  for (const { pid, item } of network) {
    if (item.sandbox !== NETWORK_SANDBOX || !item.appContainer) faults.push({ key: `red-fuera:${pid}`, kind: 'network-misplaced', item });
  }
  return { readable: /** @type {const} */ (true), processes: entries.map(({ item }) => item), faults };
}

/**
 * Las quejas de una lectura de la tabla, dichas con palabras.
 *
 * @param {readonly SandboxFault[]} faults
 * @returns {string[]}  Una frase por cada cosa que no va como debe; vacía si no hay ninguna.
 */
function sandboxFaultReasons(faults) {
  const describe = (item) => (item.name === '' ? item.type : `${item.type} «${item.name}»`).slice(0, 80);
  const some = (items) => `${items.slice(0, SANDBOX_MAX_LISTED).map(describe).join(', ')}${items.length > SANDBOX_MAX_LISTED ? ` y ${items.length - SANDBOX_MAX_LISTED} más` : ''}`;
  /** @param {SandboxFault['kind']} kind */
  const itemsOf = (kind) => faults.filter((fault) => fault.kind === kind).map((fault) => /** @type {SandboxProcess} */ (fault.item));
  const reasons = [];

  const unsandboxed = itemsOf('unsandboxed');
  if (unsandboxed.length > 0) {
    reasons.push(`${unsandboxed.length === 1 ? 'un proceso figura' : `${unsandboxed.length} procesos figuran`} sin sandbox (${some(unsandboxed)})`);
  }
  const unrestricted = itemsOf('unrestricted');
  if (unrestricted.length > 0) {
    reasons.push(
      `${unrestricted.length === 1 ? 'un proceso figura' : `${unrestricted.length} procesos figuran`} con una política de sandbox que no restringe nada, ` +
        `con bloqueo «${NO_LOCKDOWN}» y sin AppContainer (${some(unrestricted)})`,
    );
  }
  if (faults.some((fault) => fault.kind === 'network-missing')) {
    reasons.push('no figura el servicio de red: no consta que vaya en un proceso propio y con su sandbox');
  }
  const misplaced = itemsOf('network-misplaced');
  if (misplaced.length > 0) {
    reasons.push(
      `el servicio de red no va en su sandbox de red («${NETWORK_SANDBOX}») y dentro de un AppContainer ` +
        `(${misplaced.map((item) => `${describe(item)}: sandbox «${item.sandbox.slice(0, 40)}», ${item.appContainer ? 'con' : 'sin'} AppContainer`).slice(0, SANDBOX_MAX_LISTED).join('; ')})`,
    );
  }
  return reasons;
}

/**
 * ¿Le falta todavía algo a la tabla que se acaba de leer, como para volver a
 * mirarla?
 *
 * Mientras no tiene filas de proceso, sí: la página la rellena un instante
 * después de cargar. Y, si es la tabla que se sabe leer (por su cabecera),
 * mientras no trae ningún renderizador: la página que la pinta va en uno y
 * los escribe los últimos, detrás de la GPU y los servicios. El 155 escribe
 * la tabla entera de una vez (visto en el código de la página, y medido: en
 * 2280 lecturas, otra inmediata dio siempre lo mismo), así que hoy esto no
 * espera nunca; es por si un Chrome posterior la escribiera por pasos, para
 * no dar por buena una tabla a la que le faltan justo los procesos que
 * ejecutan el contenido de las páginas. LÍMITE: de una tabla escrita por
 * pasos que ya trajera algún renderizador no se sabría si le falta otro.
 *
 * Lo que no es la tabla que se sabe leer no va a serlo por esperar.
 *
 * @param {unknown[]} rows
 * @returns {boolean}
 */
function isSandboxTablePending(rows) {
  if (rows.length <= 1) return true;
  const [header, ...body] = rows;
  return isKnownSandboxHeader(header) && !body.some((row) => Array.isArray(row) && row[1] === RENDERER_TYPE);
}

/**
 * Lee la tabla de `chrome://sandbox` en una página, cargándola: la página
 * pide los datos una vez, al cargar, y no se actualiza sola. Rellena la
 * tabla un instante después: se vuelve a mirar hasta que está entera (ver
 * `isSandboxTablePending`) o se acaba el plazo.
 *
 * @param {{goto: Function, evaluate: Function}} page  Página de Puppeteer.
 * @param {number} limitMs   Plazo que se le da a la carga de la página.
 * @param {number} deadline  Hasta cuándo se espera a que esté entera (`Date.now()`).
 * @returns {Promise<unknown>}  Las filas, tal como estén al terminar.
 */
async function readSandboxTable(page, limitMs, deadline) {
  await page.goto(SANDBOX_PAGE_URL, { waitUntil: 'load', timeout: limitMs });
  for (;;) {
    const rows = await page.evaluate(() =>
      [...document.querySelectorAll('#sandbox-status tr')].map((row) => [...row.children].map((cell) => String(cell.innerText ?? '').trim())),
    );
    // Lo que no es una lista no va a serlo por esperar: se devuelve tal
    // cual, para que no pase.
    if (!Array.isArray(rows) || !isSandboxTablePending(rows) || Date.now() >= deadline) return rows;
    await new Promise((done) => setTimeout(done, SANDBOX_TABLE_POLL_MS));
  }
}

/**
 * El error de una comprobación del sandbox que no se ha podido hacer. No dice
 * que algo vaya sin sandbox: dice que no consta, que para el lanzador es lo
 * mismo que no tenerlo.
 *
 * @param {string} detail
 * @param {unknown} [cause]
 */
const sandboxUnknownError = (detail, cause) =>
  new LauncherError(
    'sandbox-unknown',
    `No se ha podido comprobar con qué sandbox va cada proceso del navegador: ${detail}. El lanzador lo lee en la tabla de ` +
      `${SANDBOX_PAGE_URL}, que solo sabe leer tal como la escribe Chrome en Windows (medido con el 155); este sistema es «${process.platform}». ` +
      'Sin esa comprobación no se da el sandbox por activo.',
    { cause },
  );

/**
 * Lee la tabla hasta que diga algo que conste: que todo va con sandbox, o
 * que algo no va como debe y sigue igual en la lectura siguiente.
 *
 * Una lectura que se queja no basta (ver `SANDBOX_RECHECK_DELAY_MS`): se
 * espera y se vuelve a leer, y de lo que diga la nueva solo cuenta aquello de
 * lo que ya se quejaba la anterior, que es el mismo proceso (su PID) sin
 * sandbox, el mismo servicio de red fuera del suyo o, las dos veces, ningún
 * servicio de red. Lo que aparece por primera vez se vuelve a mirar en otra
 * lectura, hasta `SANDBOX_MAX_READINGS`.
 *
 * @param {{goto: Function, evaluate: Function}} page
 * @param {number} limitMs         Plazo de la carga de la página y de la espera a que tenga filas, cada vez.
 * @param {number} recheckDelayMs  Cuánto se espera entre una lectura y la siguiente.
 * @returns {Promise<{table: ReturnType<typeof assessSandboxTable>, confirmed: SandboxFault[], readings: number}>}
 *   `table`: la última lectura. `confirmed`: de lo que se queja, lo que ya
 *   constaba en la anterior; vacío si no se queja de nada… o si se acabaron
 *   las lecturas sin que nada constara dos veces seguidas (entonces `table`
 *   trae quejas y `confirmed` no).
 */
async function readSettledSandboxTable(page, limitMs, recheckDelayMs) {
  const deadline = Date.now() + limitMs;
  /** @type {Set<string>} De qué se quejaba la lectura anterior. */
  let before = new Set();
  for (let readings = 1; ; readings++) {
    const table = assessSandboxTable(await readSandboxTable(page, limitMs, deadline));
    if (!table.readable || table.faults.length === 0) return { table, confirmed: [], readings };
    const confirmed = table.faults.filter((fault) => before.has(fault.key));
    if (confirmed.length > 0 || readings >= SANDBOX_MAX_READINGS) return { table, confirmed, readings };
    before = new Set(table.faults.map((fault) => fault.key));
    await new Promise((done) => setTimeout(done, recheckDelayMs));
  }
}

/**
 * Pregunta a Chrome, en una página, con qué sandbox va cada proceso, y lo
 * juzga. No lanza: si no se puede preguntar, no se sabe leer la respuesta o
 * la respuesta es que algo va sin sandbox, lo dice en `error`.
 *
 * Que algo «va sin sandbox» solo lo dice de lo que consta en dos lecturas
 * seguidas de la tabla (ver `readSettledSandboxTable`): la fila de un proceso
 * recién nacido, que figura así un instante, no cuenta. Lo que sí cuenta, sin
 * distinguir la causa, porque la tabla no la dice:
 *
 *   - un proceso al que le falta el sandbox por el entorno con el que
 *     arrancó Chrome (el servicio de red sin LOCALAPPDATA);
 *   - los procesos que Chrome lanza sin sandbox por diseño. Vistos con el
 *     155 en Windows 11, sin ventana y con el destino simulado:
 *       · el servicio de utilidades de Windows (tipo «Utility»; su nombre
 *         sale traducido). Aparece solo, hacia los 30 s de arrancar, en una
 *         sesión que no hace nada, y dura desde menos de una décima de
 *         segundo hasta unos dos. Chrome lo lanza con el tipo de sandbox
 *         «none».
 *       · un segundo proceso «GPU», a los 120 s de arrancar, que dura unos
 *         0,7 s. Chrome lo lanza con el sandbox de la GPU desactivado y sin
 *         GL: por esas opciones, el proceso con el que Chromium recoge
 *         información de la tarjeta gráfica (eso último no está medido).
 *       · «Video Capture», que nace cuando una página pregunta por los
 *         dispositivos de captura (`enumerateDevices()`) y ya no se va.
 *     Admitirlos o no es una excepción a una barrera, y esa decisión aquí no
 *     se toma: mientras no se tome, una comprobación que coincida con uno de
 *     ellos dice que no va todo con sandbox.
 *
 * @param {{goto: Function, evaluate: Function}} page
 * @param {number} limitMs  Plazo de toda la comprobación, con sus relecturas.
 * @param {number} recheckDelayMs  Cuánto se espera antes de volver a leer una tabla que se queja.
 * @returns {Promise<{active:boolean, error:LauncherError|null, processes:ReturnType<typeof judgeSandboxTable>['processes']}>}
 */
async function inspectSandbox(page, limitMs, recheckDelayMs) {
  const unknown = (detail, cause) => ({ active: false, error: sandboxUnknownError(detail, cause), processes: [] });
  let settled;
  try {
    const outcome = await settleWithin(() => readSettledSandboxTable(page, limitMs, recheckDelayMs), limitMs);
    // El plazo vence igual si la página no contesta que si contesta con una
    // tabla que no llega a estar entera: desde aquí no se distinguen.
    if (outcome.timedOut) {
      return unknown(`la página no respondió en ${limitMs} ms, o su tabla no llegó a estar entera (sin filas de proceso, o sin ningún renderizador)`);
    }
    settled = outcome.value;
  } catch (cause) {
    return unknown(`no se pudo abrir o leer la página (${String(/** @type {any} */ (cause)?.message ?? cause).slice(0, 200)})`, cause);
  }
  const { table, confirmed, readings } = settled;
  if (!table.readable) return unknown(table.reason);
  if (table.faults.length === 0) return { active: true, error: null, processes: table.processes };
  if (confirmed.length === 0) {
    // Cada lectura se queja de algo distinto: ni consta que algo vaya sin
    // sandbox ni que todo vaya con él.
    return unknown(
      `en ${readings} lecturas seguidas de la tabla ha figurado algo distinto cada vez que no va como debe, sin repetirse de una a la siguiente ` +
        `(en la última: ${sandboxFaultReasons(table.faults).join('; ')})`,
    );
  }
  const error = new LauncherError(
    'unsafe-process',
    `Según el propio Chrome (${SANDBOX_PAGE_URL}), el navegador no va entero con sandbox: ${sandboxFaultReasons(confirmed).join('; ')}. ` +
      `Consta en dos lecturas seguidas de la tabla, con ${recheckDelayMs} ms entre una y otra: no es la fila de un proceso recién nacido, ` +
      'que figura así un instante. Ningún argumento lo delata, y el lanzador no sabe la causa: puede ser el entorno con el que arrancó ' +
      'Chrome o un servicio que Chrome lanza sin sandbox por diseño.',
  );
  return { active: false, error, processes: table.processes };
}

/* -------------------------------------------------------------------------- */
/* Navegador al día                                                           */
/* -------------------------------------------------------------------------- */

const VERSION_SHAPE = /^\d{2,4}\.\d{1,3}\.\d{1,5}\.\d{1,5}$/;
export const VERSION_CHECK_TIMEOUT_MS = 10000;
const VERSION_CHECK_MAX_CHARS = 64 * 1024;

/**
 * Última versión estable de Chrome for Testing, según la fuente oficial.
 * Cualquier duda (red, estado, tamaño, forma, tardanza) es un error: quien
 * llama se niega a arrancar.
 *
 * El plazo cubre la petición y la lectura del cuerpo, y no depende de que
 * `fetch` haga caso de la señal: además de avisarle para que cancele, se deja
 * de esperar. Sin eso, una petición que no terminara nunca dejaría al lanzador
 * colgado.
 *
 * @param {typeof fetch} [fetchImpl]
 * @param {Object} [options]
 * @param {number} [options.timeoutMs]  Plazo en ms. Un valor que no sea un número positivo y finito no vale: se usa el de por defecto.
 * @returns {Promise<string>}  P. ej. `155.0.8059.39`.
 */
export async function fetchLatestStableVersion(fetchImpl = globalThis.fetch, { timeoutMs } = {}) {
  const fail = (detail, cause) =>
    new LauncherError(
      'version-check-failed',
      `No se pudo comprobar la última versión estable de Chrome for Testing (${detail}). ` +
        `Sin esa comprobación el lanzador se niega a arrancar. ${UPDATE_HINT}`,
      { cause },
    );

  const limit = typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : VERSION_CHECK_TIMEOUT_MS;
  const controller = new AbortController();
  let timer;
  const expired = new Promise((_resolve, reject) => {
    timer = setTimeout(() => {
      const error = new Error(`la consulta no terminó en ${limit} ms`);
      controller.abort(error);
      reject(error);
    }, limit);
  });

  let text;
  try {
    const answer = (async () => {
      const response = await fetchImpl(CFT_VERSIONS_URL, {
        credentials: 'omit',
        redirect: 'error',
        cache: 'no-store',
        signal: controller.signal,
      });
      if (!response.ok) throw new Error(`respuesta ${response.status}`);
      return response.text();
    })();
    text = await Promise.race([answer, expired]);
  } catch (cause) {
    throw fail(String(cause?.message ?? cause).slice(0, 200), cause);
  } finally {
    clearTimeout(timer);
  }
  if (typeof text !== 'string' || text.length > VERSION_CHECK_MAX_CHARS) {
    throw fail('respuesta demasiado grande o ilegible');
  }
  let version;
  try {
    version = JSON.parse(text)?.channels?.Stable?.version;
  } catch (cause) {
    throw fail('la respuesta no es JSON', cause);
  }
  if (typeof version !== 'string' || !VERSION_SHAPE.test(version)) {
    throw fail('la respuesta no trae una versión estable reconocible');
  }
  return version;
}

/**
 * Compara dos versiones con la forma de `VERSION_SHAPE`, número a número.
 * @param {string} a
 * @param {string} b
 * @returns {number} Negativo si `a` es anterior a `b`, 0 si son iguales.
 */
function compareVersions(a, b) {
  const left = a.split('.').map(Number);
  const right = b.split('.').map(Number);
  for (let i = 0; i < 4; i++) {
    if (left[i] !== right[i]) return left[i] - right[i];
  }
  return 0;
}

/**
 * La versión del paquete de Puppeteer con la que está revisado todo lo que el
 * lanzador da por sabido de él, y la única que carga. Es la que fija
 * `package-lock.json` (lo comprueba una prueba).
 *
 * Lo revisado, en el código de esa versión: que no lee su configuración al
 * importarse, sino cuando se le pide un navegador; dónde la busca
 * (`PUPPETEER_CONFIG_PLACES`); qué argumentos le pone a Chrome por defecto
 * (`PUPPETEER_DEFAULT_ARG_DECISIONS`); y qué hace con `browser`,
 * `executablePath`, `ignoreDefaultArgs`, `pipe` y `env`. Con otra versión nada
 * de eso consta. No es una suposición: el 24.43.1 (visto en su código) lee su
 * configuración al importarse, y la busca además en una carpeta global del
 * usuario (en Windows, `puppeteer/Config` dentro de la que nombra APPDATA) en
 * la que `findPuppeteerConfigFiles` no mira.
 *
 * Subir Puppeteer obliga a repasar todo eso y a cambiar esta constante.
 */
export const REVIEWED_PUPPETEER_VERSION = '25.13.0';

/** El nombre del paquete, que es el de su carpeta dentro de `node_modules`. */
const PUPPETEER_PACKAGE = 'puppeteer';

/**
 * Los paquetes que el lanzador acaba ejecutando al cargar Puppeteer, y quién
 * carga a cada uno. `puppeteer` es solo el envoltorio: lo que está revisado
 * de verdad vive en los otros tres.
 *
 *   - `puppeteer-core`: cómo monta la línea de órdenes, qué entorno le da al
 *     proceso y cómo lo crea. Va siempre a la par del envoltorio, en su misma
 *     versión.
 *   - `@puppeteer/browsers`: quien crea el proceso de Chrome y quien lista la
 *     caché. Lo cargan el envoltorio, el núcleo y este módulo.
 *   - `lilconfig`: el buscador de archivos de configuración, cuyo recorrido
 *     copia `findPuppeteerConfigFiles`.
 *
 * Las versiones son las que fija `package-lock.json` (lo comprueba una
 * prueba). `loadedBy` dice desde dónde busca Node cada paquete: `null` es este
 * módulo; un nombre, la carpeta de ese paquete.
 */
const REVIEWED_PACKAGES = Object.freeze(
  [
    { name: PUPPETEER_PACKAGE, version: REVIEWED_PUPPETEER_VERSION, loadedBy: [null] },
    { name: 'puppeteer-core', version: REVIEWED_PUPPETEER_VERSION, loadedBy: [PUPPETEER_PACKAGE] },
    { name: '@puppeteer/browsers', version: '3.2.4', loadedBy: [null, PUPPETEER_PACKAGE, 'puppeteer-core'] },
    { name: 'lilconfig', version: '3.1.3', loadedBy: [PUPPETEER_PACKAGE] },
  ].map((item) => Object.freeze({ ...item, loadedBy: Object.freeze(item.loadedBy) })),
);

/**
 * La versión revisada de cada uno de esos paquetes, por su nombre. Subir
 * cualquiera de ellos obliga a repasar lo que el lanzador da por sabido de él
 * y a cambiarla aquí.
 *
 * @type {Readonly<Record<string, string>>}
 */
export const REVIEWED_PACKAGE_VERSIONS = Object.freeze(Object.fromEntries(REVIEWED_PACKAGES.map(({ name, version }) => [name, version])));

/**
 * Comprueba, SIN cargarlos, qué paquetes se cargarían al importar Puppeteer
 * desde este módulo, y se niega si alguno no es el de este checkout o no es
 * de la versión revisada. Son cuatro (`REVIEWED_PACKAGES`): el envoltorio y
 * los tres en los que vive lo que de verdad se revisó.
 *
 * Node busca un paquete en el `node_modules` de la carpeta de quien lo pide y
 * en el de cada carpeta de encima, y se queda con el primero que lo tenga.
 * Así, un worktree sin instalar (sin `node_modules`) carga en silencio el
 * paquete del checkout que tenga por encima, que puede ser de otra versión; y
 * uno a medio instalar, el envoltorio propio con el núcleo del de encima
 * (visto: `puppeteer` 25.13.0 con `puppeteer-core` 24.43.1). Aquí se hace esa
 * misma búsqueda para cada paquete, desde cada sitio del que se le pide, y lo
 * que se encuentre tiene que ser:
 *
 *   - el de este checkout, `<checkout>/node_modules/<paquete>`: ni uno de más
 *     abajo, que lo taparía, ni uno de más arriba;
 *   - una carpeta de verdad dentro del checkout, no un enlace hacia fuera;
 *   - y, según su `package.json`, el paquete y la versión revisados.
 *
 * Solo se mira: se listan carpetas y se lee un JSON. Importar un paquete para
 * preguntarle la versión sería ya ejecutarlo.
 *
 * LÍMITES. Es una red contra errores (un checkout sin instalar, una subida de
 * versión sin revisar), no una barrera contra quien puede escribir en la
 * carpeta de dependencias: la versión es una cadena de un `package.json`. La
 * búsqueda desde otro paquete parte de la raíz de ese paquete: una carpeta
 * `node_modules` metida más adentro de su código no se mira (npm no las
 * crea). Y de las demás dependencias de Puppeteer no se comprueba nada.
 *
 * @param {string} [launcherDir]
 *   La carpeta de este módulo, `<checkout>/eval/evaluator`. Solo la cambian
 *   las pruebas, para comprobar la búsqueda sobre checkouts de mentira.
 * @returns {{dir: string, version: string}}  Dónde está el paquete de Puppeteer y su versión.
 */
export function assertReviewedPuppeteerPackage(launcherDir = here) {
  const checkout = resolve(launcherDir, '..', '..');
  const modulesDir = join(checkout, 'node_modules');
  /** La carpeta de un paquete dentro de una de dependencias (los de un ámbito, `@ámbito/nombre`, van en la suya). */
  const packageDir = (nodeModules, name) => join(nodeModules, ...name.split('/'));
  const reviewed = REVIEWED_PACKAGES.map(({ name, version }) => `${name} ${version}`).join(', ');
  const refuse = (name, detail, cause) =>
    new LauncherError(
      'wrong-puppeteer',
      `El lanzador solo carga el Puppeteer ${REVIEWED_PUPPETEER_VERSION} y los paquetes suyos con los que está revisado (${reviewed}), ` +
        `y solo los instalados en su propio checkout (${modulesDir}). ${name}: ${detail}. No carga ninguno y se niega a arrancar. ` +
        `Ejecuta npm ci en la raíz de este checkout (${checkout}); si lo que ha cambiado es la versión de Puppeteer o la de alguno de ` +
        'ellos, antes hay que revisar el lanzador con la nueva (REVIEWED_PUPPETEER_VERSION y REVIEWED_PACKAGES, en launcher-interno.mjs).',
      { cause },
    );
  const isDirectory = (dir) => {
    try {
      return statSync(dir).isDirectory();
    } catch {
      return false;
    }
  };
  /** El paquete que Node le daría a quien lo pidiera desde `fromDir`: el primero que haya, de ahí hacia arriba. */
  const findLikeNode = (fromDir, name) => {
    for (let dir = resolve(fromDir); ; dir = dirname(dir)) {
      const candidate = packageDir(join(dir, 'node_modules'), name);
      if (isDirectory(candidate)) return candidate;
      if (dirname(dir) === dir) return null;
    }
  };

  let realModulesDir;
  for (const { name, version: reviewedVersion, loadedBy } of REVIEWED_PACKAGES) {
    const expected = packageDir(modulesDir, name);
    for (const importer of loadedBy) {
      // Quien lo pide ya está comprobado: va antes en la lista.
      const found = findLikeNode(importer === null ? launcherDir : packageDir(modulesDir, importer), name);
      if (found === null) throw refuse(name, 'no hay ninguno instalado');
      if (found !== expected) {
        const who = importer === null ? 'desde aquí' : `a ${importer}`;
        throw refuse(name, `${who} Node le cargaría el de ${found}, que no es el de este checkout (¿falta instalar las dependencias en él?)`);
      }
    }

    let real;
    try {
      realModulesDir ??= join(realpathSync.native(checkout), 'node_modules');
      real = realpathSync.native(expected);
    } catch (cause) {
      throw refuse(name, `no se ha podido localizar en disco (${describeError(cause)})`, cause);
    }
    if (real !== packageDir(realModulesDir, name)) throw refuse(name, `su carpeta es un enlace que lleva fuera del checkout, a ${real}`);

    let manifest;
    try {
      manifest = JSON.parse(readFileSync(join(expected, 'package.json'), 'utf8'));
    } catch (cause) {
      throw refuse(name, `no se ha podido leer su package.json (${describeError(cause)})`, cause);
    }
    const version = manifest?.version;
    if (manifest?.name !== name || typeof version !== 'string') throw refuse(name, 'su package.json no es el de ese paquete');
    if (version !== reviewedVersion) throw refuse(name, `el instalado es el ${version.slice(0, 40)} y el revisado es el ${reviewedVersion}`);
  }
  return { dir: packageDir(modulesDir, PUPPETEER_PACKAGE), version: REVIEWED_PUPPETEER_VERSION };
}

/**
 * Carga el paquete de Puppeteer. Es el único sitio de este módulo que lo
 * hace, y antes comprueba que él y los que él carga son los revisados y los
 * de este checkout: uno que no lo sea no llega a ejecutar ni su primera línea.
 *
 * @returns {Promise<typeof import('puppeteer')>}
 */
async function importReviewedPuppeteer() {
  assertReviewedPuppeteerPackage();
  return import('puppeteer');
}

/**
 * Versión de Chrome que fija el Puppeteer instalado (la que descarga
 * `npm ci`). Es la que usa el destino `simulated` y el suelo de la respuesta
 * de la fuente en el destino `twitch`. Sale de una constante del paquete: ni
 * las variables de entorno ni los archivos de configuración la cambian.
 * @returns {Promise<unknown>}
 */
export async function readPinnedChromeVersionDefault() {
  return (await importReviewedPuppeteer()).PUPPETEER_REVISIONS?.chrome;
}

/**
 * Caché donde Puppeteer descarga los navegadores si nadie le dice otra cosa,
 * y la única donde busca el lanzador.
 *
 * Puppeteer deja cambiar el navegador que abre con variables de entorno
 * (PUPPETEER_EXECUTABLE_PATH, PUPPETEER_CACHE_DIR, PUPPETEER_BROWSER,
 * PUPPETEER_CHROME_VERSION) y con archivos de configuración (`.puppeteerrc`,
 * `puppeteer.config.cjs`, la clave `puppeteer` de un `package.json`), que
 * busca desde la carpeta de trabajo hacia arriba. Que el lanzador abra el
 * navegador correcto no depende de detectarlos (la lista de sitios donde
 * puede haber uno no es completa ni estable): directamente no los usa. Elige
 * él la versión y el ejecutable, de esta caché, y se los pasa a Puppeteer de
 * forma explícita (`browser` y `executablePath`). Después comprueba que el
 * proceso que arrancó es ese ejecutable.
 *
 * Eso no quiere decir que Puppeteer deje de leer su configuración. Al lanzar
 * la carga igualmente, y si encuentra un `.puppeteerrc.cjs` o un
 * `puppeteer.config.cjs` lo ejecuta. Con el navegador y el ejecutable
 * explícitos no la usa para elegir el binario (visto en el código de
 * Puppeteer 25.13: al lanzar solo mira de ella el nivel de sus avisos; la
 * caché, el navegador por defecto y el ejecutable configurados se consultan
 * solo si faltan `browser` o `executablePath`, y la carpeta temporal solo si
 * no hay perfil en los argumentos, y el lanzador da los tres). Pero ejecutar,
 * lo ejecuta: por eso, además, el lanzador se niega a arrancar si encuentra
 * uno donde Puppeteer lo buscaría (`findPuppeteerConfigFiles`).
 */
export const PUPPETEER_CACHE_DIR = join(homedir(), '.cache', 'puppeteer');

/**
 * Dónde busca Puppeteer 25.13 su archivo de configuración, dentro de cada
 * carpeta que mira, además de en la clave `puppeteer` de un `package.json`.
 * Es la lista que le da a su buscador (`getConfiguration.js`); una prueba la
 * compara con la del paquete instalado.
 */
export const PUPPETEER_CONFIG_PLACES = Object.freeze([
  '.config/puppeteer.config.cjs',
  '.config/puppeteer.config.js',
  '.config/puppeteerrc.cjs',
  '.config/puppeteerrc.js',
  '.config/puppeteerrc.json',
  '.config/puppeteerrc',
  '.puppeteerrc.cjs',
  '.puppeteerrc.js',
  '.puppeteerrc.json',
  '.puppeteerrc',
  'puppeteer.config.cjs',
  'puppeteer.config.js',
]);

/**
 * Los mismos sitios, con la manga más ancha: cualquier extensión (una versión
 * nueva podría buscar un `.mjs`), con o sin punto delante dentro de
 * `.config/`, y sin distinguir mayúsculas, que en Windows son el mismo
 * archivo. De más y no de menos.
 */
const CONFIG_NAME_IN_DIR = /^(?:\.puppeteerrc(?:\..*)?|puppeteer\.config\..+)$/i;
const CONFIG_NAME_IN_DOT_CONFIG = /^(?:\.?puppeteerrc(?:\..*)?|puppeteer\.config\..+)$/i;

/**
 * Busca archivos de configuración de Puppeteer donde Puppeteer los buscaría.
 *
 * Al lanzar, Puppeteer carga su configuración aunque se le dé todo de forma
 * explícita, y si el archivo es un `.js` o un `.cjs` lo EJECUTA: código que no
 * es del proyecto, en el proceso que abre el navegador. Su buscador (visto en
 * el código de Puppeteer 25.13 y de lilconfig 3.1.3) parte de la carpeta de
 * trabajo y sube carpeta a carpeta hasta la del usuario, o hasta la raíz si
 * la de trabajo no está dentro de la del usuario; en cada una mira los sitios
 * de `PUPPETEER_CONFIG_PLACES` y la clave `puppeteer` de su `package.json`.
 *
 * Aquí se mira de más: todas las carpetas hasta la raíz y, además, la del
 * usuario. No se ejecuta ni se carga nada: solo se mira qué hay. De un
 * `package.json` se lee si trae la clave; uno que no se pueda leer o entender
 * no cuenta (no es configuración de nadie).
 *
 * @param {Object} [where]
 * @param {string} [where.cwd]      La carpeta de trabajo.
 * @param {string} [where.homeDir]  La carpeta del usuario.
 * @returns {Array<{file:string, what:string}>}  Lo encontrado, de la carpeta de trabajo hacia arriba.
 */
export function findPuppeteerConfigFiles({ cwd = process.cwd(), homeDir = homedir() } = {}) {
  /** @type {string[]} */ const dirs = [];
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    dirs.push(dir);
    if (dirname(dir) === dir) break;
  }
  const home = resolve(homeDir);
  if (!dirs.includes(home)) dirs.push(home);

  /** @type {Map<string, {file:string, what:string}>} */ const found = new Map();
  const add = (file, what) => {
    if (!found.has(file)) found.set(file, { file, what });
  };
  /** Lo que hay en una carpeta; `null` si no existe o no se deja listar. */
  const list = (dir) => {
    try {
      return readdirSync(dir);
    } catch {
      return null;
    }
  };
  const isNamed = (wanted) => (name) => name.toLowerCase() === wanted;

  for (const dir of dirs) {
    const names = list(dir);
    if (names === null) {
      // No se deja listar (o no existe): cada sitio por su nombre, que es
      // como los busca Puppeteer.
      for (const place of PUPPETEER_CONFIG_PLACES) {
        const file = join(dir, ...place.split('/'));
        if (existsSync(file)) add(file, 'archivo de configuración');
      }
    } else {
      for (const name of names) if (CONFIG_NAME_IN_DIR.test(name)) add(join(dir, name), 'archivo de configuración');
      for (const sub of names.filter(isNamed('.config'))) {
        const inside = list(join(dir, sub));
        for (const name of inside ?? []) if (CONFIG_NAME_IN_DOT_CONFIG.test(name)) add(join(dir, sub, name), 'archivo de configuración');
        if (inside === null) {
          for (const place of PUPPETEER_CONFIG_PLACES.filter((item) => item.startsWith('.config/'))) {
            const file = join(dir, ...place.split('/'));
            if (existsSync(file)) add(file, 'archivo de configuración');
          }
        }
      }
    }
    // El `package.json`, solo si está (o si no se ha podido mirar).
    for (const name of names === null ? ['package.json'] : names.filter(isNamed('package.json'))) {
      const packageFile = join(dir, name);
      try {
        // Sin tope de tamaño: Puppeteer lo lee mida lo que mida.
        const manifest = JSON.parse(readFileSync(packageFile, 'utf8'));
        if (manifest !== null && typeof manifest === 'object' && Object.hasOwn(manifest, 'puppeteer') && manifest.puppeteer != null) {
          add(packageFile, 'package.json con la clave «puppeteer»');
        }
      } catch {
        /* no se puede leer o no se entiende: no es configuración */
      }
    }
  }
  return [...found.values()];
}

/** Cuántos archivos de configuración nombra, como mucho, la negativa. */
const CONFIG_FILES_MAX_LISTED = 5;

/**
 * Se niega a seguir si hay un archivo de configuración de Puppeteer donde
 * Puppeteer lo va a buscar.
 *
 * @param {{cwd?: string, homeDir?: string}} where
 */
function assertNoPuppeteerConfig(where) {
  const found = findPuppeteerConfigFiles(where);
  if (found.length === 0) return;
  const listed = found.slice(0, CONFIG_FILES_MAX_LISTED).map((item) => `\n  - ${item.file} (${item.what})`);
  const rest = found.length - listed.length;
  throw new LauncherError(
    'config-file-found',
    `Hay configuración de Puppeteer donde Puppeteer la busca al lanzar (de la carpeta de trabajo hacia arriba y en la del usuario):` +
      `${listed.join('')}${rest > 0 ? `\n  - y ${rest} más` : ''}\n` +
      'Puppeteer la carga cada vez que lanza un navegador, y si es un .js o un .cjs la ejecuta: código que no es del proyecto, ' +
      'en el proceso que abre el navegador. El lanzador no usa nada de ella (elige él el ejecutable, la caché y el perfil) y ' +
      'se niega a arrancar mientras esté ahí: bórralo o muévelo a otra carpeta. Hazlo antes de instalar nada: npm ci y ' +
      'npm run chrome:stable también la cargan (y la ejecutan, y le hacen caso al descargar el navegador), y no pasan por el lanzador.',
  );
}

/**
 * Dónde busca el lanzador y qué no mira. Lo dicen igual las dos negativas por
 * falta de navegador («falta el que fija Puppeteer» y «el instalado está
 * atrasado»), porque en las dos el arreglo es instalar uno, y los comandos que
 * lo instalan (`npm ci`, `npm run chrome:stable`, `npx puppeteer browsers
 * install`) sí hacen caso de esas variables y de esos archivos: con una caché
 * cambiada, instalan donde el lanzador no mira.
 */
const CACHE_NOTE =
  `El lanzador solo busca en la caché por defecto de Puppeteer (${PUPPETEER_CACHE_DIR}); no hace caso de las ` +
  'variables PUPPETEER_* ni de los archivos .puppeteerrc. Si alguno de ellos cambia la caché, el navegador se ' +
  'instalará en otra carpeta y el lanzador seguirá sin verlo: quítalo antes de instalar.';

/** Cómo poner al día el navegador de pruebas. */
export const UPDATE_HINT =
  `Para instalar la última versión estable de Chrome for Testing en la caché de Puppeteer, ejecuta: npm run chrome:stable. ${CACHE_NOTE}`;

/**
 * Chrome for Testing instalados en la caché de Puppeteer. Quien la lista es
 * otro paquete de la familia, y pasa antes por la misma comprobación que el
 * de Puppeteer: tampoco se carga si no es el revisado y el de este checkout.
 *
 * @param {string} [cacheDir]  La caché donde mirar. Fuera de las pruebas unitarias es siempre la de por defecto.
 * @returns {Promise<Array<{browser:string, buildId:string, executablePath:string}>>}
 */
export async function listInstalledChromeDefault(cacheDir = PUPPETEER_CACHE_DIR) {
  assertReviewedPuppeteerPackage();
  const { getInstalledBrowsers } = await import('@puppeteer/browsers');
  if (!existsSync(cacheDir)) return [];
  return getInstalledBrowsers({ cacheDir });
}

/**
 * Lee y valida la versión que fija Puppeteer. Sin ella no se sabe qué Chrome
 * abrir ni con qué comparar la respuesta de la fuente: el lanzador se niega.
 *
 * @param {() => Promise<unknown>} readPinnedChromeVersion
 * @returns {Promise<string>}
 */
async function readPinnedVersion(readPinnedChromeVersion) {
  let pinned;
  try {
    pinned = await readPinnedChromeVersion();
  } catch (cause) {
    throw new LauncherError(
      'version-check-failed',
      `No se pudo leer qué versión de Chrome fija el Puppeteer instalado (${String(cause?.message ?? cause).slice(0, 200)}). ` +
        'Sin ese dato el lanzador se niega a arrancar.',
      { cause },
    );
  }
  if (typeof pinned !== 'string' || !VERSION_SHAPE.test(pinned)) {
    throw new LauncherError(
      'version-check-failed',
      'No se sabe qué versión de Chrome fija el Puppeteer instalado: es la que abre el destino simulado y el mínimo ' +
        'que debe cumplir la respuesta de la fuente. Sin ese dato el lanzador se niega a arrancar.',
    );
  }
  return pinned;
}

/**
 * Los Chrome for Testing COMPLETOS que hay en la caché. Un
 * chrome-headless-shell no cuenta, aunque sea de la misma versión.
 *
 * @param {(cacheDir: string) => Promise<Array<{browser:string, buildId:string, executablePath:string}>>} listInstalledChrome
 * @param {string} hint  Cómo instalar el que falta.
 * @param {string} cacheDir
 */
async function listFullChromes(listInstalledChrome, hint, cacheDir) {
  try {
    return (await listInstalledChrome(cacheDir)).filter((item) => item.browser === 'chrome');
  } catch (cause) {
    throw new LauncherError(
      'version-check-failed',
      `No se pudo comprobar qué Chrome for Testing hay instalado (${String(cause?.message ?? cause).slice(0, 200)}). ${hint}`,
      { cause },
    );
  }
}

/** Nombre del ejecutable de chrome-headless-shell, en cualquier sistema. */
const HEADLESS_SHELL_NAME = /headless[-_]shell/i;

/**
 * El ejecutable que se va a lanzar tiene que ser una ruta absoluta (una
 * relativa se resolvería contra la carpeta de trabajo) y no puede ser un
 * chrome-headless-shell, diga lo que diga quien lista la caché.
 *
 * @param {unknown} executablePath
 * @returns {string}
 */
function assertFullChromeExecutable(executablePath) {
  if (typeof executablePath !== 'string' || executablePath === '' || !isAbsolute(executablePath)) {
    throw new LauncherError(
      'wrong-browser',
      'La caché de Puppeteer no da una ruta absoluta para el ejecutable de Chrome for Testing. El lanzador se niega a arrancar.',
    );
  }
  if (HEADLESS_SHELL_NAME.test(basename(executablePath))) {
    throw new LauncherError(
      'wrong-browser',
      `El ejecutable elegido es un chrome-headless-shell (${basename(executablePath)}). Las pruebas necesitan el ` +
        'Chrome for Testing completo y el lanzador se niega a arrancar.',
    );
  }
  return executablePath;
}

/**
 * ¿Es el nombre de la carpeta de una versión en la caché de Puppeteer?
 * Tienen la forma `<plataforma>-<versión>` (`win64-155.0.8059.39`).
 * @param {string} name
 * @param {string} version
 */
const isVersionFolder = (name, version) =>
  name.endsWith(`-${version}`) && /^[a-z0-9_]+$/.test(name.slice(0, -(version.length + 1)));

/**
 * El ejecutable elegido tiene que estar, de verdad, dentro de la carpeta de
 * su versión en la caché de Puppeteer: `<caché>/chrome/<plataforma>-<versión>/`.
 *
 * La ruta no la decide el lanzador. La calcula la caché de Puppeteer con lo que
 * diga su archivo `.metadata`, que puede traer un alias de versión o una ruta
 * guardada (con «..», si alguien la escribe así), y por el camino puede haber
 * un enlace o una unión. Por eso no se mira cómo viene escrita la ruta, sino
 * dónde cae el archivo (`realpath`).
 *
 * El ancla es la propia caché: su ruta real, y de ahí para abajo, ni un enlace
 * que saque de ella. Que la caché entera esté en otro sitio por un enlace no
 * lo decide el `.metadata`, y se admite. Se usa el `realpath` nativo, que
 * además devuelve las mayúsculas y los nombres largos que hay en el disco: en
 * Windows la misma carpeta puede venir escrita de varias formas.
 *
 * @param {string} executablePath
 * @param {Object} where
 * @param {string} where.cacheDir
 * @param {string} where.version
 * @returns {string} El mismo `executablePath`: se lanza tal como lo da la caché.
 */
function assertExecutableInsideCache(executablePath, { cacheDir, version }) {
  const refuse = (detail, cause) =>
    new LauncherError(
      'wrong-browser',
      `El ejecutable que da la caché de Puppeteer para Chrome for Testing ${version} (${executablePath}) ${detail}. ` +
        'Tiene que estar, sin enlaces que lo saquen de ahí, dentro de la carpeta de esa versión: ' +
        `${join(cacheDir, 'chrome', `<plataforma>-${version}`)}. El lanzador se niega a arrancar.`,
      { cause },
    );
  let chromeRoot;
  let real;
  try {
    chromeRoot = join(realpathSync.native(cacheDir), 'chrome');
    real = realpathSync.native(executablePath);
  } catch (cause) {
    throw refuse(`no se ha podido localizar en disco (${describeError(cause)})`, cause);
  }
  const [folder, ...inside] = relative(chromeRoot, real).split(sep);
  if (!isVersionFolder(folder, version) || inside.length === 0) throw refuse(`está en realidad en ${real}`);
  return executablePath;
}

/**
 * Lo que se le exige al ejecutable que la caché da para una versión, antes de
 * lanzarlo: que sea un Chrome completo y que esté donde tiene que estar.
 *
 * @param {unknown} executablePath
 * @param {{cacheDir:string, version:string}} where
 * @returns {string}
 */
const assertChosenExecutable = (executablePath, where) =>
  assertExecutableInsideCache(assertFullChromeExecutable(executablePath), where);

/**
 * Devuelve el ejecutable del Chrome for Testing de la versión que fija
 * Puppeteer, o falla si no está instalado. Es el que abre el destino
 * `simulated`, que no sale a Internet y por eso no exige la última estable.
 *
 * @param {Object} deps
 * @param {(cacheDir: string) => Promise<Array<{browser:string, buildId:string, executablePath:string}>>} deps.listInstalledChrome
 * @param {() => Promise<unknown>} deps.readPinnedChromeVersion
 * @param {string} deps.cacheDir
 * @returns {Promise<{version:string, executablePath:string}>}
 */
async function resolvePinnedChrome({ listInstalledChrome, readPinnedChromeVersion, cacheDir }) {
  const pinned = await readPinnedVersion(readPinnedChromeVersion);
  const hint =
    `Para instalarlo, ejecuta: npm ci (Puppeteer lo descarga al instalarse) o npx puppeteer browsers install chrome@${pinned}. ` +
    CACHE_NOTE;
  const installed = await listFullChromes(listInstalledChrome, hint, cacheDir);
  const match = installed.find((item) => item.buildId === pinned);
  if (!match) {
    const have = installed.map((item) => item.buildId).join(', ') || 'ninguno';
    throw new LauncherError(
      'browser-missing',
      `El Chrome for Testing ${pinned}, que es la versión que fija el Puppeteer instalado, no está en la caché; instalados: ${have}. ${hint}`,
    );
  }
  return { version: pinned, executablePath: assertChosenExecutable(match.executablePath, { cacheDir, version: pinned }) };
}

/**
 * Devuelve el ejecutable del Chrome for Testing de la última versión estable,
 * o falla si no está instalado o no se puede comprobar.
 *
 * La respuesta de la fuente tiene un suelo: la versión de Chrome que fija el
 * Puppeteer instalado. Esa versión ya fue estable, así que la última estable
 * no puede ser anterior. Sin el suelo, quien pudiera falsear la respuesta (una
 * red interceptada, la fuente comprometida) haría que se abriera contra Twitch
 * un Chrome antiguo que siguiera en la caché.
 *
 * @param {Object} deps
 * @param {typeof fetch} deps.fetchImpl
 * @param {(cacheDir: string) => Promise<Array<{browser:string, buildId:string, executablePath:string}>>} deps.listInstalledChrome
 * @param {() => Promise<unknown>} deps.readPinnedChromeVersion
 * @param {Record<string, string|undefined>} deps.env
 * @param {string} deps.cacheDir
 * @param {number} [deps.versionCheckTimeoutMs]  Plazo de la consulta (solo lo cambian las pruebas).
 * @returns {Promise<{version:string, executablePath:string}>}
 */
async function resolveUpToDateChrome({ fetchImpl, listInstalledChrome, readPinnedChromeVersion, env, cacheDir, versionCheckTimeoutMs }) {
  const refuse = (message, cause) => new LauncherError('version-check-failed', message, { cause });

  // Con esta variable a 0, Node acepta cualquier certificado: la respuesta de
  // la fuente podría venir de cualquiera.
  if (env[TLS_VERIFICATION_ENV] === '0') {
    throw refuse(
      `La variable de entorno ${TLS_VERIFICATION_ENV}=0 desactiva la verificación de certificados de Node: ` +
        'la consulta de la última versión estable no sería de fiar y el lanzador se niega a arrancar. Bórrala y vuelve a intentarlo.',
    );
  }

  const pinned = await readPinnedVersion(readPinnedChromeVersion);

  const latest = await fetchLatestStableVersion(fetchImpl, { timeoutMs: versionCheckTimeoutMs });
  if (compareVersions(latest, pinned) < 0) {
    throw refuse(
      `La fuente dice que la última versión estable de Chrome for Testing es ${latest}, anterior a la que fija ` +
        `el Puppeteer instalado (${pinned}). Esa respuesta no es de fiar y el lanzador se niega a arrancar.`,
    );
  }

  const installed = await listFullChromes(listInstalledChrome, UPDATE_HINT, cacheDir);
  const match = installed.find((item) => item.buildId === latest);
  if (!match) {
    const have = installed.map((item) => item.buildId).join(', ') || 'ninguno';
    throw new LauncherError(
      'browser-outdated',
      `El Chrome for Testing instalado no es la última versión estable (${latest}); instalados: ${have}. ` +
        `El lanzador se niega a abrir un navegador desactualizado. ${UPDATE_HINT}`,
    );
  }
  return { version: latest, executablePath: assertChosenExecutable(match.executablePath, { cacheDir, version: latest }) };
}

/* -------------------------------------------------------------------------- */
/* Modo «UA normal»                                                           */
/* -------------------------------------------------------------------------- */

/**
 * Lo que lleva el UA de Chrome en headless y lo delata como navegador
 * automatizado: «HeadlessChrome/155.0.0.0» en vez de «Chrome/155.0.0.0».
 * Con ventana no lo lleva (medido con Chrome for Testing 155).
 */
const UA_AUTOMATION_MARK = 'HeadlessChrome';

/** Quién puede aprobar el nivel de aislamiento. */
const APPROVER = 'mantenedor';

/**
 * El motivo con el que la guarda del UA normal dice que el sandbox no consta
 * como activo. Tiene nombre porque el lanzador evalúa la guarda dos veces:
 * antes de abrir el navegador, cuando ese dato todavía no existe y este
 * motivo es el único que no cuenta, y después de medirlo, cuando cuentan
 * todos.
 */
const SANDBOX_INACTIVE_REASON = 'el sandbox de Chrome no está activo';

/**
 * Niveles de aislamiento. Solo el «c» está
 * implementado; si el archivo pide «a» o «b», el lanzador se niega en vez de
 * fingir un aislamiento que no existe.
 */
const ISOLATION_LEVELS = Object.freeze({
  a: { name: 'Windows Sandbox', implemented: false },
  b: { name: 'usuario sin privilegios', implemented: false },
  c: { name: 'mínimo (mismo usuario)', implemented: true },
});

/**
 * Lee el nivel de aislamiento aprobado. No lo juzga: eso lo hace la guarda.
 *
 * @param {string} [file]
 * @returns {{nivel: unknown, aprobadoPor: unknown, fecha: unknown}|null}
 *   `null` si el archivo falta o no se entiende.
 */
export function readIsolationPolicy(file = ISOLATION_FILE) {
  try {
    const isolation = JSON.parse(readFileSync(file, 'utf8'))?.aislamiento;
    if (!isolation || typeof isolation !== 'object' || Array.isArray(isolation)) return null;
    return { nivel: isolation.nivel, aprobadoPor: isolation.aprobadoPor, fecha: isolation.fecha };
  } catch {
    return null;
  }
}

/** Un nombre de dominio escrito entero y en minúsculas: sin comodines, sin esquema, sin puerto y sin ruta. */
const DOMAIN_SHAPE = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
/** Tope de la lista de bloqueo: muy por encima de lo que hará falta, y evita validar algo desmedido. */
const MAX_BLOCKED_DOMAINS = 2000;

/**
 * ¿Es una lista explícita de dominios? Explícita quiere decir que cada entrada
 * es un dominio concreto: una lista vacía, un comodín o una URL no dicen qué
 * se bloquea.
 *
 * @param {unknown} domains
 * @returns {boolean}
 */
function isExplicitDomainList(domains) {
  return (
    Array.isArray(domains) &&
    domains.length > 0 &&
    domains.length <= MAX_BLOCKED_DOMAINS &&
    // `Array.from` convierte los huecos en `undefined`, que no pasa.
    Array.from(domains).every((domain) => typeof domain === 'string' && DOMAIN_SHAPE.test(domain))
  );
}

/**
 * La guarda del modo «UA normal». Con el UA de un Chrome normal Twitch sirve
 * anuncios reales, de terceros, y desaparece la atenuante de anunciarse como
 * navegador automatizado: por eso solo se permite si se cumplen A LA VEZ el
 * sandbox activo, el navegador al día, el perfil temporal, el nivel de
 * aislamiento aprobado y el bloqueo de los dominios de anunciantes externos,
 * que es parte del mínimo innegociable de ese nivel (el diseño, anexo D:
 * D-09 y D-10).
 *
 * El bloqueo tiene dos partes, y hacen falta las dos: que haya una lista
 * explícita de dominios que bloquear y que el bloqueo esté aplicado en la
 * sesión. Mientras la lista esté vacía o el lanzador no sepa aplicarla, la
 * guarda no deja pasar a nadie.
 *
 * En este incremento solo existe la guarda y su política. El cambio de UA en
 * sí (`Network.setUserAgentOverride` con client hints coherentes) llega en la
 * Fase 3 y tendrá que pasar por aquí.
 *
 * @param {Object} facts
 * @param {boolean} facts.sandboxActive
 *   Si el sandbox de Chrome está activo. El lanzador da aquí lo que mide con
 *   el navegador ya abierto (la tabla de `chrome://sandbox`), no una
 *   constante: antes de abrirlo no lo sabe, y entonces no lo afirma.
 * @param {boolean} facts.browserUpToDate
 * @param {boolean} facts.temporaryProfile
 * @param {unknown} facts.isolation        Lo que devuelve `readIsolationPolicy`.
 * @param {unknown} facts.externalAdBlocking
 *   `{domains, applied}`: la lista de dominios de anunciantes externos y si
 *   el bloqueo está aplicado en la sesión.
 * @returns {{allowed:boolean, reasons:string[]}}
 */
export function evaluateNormalUaGuard({ sandboxActive, browserUpToDate, temporaryProfile, isolation, externalAdBlocking }) {
  const reasons = [];
  if (sandboxActive !== true) reasons.push(SANDBOX_INACTIVE_REASON);
  if (browserUpToDate !== true) reasons.push('no consta que el Chrome for Testing esté al día');
  if (temporaryProfile !== true) reasons.push('la sesión no usa un perfil temporal');

  if (!isolation || typeof isolation !== 'object') {
    reasons.push(`no hay un nivel de aislamiento aprobado en ${basename(ISOLATION_FILE)}`);
  } else {
    const { nivel, aprobadoPor, fecha } = /** @type {Record<string, unknown>} */ (isolation);
    const level = typeof nivel === 'string' && Object.hasOwn(ISOLATION_LEVELS, nivel) ? ISOLATION_LEVELS[nivel] : null;
    if (!level) {
      reasons.push(`el nivel de aislamiento «${String(nivel)}» no existe (valen a, b y c)`);
    } else if (!level.implemented) {
      reasons.push(
        `el nivel de aislamiento «${nivel}» (${level.name}) no está implementado todavía: ` +
          'el lanzador no puede garantizarlo y no arranca',
      );
    }
    if (aprobadoPor !== APPROVER) reasons.push(`el nivel de aislamiento no consta como aprobado por ${APPROVER}`);
    if (typeof fecha !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(fecha)) {
      reasons.push('el nivel de aislamiento no tiene fecha de aprobación (AAAA-MM-DD)');
    }
  }

  const blocking =
    externalAdBlocking && typeof externalAdBlocking === 'object' && !Array.isArray(externalAdBlocking)
      ? /** @type {Record<string, unknown>} */ (externalAdBlocking)
      : {};
  if (!isExplicitDomainList(blocking.domains)) {
    reasons.push(
      'no hay una lista de dominios de anunciantes externos que bloquear: está vacía o no es una lista explícita de dominios',
    );
  }
  if (blocking.applied !== true) {
    reasons.push('el bloqueo de dominios de anunciantes externos no está aplicado en la sesión');
  }
  return { allowed: reasons.length === 0, reasons };
}

/**
 * Punto donde se bloquearán por CDP los dominios de pujas y de sincronización
 * de terceros en las sesiones con UA normal (parte del mínimo del nivel «c»).
 *
 * TODAVÍA NO BLOQUEA NADA: `BID_DOMAIN_BLOCKLIST` está vacía hasta que la
 * comprobación previa 9 diga qué se puede bloquear sin dejar de recibir
 * anuncios suficientes. Cuando se rellene, aquí irá `Network.setBlockedURLs`
 * (o `Fetch`) sobre la sesión CDP de cada página, y su resultado será el que
 * el lanzador le dé a la guarda, que ya exige que el bloqueo esté aplicado.
 *
 * @param {unknown} _page  Página de Puppeteer (sin usar por ahora).
 * @returns {Promise<{applied:boolean, domains:string[]}>}
 */
export async function applyBidDomainBlocking(_page) {
  return { applied: false, domains: [...BID_DOMAIN_BLOCKLIST] };
}

/**
 * Lo que el lanzador sabe hoy del bloqueo, y lo que le da a la guarda: la
 * lista (vacía) y que no está aplicado, porque todavía no sabe aplicarlo.
 * Con esto el modo «UA normal» está denegado para todo el mundo hasta la
 * Fase 3, que tendrá que rellenar la lista, aplicar el bloqueo de verdad y
 * dar aquí el resultado.
 */
const EXTERNAL_AD_BLOCKING = Object.freeze({ domains: BID_DOMAIN_BLOCKLIST, applied: false });

/* -------------------------------------------------------------------------- */
/* Barrido de sesiones viejas                                                 */
/* -------------------------------------------------------------------------- */

/** Prefijo de la carpeta temporal de cada sesión (el perfil y la copia del build). */
const SESSION_PREFIX = 'ttvab-nav-';

/**
 * Marca que deja cada sesión en su carpeta: el PID del proceso Node que la
 * abrió, cuándo arrancó ese proceso y la fecha. Con ella, otro lanzamiento
 * sabe si la sesión sigue viva.
 */
const SESSION_MARKER = 'sesion.json';
const SESSION_MARKER_MAX_BYTES = 1024;

/**
 * Cuándo arrancó este proceso (milisegundos desde 1970). Va en la marca junto
 * al PID porque un PID no identifica a un proceso para siempre: cuando muere,
 * el sistema se lo da a otro. Es un valor fijo del proceso, el mismo para
 * todas las copias de este módulo que haya cargadas en él (medido con Node 22
 * bajo Jest, que carga una por archivo de pruebas, y en un hilo de trabajo),
 * y no cambia aunque se ajuste el reloj.
 */
const PROCESS_STARTED = performance.timeOrigin;

/** Dos arranques son el mismo si coinciden al milisegundo. */
const SAME_START_MS = 1;

/**
 * El PID más alto que puede tener un proceso. Por encima, `process.kill` no
 * pregunta al sistema: da un error de tipo, que no dice si el dueño vive. Una
 * marca así no la escribió el lanzador y cuenta como marca que no vale.
 */
const MAX_PID = 2 ** 31 - 1;

/**
 * Nombre que recibe una carpeta muerta mientras se borra. Empieza por el
 * prefijo de sesión, así que si el borrado se queda a medias la recoge el
 * siguiente barrido.
 */
const CLAIMED_PREFIX = `${SESSION_PREFIX}borrando-`;

/**
 * Cuánto tiene que llevar sin cambios una carpeta SIN marca para darla por
 * abandonada. Sin marca no se sabe de quién es: puede ser de una sesión que
 * está arrancando (la marca se escribe justo después de crear la carpeta) o
 * de un lanzador anterior, que no la escribía. La sesión más larga prevista es
 * una evaluación completa, de unas 5 horas; 24 horas dejan margen de sobra,
 * también para un equipo que pasa la noche suspendido a mitad de una, y no
 * hay prisa: una carpeta así solo ocupa disco.
 *
 * Es también lo que tiene que llevar sin cambios una carpeta CON marca, cuyo
 * dueño parece vivo, para sospechar que su PID es ya de otro proceso. Esa no
 * se borra: se avisa.
 */
const UNMARKED_STALE_MS = 24 * 60 * 60 * 1000;

/**
 * ¿Existe el proceso? Solo pregunta (la señal 0 no envía nada).
 * @param {number} pid
 * @returns {'self'|'alive'|'dead'|'unknown'}
 */
function ownerState(pid) {
  if (pid === process.pid) return 'self';
  try {
    process.kill(pid, 0);
    return 'alive';
  } catch (error) {
    // Solo «no existe» (ESRCH) quiere decir que murió. Cualquier otra cosa
    // (EPERM: existe, pero es de otro usuario) no lo dice.
    return error?.code === 'ESRCH' ? 'dead' : 'unknown';
  }
}

/**
 * Lee la marca de una carpeta de sesión.
 * @param {string} dir
 * @returns {{state:'ok', pid:number, started:number|null}|{state:'missing'}|{state:'unusable', detail:string}}
 *   `started`: cuándo arrancó el proceso que la abrió, o `null` si la marca no
 *   lo dice (las de un lanzador anterior no lo llevaban).
 */
function readSessionMarker(dir) {
  const file = join(dir, SESSION_MARKER);
  let info;
  try {
    info = lstatSync(file);
  } catch (error) {
    return error?.code === 'ENOENT' ? { state: 'missing' } : { state: 'unusable', detail: 'no se puede leer' };
  }
  // `lstat` no sigue enlaces: un enlace (o una unión) no es una marca, apunte
  // a lo que apunte. Cada cosa con su motivo, para que se vea cuál era.
  if (info.isSymbolicLink()) return { state: 'unusable', detail: 'no es un archivo: es un enlace' };
  if (info.isDirectory()) return { state: 'unusable', detail: 'no es un archivo: es una carpeta' };
  if (!info.isFile()) return { state: 'unusable', detail: 'no es un archivo' };
  if (info.size > SESSION_MARKER_MAX_BYTES) return { state: 'unusable', detail: 'es demasiado grande' };
  let data;
  try {
    data = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return { state: 'unusable', detail: 'no se entiende' };
  }
  const pid = data?.pid;
  if (!Number.isSafeInteger(pid) || pid < 1 || pid > MAX_PID) return { state: 'unusable', detail: 'no trae un PID válido' };
  const inicio = data?.inicio;
  return { state: 'ok', pid, started: typeof inicio === 'number' && Number.isFinite(inicio) && inicio > 0 ? inicio : null };
}

/**
 * La fecha de modificación más reciente entre la carpeta y lo que tiene
 * directamente dentro. La de la carpeta sola no basta: no cambia mientras
 * Chrome escribe en su perfil, que es una subcarpeta.
 * @param {string} dir
 * @returns {number}
 */
function newestChange(dir) {
  let newest = lstatSync(dir).mtimeMs;
  for (const name of readdirSync(dir)) newest = Math.max(newest, lstatSync(join(dir, name)).mtimeMs);
  return newest;
}

/**
 * ¿Es la carpeta de una sesión muerta? Ante la duda, no.
 * @param {string} dir
 * @returns {{dead:boolean, reason:string, suspect?:true}}
 *   `suspect`: se queda, pero hay indicios de que su PID es ya de otro proceso.
 */
function judgeSessionDir(dir) {
  const info = lstatSync(dir);
  if (info.isSymbolicLink()) return { dead: false, reason: 'es un enlace: no se sigue ni se borra' };
  if (!info.isDirectory()) return { dead: false, reason: 'no es una carpeta' };
  if (basename(dir).startsWith(CLAIMED_PREFIX)) {
    return { dead: true, reason: 'un barrido anterior la dio por muerta y no terminó de borrarla' };
  }

  const marker = readSessionMarker(dir);
  if (marker.state === 'ok') {
    const owner = ownerState(marker.pid);
    if (owner === 'dead') return { dead: true, reason: `el proceso que la abrió (PID ${marker.pid}) ya no existe` };

    let alive;
    if (owner === 'self') {
      // El PID es el de este proceso. Si la marca dice cuándo arrancó quien
      // la abrió, se sabe con certeza si fue este: dos procesos vivos no
      // comparten PID, así que si arrancó en otro momento ya no existe.
      //
      // LÍMITE CONOCIDO: eso vale dentro de un mismo espacio de PID, que es
      // el caso del equipo de pruebas (Windows). Dos contenedores de Linux
      // que compartieran la carpeta temporal tienen cada uno sus PID, y dos
      // procesos vivos sí pueden llevar ahí el mismo número: el barrido de
      // uno daría por muerta la sesión viva del otro, y en POSIX la carpeta
      // de un Chrome abierto se deja mover y borrar. No hay ningún uso así;
      // quien lo monte tiene que darle a cada contenedor su carpeta temporal.
      if (marker.started !== null) {
        return Math.abs(marker.started - PROCESS_STARTED) <= SAME_START_MS
          ? { dead: false, reason: `sesión de este mismo proceso (PID ${marker.pid})` }
          : {
              dead: true,
              reason:
                `su marca lleva el PID de este proceso (${marker.pid}), pero la abrió otro que arrancó en otro momento: ` +
                'ese proceso ya no existe y el sistema ha reutilizado su PID',
            };
      }
      alive = `su marca lleva el PID de este proceso (${marker.pid}) y no dice cuándo arrancó quien la abrió (es de un lanzador anterior): se trata como viva`;
    } else if (owner === 'alive') {
      alive = `sesión viva: el proceso que la abrió (PID ${marker.pid}) existe`;
    } else {
      alive = `no se puede saber si el proceso que la abrió (PID ${marker.pid}) sigue vivo`;
    }
    // De un PID ajeno no hay forma barata de saber si es el proceso que abrió
    // la sesión u otro al que el sistema le ha dado ese número. No se borra
    // (y nunca se mata a nadie por un PID): si en un día entero no ha
    // cambiado nada dentro, se señala para que el aviso lo diga.
    const idleMs = Date.now() - newestChange(dir);
    if (idleMs >= UNMARKED_STALE_MS) {
      return {
        dead: false,
        suspect: true,
        reason: `${alive}, pero la carpeta lleva ${Math.floor(idleMs / 3600000)} h sin cambios: puede que ese PID sea ya de otro proceso`,
      };
    }
    return { dead: false, reason: alive };
  }

  // Sin una marca que valga no se sabe de quién es: solo por antigüedad.
  const what = marker.state === 'missing' ? 'sin marca' : `sin marca que valga (${marker.detail})`;
  const idleMs = Date.now() - newestChange(dir);
  if (idleMs >= UNMARKED_STALE_MS) {
    return { dead: true, reason: `${what} y sin cambios desde hace ${Math.floor(idleMs / 3600000)} h` };
  }
  return {
    dead: false,
    reason: `${what} y reciente: puede ser de una sesión que está arrancando o de un lanzador anterior`,
  };
}

/**
 * Borra, de la carpeta temporal, las carpetas de sesiones muertas que dejaron
 * lanzamientos anteriores: el proceso murió a la fuerza, se cerró la consola,
 * se pulsó Ctrl+C antes de lanzar o la sesión corría bajo Jest, donde los
 * manejadores de `exit` no se disparan.
 *
 * Reglas, por este orden:
 *   - Solo mira lo que se llama `ttvab-nav-*` y es una carpeta de verdad. Un
 *     enlace o una unión no se siguen ni se borran.
 *   - Con marca: la sesión está viva si el proceso que la abrió existe (este
 *     mismo u otro: puede haber otra suite en otro worktree). No se toca.
 *   - Un PID reutilizado. Si la marca lleva el PID de este proceso pero dice
 *     que quien la abrió arrancó en otro momento, la abrió un proceso que ya
 *     no existe: está muerta. Si lleva el de otro proceso que existe, no hay
 *     forma barata de saber si es el mismo: se queda, y cuando lleva
 *     `UNMARKED_STALE_MS` sin que cambie nada dentro se marca como sospechosa
 *     (`suspect: true`) para que se avise, en cada lanzamiento, hasta que
 *     alguien la borre o ese PID quede libre.
 *   - Sin marca que valga: solo por antigüedad (`UNMARKED_STALE_MS`).
 *   - Ante la duda, no se borra. Y no se mata ningún proceso: un PID leído de
 *     disco puede ser ya de otro.
 *   - Una carpeta muerta primero se mueve, de una vez, a un nombre de «en
 *     borrado», y lo que se borra es eso. En Windows no se puede mover una
 *     carpeta con algo abierto dentro (medido: EPERM, y no cambia nada), así
 *     que si alguien la sigue usando no se llega a tocar ni un archivo. El
 *     borrado no sigue los enlaces que haya dentro: los quita.
 *
 * Nunca lanza una excepción: un fallo se cuenta en el resultado y el
 * lanzamiento sigue. Lo que queda por un fallo, y no porque lo digan las
 * reglas, lleva `failed: true`: una carpeta que no se pudo revisar, o la de
 * una sesión muerta que no se dejó retirar o borrar. Eso, las sospechosas y
 * un barrido que no se pudo completar (`error`) es lo que el lanzador avisa
 * por consola (`sweepWarnings`).
 *
 * @param {string} tmpDir
 * @returns {{
 *   removed: Array<{name:string, reason:string}>,
 *   kept: Array<{name:string, reason:string, failed?:true, suspect?:true}>,
 *   error: string|null,
 * }} Qué borró, qué dejó y por qué.
 */
export function sweepStaleSessions(tmpDir) {
  const report = { removed: [], kept: [], error: null };
  try {
    sweepInto(report, tmpDir);
  } catch (error) {
    report.error = `no se pudo completar el barrido de la carpeta temporal (${describeError(error)})`;
  }
  return report;
}

/** @param {unknown} error */
const describeError = (error) => String(error?.code ?? error?.message ?? error).slice(0, 120);

/** Cuántas carpetas nombra, como mucho, el aviso del barrido. */
const SWEEP_WARNING_MAX_DIRS = 5;

/**
 * Lo que hay que avisar de un barrido: que no se pudo completar, o que dejó
 * carpetas por un fallo. En los dos casos queda en la carpeta temporal el
 * perfil de una sesión que ya terminó, con sus cookies, y si nadie lo dice
 * nadie lo sabe: el resultado del barrido solo viaja en la sesión, y si el
 * lanzamiento falla después ni siquiera hay sesión.
 *
 * Lo que queda porque lo dicen las reglas (una sesión viva, una carpeta
 * reciente sin marca, un enlace) no se avisa: es lo esperado.
 *
 * Y un tercer aviso, aparte: las carpetas sospechosas, las que siguen ahí
 * porque el PID de su marca existe pero llevan un día sin cambios. Si ese PID
 * es ya de otro proceso, sin el aviso se quedarían en disco para siempre y en
 * silencio.
 *
 * @param {ReturnType<typeof sweepStaleSessions>} report
 * @param {string} tmpDir
 * @returns {string[]} Un aviso por cada cosa; ninguno si no hay nada que decir.
 */
export function sweepWarnings(report, tmpDir) {
  const warnings = [];
  if (report.error !== null) {
    warnings.push(
      `[lanzador] El barrido de sesiones anteriores falló: ${report.error}. En ${tmpDir} puede quedar alguna carpeta ` +
        `${SESSION_PREFIX}* de una sesión que ya terminó, con su perfil (cookies de la sesión anónima) y su copia del build. ` +
        'Se reintentará en el próximo lanzamiento.',
    );
  }
  const failed = report.kept.filter((item) => item.failed === true);
  if (failed.length > 0) {
    const listed = failed.slice(0, SWEEP_WARNING_MAX_DIRS).map((item) => `\n  - ${join(tmpDir, item.name)}: ${item.reason}`);
    const rest = failed.length - listed.length;
    warnings.push(
      `[lanzador] El barrido no pudo retirar ${failed.length} ${failed.length === 1 ? 'carpeta' : 'carpetas'} de sesiones anteriores. ` +
        'Siguen en disco con su perfil (cookies de la sesión anónima) y su copia del build; se reintentará en el próximo lanzamiento.' +
        `${listed.join('')}${rest > 0 ? `\n  - y ${rest} más` : ''}`,
    );
  }
  const suspects = report.kept.filter((item) => item.suspect === true);
  if (suspects.length > 0) {
    const listed = suspects.slice(0, SWEEP_WARNING_MAX_DIRS).map((item) => `\n  - ${join(tmpDir, item.name)}: ${item.reason}`);
    const rest = suspects.length - listed.length;
    warnings.push(
      `[lanzador] ${suspects.length} ${suspects.length === 1 ? 'carpeta de sesión lleva' : 'carpetas de sesión llevan'} más de un día sin cambios, ` +
        'aunque el proceso que figura en su marca existe. Si no hay ninguna sesión del navegador de pruebas abierta desde entonces, ese PID es ' +
        'ya de otro proceso (el sistema los reutiliza) y la carpeta se ha quedado en disco, con su perfil (cookies de la sesión anónima) y su ' +
        'copia del build: bórrala a mano. El lanzador no la borra por su cuenta ni mata ningún proceso por su PID.' +
        `${listed.join('')}${rest > 0 ? `\n  - y ${rest} más` : ''}`,
    );
  }
  return warnings;
}

/**
 * @param {{removed: Array<{name:string, reason:string}>, kept: Array<{name:string, reason:string, failed?:true}>}} report
 * @param {string} tmpDir
 */
function sweepInto(report, tmpDir) {
  const names = readdirSync(tmpDir)
    .filter((name) => name.startsWith(SESSION_PREFIX))
    .sort();
  /** Lo que se queda por un fallo, y no por las reglas: es lo que se avisa. */
  const keepAfterFailure = (name, reason) => report.kept.push({ name, reason, failed: true });

  for (const name of names) {
    const dir = join(tmpDir, name);
    let verdict;
    try {
      verdict = judgeSessionDir(dir);
    } catch (error) {
      // Otro lanzamiento la ha borrado entre tanto: no hay nada que contar.
      if (error?.code !== 'ENOENT') keepAfterFailure(name, `no se pudo revisar (${describeError(error)})`);
      continue;
    }
    if (!verdict.dead) {
      report.kept.push({ name, reason: verdict.reason, ...(verdict.suspect === true ? { suspect: true } : {}) });
      continue;
    }

    // Se reclama moviéndola: o entera o nada.
    const claimed = join(tmpDir, `${CLAIMED_PREFIX}${randomBytes(6).toString('hex')}`);
    try {
      renameSync(dir, claimed);
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        keepAfterFailure(
          name,
          `${verdict.reason}, pero no se pudo retirar (${describeError(error)}): algún proceso la tiene en uso. ` +
            'Se reintentará en el próximo lanzamiento',
        );
      }
      continue;
    }
    try {
      rmSync(claimed, { recursive: true, force: true });
    } catch {
      /* abajo se comprueba si quedó algo */
    }
    if (existsSync(claimed)) {
      keepAfterFailure(
        basename(claimed),
        `${verdict.reason}; se retiró (antes se llamaba ${name}) pero no se pudo borrar del todo. ` +
          'Se reintentará en el próximo lanzamiento',
      );
    } else {
      report.removed.push({ name, reason: verdict.reason });
    }
  }
}

/* -------------------------------------------------------------------------- */
/* Lanzamiento                                                                */
/* -------------------------------------------------------------------------- */

/**
 * @param {unknown} options
 * @returns {{target:'simulated'|'twitch', extensionDir:string|null, headless:boolean, normalUa:boolean, extraArgs:string[]}}
 */
function validateOptions(options) {
  const bad = (message) => new LauncherError('bad-options', message);
  if (!options || typeof options !== 'object') throw bad('launchBrowser necesita un objeto de opciones.');
  const input = /** @type {Record<string, unknown>} */ (options);

  for (const key of Object.keys(input)) {
    if (!OPTION_KEYS.includes(key)) {
      throw bad(
        `Opción no admitida: «${key}». El lanzador decide el perfil (userDataDir), el ejecutable y el resto; ` +
          `solo acepta ${OPTION_KEYS.join(', ')}.`,
      );
    }
  }

  const { target, extensionDir = null, headless = true, normalUa = false, extraArgs = [] } = input;
  if (typeof target !== 'string' || !TARGETS.includes(target)) {
    throw bad(`Destino no válido: «${String(target)}». Vale «simulated» (servidor local) o «twitch» (Twitch real).`);
  }
  if (extensionDir !== null && (typeof extensionDir !== 'string' || extensionDir === '')) {
    throw bad('extensionDir tiene que ser la ruta de un build o null (sin extensión).');
  }
  if (typeof headless !== 'boolean') {
    throw bad('headless tiene que ser true (headless moderno) o false (con ventana); chrome-headless-shell no se usa.');
  }
  if (typeof normalUa !== 'boolean') throw bad('normalUa tiene que ser true o false.');
  // La lista se copia una sola vez y lo que se valida, y se devuelve, es la
  // copia. Si se leyera una vez para revisarla y otra para usarla, un objeto
  // que respondiera distinto cada vez colaría un argumento por delante de la
  // lista blanca. Las cadenas no cambian: una vez copiadas, son las que son.
  if (!Array.isArray(extraArgs)) throw bad('extraArgs tiene que ser una lista de cadenas.');
  const args = Array.from(extraArgs);
  if (args.some((arg) => typeof arg !== 'string')) throw bad('extraArgs tiene que ser una lista de cadenas.');
  for (const arg of args) {
    const rule = EXTRA_ARG_RULES.find((candidate) => candidate.test(arg));
    if (!rule) {
      throw bad(`Argumento extra no admitido: «${arg.slice(0, 80)}». Solo se aceptan los de la lista blanca del lanzador.`);
    }
    if (!rule.targets.includes(target)) {
      throw bad(`El argumento «${arg}» no se admite con el destino «${target}».`);
    }
  }
  return {
    target: /** @type {'simulated'|'twitch'} */ (target),
    extensionDir,
    headless,
    normalUa,
    extraArgs: args,
  };
}

/**
 * Los argumentos que el Puppeteer instalado le pondría a Chrome por defecto,
 * que es de donde parte la línea de órdenes del lanzador. No abre nada: solo
 * le pregunta al paquete. Es para las pruebas, que así comparan la tabla de
 * decisiones con el Puppeteer de verdad sin tener que importarlo.
 *
 * @param {{headless: boolean}} options
 * @returns {Promise<unknown>}
 */
export async function readInstalledPuppeteerDefaultArgs({ headless }) {
  return askDefaultArgs((await importReviewedPuppeteer()).default, headless);
}

/**
 * Le pregunta a Puppeteer qué argumentos pondría. Con `browser` explícito no
 * consulta su configuración (ni las variables PUPPETEER_*) para saber de qué
 * navegador se habla, y sin argumentos propios (`args: []`) devuelve solo los
 * suyos.
 *
 * @param {{defaultArgs?: unknown}} puppeteer
 * @param {boolean} headless
 * @returns {Promise<unknown>}
 */
async function askDefaultArgs(puppeteer, headless) {
  if (typeof puppeteer?.defaultArgs !== 'function') throw new Error('este Puppeteer no tiene defaultArgs()');
  return puppeteer.defaultArgs({ browser: 'chrome', headless, args: [] });
}

/**
 * Lo que queda de los argumentos por defecto de Puppeteer una vez revisados:
 * los que el lanzador mantiene. Si no se le pueden preguntar, o no son
 * exactamente los revisados, es una negativa.
 *
 * @param {{defaultArgs?: unknown}} puppeteer
 * @param {boolean} headless
 * @returns {Promise<string[]>}
 */
async function reviewedDefaultArgs(puppeteer, headless) {
  let proposed;
  try {
    proposed = await askDefaultArgs(puppeteer, headless);
  } catch (cause) {
    throw new LauncherError(
      'unclassified-default-arg',
      `No se pudo preguntar a Puppeteer qué argumentos le pone a Chrome por defecto (${String(cause?.message ?? cause).slice(0, 200)}). ` +
        'Sin esa lista el lanzador no puede revisarlos y se niega a arrancar.',
      { cause },
    );
  }
  return decideDefaultArgs(proposed, { headless }).kept;
}

/**
 * Decide qué se hace con cada argumento por defecto de Puppeteer, según
 * `PUPPETEER_DEFAULT_ARG_DECISIONS`.
 *
 * Lo propuesto tiene que ser EXACTAMENTE lo revisado, no solo estar dentro de
 * ello: cada argumento y cada función con su decisión, una sola vez, y todos
 * los que tienen decisión, presentes. Uno de más es uno sin revisar. Uno de
 * menos quiere decir que quien responde no es el Puppeteer que se revisó (el
 * 24.43.1 propone dos funciones apagadas menos, y pasaba) o que algo le ha
 * cambiado la lista, y entonces lo que llegaría a Chrome tampoco es lo
 * revisado. El orden en que los proponga da igual. Cualquier diferencia es
 * una negativa.
 *
 * Los tres argumentos de headless (`headlessOnly`) solo se esperan, y solo se
 * admiten, cuando se le preguntó para un navegador sin ventana.
 *
 * `dropped` no lo usa el lanzamiento, que se queda con `kept`: es para las
 * pruebas y para quien quiera listar qué se quita y por qué.
 *
 * @param {unknown} defaults  Lo que responde `puppeteer.defaultArgs()`.
 * @param {Object} how
 * @param {boolean} how.headless  Si se le preguntó para un navegador sin ventana.
 * @param {typeof PUPPETEER_DEFAULT_ARG_DECISIONS} [how.decisions]
 *   La tabla de decisiones. Fuera de las pruebas de esta función es siempre la de este módulo.
 * @returns {{kept: string[], dropped: Array<{arg:string, why:string}>}}
 *   `kept`: lo que llega a Chrome, en el orden de Puppeteer. `dropped`: lo que
 *   se quita y por qué (las funciones, como `--disable-features=<función>`).
 */
export function decideDefaultArgs(defaults, { headless, decisions: table = PUPPETEER_DEFAULT_ARG_DECISIONS } = {}) {
  const refuse = (detail) =>
    new LauncherError(
      'unclassified-default-arg',
      `Los argumentos que Puppeteer pone a Chrome por defecto no son los que el lanzador tiene revisados: ${detail}. ` +
        'El lanzador se niega a arrancar. Si ha cambiado la versión de Puppeteer, hay que decidir qué se hace con cada ' +
        'argumento nuevo (se mantiene o se quita, y por qué) en PUPPETEER_DEFAULT_ARG_DECISIONS, en launcher-interno.mjs, y ' +
        'retirar de ella los que ya no proponga. Si no ha cambiado, mira si hay definida alguna variable de entorno PUPPETEER_*: ' +
        'las hay que le cambian esa lista (PUPPETEER_TEST_EXPERIMENTAL_CHROME_FEATURES, por ejemplo).',
    );
  /** Unos pocos, recortados: la lista entera no cabe en un mensaje. */
  const some = (items) => {
    const listed = items.slice(0, UNCLASSIFIED_MAX_LISTED).map((arg) => `«${arg.slice(0, 80)}»`);
    const rest = items.length - listed.length;
    return `${listed.join(', ')}${rest > 0 ? ` y ${rest} más` : ''}`;
  };
  if (typeof headless !== 'boolean') throw refuse('no consta si se le preguntaron para un navegador sin ventana (headless) o con ella');
  // `Array.from` convierte los huecos en `undefined`, que no es una cadena.
  const list = Array.isArray(defaults) ? Array.from(defaults) : null;
  if (list === null || list.some((arg) => typeof arg !== 'string')) throw refuse('lo que responde no es una lista de cadenas');

  const { args: decisions, disabledFeatures, enabledFeatures } = table;
  const featureLists = [
    { flag: DISABLE_FEATURES_FLAG, table: disabledFeatures, lists: 0, seen: new Set() },
    { flag: ENABLE_FEATURES_FLAG, table: enabledFeatures, lists: 0, seen: new Set() },
  ];
  /** @type {Set<string>} */ const seenArgs = new Set();
  /** @type {string[]} */ const kept = [];
  /** @type {Array<{arg:string, why:string}>} */ const dropped = [];
  /** @type {string[]} Lo que propone y no está revisado: sin decisión, repetido o fuera de su sitio. */ const unexpected = [];

  // La tabla es un objeto corriente: se le pregunta siempre por sus claves
  // PROPIAS (`Object.hasOwn`). Con `in`, un argumento que se llamara como algo
  // que todo objeto hereda (`constructor`, `toString`) tendría «decisión».
  for (const arg of list) {
    const featureList = featureLists.find(({ flag }) => arg.startsWith(`${flag}=`));
    if (featureList) {
      // Chrome se queda con la última lista que encuentra: dos no dicen cuál vale.
      if (++featureList.lists > 1) {
        unexpected.push(`${featureList.flag} (repetido)`);
        continue;
      }
      const keptFeatures = [];
      for (const feature of arg.slice(featureList.flag.length + 1).split(',')) {
        if (feature === '') continue;
        const name = `${featureList.flag}=${feature}`;
        if (!Object.hasOwn(featureList.table, feature)) unexpected.push(name);
        else if (featureList.seen.has(feature)) unexpected.push(`${name} (repetido)`);
        else {
          featureList.seen.add(feature);
          if (featureList.table[feature].keep) keptFeatures.push(feature);
          else dropped.push({ arg: name, why: featureList.table[feature].why });
        }
      }
      // Una lista de la que no queda nada no se pasa vacía.
      if (keptFeatures.length > 0) kept.push(`${featureList.flag}=${keptFeatures.join(',')}`);
    } else if (!Object.hasOwn(decisions, arg)) unexpected.push(arg);
    else if (seenArgs.has(arg)) unexpected.push(`${arg} (repetido)`);
    else if (decisions[arg].headlessOnly === true && !headless) unexpected.push(`${arg} (solo se espera sin ventana)`);
    else {
      seenArgs.add(arg);
      if (decisions[arg].keep) kept.push(arg);
      else dropped.push({ arg, why: decisions[arg].why });
    }
  }

  // Lo que tiene decisión y no ha propuesto.
  const missing = [
    ...Object.keys(decisions).filter((arg) => (headless || decisions[arg].headlessOnly !== true) && !seenArgs.has(arg)),
    ...featureLists.flatMap(({ flag, table: features, seen }) =>
      Object.keys(features)
        .filter((feature) => !seen.has(feature))
        .map((feature) => `${flag}=${feature}`),
    ),
  ];

  if (unexpected.length > 0 || missing.length > 0) {
    throw refuse(
      [
        unexpected.length > 0 ? `propone ${unexpected.length} que no ${unexpected.length === 1 ? 'está revisado' : 'están revisados'} (${some(unexpected)})` : '',
        missing.length > 0 ? `no propone ${missing.length} que sí lo ${missing.length === 1 ? 'estaba' : 'estaban'} (${some(missing)})` : '',
      ]
        .filter(Boolean)
        .join('; '),
    );
  }
  return { kept, dropped };
}

/**
 * El nombre de bandera de un argumento del proceso, como lo entiende Chrome:
 * sin el valor, en minúsculas y siempre con dos guiones delante.
 *
 * Chrome admite sus banderas con dos guiones y también con uno solo
 * (`-nombre` vale lo mismo que `--nombre`). Y el analizador de la línea de
 * órdenes de Chromium, en Windows, puede tomar además por bandera lo que
 * empieza por una barra. Esto último no se ha medido (para verlo habría que
 * arrancar un Chrome sin sandbox, y eso no se hace): se trata igual que un
 * guion, de más y no de menos. Con el mismo criterio se quitan los espacios
 * de alrededor: según su código, ese analizador recorta cada argumento antes
 * de mirar si es una bandera (tampoco se ha medido aquí).
 *
 * @param {string} arg
 * @returns {string}  La cadena vacía si no tiene forma de bandera (una URL, `--` a secas).
 */
function switchName(arg) {
  const match = /^(?:--?|\/)([a-z][^=]*)/i.exec(trimLikeChromium(arg));
  return match ? `--${trimLikeChromium(match[1]).toLowerCase()}` : '';
}

/**
 * Quita de los extremos lo que Chromium toma por espacio al recortar un
 * argumento. Su lista (`kWhitespaceWide`) es la de JavaScript (`\s`, que es lo
 * que quita `trim()`) más U+0085, «línea siguiente»: con `trim()` a secas, una
 * bandera con ese carácter delante o detrás no se reconocía. De más y no de
 * menos: `\s` incluye además U+FEFF, que Chromium no recorta.
 *
 * @param {string} text
 * @returns {string}
 */
function trimLikeChromium(text) {
  return text.replace(/^[\s\u0085]+|[\s\u0085]+$/g, '');
}

/**
 * Revisa el proceso real del navegador: con qué argumentos arrancó y qué
 * ejecutable es. Lo que se mira es el `ChildProcess` de Node, es decir, lo que
 * de verdad se lanzó, no lo que el lanzador pidió.
 *
 * Las banderas se BUSCAN por su nombre normalizado (`switchName`), para que
 * no se escape ninguna por venir escrita con un solo guion, con una barra o en
 * mayúsculas. Las que tienen que ser «exactamente una, y la del lanzador» se
 * COMPARAN después tal como llegaron: cualquier otra forma de escribirlas no
 * es la del lanzador, y el proceso se cierra.
 *
 * Y al final, la lista blanca: los argumentos del proceso tienen que ser
 * exactamente los que el lanzador le dio a Puppeteer, los mismos y en el mismo
 * orden. Uno de más o de menos, venga de donde venga (Puppeteer, una variable
 * de entorno, un cambio en una versión nueva), cierra el navegador. Las
 * comprobaciones de arriba dicen lo mismo de lo más grave con un mensaje
 * propio; esta no deja pasar nada de lo demás.
 *
 * @param {{spawnfile?: unknown, spawnargs?: unknown}|null|undefined} child
 * @param {Object} expected
 * @param {string} expected.executablePath  El ejecutable que eligió el lanzador.
 * @param {string} expected.profileDir
 * @param {'simulated'|'twitch'} expected.target
 * @param {readonly string[]} expected.chromeArgs  La línea de órdenes que montó el lanzador, sin el ejecutable.
 */
function assertProcessIsSafe(child, { executablePath, profileDir, target, chromeArgs }) {
  const spawnargs = Array.isArray(child?.spawnargs) ? child.spawnargs.map((arg) => String(arg)) : [];
  const named = spawnargs.map((arg) => ({ arg, name: switchName(arg) }));
  /** Los argumentos, tal como llegaron, cuyo nombre de bandera cumple la condición. */
  const withName = (matches) => named.filter(({ name }) => matches(name)).map(({ arg }) => arg);

  const forbidden = FORBIDDEN_PROCESS_FLAGS.filter((flag) => named.some(({ name }) => name === flag));
  if (forbidden.length > 0) {
    throw new LauncherError(
      'unsafe-process',
      `El navegador arrancó con el sandbox o la seguridad web desactivados (${forbidden.join(', ')}). Se cierra.`,
    );
  }
  const profiles = withName((name) => name.startsWith(PROFILE_FLAG));
  if (profiles.length !== 1 || profiles[0] !== `${PROFILE_FLAG}=${profileDir}`) {
    throw new LauncherError('unsafe-process', 'El navegador no arrancó con el perfil temporal de la sesión. Se cierra.');
  }
  // Resolución de nombres: en `simulated`, exactamente la regla que solo deja
  // este equipo; contra Twitch real, ninguna (una regla ahí desviaría Twitch).
  const resolverRules = withName((name) => name.startsWith(RESOLVER_RULES_FLAG));
  const expectedRules = target === 'simulated' ? [`${RESOLVER_RULES_FLAG}=${LOOPBACK_ONLY_RULES}`] : [];
  if (resolverRules.length !== expectedRules.length || resolverRules.some((rule, i) => rule !== expectedRules[i])) {
    throw new LauncherError(
      'unsafe-process',
      target === 'simulated'
        ? 'El navegador del destino simulado no arrancó con la resolución de nombres limitada a este equipo. Se cierra.'
        : 'El navegador arrancó con una regla de resolución de nombres que el lanzador no ha puesto. Se cierra.',
    );
  }
  // Proxy: en `simulated`, exactamente «sin proxy»; contra Twitch real, ninguna
  // opción (el tráfico sale como saldría el de un espectador en este equipo).
  const proxyOptions = withName((name) => PROXY_FLAG_SHAPE.test(name));
  const expectedProxy = target === 'simulated' ? [NO_PROXY_FLAG] : [];
  if (proxyOptions.length !== expectedProxy.length || proxyOptions.some((option, i) => option !== expectedProxy[i])) {
    throw new LauncherError(
      'unsafe-process',
      target === 'simulated'
        ? `El navegador del destino simulado no arrancó con ${NO_PROXY_FLAG} y nada más: por un proxy saldría a Internet. Se cierra.`
        : 'El navegador arrancó con una opción de proxy que el lanzador no ha puesto. Se cierra.',
    );
  }
  // Depuración remota: por la tubería y por ningún otro sitio.
  const debugging = withName((name) => DEBUG_FLAG_SHAPE.test(name));
  if (debugging.length !== 1 || debugging[0] !== DEBUG_PIPE_FLAG) {
    throw new LauncherError(
      'unsafe-process',
      `El navegador no arrancó con la depuración remota por tubería (${DEBUG_PIPE_FLAG}) y nada más: ` +
        'un puerto de depuración dejaría controlarlo a cualquier proceso de este equipo. Se cierra.',
    );
  }
  // El ejecutable: el que Node lanzó (`spawnfile`) y el que el proceso lleva
  // como primer argumento tienen que ser, letra por letra, el elegido.
  if (child?.spawnfile !== executablePath || spawnargs[0] !== executablePath) {
    throw new LauncherError(
      'wrong-browser',
      `El navegador que arrancó no es el ejecutable que eligió el lanzador (${executablePath}). Se cierra.`,
    );
  }
  // La lista blanca: detrás del ejecutable, exactamente los argumentos del
  // lanzador, en su orden.
  const actual = spawnargs.slice(1);
  if (actual.length !== chromeArgs.length || actual.some((arg, index) => arg !== chromeArgs[index])) {
    const extra = leftOver(actual, chromeArgs);
    const missing = leftOver(chromeArgs, actual);
    const detail = [
      extra.length > 0 ? `sobran ${extra.length} (${listArgs(extra)})` : '',
      missing.length > 0 ? `faltan ${missing.length} (${listArgs(missing)})` : '',
      extra.length === 0 && missing.length === 0 ? 'son los mismos, pero en otro orden' : '',
    ].filter(Boolean);
    throw new LauncherError(
      'unsafe-process',
      `El navegador no arrancó exactamente con los argumentos del lanzador (esperados: ${chromeArgs.length}; en el proceso: ` +
        `${actual.length}): ${detail.join('; ')}. Se cierra.`,
    );
  }
}

/**
 * Lo que hay en una lista y no en otra, contando las repeticiones: si un
 * argumento está dos veces en la primera y una en la segunda, sobra uno.
 *
 * @param {readonly string[]} list
 * @param {readonly string[]} other
 * @returns {string[]}
 */
function leftOver(list, other) {
  const pending = [...other];
  return list.filter((arg) => {
    const index = pending.indexOf(arg);
    if (index === -1) return true;
    pending.splice(index, 1);
    return false;
  });
}

/** Cuántos argumentos nombra, como mucho, la negativa por la línea de órdenes, y con cuántos caracteres cada uno. */
const ARG_MISMATCH_MAX_LISTED = 4;
const ARG_MISMATCH_MAX_CHARS = 60;

/**
 * Unos pocos argumentos, recortados, para un mensaje de error: la línea de
 * órdenes entera no cabe ni hace falta, y lleva rutas de este equipo.
 *
 * @param {string[]} args
 * @returns {string}
 */
function listArgs(args) {
  const listed = args.slice(0, ARG_MISMATCH_MAX_LISTED).map((arg) => `«${arg.slice(0, ARG_MISMATCH_MAX_CHARS)}»`);
  return `${listed.join(', ')}${args.length > listed.length ? '…' : ''}`;
}

/**
 * ¿Sigue existiendo el proceso? (La señal 0 no envía nada: solo pregunta.)
 *
 * Solo consta que no existe si el sistema lo dice (ESRCH). Con cualquier otro
 * error no consta, y se le da por vivo: EPERM quiere decir que hay un proceso
 * con ese PID por el que no se deja preguntar (algo que niega el acceso, como
 * un antivirus). Es la misma regla que la del barrido (`ownerState`). Darlo
 * por muerto sería no intentar matarlo y decir que la sesión se cerró con el
 * navegador abierto.
 *
 * @param {number} pid
 * @returns {boolean}
 */
function pidExists(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return /** @type {{code?: unknown}|null|undefined} */ (error)?.code !== 'ESRCH';
  }
}

/**
 * Mata, de forma síncrona, el proceso del navegador y todos sus hijos
 * (renderizadores, GPU, servicios). Es para el manejador de `exit`, donde no
 * se puede esperar a nada. No hace nada si el proceso ya terminó, para no
 * tocar un PID que el sistema haya podido reutilizar: si lo dice Node, o si
 * el sistema responde que ese PID no existe. Con cualquier otra respuesta
 * (ver `pidExists`) se intenta matar.
 *
 * @param {import('node:child_process').ChildProcess|{pid?:number, exitCode?:unknown, signalCode?:unknown, kill?:Function}|null} child
 */
function killProcessTreeSync(child) {
  if (!child) return;
  const exited = (child.exitCode ?? null) !== null || (child.signalCode ?? null) !== null;
  if (exited) return;
  const pid = child.pid;
  if (Number.isSafeInteger(pid) && pid > 0) {
    if (!pidExists(pid)) return;
    try {
      if (process.platform === 'win32') {
        // `taskkill /T /F`: fuerza el cierre del proceso y de todo su árbol
        // (lo mismo que hace Puppeteer). Sin shell y con la ruta completa.
        const taskkill = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
        const result = spawnSync(taskkill, ['/pid', String(pid), '/T', '/F'], {
          stdio: 'ignore',
          windowsHide: true,
          timeout: 10000,
        });
        if (result.status === 0) return;
      } else {
        // Puppeteer lanza Chrome como líder de su grupo de procesos.
        process.kill(-pid, 'SIGKILL');
        return;
      }
    } catch {
      /* se intenta por la vía de Node, que al menos mata el proceso principal */
    }
  }
  try {
    child.kill?.('SIGKILL');
  } catch {
    /* ya no existe */
  }
}

/**
 * Cuánto se espera a que una página, o el navegador, se cierren. Un cierre
 * normal tarda décimas de segundo (medido con Chrome 155: una página, menos de
 * 0,1 s; el navegador, unos 0,2 s), pero `page.close()` se quedó colgado en
 * varias sesiones de prueba, y con Puppeteer esperando su respuesta la
 * medición entera se queda parada (su propio plazo son 3 minutos por orden).
 * Pasado este, se mata el navegador y se sigue: el perfil es temporal y se va
 * a borrar de todos modos, así que matarlo pronto no cuesta nada.
 */
export const CLOSE_TIMEOUT_MS = 10000;

/**
 * Cuánto se espera, después de matar el navegador, a que el proceso haya
 * terminado de verdad. Matar no es haber matado: la orden puede fallar, y el
 * sistema tarda un instante en retirar el proceso (medido tres veces con
 * Chrome for Testing 155 en Windows: entre dar la orden de matar el árbol y
 * que conste, de 0,2 a 0,5 s, contando lo que tarda la propia orden). Pasado
 * este plazo sin que conste, el lanzador no lo da por muerto: lo dice en lo
 * que devuelve y el cierre de la sesión rechaza.
 */
export const KILL_CONFIRM_TIMEOUT_MS = 5000;

/** Cada cuánto se vuelve a mirar si el proceso ha terminado. */
const KILL_CONFIRM_POLL_MS = 25;

/**
 * ¿Consta que el proceso ha terminado? Lo dice el `ChildProcess` de Node
 * (`exitCode` o `signalCode`), o el sistema cuando, preguntado por su PID,
 * responde que no hay tal proceso (`pidExists`), que se ve antes: Node no
 * rellena esos dos campos hasta que atiende el aviso de salida. En Windows
 * esa respuesta llega en cuanto el proceso tiene código de salida, aunque su
 * PID siga en la lista de procesos hasta que Node lo recoja (lo midió el
 * verificador de F3-20b: de 0,2 a 0,65 s en reposo y de 6 a más de 20 s con
 * el equipo cargado). Sin proceso al que preguntar no consta nada, y con una
 * respuesta que no sea «no existe», tampoco. Si el sistema hubiera dado ya
 * ese PID a otro proceso, se le vería «vivo» hasta que Node rellene los
 * campos: de más y no de menos.
 *
 * @param {{pid?: unknown, exitCode?: unknown, signalCode?: unknown}|null|undefined} child
 * @returns {boolean}
 */
function processHasExited(child) {
  if (!child) return false;
  if ((child.exitCode ?? null) !== null || (child.signalCode ?? null) !== null) return true;
  const pid = child.pid;
  return Number.isSafeInteger(pid) && /** @type {number} */ (pid) > 0 && !pidExists(/** @type {number} */ (pid));
}

/**
 * Espera, como mucho `ms`, a que conste que el proceso ha terminado.
 *
 * @param {Parameters<typeof processHasExited>[0]} child
 * @param {number} ms
 * @returns {Promise<boolean>} `true` si consta; `false` si venció el plazo o no hay a quién preguntar.
 */
async function confirmExit(child, ms) {
  if (!child) return false;
  const deadline = Date.now() + ms;
  for (;;) {
    if (processHasExited(child)) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((done) => setTimeout(done, KILL_CONFIRM_POLL_MS));
  }
}

/** Lo que devuelve `settleWithin` cuando vence el plazo. */
const EXPIRED = Symbol('plazo vencido');

/**
 * Hace algo que devuelve una promesa y espera el resultado, como mucho `ms`.
 * Si falla a tiempo, falla igual (también si lanza en vez de rechazar). Si
 * vence el plazo, se deja de esperar: lo que pase después con esa promesa ya
 * no le importa a nadie, y si acaba rechazando no queda como un rechazo sin
 * atender.
 *
 * @template T
 * @param {() => T|Promise<T>} action
 * @param {number} ms
 * @returns {Promise<{timedOut:false, value:T}|{timedOut:true}>}
 */
async function settleWithin(action, ms) {
  let timer;
  const expired = new Promise((resolveExpired) => {
    timer = setTimeout(() => resolveExpired(EXPIRED), ms);
  });
  try {
    const pending = Promise.resolve().then(action);
    pending.catch(() => {});
    const outcome = await Promise.race([pending.then((value) => ({ value })), expired]);
    return outcome === EXPIRED ? { timedOut: true } : { timedOut: false, value: /** @type {{value:T}} */ (outcome).value };
  } finally {
    clearTimeout(timer);
  }
}

const EXIT_REMOVE_ATTEMPTS = 50;
const EXIT_REMOVE_DELAY_MS = 100;

/**
 * Borra una carpeta de forma síncrona, reintentando durante unos 5 s. Es para
 * el manejador de `exit`: Windows tarda un instante en soltar los archivos de
 * un proceso recién terminado, y mientras tanto el borrado da EBUSY.
 *
 * Los reintentos se hacen aquí, con una pausa síncrona, porque los de
 * `rmSync` (`maxRetries`) no sirven para esto: medido en Windows con Node
 * 22.20, con la carpeta bloqueada devuelve EBUSY a los 2 ms sin reintentar.
 *
 * @param {string} dir
 * @returns {boolean} `true` si la carpeta ya no existe.
 */
function removeDirSync(dir) {
  const pause = new Int32Array(new SharedArrayBuffer(4));
  for (let attempt = 0; attempt < EXIT_REMOVE_ATTEMPTS; attempt++) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* se reintenta */
    }
    if (!existsSync(dir)) return true;
    Atomics.wait(pause, 0, 0, EXIT_REMOVE_DELAY_MS);
  }
  return false;
}

/**
 * Las únicas dependencias que se pueden inyectar con el Puppeteer de verdad.
 * Todas las demás, y las que se añadan mientras no se apunten aquí, exigen que
 * se inyecte a la vez el doble de Puppeteer: con dobles no se abre ningún
 * navegador.
 *
 *   - `tmpDir`: dónde se crea la carpeta de la sesión y dónde se barre. No
 *     decide qué navegador se abre ni contra qué, y el perfil sigue siendo uno
 *     nuevo por sesión que se borra al cerrar. Una prueba con un navegador real
 *     puede necesitar su propia carpeta temporal, para comprobar la limpieza o
 *     el barrido sin tocar la del sistema.
 *   - `warn`: por dónde salen los avisos.
 *
 * Quedan dentro de la regla los hechos de los que depende la confianza (`env`,
 * `fetchImpl`, `cacheDir`, `listInstalledChrome`, `readPinnedChromeVersion`,
 * `readIsolationPolicy`, `externalAdBlocking`, y `cwd` y `homeDir`, que dicen
 * dónde se buscan los archivos de configuración de Puppeteer) y también los
 * otros cuatro que hay: `rmImpl`, porque un doble del borrado con un navegador
 * real dejaría en disco un perfil de verdad mientras `close()` dice que se
 * borró; `versionCheckTimeoutMs`, que solo hace falta con un `fetch` de
 * mentira; `closeTimeoutMs`, el plazo de los cierres, que con un navegador
 * de verdad es siempre el de por defecto; y `killConfirmTimeoutMs`, el de
 * confirmar que el navegador ha muerto, que acortado con uno de verdad lo
 * daría por vivo antes de tiempo; y `sandboxCheckTimeoutMs`, el de preguntar
 * a Chrome por su sandbox, con `sandboxRecheckDelayMs`, lo que se espera
 * antes de volver a leer una tabla que dice que algo va sin él (acortada con
 * un navegador de verdad, la relectura llegaría antes de que la tabla se
 * hubiera puesto al día). Y `platform`, el sistema para el que se
 * monta el entorno de Chrome, que es un hecho más: diciendo otro, un
 * navegador de verdad arrancaría en Windows sin la variable que necesita el
 * sandbox de su servicio de red.
 */
const DEPS_ALLOWED_WITH_REAL_PUPPETEER = Object.freeze(['tmpDir', 'warn']);

/**
 * Lee las dependencias inyectadas y aplica la regla del todo o nada.
 *
 * Los dobles existen para probar el lanzador sin navegador. Si se pudieran dar
 * los de los hechos (qué navegadores hay, cuál es la última estable, qué dice
 * la política, si el bloqueo está aplicado) con el Puppeteer de verdad, quien
 * importase este módulo podría abrir una ventana real contra Twitch con la
 * guarda del UA normal dada por pasada.
 *
 * Devuelve una copia hecha de una sola lectura: lo que se comprueba aquí es lo
 * que se usa después, aunque el objeto recibido responda otra cosa la segunda
 * vez que se le pregunta.
 *
 * La copia no tiene prototipo. La regla mira las claves propias de lo que se
 * recibe; si después los valores se leyeran de un objeto corriente, una clave
 * que alguien hubiera dejado en `Object.prototype` (`env`, `fetchImpl`…)
 * contaría como inyectada sin haber pasado por la regla. En un objeto sin
 * prototipo, lo que no se ha dado no está.
 *
 * @param {unknown} deps
 * @returns {Record<string, unknown>}
 */
function readInjectedDeps(deps) {
  if (deps === null || typeof deps !== 'object' || Array.isArray(deps)) {
    throw new LauncherError('bad-options', 'Las dependencias inyectables tienen que ser un objeto.');
  }
  /** @type {Record<string, unknown>} */
  const injected = Object.create(null);
  for (const key of Object.keys(deps)) injected[key] = /** @type {Record<string, unknown>} */ (deps)[key];
  if (injected.puppeteer === undefined) {
    const extra = Object.keys(injected).filter((key) => injected[key] !== undefined && !DEPS_ALLOWED_WITH_REAL_PUPPETEER.includes(key));
    if (extra.length > 0) {
      throw new LauncherError(
        'bad-options',
        `Dependencias inyectadas sin el doble de Puppeteer: ${extra.map((key) => key.slice(0, 40)).join(', ')}. ` +
          'Los dobles son todo o nada: con el Puppeteer de verdad el lanzador decide él todos los hechos de los que ' +
          `depende la confianza, y solo admite ${DEPS_ALLOWED_WITH_REAL_PUPPETEER.join(' y ')}.`,
      );
    }
  }
  return injected;
}

/**
 * Abre el navegador de pruebas. Es la variante con dependencias inyectables:
 * fuera de las pruebas unitarias se usa `launchBrowser(options)`, de
 * `launcher.mjs`, que llama a esta sin dobles.
 *
 * @param {Object} options
 * @param {'simulated'|'twitch'} options.target
 *   `simulated`: servidor local, con el Chrome que fija Puppeteer y sin
 *   salida a Internet (Chrome solo resuelve este equipo y no usa proxy).
 *   `twitch`: Twitch real; exige el Chrome for Testing de la última estable.
 * @param {string|null} [options.extensionDir]  Build a cargar (se copia) o `null`.
 * @param {boolean} [options.headless]
 *   Por defecto, headless moderno. Con `false` (ventana) contra Twitch el UA
 *   ya no delata la automatización: la sesión cuenta como de UA normal y
 *   tiene que pasar su guarda.
 * @param {boolean} [options.normalUa]
 *   Pide el modo «UA normal». Por ahora solo existe la guarda, que hoy lo
 *   deniega: falta el bloqueo de dominios de anunciantes externos.
 * @param {string[]} [options.extraArgs]        Argumentos extra, por lista blanca.
 * @param {Object} [deps]
 *   Dependencias inyectables (solo pruebas unitarias). Todo o nada: sin el
 *   doble de Puppeteer solo se admiten `tmpDir` y `warn` (ver
 *   `DEPS_ALLOWED_WITH_REAL_PUPPETEER`).
 * @returns {Promise<{
 *   browser: import('puppeteer').Browser,
 *   target: 'simulated'|'twitch',
 *   chromeVersion: string,
 *   executablePath: string,
 *   profileDir: string,
 *   extensionDir: string|null,
 *   extensionId: string|null,
 *   sweep: ReturnType<typeof sweepStaleSessions>,
 *   normalUa: {requested:boolean, authorized:boolean, applied:boolean, isolationLevel:string|null},
 *   sandbox: Readonly<{active:boolean, checks:number, processes:ReadonlyArray<{type:string, name:string, sandbox:string, lockdown:string, integrity:string, appContainer:boolean}>, error:LauncherError|null}>,
 *   checkSandbox: () => Promise<{active:boolean, error:LauncherError|null, processes:Array<{type:string, name:string, sandbox:string, lockdown:string, integrity:string, appContainer:boolean}>}>,
 *   assertCodecs: (page: {evaluate: Function}) => Promise<void>,
 *   closePage: (page: {close: () => Promise<unknown>}|null|undefined) => Promise<{closed:boolean, timedOut:boolean, browserKilled:boolean, error:unknown}>,
 *   close: () => Promise<{sessionDirRemoved:boolean, removeError:unknown}>,
 * }>}
 */
export async function launchBrowserWithDeps(options, deps = {}) {
  const opts = validateOptions(options);
  // Antes de cargar el paquete de Puppeteer: si la regla no se cumple, el de
  // verdad ni se toca. Y aquí todavía no se carga: eso va más abajo, después
  // de las negativas que tienen que ir por delante.
  const injected = readInjectedDeps(deps);
  const {
    puppeteer: injectedPuppeteer,
    env = process.env,
    tmpDir = tmpdir(),
    fetchImpl = globalThis.fetch,
    cacheDir = PUPPETEER_CACHE_DIR,
    listInstalledChrome = listInstalledChromeDefault,
    readPinnedChromeVersion = readPinnedChromeVersionDefault,
    readIsolationPolicy: readPolicy = readIsolationPolicy,
    rmImpl: removeDir = rm,
    versionCheckTimeoutMs,
    externalAdBlocking = EXTERNAL_AD_BLOCKING,
    warn = console.warn,
    cwd = process.cwd(),
    homeDir = homedir(),
    closeTimeoutMs,
    killConfirmTimeoutMs,
    sandboxCheckTimeoutMs,
    sandboxRecheckDelayMs,
    platform = process.platform,
  } = injected;

  // 1. Lo primero, con la llamada ya dada por buena: retirar las carpetas que
  //    dejaron sesiones muertas. Va antes de cualquier negativa, y no justo
  //    antes de crear la carpeta de esta sesión, porque un script al que el
  //    lanzador se niega siempre (un navegador atrasado, el UA normal sin
  //    permiso) no barrería nunca, y esas carpetas llevan perfiles. Si falla,
  //    se cuenta en el resultado, se avisa y se sigue. El aviso sale ya, no al
  //    cerrar: si el lanzamiento se niega o falla no habrá sesión donde mirar
  //    el resultado.
  const sweep = sweepStaleSessions(tmpDir);
  for (const message of sweepWarnings(sweep, tmpDir)) {
    try {
      warn(message);
    } catch {
      /* no hay a quién avisar */
    }
  }

  // 2. Nada de quitar el sandbox por la puerta de atrás. Puppeteer solo mira
  //    el valor `true`, pero la mera presencia de la variable ya indica una
  //    intención que aquí no se admite.
  if (env[NO_SANDBOX_ENV] !== undefined && env[NO_SANDBOX_ENV] !== '') {
    throw new LauncherError(
      'sandbox-disabled',
      `La variable de entorno ${NO_SANDBOX_ENV} está definida. El navegador de pruebas siempre lleva el sandbox activo: bórrala y vuelve a intentarlo.`,
    );
  }

  //    Ni de arrancar sin él por un entorno al que le falta algo. El de
  //    Chrome (ver `CHROME_ENV_ALLOWLIST`) se monta aquí, una sola vez: lo que
  //    se comprueba es lo que después se le da.
  const chromeEnv = chromeEnvironment(env, platform);
  assertEnvironmentKeepsSandbox(chromeEnv, platform);

  //    Ni código ajeno en el proceso que lanza: Puppeteer ejecutaría su
  //    archivo de configuración, si lo hubiera, al pedirle el navegador. Se
  //    mira antes de cargar el paquete, no solo antes de pedirle nada: que el
  //    revisado no lea su configuración al cargarse es cosa de su versión.
  assertNoPuppeteerConfig({ cwd, homeDir });

  //    Y solo ahora, el paquete: el revisado y el de este checkout, o ninguno
  //    (ver `assertReviewedPuppeteerPackage`). Con un doble no hay paquete que
  //    cargar ni que comprobar.
  const puppeteer = injectedPuppeteer === undefined ? (await importReviewedPuppeteer()).default : injectedPuppeteer;

  if (opts.extensionDir !== null) {
    const manifest = join(opts.extensionDir, 'manifest.json');
    if (!existsSync(manifest) || !statSync(opts.extensionDir).isDirectory()) {
      throw new LauncherError('extension-missing', `No hay un build de la extensión en ${opts.extensionDir} (falta manifest.json).`);
    }
  }

  // 3. Qué Chrome se abre: siempre uno concreto, elegido aquí (ver
  //    `PUPPETEER_CACHE_DIR`). Contra Twitch real, o con UA normal, la última
  //    versión estable; contra el servidor simulado, la que fija Puppeteer.
  const mustBeUpToDate = opts.target === 'twitch' || opts.normalUa;
  const chrome = mustBeUpToDate
    ? await resolveUpToDateChrome({ fetchImpl, listInstalledChrome, readPinnedChromeVersion, env, cacheDir, versionCheckTimeoutMs })
    : await resolvePinnedChrome({ listInstalledChrome, readPinnedChromeVersion, cacheDir });

  // 4. Guarda del modo «UA normal». No depende solo de que se pida: lo que
  //    cuenta es el UA con el que el navegador sale a Twitch. Con ventana
  //    (`headless: false`) el UA ya no lleva la marca de automatización, así
  //    que contra Twitch esa sesión es, a todos los efectos, de UA normal.
  //    Contra el servidor simulado no hace falta: no sale a Internet.
  //
  //    Se evalúa dos veces. Aquí, antes de abrir nada, con todo lo que ya se
  //    sabe: si hay algún motivo para negarse, no se llega a lanzar. Lo único
  //    que todavía no se sabe es si el sandbox está activo, que no es una
  //    constante sino lo que diga el propio Chrome una vez abierto: ese
  //    motivo, y solo ese, queda pendiente, y la guarda no se da por pasada
  //    hasta que se vuelve a evaluar con el dato medido (paso 7).
  const windowAgainstTwitch = opts.target === 'twitch' && !opts.headless;
  const guardNeeded = opts.normalUa || windowAgainstTwitch;
  const isolation = guardNeeded ? readPolicy() : null;
  /** @param {boolean} sandboxActive  Lo que dice Chrome de sus procesos; `false` mientras no se le ha preguntado. */
  const guardVerdict = (sandboxActive) =>
    evaluateNormalUaGuard({
      sandboxActive,
      browserUpToDate: mustBeUpToDate, // comprobado en el paso 3: si no, no se llega aquí
      temporaryProfile: true, // el perfil lo crea siempre el lanzador
      isolation,
      externalAdBlocking,
    });
  /** @param {string[]} reasons */
  const normalUaDenied = (reasons) => {
    const why = opts.normalUa
      ? 'El modo UA normal no está permitido en este entorno'
      : `Con ventana (headless: false) el UA del navegador no lleva la marca de automatización (${UA_AUTOMATION_MARK}): ` +
        'contra Twitch real eso es el modo UA normal, que no está permitido en este entorno';
    return new LauncherError('normal-ua-denied', `${why}:\n  - ${reasons.join('\n  - ')}`);
  };
  let isolationLevel = null;
  /**
   * La sesión pasa por la guarda y, antes de lanzar, la guarda no tiene nada
   * que objetar salvo el sandbox, que está por medir. No es todavía «guarda
   * pasada»: eso solo lo es la sesión que llega a entregarse (paso 7).
   */
  let guardPending = false;
  if (guardNeeded) {
    const objections = guardVerdict(false).reasons.filter((reason) => reason !== SANDBOX_INACTIVE_REASON);
    if (objections.length > 0) throw normalUaDenied(objections);
    guardPending = true;
    isolationLevel = String(/** @type {{nivel: unknown}} */ (isolation).nivel);
  }

  // 5. De los argumentos que Puppeteer le pondría a Chrome por defecto, los
  //    que el lanzador mantiene (ver `PUPPETEER_DEFAULT_ARG_DECISIONS`). Si
  //    hay alguno sin revisar, no se arranca.
  const reviewedDefaults = await reviewedDefaultArgs(puppeteer, opts.headless);

  // 6. Carpeta temporal de la sesión: el perfil y la copia de la extensión.
  const sessionDir = mkdtempSync(join(tmpDir, SESSION_PREFIX));
  const profileDir = join(sessionDir, 'perfil');
  const extensionCopy = opts.extensionDir === null ? null : join(sessionDir, 'extension');

  /** @type {import('puppeteer').Browser|undefined} */
  let browser;

  // Último recurso: el script que abrió la sesión muere sin llamar a `close()`
  // (una excepción sin capturar, un `process.exit()`, Ctrl+C). Node llama a
  // los manejadores de `exit` de forma síncrona, así que aquí solo cabe matar
  // y borrar. Primero se mata el navegador: en Windows el perfil de un Chrome
  // vivo no se puede borrar, y el borrado fallaría en silencio dejando en la
  // carpeta temporal el perfil y la copia del build.
  const removeOnExit = () => {
    let browserProcess = null;
    try {
      browserProcess = browser?.process() ?? null;
    } catch {
      /* sin proceso que matar */
    }
    killProcessTreeSync(browserProcess);
    // Si no se consigue, al salir no hay a quién avisar.
    removeDirSync(sessionDir);
  };
  // Node ejecuta los manejadores de `exit` en orden de registro. Se registra
  // ya, por si el proceso muere durante el lanzamiento, y se vuelve a
  // registrar en cuanto Puppeteer ha lanzado (ver más abajo).
  const registerRemoveOnExit = () => {
    process.removeListener('exit', removeOnExit);
    process.once('exit', removeOnExit);
  };
  registerRemoveOnExit();

  /**
   * Borra la carpeta de la sesión. No lanza: si no se puede, lo dice.
   * @param {{retry: boolean}} how
   *   `retry: false`: un solo intento. Es para cuando no consta que el
   *   navegador haya muerto: con él vivo, Windows no deja borrar su perfil, y
   *   reintentarlo solo retrasa el aviso de que puede seguir abierto.
   * @returns {Promise<{sessionDirRemoved:boolean, removeError:unknown}>}
   */
  const removeSessionDir = async ({ retry }) => {
    try {
      // En Windows, Chrome puede tardar un instante en soltar los archivos.
      // Los reintentos son pocos a propósito: se multiplican por cada nivel
      // de carpetas, y con 10 de 200 ms cerrar tardaba 133 s en rendirse si
      // otro proceso tenía el perfil en uso (medido); con estos, 11 s. Con el
      // perfil de un Chrome que sigue vivo tardan mucho más: unos 68 s
      // (medido dos veces con el 155: `close()` rechazaba a los 83 s, y con
      // un solo intento, a los 15 s, que son el plazo y la confirmación). Por
      // eso entonces no se reintenta.
      await removeDir(sessionDir, { recursive: true, force: true, maxRetries: retry ? 5 : 0, retryDelay: 100 });
    } catch (removeError) {
      // El último recurso NO se retira: al salir el proceso se vuelve a
      // intentar y, si tampoco, la retira el barrido del próximo lanzamiento.
      try {
        warn(
          `[lanzador] No se pudo borrar la carpeta temporal de la sesión (${String(removeError?.code ?? removeError?.message ?? removeError).slice(0, 120)}): ` +
            `${sessionDir}. Lleva el perfil y la copia del build. Se reintentará al terminar este proceso y, si no, ` +
            'la retirará el próximo lanzamiento.',
        );
      } catch {
        /* no hay a quién avisar */
      }
      return { sessionDirRemoved: false, removeError };
    }
    // El último recurso solo se retira si la carpeta se borró de verdad.
    process.removeListener('exit', removeOnExit);
    return { sessionDirRemoved: true, removeError: null };
  };

  // El plazo de los cierres (ver `CLOSE_TIMEOUT_MS`). Uno que no sea un número
  // positivo y finito no vale: se usa el de por defecto.
  const closeLimit = typeof closeTimeoutMs === 'number' && Number.isFinite(closeTimeoutMs) && closeTimeoutMs > 0 ? closeTimeoutMs : CLOSE_TIMEOUT_MS;
  // El plazo para confirmar que el navegador ha muerto (ver
  // `KILL_CONFIRM_TIMEOUT_MS`), con la misma regla.
  const killConfirmLimit =
    typeof killConfirmTimeoutMs === 'number' && Number.isFinite(killConfirmTimeoutMs) && killConfirmTimeoutMs > 0 ? killConfirmTimeoutMs : KILL_CONFIRM_TIMEOUT_MS;
  // Y el de preguntarle a Chrome por su sandbox (ver `SANDBOX_CHECK_TIMEOUT_MS`).
  const sandboxLimit =
    typeof sandboxCheckTimeoutMs === 'number' && Number.isFinite(sandboxCheckTimeoutMs) && sandboxCheckTimeoutMs > 0 ? sandboxCheckTimeoutMs : SANDBOX_CHECK_TIMEOUT_MS;
  // Y la espera antes de volver a leer una tabla que dice que algo va sin
  // sandbox (ver `SANDBOX_RECHECK_DELAY_MS`), con la misma regla.
  const sandboxRecheckDelay =
    typeof sandboxRecheckDelayMs === 'number' && Number.isFinite(sandboxRecheckDelayMs) && sandboxRecheckDelayMs > 0 ? sandboxRecheckDelayMs : SANDBOX_RECHECK_DELAY_MS;
  /**
   * Lo que la sesión declara de su sandbox: lo que ha dicho Chrome cada vez
   * que se le ha preguntado (`inspectSandbox`). Antes de preguntarle no está
   * activo: no es una constante.
   *
   *   - `active`: se le ha preguntado al menos una vez y TODAS las veces ha
   *     dicho que sí. Una comprobación que falla, o que no se puede hacer, lo
   *     deja en `false` para el resto de la sesión. (La que falla es la que
   *     ve lo mismo en dos lecturas seguidas de la tabla: la fila pasajera de
   *     un proceso recién nacido no es una comprobación fallida.)
   *   - `checks`: cuántas veces se le ha preguntado, lea la tabla una vez o
   *     varias cada vez.
   *   - `processes`: lo que dijo de cada proceso la última vez que se le pudo leer.
   *   - `error`: el de la primera comprobación que no pasó, o `null`.
   *
   * @type {Readonly<{active:boolean, checks:number, processes:ReadonlyArray<object>, error:LauncherError|null}>}
   */
  let sandboxState = Object.freeze({ active: false, checks: 0, processes: Object.freeze([]), error: null });
  /**
   * Anota el resultado de una comprobación en lo que la sesión declara.
   * @param {Awaited<ReturnType<typeof inspectSandbox>>} result
   */
  const recordSandboxCheck = (result) => {
    sandboxState = Object.freeze({
      active: (sandboxState.checks === 0 || sandboxState.active) && result.active === true && result.error === null,
      checks: sandboxState.checks + 1,
      processes: result.processes.length > 0 ? Object.freeze(result.processes.map((item) => Object.freeze({ ...item }))) : sandboxState.processes,
      error: sandboxState.error ?? result.error,
    });
    return result;
  };
  /**
   * El lanzador ha matado el navegador porque algo no se dejaba cerrar, Y
   * CONSTA QUE HA MUERTO. Haberlo intentado no basta (`killAttempted`).
   */
  let browserKilled = false;
  /** Se ha intentado matar el navegador, conste o no que murió. */
  let killAttempted = false;
  /** El navegador se cerró bien, por las buenas: ya no hay nada que matar. */
  let browserClosed = false;
  /** @type {Promise<boolean>|null} El intento de matar que está en curso, si lo hay. */
  let killing = null;
  /**
   * Mata el navegador con todos sus procesos (los hijos de Chrome retienen el
   * perfil, y en Windows no se puede borrar mientras vivan) y espera, con un
   * plazo corto, a que el proceso haya terminado. Se mata por el proceso que
   * lanzó Puppeteer, no por un PID leído de ningún sitio.
   *
   * Varias llamadas a la vez son un solo intento. Si un intento anterior no
   * consiguió confirmarlo, la siguiente llamada lo vuelve a intentar.
   *
   * @returns {Promise<boolean>} Si consta que el navegador ha muerto.
   */
  const killBrowser = () => {
    if (browserKilled) return Promise.resolve(true);
    if (killing === null) {
      killAttempted = true;
      killing = (async () => {
        try {
          let browserProcess = null;
          try {
            browserProcess = browser?.process() ?? null;
          } catch {
            /* sin proceso que matar ni a quien preguntar */
          }
          killProcessTreeSync(browserProcess);
          browserKilled = await confirmExit(browserProcess, killConfirmLimit);
          return browserKilled;
        } finally {
          killing = null;
        }
      })();
    }
    return killing;
  };
  /** @param {string} what  Lo que no se cerró: «El navegador», «Una página». */
  const closeTimeoutError = (what) =>
    new LauncherError(
      'close-timeout',
      `${what} no se cerró en ${closeLimit} ms. El lanzador mata el navegador, con todos sus procesos, para no dejar la sesión ` +
        'colgada, y sigue con la limpieza: la carpeta temporal se borra igual.',
    );
  /**
   * Se intentó matar el navegador y no consta que haya muerto.
   * @param {unknown} cause  Por qué se quiso matar: el cierre que falló o que no volvió.
   */
  const survivedError = (cause) =>
    new LauncherError(
      'browser-survived',
      `No consta que el navegador haya terminado: el lanzador intentó matarlo, con todos sus procesos, y ${killConfirmLimit} ms después ` +
        'el proceso seguía sin darse por terminado. Puede seguir abierto, con su perfil en la carpeta temporal de la sesión, que mientras ' +
        'tanto no se puede borrar. La sesión NO se da por cerrada. ' +
        `Motivo por el que se quiso matar: ${String(/** @type {any} */ (cause)?.message ?? cause).slice(0, 200)}`,
      { cause },
    );

  /**
   * Cierra el navegador y borra la carpeta. No lanza: devuelve el error del
   * navegador, si lo hubo, y qué pasó con la carpeta. Que la carpeta no se
   * deje borrar no es un fallo del cierre: una medición ya hecha no se pierde
   * por eso.
   * @returns {Promise<{closeError:unknown, removal:{sessionDirRemoved:boolean, removeError:unknown}}>}
   */
  const shutDown = async () => {
    let closeError = null;
    // Si ya se mató porque una página no se cerraba, no hay nada que pedirle:
    // sería esperar otro plazo a un proceso muerto.
    if (browser && !browserKilled) {
      if (killAttempted) {
        // Se intentó matar y no constó que muriera. Tampoco se le pide que se
        // cierre (no respondía): se vuelve a intentar, por si solo le faltaba
        // tiempo. Si sigue sin constar, el cierre lo dice.
        if (!(await killBrowser())) closeError = survivedError('un cierre anterior no volvió y el primer intento de matarlo no se pudo confirmar');
      } else {
        try {
          const outcome = await settleWithin(() => /** @type {import('puppeteer').Browser} */ (browser).close(), closeLimit);
          if (outcome.timedOut) closeError = closeTimeoutError('El navegador');
          else browserClosed = true;
        } catch (error) {
          closeError = error;
        }
        // Si no se deja cerrar, se mata: el perfil no se puede borrar con el
        // proceso vivo, y un navegador huérfano no debe quedar abierto. Y si
        // tampoco consta que haya muerto, ese es el error del cierre.
        if (closeError !== null && !(await killBrowser())) closeError = survivedError(closeError);
      }
    }
    // La carpeta se borra con reintentos solo si consta que no queda
    // navegador: porque no llegó a haberlo, porque se cerró o porque se mató
    // y murió. Si no consta, un solo intento (ver `removeSessionDir`): lo que
    // quede lo recogen el manejador de salida y el barrido.
    const browserGone = !browser || browserClosed || browserKilled;
    return { closeError, removal: await removeSessionDir({ retry: browserGone }) };
  };

  /**
   * Cierra una página con plazo. No lanza nunca: dice qué pasó. Si el plazo
   * vence, mata el navegador (la página colgada no se va a cerrar, y con ella
   * abierta tampoco se cerraría él), espera a que haya muerto y avisa.
   *
   * @param {{close: () => Promise<unknown>}|null|undefined} page
   * @param {{announce?: boolean}} [how]  `announce: false` si quien llama ya va a dar el error por su cuenta.
   * @returns {Promise<{closed:boolean, timedOut:boolean, browserKilled:boolean, error:unknown}>}
   *   `browserKilled`: si el lanzador ha matado el navegador y consta que ha
   *   muerto, en esta llamada o antes (por otra página o al cerrar la
   *   sesión). Es el estado de la sesión, no solo lo que pasó con esta
   *   página. Si se intentó matar y no consta que muriera, es `false` y
   *   `error` es un `browser-survived` (con el vencimiento del plazo como
   *   `cause`): el navegador puede seguir abierto.
   */
  const closePage = async (page, { announce = true } = {}) => {
    if (page === null || page === undefined) return { closed: false, timedOut: false, browserKilled, error: null };
    try {
      const outcome = await settleWithin(() => page.close(), closeLimit);
      if (!outcome.timedOut) return { closed: true, timedOut: false, browserKilled, error: null };
    } catch (error) {
      return { closed: false, timedOut: false, browserKilled, error };
    }
    // La sesión se cerró bien entre tanto (o antes): no queda navegador que
    // matar, ni nada de lo que avisar. Lo único que pasó es que el plazo venció.
    if (browserClosed) {
      const error = new LauncherError(
        'close-timeout',
        `Una página no se cerró en ${closeLimit} ms, pero la sesión ya se había cerrado bien: no queda navegador que matar.`,
      );
      return { closed: false, timedOut: true, browserKilled: false, error };
    }
    // Con varias páginas colgadas a la vez, se mata y se avisa una sola vez.
    const first = !killAttempted;
    const timeout = closeTimeoutError('Una página');
    const error = (await killBrowser()) ? timeout : survivedError(timeout);
    if (first && announce) {
      try {
        warn(`[lanzador] ${error.message}`);
      } catch {
        /* no hay a quién avisar */
      }
    }
    return { closed: false, timedOut: true, browserKilled, error };
  };

  try {
    // La marca de la sesión (ver `sweepStaleSessions`). Solo el PID, cuándo
    // arrancó este proceso y la fecha: nada de la sesión.
    writeFileSync(
      join(sessionDir, SESSION_MARKER),
      JSON.stringify({ pid: process.pid, inicio: PROCESS_STARTED, creada: new Date().toISOString() }),
    );

    if (extensionCopy !== null) {
      // La ruta real: si `extensionDir` fuera una unión o un enlace simbólico,
      // `cpSync` copiaría el enlace y la «copia» seguiría siendo el original.
      const source = realpathSync(resolve(/** @type {string} */ (opts.extensionDir)));
      cpSync(source, extensionCopy, {
        recursive: true,
        // `_metadata/` la escribe Chrome al cargar la carpeta; no es del build.
        filter: (from) => !(dirname(from) === source && basename(from) === '_metadata'),
      });
    }

    // La línea de órdenes de Chrome, entera: lo que queda de los argumentos
    // por defecto de Puppeteer y lo que pone el lanzador. Es la lista que se
    // le da a Puppeteer y la que después tiene que llevar el proceso.
    const chromeArgs = Object.freeze([
      ...reviewedDefaults,
      `${PROFILE_FLAG}=${profileDir}`,
      '--autoplay-policy=no-user-gesture-required',
      // El destino simulado no sale de este equipo (ver `LOOPBACK_ONLY_RULES`
      // y `NO_PROXY_FLAG`).
      ...(opts.target === 'simulated' ? [`${RESOLVER_RULES_FLAG}=${LOOPBACK_ONLY_RULES}`, NO_PROXY_FLAG] : []),
      ...(extensionCopy === null
        ? []
        : [`--disable-extensions-except=${extensionCopy}`, `--load-extension=${extensionCopy}`]),
      ...opts.extraArgs,
      // Sin puerto de depuración (ver `DEBUG_PIPE_FLAG`).
      DEBUG_PIPE_FLAG,
    ]);

    browser = await puppeteer.launch({
      // Explícitos los dos. Puppeteer carga igualmente su configuración (y
      // ejecuta un `.puppeteerrc.cjs` si lo encuentra), pero con ellos no la
      // usa, ni usa las variables PUPPETEER_BROWSER y
      // PUPPETEER_EXECUTABLE_PATH, para decidir qué abre.
      browser: 'chrome',
      executablePath: chrome.executablePath,
      headless: opts.headless,
      // Con `pipe: true` Puppeteer habla por la tubería que ya va en la lista.
      pipe: true,
      // Puppeteer no añade nada por su cuenta: ni sus argumentos por defecto
      // ni el perfil, que va escrito en la lista. (Con esta opción ya no mira
      // `userDataDir`; se le sigue dando para que conste cuál es.)
      ignoreDefaultArgs: true,
      userDataDir: profileDir,
      // El entorno de Chrome es una lista blanca, no el de este proceso (ver
      // `CHROME_ENV_ALLOWLIST`). Sin esta opción Puppeteer le pasa todo.
      // Va una copia que se puede ampliar, y no la lista congelada: Puppeteer
      // le da este mismo objeto a Node, y Node, si quien lanza mide cobertura
      // con NODE_V8_COVERAGE, le añade esa variable (medido con Node 22.20;
      // con el objeto congelado, lanzar fallaba con un TypeError). Es lo único
      // que llega a Chrome sin estar en la lista, solo en ese caso, y es la
      // ruta de una carpeta. La copia tampoco tiene prototipo: al montar el
      // entorno del proceso, Node recorre también lo heredado.
      env: Object.assign(Object.create(null), chromeEnv),
      // Una copia: la lista con la que se compara el proceso no sale de aquí.
      args: [...chromeArgs],
      downloadBehavior: { policy: 'deny' },
      acceptInsecureCerts: false,
    });
    // Puppeteer registra durante el lanzamiento su propio manejador de `exit`,
    // que es el que mata Chrome. El del lanzador tiene que ir detrás: primero
    // muere el navegador y después se borra su perfil.
    registerRemoveOnExit();

    // 7. Comprobaciones con el navegador ya abierto. Si alguna falla, se cierra.
    assertProcessIsSafe(browser.process(), { executablePath: chrome.executablePath, profileDir, target: opts.target, chromeArgs });

    // Cómo se presenta el propio navegador. El Chrome for Testing completo
    // dice «Chrome/<versión>», también en headless; un chrome-headless-shell
    // dice «HeadlessChrome/<versión>» (medido con el 155), y es lo que lo
    // delata, porque la comprobación de códecs la pasa.
    const reported = String(await browser.version());
    if (reported !== `Chrome/${chrome.version}`) {
      throw new LauncherError(
        'wrong-browser',
        reported.startsWith('HeadlessChrome/')
          ? `El navegador que arrancó se presenta como «${reported.slice(0, 80)}»: es un chrome-headless-shell y no la ` +
            `versión ${chrome.version} del Chrome for Testing completo. Se cierra.`
          : `El navegador que arrancó se presenta como «${reported.slice(0, 80)}» y no como la versión ${chrome.version} ` +
            `de Chrome for Testing que eligió el lanzador. Se cierra. ${UPDATE_HINT}`,
      );
    }

    // Segunda barrera de la guarda del UA normal: el UA que tiene de verdad el
    // navegador ya abierto. Contra Twitch, si no lleva la marca de
    // automatización y la sesión no pasó por la guarda, se cierra antes de
    // abrir ninguna página, se haya pedido lo que se haya pedido al lanzar.
    // Si no se puede leer, tampoco se sigue. (A la que sí pasó por ella solo
    // le falta el sandbox, que se mide un poco más abajo.)
    if (opts.target === 'twitch' && !guardPending) {
      let userAgent;
      try {
        userAgent = await browser.userAgent();
      } catch {
        userAgent = null;
      }
      if (typeof userAgent !== 'string' || !userAgent.includes(UA_AUTOMATION_MARK)) {
        throw new LauncherError(
          'normal-ua-denied',
          `El navegador que arrancó contra Twitch no se anuncia como automatizado (su UA no lleva «${UA_AUTOMATION_MARK}», ` +
            'o no se ha podido leer) y la sesión no ha pasado la guarda del modo UA normal. Se cierra.',
        );
      }
    }

    let extensionId = null;
    if (extensionCopy !== null) {
      // `--load-extension` sigue funcionando en Chrome for Testing, pero se
      // retiró del Chrome de marca: si un día deja de cargar, que se note.
      let worker;
      try {
        worker = await browser.waitForTarget(
          (candidate) => candidate.type() === 'service_worker' && candidate.url().startsWith('chrome-extension://'),
          { timeout: 15000 },
        );
      } catch (cause) {
        throw new LauncherError(
          'extension-not-loaded',
          'La extensión no se cargó: no apareció su service worker en 15 s. ' +
            'Comprueba el build y que este Chrome for Testing siga admitiendo --load-extension.',
          { cause },
        );
      }
      extensionId = new URL(worker.url()).host;
    }

    const probe = await browser.newPage();
    let codecsError = null;
    try {
      await assertCodecs(probe);
    } catch (error) {
      codecsError = error;
    }
    // Y en esa misma página, la barrera del sandbox: lo que dice el propio
    // Chrome de cada uno de sus procesos (ver `judgeSandboxTable`). Que haya
    // arrancado con los argumentos del lanzador no dice que vaya protegido.
    // Es lo que la sesión declara como «sandbox activo».
    const sandbox = recordSandboxCheck(await inspectSandbox(probe, sandboxLimit, sandboxRecheckDelay));
    // La página de la comprobación no se queda abierta, y su cierre tampoco
    // puede dejar colgado el lanzamiento. De los tres errores posibles cuenta
    // el más grave: primero el del sandbox, después el de los códecs.
    const probeClosed = await closePage(probe, { announce: false });
    if (sandbox.error !== null) throw sandbox.error;
    if (codecsError !== null) throw codecsError;
    if (probeClosed.error !== null) throw probeClosed.error;

    // La guarda del UA normal, ahora con el dato que le faltaba: lo medido.
    // Es un segundo cerrojo. Un sandbox que no consta como activo ya ha
    // cerrado el navegador unas líneas más arriba, sea la sesión que sea, así
    // que hoy la guarda no puede negarse aquí por él; pero no depende de que
    // esa negativa siga ahí: recibe lo que dijo Chrome y decide por su
    // cuenta. La sesión que pasa de aquí es la que tiene la guarda pasada.
    if (guardPending) {
      const verdict = guardVerdict(sandboxState.active);
      if (!verdict.allowed) throw normalUaDenied(verdict.reasons);
    }

    /**
     * Vuelve a preguntarle a Chrome por el sandbox de sus procesos, en una
     * página nueva que cierra al terminar. Los procesos que nacen después de
     * lanzar (el servicio de audio, al reproducir) no estaban en la primera
     * comprobación: quien mide la repite antes de cerrar.
     *
     * No lanza ni cierra el navegador: dice qué pasó, y lo anota en lo que la
     * sesión declara (`session.sandbox`). Con la sesión ya cerrada no hay a
     * quién preguntar, y eso también cuenta como «no consta».
     *
     * La fila pasajera de un proceso recién nacido no la hace fallar: una
     * tabla que se queja se vuelve a leer (ver `inspectSandbox`). Sí la hacen
     * fallar, mientras no se decida otra cosa, los procesos que Chrome lanza
     * sin sandbox por diseño, si coincide con uno.
     *
     * @returns {Promise<{active:boolean, error:LauncherError|null, processes:Array<object>}>}
     *   Lo que dice ESTA comprobación. `active` solo si todo va con sandbox;
     *   `error`, un `unsafe-process` (algo va sin él) o un `sandbox-unknown`
     *   (no se pudo preguntar o no se supo leer la respuesta).
     */
    const checkSandbox = async () => {
      /** @type {any} */ let page = null;
      let result;
      try {
        const opened = await settleWithin(() => /** @type {import('puppeteer').Browser} */ (browser).newPage(), sandboxLimit);
        if (opened.timedOut) throw new Error(`abrir una página no terminó en ${sandboxLimit} ms`);
        page = opened.value;
        result = await inspectSandbox(page, sandboxLimit, sandboxRecheckDelay);
      } catch (cause) {
        const detail = `no se pudo abrir una página en la que preguntarlo (${String(/** @type {any} */ (cause)?.message ?? cause).slice(0, 200)})`;
        result = { active: false, error: sandboxUnknownError(detail, cause), processes: [] };
      }
      recordSandboxCheck(result);
      // Con plazo: si la página no se deja cerrar, se mata el navegador y se avisa.
      await closePage(page);
      return result;
    };

    /** @type {ReturnType<typeof shutDown>|null} El cierre, que se hace una sola vez. */
    let closing = null;
    return {
      browser,
      target: opts.target,
      chromeVersion: chrome.version,
      executablePath: chrome.executablePath,
      profileDir,
      extensionDir: extensionCopy,
      extensionId,
      sweep,
      // `requested`: se pidió con `normalUa`. `authorized`: la sesión pasó la
      // guarda, porque se pidió o porque abre una ventana contra Twitch, y la
      // pasó con el sandbox medido (si no, no se llega aquí). `applied` es
      // siempre false en este incremento: el cambio de UA en sí llega en la
      // Fase 3.
      normalUa: { requested: opts.normalUa, authorized: guardPending, applied: false, isolationLevel },
      // Lo que la sesión declara de su sandbox: lo que ha dicho Chrome cada
      // vez que se le ha preguntado (al lanzar y en cada `checkSandbox()`).
      // Siempre el estado del momento en que se lee.
      get sandbox() {
        return sandboxState;
      },
      // Para repetir la comprobación del sandbox antes de cerrar. No lanza.
      checkSandbox,
      assertCodecs,
      // Para cerrar una página sin quedarse colgado (`page.close()` a secas
      // puede no volver nunca). No lanza: devuelve qué pasó. Si el plazo
      // vence, mata el navegador y lo dice (`browserKilled`, que desde
      // entonces lo dice en todas las llamadas); después, `close()` solo borra
      // la carpeta.
      closePage: (page) => closePage(page),
      // Rechaza solo si el navegador no se dejó cerrar (ya muerto y con la
      // carpeta borrada, si se pudo). Que la carpeta no se pueda borrar no
      // rechaza: se avisa y se cuenta en lo que devuelve. Se cierra una sola
      // vez: las demás llamadas, también las simultáneas, esperan a ese
      // cierre y devuelven lo que pasó con la carpeta. Con una excepción: si
      // hubo que matar el navegador y no consta que haya muerto
      // (`browser-survived`), rechazan todas, porque ninguna puede decir que
      // la sesión se cerró.
      async close() {
        const first = closing === null;
        closing ??= shutDown();
        const { closeError, removal } = await closing;
        if (closeError && (first || /** @type {any} */ (closeError)?.code === 'browser-survived')) throw closeError;
        return removal;
      },
    };
  } catch (error) {
    // El error que importa es el original: lo que pase al cerrar no lo tapa.
    const { closeError } = await shutDown();
    // Salvo que no conste que el navegador haya muerto: eso no puede quedar
    // en silencio, y si el original no lo dice ya, se avisa.
    if (/** @type {any} */ (closeError)?.code === 'browser-survived' && /** @type {any} */ (error)?.code !== 'browser-survived') {
      try {
        warn(`[lanzador] ${/** @type {Error} */ (closeError).message}`);
      } catch {
        /* no hay a quién avisar */
      }
    }
    throw error;
  }
}
