#!/usr/bin/env node
/**
 * Diagnóstico contra twitch.tv real.
 *
 * A diferencia de `tests/e2e/`, esto NO es una prueba automatizada: contra
 * producción no hay determinismo (los anuncios dependen de la cuenta, la
 * región, el canal y la hora), así que no se afirma un veredicto binario. Lo
 * que hace es cargar el build en un Chrome real, ver directos como espectador
 * anónimo y registrar evidencia observable:
 *
 *   - ¿Se instaló el hook? (listas procesadas por la extensión)
 *   - ¿Se pidió el token alternativo? (playerType en PlaybackAccessToken)
 *   - ¿Se detectaron y sustituyeron anuncios? (métricas de la extensión)
 *   - ¿El vídeo avanza sin cortes? (currentTime, waiting, stalled)
 *   - ¿Aparece la pantalla morada de bloqueo?
 *
 * Cada carga de un canal nuevo como anónimo es una oportunidad de pre-roll, así
 * que el modo barrido (`--channels`) ejercita la ruta de anuncios mucho antes
 * que quedarse en un solo canal esperando un mid-roll.
 *
 * No inicia sesión, no envía credenciales, no acepta banners de consentimiento
 * y no interactúa con la página salvo para silenciar el vídeo.
 *
 * Uso:
 *   node scripts/live-check.mjs --channel <nombre> [--minutes 3]
 *   node scripts/live-check.mjs --channels a,b,c [--seconds 90]
 *   node scripts/live-check.mjs --channels a,b,c --disabled   (control negativo)
 */

