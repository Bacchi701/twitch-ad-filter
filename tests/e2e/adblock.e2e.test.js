/**
 * Pruebas funcionales end-to-end.
 *
 * Se carga la extensión ya compilada en un Chrome real (`--load-extension`) y
 * se le sirve un reproductor que replica el mecanismo de Twitch: un Worker
 * creado desde un blob que hace `fetch` de las listas HLS. Sobre las listas que
 * ese worker acaba recibiendo se verifica el filtrado, la continuidad y la
 * conservación del bitrate.
 *
 * El navegador lo abre el lanzador común (`eval/evaluator/launcher.mjs`): el
 * Chrome for Testing completo que fija Puppeteer, con el sandbox activo, un
 * perfil temporal, una copia del build, sin salida a Internet y con la
 * comprobación de códecs, que hace fallar la suite si no reproduce H.264 + AAC.
 *
 * Requiere `npm run build:e2e` previo (lo hace el script `test:e2e`).
 */

import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { existsSync } from 'node:fs';
import { startMockTwitch } from './mock-twitch-server.mjs';
import { parseMediaPlaylist } from '../../src/core/m3u8.js';
import { markAdSegments } from '../../src/core/ad-detect.js';
import { ALT_TYPES } from '../../src/core/alt-source.js';
import { buildDirName } from '../../scripts/build-targets.mjs';
import { closeQuietly, launchBrowser } from '../../eval/evaluator/launcher.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const extensionPath = resolve(root, 'dist', buildDirName('e2e', 'chrome'));

/** @type {Awaited<ReturnType<typeof launchBrowser>>} */ let session;
/** @type {import('puppeteer').Browser} */ let browser;
/** @type {Awaited<ReturnType<typeof startMockTwitch>>} */ let mock;

/**
 * @param {number} ms
 * @returns {Promise<void>}
 */
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Recoge listas hasta acumular al menos `min` o agotar el tiempo.
 * @param {import('puppeteer').Page} page
 * @param {number} min
 * @param {number} timeoutMs
 */
async function collectPlaylists(page, min, timeoutMs) {
  return (await collectResponses(page, min, timeoutMs)).map((r) => r.text);
}

/**
 * Como `collectPlaylists`, con lo que tardó cada respuesta en llegar al
 * reproductor (`ms`).
 * @param {import('puppeteer').Page} page
 * @param {number} min
 * @param {number} timeoutMs
 * @returns {Promise<Array<{text:string, ms:number}>>}
 */
async function collectResponses(page, min, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let received = [];
  while (Date.now() < deadline) {
    received = await page.evaluate(() => window.__received.map((r) => ({ text: r.text, ms: r.ms })));
    if (received.length >= min) break;
    await wait(500);
  }
  return received;
}

const hasAd = (text) => markAdSegments(parseMediaPlaylist(text)).hasAd;
const lastUri = (text) => {
  const segs = parseMediaPlaylist(text).segments;
  return segs.length ? segs[segs.length - 1].uri : '';
};
/** Índice del último segmento publicado (la URI del simulador lo lleva). */
const edgeIndex = (text) => {
  const m = /_(\d+)\.ts$/.exec(lastUri(text));
  return m ? Number(m[1]) : -1;
};

/**
 * Estadísticas acumuladas por la extensión, desde su propio storage.
 * @returns {Promise<Record<string, number|string>>}
 */
async function readStats() {
  const deadline = Date.now() + 15000;
  let target = null;
  while (Date.now() < deadline && !target) {
    target = browser
      .targets()
      .find((t) => t.url().startsWith('chrome-extension://') && t.type() === 'service_worker');
    if (!target) await wait(250);
  }
  if (!target) return {};
  const id = new URL(target.url()).host;
  const page = await browser.newPage();
  try {
    await page.goto(`chrome-extension://${id}/ui/popup.html`, { waitUntil: 'domcontentloaded' });
    return await page.evaluate(
      () => new Promise((r) => chrome.storage.local.get({ stats: {} }, (i) => r(i.stats))),
    );
  } catch {
    return {};
  } finally {
    await page.close();
  }
}

