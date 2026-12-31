#!/usr/bin/env node
/**
 * Prueba de anuncio forzado sobre twitch.tv real.
 *
 * Problema que resuelve: Twitch no sirve publicidad de forma fiable a una
 * sesión anónima en headless, así que el camino de anuncios —justo el que
 * falla— casi nunca se ejercita en el diagnóstico normal. Aquí el anuncio se
 * **inyecta en el cable** con el dominio `Fetch` de CDP: la lista de medios que
 * recibe el worker de Twitch llega marcada como publicidad, exactamente con la
 * misma forma que usa el stitching de servidor.
 *
 * Todo lo demás es real: la página, el reproductor, el worker, la extensión y
 * la señal alternativa. Es la reproducción más fiel posible de un pre-roll sin
 * depender de que Twitch decida servirlo.
 *
 * La inyección se limita a la PRIMERA ruta de lista de medios observada, que es
 * la que consume el reproductor. Las peticiones de la señal alternativa que
 * hace la propia extensión usan otra ruta y se dejan intactas: contaminarlas
 * invalidaría la prueba, porque el filtro las descartaría por traer anuncios.
 *
 *   node scripts/force-ad-check.mjs --channel <nombre> [--seconds 70] [--after 0]
 */

import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMediaPlaylistUrl, isMasterPlaylistUrl, stripQuery } from '../src/core/twitch-urls.js';
import { parseMasterPlaylist } from '../src/core/m3u8.js';
import { buildDirName } from './build-targets.mjs';
import { closeQuietly, launchBrowser } from '../eval/evaluator/launcher.mjs';

// `npm run force-ad` compila antes el build de depuración (con logs), que
// tiene su propia carpeta y ya no pisa `dist/chrome`.
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const extensionPath = resolve(root, 'dist', buildDirName('debug', 'chrome'));

const args = process.argv.slice(2);
const flag = (name, dflt) => {
  const at = args.indexOf(name);
  return at === -1 ? dflt : args[at + 1];
};

const CHANNEL = flag('--channel', 'nix');
const SECONDS = Number(flag('--seconds', '70'));
/** Duración del bloque publicitario forzado (s). Un pre-roll real dura 30-90. */
const AD_SECONDS = Number(flag('--ad-seconds', '45'));
/** Segundos de emisión limpia antes de empezar (0 = pre-roll en frío). */
const AFTER = Number(flag('--after', '0'));
// Con ventana, el UA del navegador ya no delata la automatización: contra
// Twitch eso es el modo «UA normal», y el lanzador lo deniega hasta que exista
// el bloqueo de anunciantes externos. Hoy `--headful` acaba en esa
// negativa.
const HEADFUL = args.includes('--headful');

/**
 * Envenena también la señal alternativa, dejando al filtro sin ninguna salida
 * limpia. Es el peor escenario posible y sirve para dos cosas: comprobar que la
 * extensión degrada con dignidad (el directo carga, aunque se vea el anuncio)
 * y, sobre todo, **demostrar que el contador `failOpen` se mueve**. Sin esta
 * comprobación, un `failOpen` a cero no distingue «no hubo fugas» de «el
 * contador no llega», que es exactamente el fallo que tuvo este proyecto.
 */
const POISON_BACKUP = args.includes('--poison-backup');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Marca toda la ventana como publicidad, con la misma señalización que emite
 * el stitching de Twitch: DATERANGE de clase `twitch-stitched-ad` más un par
 * CUE-OUT / CUE-IN envolviendo los segmentos.
 *
 * @param {string} text
 * @returns {string}
 */
function injectAd(text) {
  const lines = text.split('\n');
  const firstInf = lines.findIndex((l) => l.startsWith('#EXTINF'));
  if (firstInf === -1) return text;

  let duration = 0;
  for (const line of lines) {
    if (line.startsWith('#EXTINF:')) duration += parseFloat(line.slice(8)) || 0;
  }
  const pdt = lines.find((l) => l.startsWith('#EXT-X-PROGRAM-DATE-TIME:'));
  const startDate = pdt ? pdt.slice(25).trim() : new Date().toISOString();

  const markers = [
    '#EXT-X-DATERANGE:ID="stitched-ad-forzado",CLASS="twitch-stitched-ad",START-DATE="' +
      startDate +
      '",DURATION=' +
      duration.toFixed(3) +
      ',X-TV-TWITCH-AD-ROLL-TYPE="PREROLL"',
    '#EXT-X-CUE-OUT:' + duration.toFixed(3),
  ];

  // Se insertan antes de las etiquetas del primer segmento (PDT incluido) para
  // que el parser las asocie a ese segmento, igual que hace Twitch.
  let at = firstInf;
  while (at > 0 && lines[at - 1].startsWith('#EXT-X-PROGRAM-DATE-TIME')) at--;

  return [...lines.slice(0, at), ...markers, ...lines.slice(at), '#EXT-X-CUE-IN'].join('\n');
}

