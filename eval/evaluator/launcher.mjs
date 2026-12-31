/**
 * Lanzador común del navegador de pruebas: la cara pública.
 *
 * Es lo ÚNICO que importan los scripts y las pruebas que abren un Chrome (e2e,
 * perfilado, live-check, force-ad y, desde la Fase 3, el evaluador). Qué
 * garantiza y cómo lo hace está en `launcher-interno.mjs`, que es la
 * implementación.
 *
 * `launchBrowser` tiene un solo parámetro a propósito. La implementación
 * admite dependencias inyectables (Puppeteer, la red, la lista de navegadores
 * instalados, la política de aislamiento) para poder probarla con dobles, y
 * con ellas se podría abrir contra Twitch un Chrome antiguo o autorizar el UA
 * normal sin el archivo de política. Aquí no hay por dónde pasarlas: un
 * segundo argumento se rechaza, llegue como llegue (llamada directa, un alias,
 * `.call`, `.apply` o los argumentos esparcidos).
 *
 * Para cerrar al terminar una medición, `closeQuietly(session)`, que no lanza.
 * Para cerrar una página, `session.closePage(page)` en vez de `page.close()`,
 * que puede no volver nunca: lleva un plazo y tampoco lanza. Si el plazo
 * vence, mata el navegador, espera a que haya muerto y lo dice en lo que
 * devuelve; lo ya medido sigue su curso, y `closeQuietly(session)` solo tiene
 * que borrar la carpeta. Si no consta que haya muerto, lo dicen las dos.
 *
 * El sandbox no se da por supuesto: antes de entregar la sesión el lanzador
 * le pregunta a Chrome con qué sandbox va cada uno de sus procesos, y si
 * alguno va sin él (o no se sabe leer la respuesta) no hay sesión.
 * `session.sandbox` es lo que la sesión declara, y `session.checkSandbox()`
 * repite la pregunta (no lanza): hay procesos que nacen después, como el
 * servicio de audio, y quien mide la repite antes de cerrar. Que algo va sin
 * sandbox solo lo dice de lo que ve en dos lecturas seguidas de la tabla de
 * Chrome, que pinta así, un instante, a los procesos recién nacidos. Chrome
 * lanza además algunos procesos sin sandbox por diseño (están descritos junto
 * a `inspectSandbox`, en la implementación): una comprobación que coincida
 * con uno dice que no va todo con sandbox, y la sesión ya no lo declara
 * activo.
 */

import { LauncherError, launchBrowserWithDeps } from './launcher-interno.mjs';

// Constantes y funciones sin dependencias que inyectar. Ninguna abre un
// navegador ni decide nada por su cuenta: la guarda solo juzga los hechos que
// se le dan, y el lanzador le da los suyos.
export {
  BID_DOMAIN_BLOCKLIST,
  CFT_VERSIONS_URL,
  CODEC_PROBE,
  ISOLATION_FILE,
  LOOPBACK_ONLY_RULES,
  LauncherError,
  UPDATE_HINT,
  assertCodecs,
  evaluateNormalUaGuard,
  readIsolationPolicy,
} from './launcher-interno.mjs';

/**
 * Abre el navegador de pruebas.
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
 * @returns {ReturnType<typeof launchBrowserWithDeps>}
 */
export async function launchBrowser(options, ...rest) {
  if (rest.length > 0) {
    throw new LauncherError(
      'bad-options',
      'launchBrowser admite un solo argumento, el objeto de opciones. Las dependencias inyectables son ' +
        'de las pruebas unitarias del lanzador y no se pueden pasar desde un script.',
    );
  }
  return launchBrowserWithDeps(options);
}

/**
 * Cierra una sesión al terminar una medición, sin lanzar nunca.
 *
 * `session.close()` rechaza si el navegador no se deja cerrar (o si no se
 * cierra en su plazo: entonces se mata y se sigue). En un
 * `finally`, o justo antes de escribir un informe, esa excepción descartaría
 * lo que ya se ha medido y taparía el error que hubiera antes. Aquí el fallo
 * del cierre se avisa y se devuelve: quien llama decide qué hacer con él, y
 * lo medido sigue su curso.
 *
 * `closed: true` quiere decir que esta llamada no encontró ningún error al
 * cerrar: el navegador ya no existe. `closed: false` NO quiere decir que
 * siga abierto; lo dice `error.code`:
 *
 *   - `browser-survived`: hubo que matarlo y no consta que muriera. Puede
 *     seguir abierto, y `closed` es `false` en esta llamada y en todas las
 *     siguientes.
 *   - cualquier otro (`close-timeout`, o el error con el que falló el
 *     cierre): el navegador no se dejó cerrar, se mató y consta que murió.
 *     Ya no existe aunque `closed` sea `false`: esa primera llamada devuelve
 *     el error para que quien llama lo vea, y una segunda llamada ya da
 *     `closed: true`.
 *
 * @param {{close: () => Promise<{sessionDirRemoved:boolean, removeError:unknown}>}|null|undefined} session
 *   La sesión de `launchBrowser`, o nada si el lanzamiento no llegó a abrirla.
 * @param {(message: string) => void} [warn]  Por dónde se avisa (por defecto, `console.warn`).
 * @returns {Promise<{closed:boolean, error:unknown, sessionDirRemoved?:boolean, removeError?:unknown}>}
 */
export async function closeQuietly(session, warn = console.warn) {
  if (!session) return { closed: false, error: null };
  try {
    return { closed: true, error: null, ...(await session.close()) };
  } catch (error) {
    try {
      warn(
        `[lanzador] La sesión del navegador no se cerró bien (${String(error?.message ?? error).slice(0, 200)}). ` +
          (error?.code === 'browser-survived'
            ? // Lo único que no se puede decir aquí es que el navegador ha muerto.
              'No consta que el navegador haya terminado: comprueba que no queda ningún Chrome for Testing abierto. ' +
              'Su carpeta temporal la retirará un lanzamiento posterior, cuando ya no esté en uso.'
            : 'El navegador se ha matado; si queda su carpeta temporal, la retirará el próximo lanzamiento.'),
      );
    } catch {
      /* no hay a quién avisar */
    }
    return { closed: false, error };
  }
}