beforeAll(async () => {
  if (!existsSync(resolve(extensionPath, 'manifest.json'))) {
    throw new Error(`Falta el build de pruebas. Ejecuta: npm run build:e2e (esperado en ${extensionPath})`);
  }

  mock = await startMockTwitch({ adEverySeconds: 8, adDuration: 4 });

  session = await launchBrowser({
    target: 'simulated',
    extensionDir: extensionPath,
    // El headless moderno de Chrome sí carga extensiones. `HEADFUL=1` abre una
    // ventana real cuando hace falta depurar visualmente.
    headless: process.env.HEADFUL !== '1',
  });
  browser = session.browser;
}, 120000);

afterAll(async () => {
  // `closeQuietly` avisa y no lanza: un fallo al cerrar no cambia el veredicto
  // de las pruebas que ya han corrido ni tapa el fallo de ninguna.
  await closeQuietly(session);
  await mock?.close();
  // Cerrar incluye borrar el perfil temporal, con reintentos si Chrome tarda
  // en soltarlo (hasta unos 11 s en el peor caso medido): los 5 s por defecto
  // de Jest no bastan.
}, 30000);

describe('filtrado de anuncios', () => {
  test('el reproductor no recibe ni un solo segmento publicitario durante un ciclo completo', async () => {
    const page = await browser.newPage();
    await page.goto(mock.url, { waitUntil: 'domcontentloaded' });

    // 20 s cubren al menos dos bloques publicitarios (ciclo de 8 s).
    const playlists = await collectPlaylists(page, 18, 25000);
    expect(playlists.length).toBeGreaterThanOrEqual(10);

    const offenders = [];
    for (const text of playlists) {
      const parsed = parseMediaPlaylist(text);
      const detection = markAdSegments(parsed);
      if (detection.hasAd) offenders.push(text.slice(0, 400));
    }

    expect(offenders).toEqual([]);
    await page.close();
  }, 90000);

  test('el servidor sí estaba insertando anuncios (control negativo)', async () => {
    // Sin la extensión de por medio: se comprueba que el escenario no es trivial.
    const direct = [];
    for (let i = 0; i < 12; i++) {
      const res = await fetch(`http://localhost:${mock.port}/video-weaver/v1/playlist/chunked.m3u8`);
      direct.push(await res.text());
      await wait(1000);
    }
    const withAds = direct.filter((text) => {
      const parsed = parseMediaPlaylist(text);
      return markAdSegments(parsed).hasAd;
    });
    expect(withAds.length).toBeGreaterThan(0);
  }, 60000);
});