/** @param {import('puppeteer').Browser} browser */
async function readStats(browser) {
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
    await page.goto('chrome-extension://' + id + '/ui/popup.html', {
      waitUntil: 'domcontentloaded',
    });
    return await page.evaluate(
      () => new Promise((r) => chrome.storage.local.get({ stats: {} }, (i) => r(i.stats))),
    );
  } catch {
    return null;
  } finally {
    await page.close();
  }
}

// Twitch real: el lanzador común exige el Chrome for Testing completo de la
// última versión estable y pone el sandbox, el perfil temporal, la copia del
// build, el control por tubería y la comprobación de códecs.
const session = await launchBrowser({
  target: 'twitch',
  extensionDir: extensionPath,
  headless: !HEADFUL,
  extraArgs: ['--mute-audio'],
});
// Si algo falla a medias, la sesión se cierra igual: ni el navegador ni su
// perfil temporal se quedan atrás. Se cierra con `closeQuietly`, que avisa y
// no lanza: un fallo al cerrar ni convierte en error un resultado ya impreso
// ni tapa el error que hubiera antes.
try {
  const browser = session.browser;

  const page = await browser.newPage();

  /**
   * Rutas de lista de medios que pertenecen al reproductor, no a la señal
   * alternativa de la extensión.
   *
   * Discriminarlas es imprescindible: si se inyectara publicidad también en la
   * señal alternativa, el filtro la descartaría por sucia y la prueba mediría un
   * escenario imposible. El `token` de usher es un JSON con `player_type` dentro,
   * así que basta con leerlo de la propia URL de la lista maestra y quedarse con
   * las variantes del `site`, que es el reproductor de verdad.
   */
  const playerPaths = new Set();
  /** Ruta de variante -> etiqueta de calidad, para la señal alternativa. */
  const variantLabels = new Map();
  /** Ruta de variante -> etiqueta de calidad, para el reproductor. */
  const playerVariants = new Map();
  /** Calidades realmente pedidas de cada lado. */
  const used = { player: new Set(), backup: new Set() };
  const seen = { paths: new Set(), masters: /** @type {string[]} */ ([]) };
  const counters = {
    intercepted: 0,
    injected: 0,
    skippedBackup: 0,
    poisoned: 0,
    failed: 0,
    byOrigin: /** @type {Record<string, number>} */ ({}),
  };
  const logs = [];

  /** Instante en que arranca y termina el bloque publicitario forzado. */
  const adWindow = { from: 0, to: 0 };

  /**
   * `player_type` incrustado en el token de usher.
   * @param {string} url
   * @returns {string}
   */
  function playerTypeOf(url) {
    try {
      const token = new URL(url).searchParams.get('token');
      if (!token) return '';
      return String(JSON.parse(token).player_type || '');
    } catch {
      return '';
    }
  }

  /**
   * @param {import('puppeteer').CDPSession} session
   * @param {string} origin 'pagina' (hilo principal) o 'worker'.
   */
  async function instrument(session, origin) {
    session.on('Fetch.requestPaused', async (event) => {
      const { requestId, request, responseStatusCode } = event;
      let handled = false;
      try {
        // Lista maestra: se anotan las variantes del reproductor real para poder
        // distinguirlas después de las de la señal alternativa.
        if (responseStatusCode === 200 && isMasterPlaylistUrl(request.url)) {
          const type = playerTypeOf(request.url) || 'desconocido';
          seen.masters.push(type);
          const { body, base64Encoded } = await session.send('Fetch.getResponseBody', { requestId });
          const text = base64Encoded ? Buffer.from(body, 'base64').toString('utf8') : body;
          for (const variant of parseMasterPlaylist(text)) {
            const path = stripQuery(variant.uri);
            const label = (variant.group || variant.name || '?') + ' ' + (variant.resolution || '');
            if (type === 'site' || type === 'desconocido') playerPaths.add(path);
            else variantLabels.set(path, label);
            if (type === 'site') playerVariants.set(path, label);
          }
        }

        if (responseStatusCode === 200 && isMediaPlaylistUrl(request.url)) {
          const path = stripQuery(request.url);
          seen.paths.add(path);

          const { body, base64Encoded } = await session.send('Fetch.getResponseBody', { requestId });
          const text = base64Encoded ? Buffer.from(body, 'base64').toString('utf8') : body;

          if (text.startsWith('#EXTM3U')) {
            counters.intercepted++;
            // Sesión CDP que reportó la petición. OJO: NO es el hilo que la
            // originó. El dominio `Fetch` de la sesión de página intercepta
            // también las peticiones de sus workers dedicados, así que aquí casi
            // todo aparece como `pagina` aunque lo pida el worker. Sirve solo
            // para diagnosticar la propia instrumentación. Para saber si el
            // worker las ve, el dato bueno es que la extensión las procese: su
            // hook vive dentro del worker.
            counters.byOrigin[origin] = (counters.byOrigin[origin] || 0) + 1;
            const isTarget = playerPaths.has(path);
            if (isTarget) used.player.add(playerVariants.get(path) || '?');
            else used.backup.add(variantLabels.get(path) || '?');
            const now = Date.now();
            const withinWindow = adWindow.from > 0 && now >= adWindow.from && now < adWindow.to;

            if (isTarget && withinWindow) {
              counters.injected++;
              await session.send('Fetch.fulfillRequest', {
                requestId,
                responseCode: 200,
                responseHeaders: [
                  { name: 'content-type', value: 'application/vnd.apple.mpegurl' },
                  { name: 'access-control-allow-origin', value: '*' },
                  { name: 'cache-control', value: 'no-store' },
                ],
                body: Buffer.from(injectAd(text), 'utf8').toString('base64'),
              });
              handled = true;
            } else if (!isTarget) {
              counters.skippedBackup++;
              if (POISON_BACKUP && withinWindow) {
                counters.poisoned++;
                await session.send('Fetch.fulfillRequest', {
                  requestId,
                  responseCode: 200,
                  responseHeaders: [
                    { name: 'content-type', value: 'application/vnd.apple.mpegurl' },
                    { name: 'access-control-allow-origin', value: '*' },
                    { name: 'cache-control', value: 'no-store' },
                  ],
                  body: Buffer.from(injectAd(text), 'utf8').toString('base64'),
                });
                handled = true;
              }
            }
          }
        }
      } catch {
        counters.failed++;
      } finally {
        if (!handled) {
          try {
            await session.send('Fetch.continueResponse', { requestId });
          } catch {
            try {
              await session.send('Fetch.continueRequest', { requestId });
            } catch {
              /* target muerto */
            }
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
  await instrument(pageSession, 'pagina');

  pageSession.on('Target.attachedToTarget', async ({ sessionId }) => {
    const child = pageSession.connection()?.session(sessionId);
    if (!child) return;
    try {
      await instrument(child, 'worker');
      await child.send('Runtime.enable');
      child.on('Runtime.consoleAPICalled', ({ args: a }) => {
        const text = a.map((x) => x.value ?? x.description ?? '').join(' ');
        if (text.includes('ttv-adblock') && logs.length < 30) logs.push(text.slice(0, 200));
      });
    } catch {
      /* el worker puede morir durante el enganche */
    } finally {
      try {
        await child.send('Runtime.runIfWaitingForDebugger');
      } catch {
        /* ya corría */
      }
    }
  });

  await pageSession.send('Target.setAutoAttach', {
    autoAttach: true,
    waitForDebuggerOnStart: true,
    flatten: true,
  });

  await page.evaluateOnNewDocument(() => {
    window.__video = { waiting: 0, stalled: 0 };
    setInterval(() => {
      const v = document.querySelector('video');
      if (!v || v.__w) return;
      v.__w = true;
      v.addEventListener('waiting', () => window.__video.waiting++);
      v.addEventListener('stalled', () => window.__video.stalled++);
    }, 1000);
  });

  console.log('Canal: ' + CHANNEL + '  ·  ' + SECONDS + 's');
  console.log(
    'Bloque publicitario forzado: ' + AD_SECONDS + 's, empezando ' + AFTER + 's tras la carga\n',
  );

  const before = (await readStats(browser)) || {};

  adWindow.from = Date.now() + AFTER * 1000;
  adWindow.to = adWindow.from + AD_SECONDS * 1000;

  await page.goto('https://www.twitch.tv/' + CHANNEL, {
    waitUntil: 'domcontentloaded',
    timeout: 90000,
  });
  await wait(5000);
  await page.evaluate(() => {
    const v = document.querySelector('video');
    if (v) {
      v.muted = true;
      v.play?.().catch(() => {});
    }
  });

  const samples = [];
  const startedAt = Date.now();
  let lastTime = -1;
  let frozen = 0;

  while (Date.now() - startedAt < SECONDS * 1000) {
    await wait(5000);
    const snap = await page.evaluate(() => {
      const v = document.querySelector('video');
      const text = document.body.innerText || '';
      return {
        t: v?.currentTime ?? 0,
        w: v?.videoWidth ?? 0,
        h: v?.videoHeight ?? 0,
        offline: /sin conexi[oó]n|is offline|currently offline|est[aá] desconectad/i.test(text),
        blocked: /bloqueador de anuncios|ad ?blocker/i.test(text),
        events: window.__video,
      };
    });
    if (Math.abs(snap.t - lastTime) < 0.05) frozen++;
    lastTime = snap.t;
    samples.push(snap);
    process.stdout.write(
      '  t=' +
        Math.round((Date.now() - startedAt) / 1000) +
        's  ' +
        snap.w +
        'x' +
        snap.h +
        '  inyectadas=' +
        counters.injected +
        '  ' +
        (snap.offline ? 'SIN-CONEXION' : 'ok') +
        '\n',
    );
  }

  const after = (await readStats(browser)) || {};
  const delta = (k) => Math.max(0, (after[k] || 0) - (before[k] || 0));

  console.log('\n=== Resultado con anuncio forzado ===\n');
  console.log('  Listas de medios interceptadas       : ' + counters.intercepted);
  console.log('  Listas convertidas en anuncio        : ' + counters.injected);
  console.log('  Listas de la señal alternativa       : ' + counters.skippedBackup + ' (intactas)');
  console.log('  Rutas distintas vistas               : ' + seen.paths.size);
  console.log('  Maestras (player_type)               : ' + (seen.masters.join(', ') || '—'));
  console.log('  Calidad pedida por el reproductor    : ' + ([...used.player].join(' | ') || '—'));
  console.log('  Calidad pedida a la señal alternativa: ' + ([...used.backup].join(' | ') || '—'));
  console.log(
    '  Listas por sesión CDP (no por hilo)  : ' +
      (Object.entries(counters.byOrigin)
        .map(([k, v]) => k + '=' + v)
        .join(' ') || '—'),
  );
  console.log('  Listas alternativas envenenadas      : ' + counters.poisoned);
  console.log('  Fallos de intercepción               : ' + counters.failed + '\n');

  console.log('  Respuesta de la extensión');
  console.log('    Anuncios detectados                : ' + delta('adsBlocked'));
  console.log('    Aciertos de señal limpia           : ' + delta('backupHits'));
  console.log('    Fallos de señal limpia             : ' + delta('backupMisses'));
  console.log('    Segmentos sustituidos              : ' + delta('segmentsReplaced'));
  console.log('    Segmentos recortados               : ' + delta('segmentsRemoved'));
  console.log('    ANUNCIOS NO FILTRADOS (fail-open)  : ' + delta('failOpen'));
  console.log('    Modo final                         : ' + (after.mode || '—') + '\n');

  console.log('  Salud de la reproducción');
  console.log('    Muestras                           : ' + samples.length);
  console.log('    "Sin conexión"                     : ' + samples.filter((s) => s.offline).length);
  console.log('    Sin vídeo (0x0)                    : ' + samples.filter((s) => !s.w).length);
  console.log('    Vídeo congelado                    : ' + frozen);
  console.log(
    '    waiting / stalled                  : ' +
      (samples.at(-1)?.events?.waiting ?? 0) +
      ' / ' +
      (samples.at(-1)?.events?.stalled ?? 0) +
      '\n',
  );

  if (logs.length) {
    console.log('  Trazas de la extensión');
    for (const l of logs.slice(0, 15)) console.log('    · ' + l);
  }
} finally {
  await closeQuietly(session);
}