import { resolve, dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { parseMediaPlaylist } from '../src/core/m3u8.js';
import { markAdSegments } from '../src/core/ad-detect.js';
import { isMediaPlaylistUrl, stripQuery } from '../src/core/twitch-urls.js';
import { buildDirName } from './build-targets.mjs';
import { closeQuietly, launchBrowser } from '../eval/evaluator/launcher.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const args = process.argv.slice(2);
/** @param {string} flag */
const flagValue = (flag) => {
  const at = args.indexOf(flag);
  return at === -1 ? null : args[at + 1];
};

/**
 * Qué build se carga: el de producción (`dist/chrome`, por defecto) o el de
 * depuración (`--build debug`, `dist/debug-chrome`), que es el que compila
 * `npm run live-check:debug`. Cada uno vive en su carpeta: el de depuración ya
 * no pisa el de producción. `--build beta` carga `dist/beta-chrome`, la que
 * compila `npm run beta` (el mismo contenido que `beta/chrome`).
 */
const BUILD_KIND = flagValue('--build') || 'production';
if (!['production', 'debug', 'beta'].includes(BUILD_KIND)) {
  console.error('Uso: --build production|debug|beta');
  process.exit(2);
}
const extensionPath = resolve(root, 'dist', buildDirName(BUILD_KIND, 'chrome'));

const CHANNELS = (flagValue('--channels') || '').split(',').map((c) => c.trim()).filter(Boolean);
const CHANNEL_ARG = flagValue('--channel');
const SECONDS_PER_CHANNEL = Number(flagValue('--seconds')) || 90;
const MINUTES = Number(flagValue('--minutes')) || 3;
// Con ventana, el UA del navegador ya no delata la automatización: contra
// Twitch eso es el modo «UA normal», y el lanzador lo deniega hasta que exista
// el bloqueo de anunciantes externos. Hoy `--headful` acaba en esa
// negativa.
const HEADFUL = args.includes('--headful');

/**
 * Control negativo: ejecuta con el filtro apagado para comprobar que los
 * canales del barrido sí estaban sirviendo anuncios. Sin esto, un `adsBlocked`
 * de cero es ambiguo: ¿filtró bien, o no había nada que filtrar?
 */
const DISABLED = args.includes('--disabled');

/**
 * Control verdadero: Chrome sin la extensión cargada siquiera.
 *
 * `--disabled` no basta como línea base. Apagar el filtro deja el navegador con
 * la extensión instalada, y la medición de exposición real a publicidad solo es
 * limpia si nada nuestro toca la página. Con `--no-extension` la única
 * instrumentación es CDP, que es pasiva.
 */
const NO_EXTENSION = args.includes('--no-extension');
/**
 * `--diag`: enciende el modo diagnóstico de la extensión antes de abrir los
 * canales y, al terminar, guarda su registro en `eval/raw/` (ignorada por git)
 * con un resumen en pantalla. Sin URLs ni datos sensibles.
 */
const DIAG = args.includes('--diag') && !NO_EXTENSION;

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/* -------------------------------------------------------------------------- */
/* Utilidades sobre el contexto de la extensión                               */
/* -------------------------------------------------------------------------- */

/**
 * Abre una página de la extensión (único contexto con acceso a `chrome.*`),
 * ejecuta la acción y la cierra.
 * @template T
 * @param {import('puppeteer').Browser} browser
 * @param {(page:import('puppeteer').Page)=>Promise<T>} fn
 * @returns {Promise<T|null>}
 */
async function withExtensionPage(browser, fn) {
  const deadline = Date.now() + 15000;
  let target = null;
  while (Date.now() < deadline && !target) {
    target = browser
      .targets()
      .find((t) => t.url().startsWith('chrome-extension://') && t.type() === 'service_worker');
    if (!target) await wait(250);
  }
  if (!target) return null;
  const id = new URL(target.url()).host;
  const page = await browser.newPage();
  try {
    await page.goto(`chrome-extension://${id}/ui/popup.html`, { waitUntil: 'domcontentloaded' });
    return await fn(page);
  } catch {
    return null;
  } finally {
    await page.close();
  }
}

/** @param {import('puppeteer').Browser} browser */
async function readStats(browser) {
  // Sin extensión no hay estadísticas que leer: evita 15 s de espera inútil por
  // llamada, que recortarían la ventana de observación de la línea base.
  if (NO_EXTENSION) return {};
  const stats = await withExtensionPage(browser, (page) =>
    page.evaluate(() => new Promise((r) => chrome.storage.local.get({ stats: {} }, (i) => r(i.stats)))),
  );
  return stats || {};
}

/**
 * @param {import('puppeteer').Browser} browser
 * @param {boolean} enabled
 */
async function setEnabled(browser, enabled) {
  await withExtensionPage(browser, (page) =>
    page.evaluate((v) => new Promise((r) => chrome.storage.local.set({ enabled: v }, r)), enabled),
  );
}

/**
 * Descubre canales en directo desde el directorio público, sin API ni token.
 * @param {import('puppeteer').Browser} browser
 * @param {number} count
 * @returns {Promise<string[]>}
 */
async function discoverLiveChannels(browser, count) {
  const page = await browser.newPage();
  try {
    await page.goto('https://www.twitch.tv/directory/all?sort=VIEWER_COUNT', {
      waitUntil: 'domcontentloaded',
      timeout: 60000,
    });
    for (let attempt = 0; attempt < 12; attempt++) {
      await wait(2500);
      const found = await page.evaluate(() => {
        const RESERVED = new Set([
          'directory', 'settings', 'downloads', 'jobs', 'turbo', 'subs', 'p', 'videos',
          'about', 'store', 'prime', 'friends', 'wallet', 'drops', 'search', 'login',
        ]);
        const names = [];
        for (const link of document.querySelectorAll('a[href^="/"]')) {
          const match = (link.getAttribute('href') || '').match(/^\/([a-zA-Z0-9_]{3,25})$/);
          if (!match) continue;
          const name = match[1].toLowerCase();
          if (RESERVED.has(name) || names.includes(name)) continue;
          names.push(name);
        }
        return names;
      });
      if (found.length >= count) return found.slice(0, count);
    }
    return [];
  } catch {
    return [];
  } finally {
    await page.close();
  }
}

/* -------------------------------------------------------------------------- */
/* Observación de un canal                                                    */
/* -------------------------------------------------------------------------- */

/**
 * @param {import('puppeteer').Browser} browser
 * @param {string} channel
 * @param {number} seconds
 */
async function observeChannel(browser, channel, seconds) {
  const page = await browser.newPage();

  const net = {
    gqlAccessToken: 0,
    playerTypes: /** @type {string[]} */ ([]),
    masterPlaylists: 0,
    mediaPlaylists: 0,
    adDomainRequests: 0,
  };
  const workerUrls = /** @type {string[]} */ ([]);
  const extensionLogs = /** @type {string[]} */ ([]);
  const pageErrors = /** @type {string[]} */ ([]);

  /**
   * Verdad de referencia a nivel de cable.
   *
   * CDP observa la respuesta HTTP **antes** de que nuestro JS la reescriba, así
   * que esto mide lo que Twitch sirvió realmente, con independencia total de la
   * extensión. Comparado con `adsBlocked` da una tasa de detección medible en
   * lugar de depender de la suerte de encontrar un anuncio.
   *
   * Nota: las listas de la señal alternativa que pide la propia extensión
   * también pasan por aquí, pero nunca traen marcadores de anuncio, así que solo
   * engordan el denominador de listas totales, no el recuento de anuncios.
   */
  const wire = {
    playlists: 0,
    adPlaylists: 0,
    adSegments: 0,
    bodiesRead: 0,
    bodiesFailed: 0,
    /** Muestra del marcador de anuncio real, como evidencia en el informe. */
    sampleMarker: /** @type {string|null} */ (null),
    /** Tipos de target de worker vistos, para diagnosticar la instrumentación. */
    workerTypes: /** @type {Record<string, number>} */ ({}),
  };

  /**
   * Métrica de fuga: la única que responde a la pregunta que importa.
   *
   * `adPlaylists` sirve para saber que hubo publicidad, pero no vale como
   * denominador de una tasa de detección: en el cable también viajan las listas
   * de la señal alternativa que pide el propio prefetch, y esas a veces traen
   * anuncios (es justo lo que provoca un `backupMiss`). Compararlas con
   * `adsBlocked` mezcla peras con manzanas.
   *
   * Esto mide otra cosa, directa y sin ambigüedad: se anotan los URIs de los
   * segmentos que Twitch marcó como anuncio y se vigila si alguno llega a
   * descargarse después. Un segmento de anuncio descargado es publicidad que
   * el espectador vio. Cero descargas es cero publicidad, con independencia de
   * cómo se contabilicen las listas.
   */
  const adSegmentUris = new Set();
  const leaks = { downloads: 0, samples: /** @type {string[]} */ ([]) };

  /**
   * Analiza el cuerpo de una lista de medios capturado del cable.
   *
   * Se captura por dos vías —sesiones de worker por CDP y respuestas a nivel de
   * página— porque ninguna cubre todos los casos: sin la extensión cargada, las
   * respuestas no pasan por las sesiones de worker que instrumentamos, y la
   * línea base salía vacía. La deduplicación evita contar dos veces cuando
   * ambas vías ven la misma respuesta; se usa el contenido, no la URL, porque
   * las listas cambian cada dos segundos y dos respuestas distintas nunca
   * coinciden.
   *
   * @param {string} url
   * @param {string} text
   */
  const seenBodies = new Set();
  function inspectPlaylistBody(url, text) {
    if (!text.startsWith('#EXTM3U')) return;
    const fingerprint = `${stripQuery(url)}|${text.length}|${text.slice(-48)}`;
    if (seenBodies.has(fingerprint)) return;
    if (seenBodies.size > 3000) seenBodies.clear();
    seenBodies.add(fingerprint);

    wire.bodiesRead++;
    wire.playlists++;
    const parsed = parseMediaPlaylist(text);
    const detection = markAdSegments(parsed);
    if (!detection.hasAd) return;

    wire.adPlaylists++;
    wire.adSegments += detection.adSegments;
    for (const segment of parsed.segments) {
      if (segment.ad) adSegmentUris.add(stripQuery(segment.uri));
    }
    if (adSegmentUris.size > 4000) adSegmentUris.clear(); // cota de memoria
    if (!wire.sampleMarker) {
      // El marcador de anuncio de verdad, no el primer DATERANGE que aparezca:
      // Twitch emite también DATERANGE de tipo `timestamp`.
      const marker = text
        .split('\n')
        .find((l) => l.startsWith('#EXT-X-DATERANGE:') && /stitched-ad|X-TV-TWITCH-AD-/i.test(l));
      wire.sampleMarker = (marker || '#EXT-X-CUE-OUT (sin DATERANGE)').slice(0, 160);
    }
  }

  const AD_HOSTS = /amazon-adsystem|imasdk\.googleapis|doubleclick|twitchads|ads\.twitch/i;

  /** @param {string} url @param {string} postData */
  const countRequest = (url, postData) => {
    if (/\/api\/(?:v\d+\/)?channel\/hls\//.test(url)) net.masterPlaylists++;
    if (url.includes('/v1/playlist/')) net.mediaPlaylists++;
    if (AD_HOSTS.test(url)) net.adDomainRequests++;

    // ¿Se está descargando un segmento que Twitch marcó como anuncio?
    if (adSegmentUris.has(stripQuery(url))) {
      leaks.downloads++;
      if (leaks.samples.length < 5) leaks.samples.push(url.slice(0, 120));
    }
    if (url.includes('/gql') && postData.includes('PlaybackAccessToken')) {
      net.gqlAccessToken++;
      const match = postData.match(/"playerType"\s*:\s*"([^"]+)"/);
      if (match) net.playerTypes.push(match[1]);
    }
  };

  page.on('request', (r) => countRequest(r.url(), r.postData() || ''));
  page.on('pageerror', (err) => {
    if (pageErrors.length < 20) pageErrors.push(String(err).slice(0, 160));
  });
  page.on('console', (msg) => {
    const text = msg.text();
    if (text.includes('ttv-adblock') && extensionLogs.length < 20) extensionLogs.push(text.slice(0, 160));
  });

  /* --- Captura de cuerpos por el dominio Fetch ---------------------------- */

  /**
   * `Network.getResponseBody` solo funciona en la sesión que originó la
   * petición, y sin la extensión cargada las listas no pasan por las sesiones
   * de worker que instrumentamos: la línea base salía con cero cuerpos leídos y
   * era inservible.
   *
   * `Fetch` no tiene ese problema. Pausa la petición en fase de **respuesta**,
   * momento en el que el cuerpo está disponible con certeza y en el contexto
   * correcto, sea cual sea el hilo que la originó.
   *
   * Dos cuidados imprescindibles:
   *  - El patrón se restringe a listas de reproducción. Interceptar todo
   *    pausaría también los segmentos de vídeo y alteraría justamente lo que se
   *    quiere medir.
   *  - Toda petición pausada DEBE reanudarse, pase lo que pase. Si una se queda
   *    colgada, la página se bloquea. De ahí el `finally` con doble intento.
   *
   * @param {import('puppeteer').CDPSession} session
   */
  async function instrumentFetch(session) {
    session.on('Fetch.requestPaused', async (event) => {
      const { requestId, request, responseStatusCode } = event;
      try {
        if (responseStatusCode && isMediaPlaylistUrl(request.url)) {
          const { body, base64Encoded } = await session.send('Fetch.getResponseBody', { requestId });
          inspectPlaylistBody(
            request.url,
            base64Encoded ? Buffer.from(body, 'base64').toString('utf8') : body,
          );
        }
      } catch {
        wire.bodiesFailed++;
      } finally {
        try {
          await session.send('Fetch.continueResponse', { requestId });
        } catch {
          try {
            await session.send('Fetch.continueRequest', { requestId });
          } catch {
            /* el target puede haber muerto; nada más que hacer */
          }
        }
      }
    });

    await session.send('Fetch.enable', {
      patterns: [
        { urlPattern: '*/v1/playlist/*', requestStage: 'Response' },
        { urlPattern: '*.m3u8*', requestStage: 'Response' },
      ],
    });
  }

  const pageSession = await page.createCDPSession();
  await instrumentFetch(pageSession);

  // Auto-attach sobre la sesión de la página: alcanza a sus workers dedicados
  // sin interferir con la gestión de targets que hace Puppeteer a nivel de
  // navegador. `waitForDebuggerOnStart` garantiza que `Fetch` queda activo
  // antes de que el worker ejecute su primera petición.
  pageSession.on('Target.attachedToTarget', async ({ sessionId, targetInfo }) => {
    wire.workerTypes[targetInfo.type] = (wire.workerTypes[targetInfo.type] || 0) + 1;
    if (targetInfo.type === 'worker' && workerUrls.length < 20) {
      workerUrls.push(String(targetInfo.url).slice(0, 100));
    }
    const child = pageSession.connection()?.session(sessionId);
    if (!child) return;
    try {
      await instrumentFetch(child);
      await child.send('Runtime.enable');
      child.on('Runtime.consoleAPICalled', ({ args: callArgs }) => {
        const text = callArgs.map((a) => a.value ?? a.description ?? '').join(' ');
        if (text.includes('ttv-adblock') && extensionLogs.length < 20) {
          extensionLogs.push(text.slice(0, 160));
        }
      });
      await child.send('Network.enable');
      child.on('Network.requestWillBeSent', ({ request }) =>
        countRequest(request.url, request.postData || ''),
      );
    } catch {
      /* el worker puede morir durante el enganche */
    } finally {
      // Sin esto el target se queda congelado esperando al depurador.
      try {
        await child.send('Runtime.runIfWaitingForDebugger');
      } catch {
        /* ya estaba corriendo */
      }
    }
  });

  await pageSession.send('Target.setAutoAttach', {
    autoAttach: true,
    waitForDebuggerOnStart: true,
    flatten: true,
  });


  await page.evaluateOnNewDocument(() => {
    window.__video = { waiting: 0, stalled: 0, errors: [] };
    const attach = () => {
      const video = document.querySelector('video');
      if (!video || video.__ttvabWatched) return;
      video.__ttvabWatched = true;
      video.addEventListener('waiting', () => window.__video.waiting++);
      video.addEventListener('stalled', () => window.__video.stalled++);
      video.addEventListener('error', () => {
        if (window.__video.errors.length < 5) {
          window.__video.errors.push(String(video.error?.code || 'unknown'));
        }
      });
    };
    setInterval(attach, 1000);
  });

  const before = await readStats(browser);

  await page.goto(`https://www.twitch.tv/${channel}`, {
    waitUntil: 'domcontentloaded',
    timeout: 90000,
  });

  await wait(6000);
  await page.evaluate(() => {
    const video = document.querySelector('video');
    if (video) {
      video.muted = true;
      video.play?.().catch(() => {});
    }
  });

  const samples = [];
  const startedAt = Date.now();
  let lastTime = -1;
  let frozen = 0;

  while (Date.now() - startedAt < seconds * 1000) {
    await wait(5000);
    const snapshot = await page.evaluate(() => {
      const video = document.querySelector('video');
      const text = document.body.innerText || '';
      return {
        currentTime: video?.currentTime ?? 0,
        width: video?.videoWidth ?? 0,
        height: video?.videoHeight ?? 0,
        blocked: /bloqueador de anuncios|ad ?blocker|ads? will begin|purple screen/i.test(text),
        // Síntoma reportado en producción: el canal aparece como si no
        // estuviera emitiendo. Es lo que provoca entregar una lista de directo
        // sin segmentos.
        offline:
          /sin conexi[oó]n|est[aá] desconectad|is offline|currently offline|no est[aá] en directo/i.test(
            text,
          ),
        adCountdown: /(\d+)\s*(?:segundos? de anuncio|seconds? of ads?)/i.exec(text)?.[0] || null,
        videoEvents: window.__video,
      };
    });
    if (Math.abs(snapshot.currentTime - lastTime) < 0.05) frozen++;
    lastTime = snapshot.currentTime;
    samples.push(snapshot);

    process.stdout.write(
      `\r  ${channel.padEnd(18)} t=${Math.round((Date.now() - startedAt) / 1000)}s  ` +
        `${snapshot.width}x${snapshot.height}  listas=${net.mediaPlaylists}  ` +
        `anun=${wire.adPlaylists}  ${snapshot.offline ? 'SIN-CONEXION' : 'ok'}   `,
    );
  }

  const after = await readStats(browser);
  const videoEvents = samples.at(-1)?.videoEvents || {};

  // Cerrar la página desengancha sus sesiones CDP y sus workers hijos.
  await page.close();

  // Si la lectura de estadísticas falla (p. ej. sin extensión cargada), las
  // diferencias saldrían negativas y envenenarían los totales. Se marca la
  // observación como sin datos en lugar de inventar números.
  const statsAvailable = Object.keys(after).length > 0;
  /** @param {string} key */
  const delta = (key) =>
    statsAvailable ? Math.max(0, (Number(after[key]) || 0) - (Number(before[key]) || 0)) : 0;

  return {
    channel,
    seconds,
    statsAvailable,
    extension: {
      playlists: delta('playlists'),
      adsBlocked: delta('adsBlocked'),
      segmentsReplaced: delta('segmentsReplaced'),
      segmentsRemoved: delta('segmentsRemoved'),
      backupHits: delta('backupHits'),
      backupMisses: delta('backupMisses'),
      latencyP95: Number(after.latencyP95) || 0,
      mode: after.mode || 'passthrough',
    },
    network: net,
    wire,
    leaks,
    playback: {
      playedSeconds: Number(((samples.at(-1)?.currentTime ?? 0) - (samples[0]?.currentTime ?? 0)).toFixed(1)),
      resolutions: [...new Set(samples.map((s) => `${s.width}x${s.height}`).filter((r) => r !== '0x0'))],
      frozenSamples: frozen,
      totalSamples: samples.length,
      waiting: videoEvents.waiting ?? 0,
      stalled: videoEvents.stalled ?? 0,
      videoErrors: videoEvents.errors ?? [],
      blockedScreenSamples: samples.filter((s) => s.blocked).length,
      offlineSamples: samples.filter((s) => s.offline).length,
      noVideoSamples: samples.filter((s) => s.width === 0).length,
      adCountdownSamples: samples.filter((s) => s.adCountdown).length,
    },
    workerUrls,
    extensionLogs,
    pageErrors,
  };
}

/* -------------------------------------------------------------------------- */

async function main() {
  if (!existsSync(resolve(extensionPath, 'manifest.json'))) {
    console.error(
      `Falta el build en ${relative(root, extensionPath)}. Ejecuta: npm run ${BUILD_KIND === 'debug' ? 'build:debug' : 'build:chrome'}`,
    );
    process.exit(2);
  }

  // Twitch real: el lanzador común exige el Chrome for Testing completo de la
  // última versión estable (si no, se niega y dice cómo actualizarlo) y pone
  // el sandbox, el perfil temporal, la copia del build, el control por tubería
  // y la comprobación de códecs.
  const session = await launchBrowser({
    target: 'twitch',
    extensionDir: NO_EXTENSION ? null : extensionPath,
    headless: !HEADFUL,
    extraArgs: ['--mute-audio'],
  });
  const browser = session.browser;

  let channels = CHANNELS;
  let seconds = SECONDS_PER_CHANNEL;
  const results = [];
  // Si algo falla a medias (activar el filtro, descubrir canales…), la sesión
  // se cierra igual: ni el navegador ni su perfil temporal se quedan atrás.
  // Se cierra con `closeQuietly`, que avisa y no lanza: un fallo al cerrar ni
  // descarta el informe de lo ya medido ni tapa el error que hubiera antes.
  try {
    if (!NO_EXTENSION) await setEnabled(browser, !DISABLED);
    if (DIAG) {
      await withExtensionPage(browser, (page) =>
        page.evaluate(async () => {
          const send = (m) => new Promise((r) => chrome.runtime.sendMessage(m, r));
          await send({ type: 'ttvab:runtime-clear-diag' });
          await send({ type: 'ttvab:runtime-set-diag', on: true });
        }),
      );
    }

    if (channels.length === 0) {
      if (CHANNEL_ARG) {
        channels = [CHANNEL_ARG];
        seconds = MINUTES * 60;
      } else {
        channels = await discoverLiveChannels(browser, Number(flagValue('--discover')) || 5);
      }
    }
    if (channels.length === 0) {
      console.error('No se pudo descubrir ningún canal en directo. Usa --channels a,b,c.');
      // `process.exit` no pasa por el `finally`: se cierra aquí.
      await closeQuietly(session);
      process.exit(2);
    }

    const mode = NO_EXTENSION
      ? 'SIN EXTENSIÓN (línea base de exposición real)'
      : DISABLED
        ? 'DESACTIVADO (extensión instalada, filtro apagado)'
        : 'activo';
    console.log(`Filtro: ${mode}\nCanales: ${channels.join(', ')}  ·  ${seconds}s cada uno\n`);

    for (const channel of channels) {
      try {
        results.push(await observeChannel(browser, channel, seconds));
      } catch (err) {
        console.log(`\n  ${channel}: fallo (${String(err).slice(0, 100)})`);
      }
      process.stdout.write('\n');
    }
    if (DIAG) {
      // El último lote del puente sale cada 5 s.
      await wait(6000);
      const got = await withExtensionPage(browser, (page) =>
        page.evaluate(() => new Promise((r) => chrome.runtime.sendMessage({ type: 'ttvab:runtime-get-diag' }, r))),
      );
      const rawDir = resolve(root, 'eval', 'raw');
      mkdirSync(rawDir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
      writeFileSync(resolve(rawDir, `live-diag-${stamp}.json`), JSON.stringify(got, null, 1));
      const events = (got && got.diag && got.diag.events) || [];
      console.log(`
  Diagnóstico: ${events.length} eventos → eval/raw/live-diag-${stamp}.json`);
      for (const e of events.filter((x) => ['ms', 'st', 'ps', 'ui', 'fz'].includes(x.e))) console.log('   ', JSON.stringify(e));
    }
  } finally {
    await closeQuietly(session);
  }

  /* --- Informe ----------------------------------------------------------- */

  const total = (path, key) =>
    results.reduce((sum, r) => sum + (Number(r[path][key]) || 0), 0);

  const report = {
    generatedAt: new Date().toISOString(),
    filterEnabled: !DISABLED,
    channels,
    secondsPerChannel: seconds,
    totals: {
      wirePlaylists: total('wire', 'playlists'),
      wireAdPlaylists: total('wire', 'adPlaylists'),
      wireAdSegments: total('wire', 'adSegments'),
      wireBodiesFailed: total('wire', 'bodiesFailed'),
      adSegmentDownloads: total('leaks', 'downloads'),
      playlists: total('extension', 'playlists'),
      adsBlocked: total('extension', 'adsBlocked'),
      segmentsReplaced: total('extension', 'segmentsReplaced'),
      segmentsRemoved: total('extension', 'segmentsRemoved'),
      backupHits: total('extension', 'backupHits'),
      backupMisses: total('extension', 'backupMisses'),
      adCountdownSamples: total('playback', 'adCountdownSamples'),
      blockedScreenSamples: total('playback', 'blockedScreenSamples'),
      offlineSamples: total('playback', 'offlineSamples'),
      noVideoSamples: total('playback', 'noVideoSamples'),
      frozenSamples: total('playback', 'frozenSamples'),
      totalSamples: total('playback', 'totalSamples'),
      waiting: total('playback', 'waiting'),
      stalled: total('playback', 'stalled'),
    },
    results,
  };

  const reportsDir = resolve(root, 'reports');
  mkdirSync(reportsDir, { recursive: true });
  const outFile = resolve(
    reportsDir,
    NO_EXTENSION ? 'live-check-baseline.json' : DISABLED ? 'live-check-control.json' : 'live-check.json',
  );
  writeFileSync(outFile, JSON.stringify(report, null, 2));

  console.log(`\n=== Diagnóstico en twitch.tv real ${DISABLED ? '(CONTROL: filtro apagado)' : ''} ===\n`);
  console.log(
    '  canal               cable  c/anun   ext.  detect  sustit  recort  backup  bloqueo  res',
  );
  for (const r of results) {
    const detected = r.wire.adPlaylists === 0 ? '—' : `${r.extension.adsBlocked}/${r.wire.adPlaylists}`;
    console.log(
      `  ${r.channel.padEnd(18)} ${String(r.wire.playlists).padStart(6)}` +
        ` ${String(r.wire.adPlaylists).padStart(7)}` +
        ` ${String(r.extension.playlists).padStart(6)}` +
        ` ${detected.padStart(7)}` +
        ` ${String(r.extension.segmentsReplaced).padStart(7)}` +
        ` ${String(r.extension.segmentsRemoved).padStart(7)}` +
        ` ${String(r.extension.backupHits).padStart(7)}` +
        ` ${String(r.playback.blockedScreenSamples).padStart(8)}` +
        `  ${r.playback.resolutions[0] || '-'}`,
    );
  }

  const t = report.totals;
  const channelsWithAds = results.filter((r) => r.wire.adPlaylists > 0);
  const detectionRate = t.wireAdPlaylists > 0 ? (t.adsBlocked / t.wireAdPlaylists) * 100 : null;

  console.log('\n  Verdad de referencia (respuesta HTTP, antes de nuestra reescritura)');
  console.log(`    Listas leídas del cable                : ${t.wirePlaylists} (${t.wireBodiesFailed} cuerpos no legibles)`);
  console.log(`    Listas con marcadores de anuncio       : ${t.wireAdPlaylists}`);
  console.log(`    Segmentos de anuncio servidos por Twitch: ${t.wireAdSegments}`);
  console.log(`    Canales que sirvieron publicidad       : ${channelsWithAds.length} / ${results.length}`);

  console.log('\n  Respuesta de la extensión');
  console.log(`    Listas HLS procesadas                  : ${t.playlists}`);
  console.log(`    Bloques de anuncio detectados          : ${t.adsBlocked}`);
  console.log(
    `    SEGMENTOS DE ANUNCIO DESCARGADOS       : ${t.adSegmentDownloads}` +
      `${t.wireAdSegments > 0 ? ` de ${t.wireAdSegments} servidos` : ''}`,
  );
  console.log(`    Segmentos sustituidos / recortados     : ${t.segmentsReplaced} / ${t.segmentsRemoved}`);
  console.log(`    Aciertos / fallos de señal alternativa : ${t.backupHits} / ${t.backupMisses}`);

  console.log('\n  Salud de la reproducción');
  console.log(`    Pantalla de bloqueo                    : ${t.blockedScreenSamples} muestras`);
  console.log(`    "Sin conexión" en la UI                : ${t.offlineSamples} / ${t.totalSamples} muestras`);
  console.log(`    Sin vídeo (0x0)                        : ${t.noVideoSamples} / ${t.totalSamples} muestras`);
  console.log(`    Vídeo congelado                        : ${t.frozenSamples} / ${t.totalSamples} muestras`);
  console.log(`    Eventos waiting / stalled              : ${t.waiting} / ${t.stalled}`);
  console.log(`    playerType observados                  : ${[...new Set(results.flatMap((r) => r.network.playerTypes))].join(', ') || '(ninguno)'}`);

  const marker = results.find((r) => r.wire.sampleMarker)?.wire.sampleMarker;
  if (marker) console.log(`\n  Marcador de anuncio capturado:\n    ${marker}`);

  const leakSamples = results.flatMap((r) => r.leaks.samples);
  if (leakSamples.length) {
    console.log('\n  FUGA: segmentos de anuncio efectivamente descargados');
    for (const url of leakSamples.slice(0, 5)) console.log(`    · ${url}`);
  }

  const types = {};
  for (const r of results) {
    for (const [type, count] of Object.entries(r.wire.workerTypes || {})) {
      types[type] = (types[type] || 0) + count;
    }
  }
  console.log(
    `\n  Targets observados: ${Object.entries(types).map(([k, v]) => `${k}=${v}`).join(', ') || '(ninguno)'}`,
  );

  // `detectionRate` se mantiene en el JSON por continuidad, pero no se anuncia
  // como titular: su denominador incluye las listas de la señal alternativa.
  if (detectionRate !== null) {
    console.log(`  (listas con anuncio detectadas / vistas en el cable: ${t.adsBlocked}/${t.wireAdPlaylists})`);
  }

  const logs = [...new Set(results.flatMap((r) => r.extensionLogs))];
  if (logs.length) {
    console.log('\n  Trazas de la extensión (solo build DEBUG)');
    for (const l of logs.slice(0, 5)) console.log(`    · ${l}`);
  }

  const errors = [...new Set(results.flatMap((r) => r.pageErrors))];
  if (errors.length) {
    console.log('\n  Errores de página');
    for (const e of errors.slice(0, 5)) console.log(`    · ${e}`);
  }

  console.log(`\n  Informe: ${relative(root, outFile)}\n`);
}

main().catch((err) => {
  console.error(err);
  process.exit(2);
});