describe('regresión: pre-roll en arranque en frío', () => {
  /**
   * Reproduce el fallo reportado en producción: al entrar en un canal con
   * publicidad garantizada, el directo se quedaba en "Sin conexión".
   *
   * Causa: con todo el contenido marcado como anuncio y sin ninguna ventana
   * publicada antes que congelar, el filtro entregaba una lista de directo SIN
   * segmentos. Un reproductor HLS interpreta eso como que el canal no emite.
   *
   * `noBackup=1` hace que la señal alternativa también traiga publicidad, que
   * es el caso en el que el filtro se queda sin salida segura. La garantía
   * exigida aquí es de disponibilidad: pase lo que pase, el reproductor recibe
   * una lista reproducible.
   */
  test('nunca entrega una lista sin segmentos, aunque no haya señal limpia', async () => {
    await fetch(`${mock.url}__config?noBackup=1`);
    try {
      const page = await browser.newPage();
      await page.goto(`${mock.url}?ads=always`, { waitUntil: 'domcontentloaded' });

      const playlists = await collectPlaylists(page, 8, 25000);
      expect(playlists.length).toBeGreaterThanOrEqual(4);

      const empties = playlists.filter((t) => parseMediaPlaylist(t).segments.length === 0);
      expect(empties).toEqual([]);

      await page.close();
    } finally {
      await fetch(`${mock.url}__config?noBackup=0`);
    }
  }, 90000);

  test('con señal limpia disponible, el pre-roll se sustituye sin anuncios', async () => {
    const page = await browser.newPage();
    await page.goto(`${mock.url}?ads=always`, { waitUntil: 'domcontentloaded' });

    const playlists = await collectPlaylists(page, 8, 25000);
    expect(playlists.filter((t) => parseMediaPlaylist(t).segments.length === 0)).toEqual([]);
    expect(playlists.filter((t) => markAdSegments(parseMediaPlaylist(t)).hasAd)).toEqual([]);

    await page.close();
  }, 90000);

  /**
   * El síntoma principal: al abrir un canal con pre-roll el
   * vídeo se congelaba. Con la alternativa limpia, desde la primera lista el
   * reproductor recibe directo sin anuncio, ninguna respuesta se retiene más
   * que el presupuesto de la pausa (1,5 s) y la ventana avanza al ritmo del
   * directo.
   */
  test('pre-roll en frío con alternativa limpia: directo sin anuncio desde la primera lista y la reproducción avanza', async () => {
    const before = await readStats();
    const page = await browser.newPage();
    await page.goto(`${mock.url}?preroll=60`, { waitUntil: 'domcontentloaded' });

    const responses = await collectResponses(page, 10, 30000);
    await page.close();
    expect(responses.length).toBeGreaterThanOrEqual(10);
    // Ningún anuncio, ni siquiera en la primera lista, y ninguna vacía.
    expect(responses.filter((r) => hasAd(r.text)).map((r) => r.text.slice(0, 300))).toEqual([]);
    expect(responses.filter((r) => parseMediaPlaylist(r.text).segments.length === 0)).toEqual([]);
    // Sin retenciones largas: el presupuesto es de 1,5 s por pausa.
    expect(Math.max(...responses.map((r) => r.ms))).toBeLessThan(2000);
    // Es la alternativa: segmentos de la señal limpia.
    expect(responses.every((r) => lastUri(r.text).includes('/clean/'))).toBe(true);
    // La reproducción avanza: el borde publicado sube con el tiempo y la
    // numeración nunca retrocede.
    const edges = responses.map((r) => edgeIndex(r.text));
    expect(edges[edges.length - 1] - edges[0]).toBeGreaterThanOrEqual(responses.length - 4);
    const seqs = responses.map((r) => parseMediaPlaylist(r.text).mediaSequence);
    for (let i = 1; i < seqs.length; i++) expect(seqs[i]).toBeGreaterThanOrEqual(seqs[i - 1]);

    // La extensión intervino (no es un escenario que pase con ella inerte).
    const after = await readStats();
    expect((after.backupHits || 0) - (before.backupHits || 0)).toBeGreaterThan(0);
  }, 90000);

  /**
   * Sin alternativa (GQL caído): fail-open coherente. Se ve el
   * pre-roll, sin retener más que el presupuesto, y al acabar el directo
   * arranca con la numeración hacia delante.
   */
  test('pre-roll con la alternativa caída: se ve el anuncio y después arranca el directo (fail-open)', async () => {
    await fetch(`${mock.url}__config?altDown=1`);
    try {
      const page = await browser.newPage();
      await page.goto(`${mock.url}?preroll=6`, { waitUntil: 'domcontentloaded' });
      const responses = await collectResponses(page, 14, 30000);
      await page.close();

      expect(responses.length).toBeGreaterThanOrEqual(10);
      expect(responses.filter((r) => parseMediaPlaylist(r.text).segments.length === 0)).toEqual([]);
      expect(Math.max(...responses.map((r) => r.ms))).toBeLessThan(2000);
      // Primero el anuncio (control: el escenario sí lo tenía)…
      expect(hasAd(responses[0].text)).toBe(true);
      // …y al final, el directo de site en el borde, avanzando. (Los segmentos
      // de anuncio ya publicados siguen en la ventana, por detrás de lo que
      // se reproduce, hasta que salen por la cabeza: la ventana es de hasta
      // 15 posiciones, como la de site.)
      const tail = responses.slice(-3);
      expect(tail.map((r) => /\/video-weaver\/v1\/segment\/chunked_\d+\.ts$/.test(lastUri(r.text)))).toEqual([true, true, true]);
      expect(edgeIndex(tail[2].text)).toBeGreaterThan(edgeIndex(tail[0].text));
      const seqs = responses.map((r) => parseMediaPlaylist(r.text).mediaSequence);
      for (let i = 1; i < seqs.length; i++) expect(seqs[i]).toBeGreaterThanOrEqual(seqs[i - 1]);
    } finally {
      await fetch(`${mock.url}__config?altDown=0`);
    }
  }, 90000);
});

describe('maestra pedida desde el hilo principal', () => {
  /**
   * Sustituye a «carrera de la lista maestra». La página resuelve la maestra
   * y el worker solo recibe la URL de la lista. Con el núcleo, la sesión la
   * abre la maestra que ve el propio worker (en Twitch la pide el worker); si no la ve,
   * sus listas son de una «variante desconocida» y pasan sin tocar (§4.3; el
   * riesgo «Twitch vuelve a pedir la maestra desde el hilo principal» de §8:
   * paso seguro, se ve el anuncio). Se exige que no rompa nada y que la
   * extensión lo vea: el canario `unknownVariant` sube (§6.12: con la
   * extensión inerte o sin ella, esta prueba falla).
   */
  test('un worker que nunca ve la maestra deja pasar las listas sin romperlas y lo cuenta', async () => {
    const before = await readStats();
    const page = await browser.newPage();
    await page.goto(`${mock.url}?masterOnPage=1&ads=always`, { waitUntil: 'domcontentloaded' });

    const playlists = await collectPlaylists(page, 6, 30000);
    // Las métricas viajan cada 5 s del worker al puente y de ahí al service worker.
    let unknown = 0;
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
      const after = await readStats();
      unknown = (after.unknownVariant || 0) - (before.unknownVariant || 0);
      if (unknown > 0) break;
      await wait(1000);
    }
    await page.close();
    expect(unknown).toBeGreaterThan(0);
    expect(playlists.length).toBeGreaterThanOrEqual(5);
    expect(playlists.filter((t) => parseMediaPlaylist(t).segments.length === 0)).toEqual([]);
    // Paso seguro: llegan tal cual, con su anuncio.
    expect(playlists.every((t) => hasAd(t))).toBe(true);
    const seqs = playlists.map((t) => parseMediaPlaylist(t).mediaSequence);
    for (let i = 1; i < seqs.length; i++) expect(seqs[i]).toBeGreaterThanOrEqual(seqs[i - 1]);
  }, 90000);
});

describe('mundo MAIN', () => {
  /**
   * §5.5 de los requisitos y §4.5 del plan: el Client-ID ya no se captura de la
   * página, y las maestras que pida el hilo principal (con sus URIs firmadas)
   * no se difunden a los workers. Una página que espía `postMessage` de sus
   * workers solo ve, de la extensión, la configuración y el login validado.
   */
  test('el injector nunca envía el Client-ID de la página ni URLs de usher o de listas a los workers', async () => {
    const before = await readStats();
    const page = await browser.newPage();
    await page.goto(`${mock.url}?spy=1&masterOnPage=1&ads=always`, { waitUntil: 'domcontentloaded' });
    await collectPlaylists(page, 3, 20000);
    // Control positivo: el worker de esta página está instrumentado (cuenta
    // sus listas de variante desconocida, que llegan por su puerto privado).
    let unknown = 0;
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline && unknown === 0) {
      unknown = ((await readStats()).unknownVariant || 0) - (before.unknownVariant || 0);
      if (unknown === 0) await wait(1000);
    }
    const posted = await page.evaluate(() => window.__posted);
    await page.close();
    expect(unknown).toBeGreaterThan(0);
    // Control: el espía de la página ve los mensajes que la página envía a su worker.
    expect(posted.some((json) => json.includes('mockMediaUrl'))).toBe(true);
    // Los de la extensión no los ve: el injector usa el `postMessage` nativo
    // capturado en document_start, así que tampoco puede
    // quedarse con el puerto privado del worker.
    expect(posted.filter((json) => /"ttvab:/.test(json))).toEqual([]);
  }, 60000);
});

describe('workers que no son el del reproductor', () => {
  test('los de módulo, data: y de otro origen quedan intactos; el clásico de blob se instrumenta', async () => {
    const page = await browser.newPage();
    await page.goto(`${mock.url}workers`, { waitUntil: 'domcontentloaded' });
    const deadline = Date.now() + 15000;
    let reports = {};
    while (Date.now() < deadline) {
      reports = await page.evaluate(() => window.__workers);
      if (['module', 'data', 'cross', 'classic'].every((k) => reports[k])) break;
      await wait(250);
    }
    await page.close();

    // De módulo: sigue siendo un módulo (forzado a clásico, `import.meta` no compila), con el fetch nativo.
    expect(reports.module).toEqual({ ok: true, nativeFetch: true, origin: expect.any(String) });
    // data: con su origen opaco y sin payload.
    expect(reports.data).toEqual({ ok: true, nativeFetch: true, origin: 'null' });
    // De otro origen: el navegador lo rechaza igual que sin la extensión.
    expect(reports.cross).toEqual({ ok: false, error: 'SecurityError' });
    // Control: el clásico del mismo origen sí lleva el payload.
    expect(reports.classic).toMatchObject({ ok: true, nativeFetch: false });
  }, 60000);
});

describe('continuidad de la reproducción', () => {
  test('MEDIA-SEQUENCE nunca retrocede', async () => {
    const page = await browser.newPage();
    await page.goto(mock.url, { waitUntil: 'domcontentloaded' });
    const playlists = await collectPlaylists(page, 18, 25000);

    const sequences = playlists.map((t) => parseMediaPlaylist(t).mediaSequence);
    const regressions = [];
    for (let i = 1; i < sequences.length; i++) {
      if (sequences[i] < sequences[i - 1]) regressions.push([sequences[i - 1], sequences[i]]);
    }

    expect(regressions).toEqual([]);
    await page.close();
  }, 90000);

  test('ninguna lista llega vacía ni sin cabecera válida', async () => {
    const page = await browser.newPage();
    await page.goto(mock.url, { waitUntil: 'domcontentloaded' });
    const playlists = await collectPlaylists(page, 12, 20000);

    let empty = 0;
    for (const text of playlists) {
      expect(text.startsWith('#EXTM3U')).toBe(true);
      const parsed = parseMediaPlaylist(text);
      expect(parsed.targetDuration).toBeGreaterThan(0);
      if (parsed.segments.length === 0) empty++;
    }

    // Ninguna lista puede llegar vacía: es lo que dejaba el directo en
    // "Sin conexión". Antes se toleraba una, y eso ocultaba el fallo.
    expect(empty).toBe(0);
    await page.close();
  }, 90000);

  test('el worker del reproductor no registra errores', async () => {
    const page = await browser.newPage();
    const consoleErrors = [];
    page.on('pageerror', (err) => consoleErrors.push(String(err)));
    await page.goto(mock.url, { waitUntil: 'domcontentloaded' });
    await collectPlaylists(page, 12, 20000);

    const workerErrors = await page.evaluate(() => window.__errors);
    expect(workerErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
    await page.close();
  }, 90000);
});

describe('conservación de la calidad', () => {
  test('la señal limpia se pide en la misma variante que se está viendo', async () => {
    const before = mock.state.backupQualities.length;
    const page = await browser.newPage();
    await page.goto(`${mock.url}?quality=720p60`, { waitUntil: 'domcontentloaded' });
    await collectPlaylists(page, 18, 25000);
    await page.close();

    const requested = mock.state.backupQualities.slice(before);
    // Ráfaga de frío (P1, §4.5): una vez por variante de la familia al ver la
    // maestra, para que un cambio de calidad tenga ya su lista. Después, P2
    // solo refresca la variante que se ve: ninguna otra calidad se pide más
    // de una vez.
    const counts = {};
    for (const q of requested) counts[q] = (counts[q] || 0) + 1;
    expect(counts['720p60']).toBeGreaterThan(3);
    for (const [q, n] of Object.entries(counts)) if (q !== '720p60') expect(n).toBeLessThanOrEqual(1);
  }, 90000);

  test('la cabecera del origen (TARGETDURATION y etiquetas de Twitch) se preserva', async () => {
    const page = await browser.newPage();
    await page.goto(mock.url, { waitUntil: 'domcontentloaded' });
    const playlists = await collectPlaylists(page, 12, 20000);

    for (const text of playlists) {
      expect(text).toContain('#EXT-X-TARGETDURATION:');
      expect(text).toContain('#EXT-X-TWITCH-LIVE-SEQUENCE:');
    }
    await page.close();
  }, 90000);

  test('se solicita un token con un playerType alternativo, no el del sitio', async () => {
    expect(mock.state.tokenRequests).toBeGreaterThan(0);
    expect(mock.state.playerTypes).not.toContain('site');
    // Se comprueba la preferencia declarada, no un nombre concreto: la lista se
    // reordena cuando Twitch cambia qué backends ofrecen la escalera completa
    // de calidad, y fijar aquí un literal obligaría a editar la prueba en cada
    // ajuste sin que ello aporte nada.
    expect(mock.state.playerTypes).toContain(ALT_TYPES[0]);
    for (const type of mock.state.playerTypes) {
      expect(ALT_TYPES).toContain(type);
    }
  });
});

describe('interruptor de la extensión', () => {
  /**
   * @returns {Promise<string>} ID de la extensión cargada.
   */
  async function extensionId() {
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      const target = browser
        .targets()
        .find((t) => t.url().startsWith('chrome-extension://') && t.type() === 'service_worker');
      if (target) return new URL(target.url()).host;
      await wait(250);
    }
    throw new Error('No se encontró el service worker de la extensión');
  }

  /**
   * @param {boolean} enabled
   */
  async function setEnabled(enabled) {
    const id = await extensionId();
    const page = await browser.newPage();
    await page.goto(`chrome-extension://${id}/ui/popup.html`, { waitUntil: 'domcontentloaded' });
    await page.evaluate(
      (value) => new Promise((r) => chrome.storage.local.set({ enabled: value }, r)),
      enabled,
    );
    await page.close();
  }

  test('desactivar el filtro deja pasar los anuncios y reactivarlo vuelve a filtrarlos', async () => {
    await setEnabled(false);

    const off = await browser.newPage();
    await off.goto(mock.url, { waitUntil: 'domcontentloaded' });
    const withoutFilter = await collectPlaylists(off, 18, 25000);
    await off.close();

    const leaked = withoutFilter.filter((t) => markAdSegments(parseMediaPlaylist(t)).hasAd);
    // Control positivo: sin filtro los anuncios llegan. Confirma que las
    // aserciones anteriores miden el efecto de la extensión y no del escenario.
    expect(leaked.length).toBeGreaterThan(0);

    await setEnabled(true);

    const on = await browser.newPage();
    await on.goto(mock.url, { waitUntil: 'domcontentloaded' });
    const withFilter = await collectPlaylists(on, 18, 25000);
    await on.close();

    expect(withFilter.filter((t) => markAdSegments(parseMediaPlaylist(t)).hasAd)).toEqual([]);
  }, 120000);
});

describe('modo diagnóstico', () => {
  /** Abre el popup y ejecuta `fn` allí (página de la extensión). */
  async function inPopup(fn, arg) {
    let target = null;
    const deadline = Date.now() + 15000;
    while (!target && Date.now() < deadline) {
      target = browser.targets().find((t) => t.url().startsWith('chrome-extension://') && t.type() === 'service_worker');
      if (!target) await wait(250);
    }
    const page = await browser.newPage();
    try {
      await page.goto(`chrome-extension://${new URL(target.url()).host}/ui/popup.html`, { waitUntil: 'domcontentloaded' });
      return await page.evaluate(fn, arg);
    } finally {
      await page.close();
    }
  }
  const call = (message) =>
    inPopup((m) => new Promise((r) => chrome.runtime.sendMessage(m, r)), message);

  /** Lo que la página intenta colar por el canal del diagnóstico. */
  const forge = (page) =>
    page.evaluate(() => {
      const ev = (payload) => window.postMessage({ 'ttvab:page-event': { kind: 'diag', w: 1, payload } }, location.origin);
      ev({
        now: 10,
        events: [
          { e: 'v', t: 5, ev: 'waiting' },
          { e: 'st', t: 5, s: 9, to: 'IDLE', url: 'https://usher.ttvnw.net/forjado' },
          // Texto libre en el nombre de un contador (auditoría M1).
          { e: 'c', t: 5, k: { 'forjado:streamer': 1 } },
        ],
      });
      window.postMessage({ 'ttvab:config': { enabled: true, diag: true } }, location.origin);
    });

  test('apagado: la página no puede encenderlo ni colar eventos', async () => {
    await call({ type: 'ttvab:runtime-clear-diag' });
    const page = await browser.newPage();
    await page.goto(mock.url, { waitUntil: 'domcontentloaded' });
    await forge(page);
    await collectPlaylists(page, 8, 15000);
    await wait(6000);
    await page.close();
    const got = await call({ type: 'ttvab:runtime-get-diag' });
    expect(got.diag.events).toEqual([]);
  }, 60000);

  test('encendido: guarda sesiones, pausas, vídeo y DOM sin URLs, y no acepta lo forjado', async () => {
    await call({ type: 'ttvab:runtime-clear-diag' });
    await call({ type: 'ttvab:runtime-set-diag', on: true });
    try {
      const page = await browser.newPage();
      await page.goto(mock.url, { waitUntil: 'domcontentloaded' });
      // Con el puente ya encendido (leyó storage), para que lo forjado cuente.
      await collectPlaylists(page, 2, 10000);
      await forge(page);
      // Un <video> y la etiqueta de anuncio de Twitch, como los vería el puente.
      await page.evaluate(() => {
        const video = document.createElement('video');
        document.body.append(video);
        // Una ráfaga como la que se vio en directo (349 pares waiting/pause
        // en 1,2 s): no puede desalojar los eventos de los workers.
        for (let i = 0; i < 1000; i++) video.dispatchEvent(new Event(i % 2 ? 'pause' : 'waiting'));
        const label = document.createElement('div');
        label.setAttribute('data-a-target', 'video-ad-label');
        document.body.append(label);
        setTimeout(() => label.remove(), 1500);
      });
      // Dos ciclos de anuncio del simulador (cada 8 s, de 4 s) y un volcado.
      await collectPlaylists(page, 20, 30000);
      await wait(6000);
      await page.close();

      const got = await call({ type: 'ttvab:runtime-get-diag' });
      const events = got.diag.events;
      const kinds = new Set(events.map((e) => e.e));
      for (const k of ['ms', 'st', 'c', 'v', 'ui']) expect(kinds).toContain(k);
      expect(events.filter((e) => e.e === 'st').map((e) => e.to)).toContain('SUBSTITUTE');
      expect(events.filter((e) => e.e === 'ui').map((e) => e.on)).toEqual([true, false]);
      // Lo forjado por la página no entra: desde el incremento 10 el puente no
      // escucha la ventana (los workers hablan por puertos privados).
      const video = events.filter((e) => e.e === 'v');
      expect(video.length).toBeGreaterThan(0);
      expect(video.length).toBeLessThanOrEqual(40);
      expect(events.some((e) => e.e === 'st' && e.s === 9)).toBe(false);
      const text = JSON.stringify(got);
      for (const bad of ['http', 'localhost', 'm3u8', 'streamer', 'forjado']) expect(text).not.toContain(bad);
      // El registro vive en IndexedDB del service worker, no en storage.local:
      // así storage.onChanged no lo reparte a cada marco de la página.
      const local = await inPopup(() => new Promise((r) => chrome.storage.local.get(null, r)));
      expect(Object.keys(local)).not.toContain('diag');
      expect(JSON.stringify(local).length).toBeLessThan(5000);
    } finally {
      await call({ type: 'ttvab:runtime-set-diag', on: false });
    }
  }, 90000);

  test('maestra con una calidad 2K HEVC sin pareja: el reproductor no la recibe y no se ve ningún anuncio', async () => {
    await call({ type: 'ttvab:runtime-clear-diag' });
    await call({ type: 'ttvab:runtime-set-diag', on: true });
    try {
      const page = await browser.newPage();
      await page.goto(`${mock.url}?quality=1440p60&hevc=1&ads=always`, { waitUntil: 'domcontentloaded' });
      const received = await collectPlaylists(page, 8, 30000);
      await wait(6000);
      await page.close();
      expect(received.length).toBeGreaterThanOrEqual(8);

      const events = (await call({ type: 'ttvab:runtime-get-diag' })).diag.events;
      const hevc = { f: 'h265', w: 2560, h: 1440, r: 60 };
      const ms = events.find((e) => e.e === 'ms');
      expect(ms).toMatchObject({ n: 4 });
      expect(ms.v[0]).toEqual(hevc);
      const al = events.find((e) => e.e === 'al');
      expect(ALT_TYPES).toContain(al.ty);
      expect(al.v.every((d) => d.f === 'h264')).toBe(true);
      // El diagnóstico sigue viendo la maestra entera; el reproductor, la
      // siguiente calidad, que sí tiene pareja.
      expect(events.filter((e) => e.e === 'vm')).toContainEqual(expect.objectContaining({ s: ms.s, v: { f: 'h264', w: 1920, h: 1080, r: 60 }, ok: true }));
      expect(events.filter((e) => e.e === 'st').map((e) => e.to)).not.toContain('FAILOPEN');
      expect(received.filter(hasAd)).toEqual([]);
      const text = JSON.stringify(events);
      for (const bad of ['http', 'localhost', 'm3u8', 'streamer', '1440p60']) expect(text).not.toContain(bad);
    } finally {
      await call({ type: 'ttvab:runtime-set-diag', on: false });
    }
  }, 90000);
});

describe('canales privados', () => {
  test('la página no puede apagar el filtro ni quedarse con un puerto', async () => {
    const page = await browser.newPage();
    // La página guarda sus workers (como haría un script de Twitch).
    await page.evaluateOnNewDocument(() => {
      const Native = window.Worker;
      window.__workers = [];
      window.Worker = function Worker(...args) {
        const w = new Native(...args);
        window.__workers.push(w);
        return w;
      };
      window.Worker.prototype = Native.prototype;
    });
    await page.goto(mock.url, { waitUntil: 'domcontentloaded' });
    await collectPlaylists(page, 2, 10000);
    const workers = await page.evaluate(() => {
      // Un script de la página que escucha la ventana y guarda cualquier puerto.
      window.__portsSeen = 0;
      window.addEventListener('message', (e) => (window.__portsSeen += e.ports.length), true);
      const off = { enabled: false, diag: true };
      for (const w of window.__workers) {
        // 1) Configuración directamente al worker…
        w.postMessage({ 'ttvab:config': off });
        // 2) …y un puerto propio, haciéndose pasar por el MAIN.
        const fake = new MessageChannel();
        w.postMessage({ 'ttvab:port': true }, [fake.port1]);
        fake.port2.postMessage({ 'ttvab:config': off });
      }
      // 3) Por la ventana, como antes del incremento 10.
      window.postMessage({ 'ttvab:config': off }, location.origin);
      window.__received.length = 0;
      return window.__workers.length;
    });
    expect(workers).toBeGreaterThan(0);
    // Dos ciclos de anuncio del simulador después del intento.
    const playlists = await collectPlaylists(page, 18, 30000);
    const portsSeen = await page.evaluate(() => window.__portsSeen);
    await page.close();
    expect(playlists.length).toBeGreaterThanOrEqual(10);
    expect(portsSeen).toBe(0);
    expect(playlists.filter((t) => markAdSegments(parseMediaPlaylist(t)).hasAd)).toEqual([]);
  }, 90000);
});

describe('interruptor en caliente', () => {
  /** Envía un mensaje al service worker desde el popup (página de la extensión). */
  async function fromPopup(message) {
    let target = null;
    for (let i = 0; i < 60 && !target; i++) {
      target = browser.targets().find((t) => t.url().startsWith('chrome-extension://') && t.type() === 'service_worker');
      if (!target) await wait(250);
    }
    const popup = await browser.newPage();
    try {
      await popup.goto(`chrome-extension://${new URL(target.url()).host}/ui/popup.html`, { waitUntil: 'domcontentloaded' });
      return await popup.evaluate((m) => new Promise((r) => chrome.runtime.sendMessage(m, r)), message);
    } finally {
      await popup.close();
    }
  }

  // Lo que se mide es que el cambio llega en vivo (popup → service worker →
  // puente → puerto del worker). Volver a filtrar tras reencender no se mide
  // aquí: con un anuncio cada 8 s y 4 s de directo, el núcleo trata cada
  // anuncio como la misma pausa ya en fallo abierto (30 s de directo, §4.3).
  test('el interruptor y el diagnóstico llegan en vivo a la página abierta por los canales privados', async () => {
    const page = await browser.newPage();
    await page.goto(mock.url, { waitUntil: 'domcontentloaded' });
    await collectPlaylists(page, 2, 10000);
    await fromPopup({ type: 'ttvab:runtime-clear-diag' });
    try {
      // Diagnóstico encendido en caliente: el worker de esta página empieza a mandar eventos.
      await fromPopup({ type: 'ttvab:runtime-set-diag', on: true });
      let events = 0;
      const deadline = Date.now() + 25000;
      while (Date.now() < deadline && events === 0) {
        await wait(1000);
        events = (await fromPopup({ type: 'ttvab:runtime-get-diag', summary: true })).events;
      }
      expect(events).toBeGreaterThan(0);

      // Apagado en caliente: el anuncio se ve en esta misma página.
      await fromPopup({ type: 'ttvab:runtime-set-enabled', enabled: false });
      await page.evaluate(() => (window.__received.length = 0));
      const off = await collectPlaylists(page, 14, 25000);
      expect(off.filter((t) => hasAd(t)).length).toBeGreaterThan(0);
    } finally {
      await fromPopup({ type: 'ttvab:runtime-set-enabled', enabled: true });
      await fromPopup({ type: 'ttvab:runtime-set-diag', on: false });
      await page.close();
    }
  }, 120000);
});
