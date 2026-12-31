#!/usr/bin/env node
/**
 * Perfilado de larga duración.
 *
 * Mide, con la extensión cargada en un Chrome real y el reproductor simulado
 * emitiendo listas de forma continua:
 *
 *   - Heap de JS: se muestrea tras forzar GC (`--js-flags=--expose-gc` +
 *     `HeapProfiler.collectGarbage`) y se ajusta una recta por mínimos
 *     cuadrados. Una pendiente sostenida delata una fuga.
 *   - Bloqueo del event loop: se mide con `PerformanceObserver` de `longtask`
 *     en el hilo principal (tareas > 50 ms) y con un temporizador de deriva.
 *   - Latencia de procesado: p50/p95/máx que reporta la propia extensión.
 *   - CPU: `Performance.getMetrics` del protocolo (TaskDuration acumulada).
 *
 * Uso:
 *   node tests/perf/profile.mjs [--minutes 10] [--interval 5]
 *
 * Requiere `npm run build:e2e` previo.
 */

import { resolve, dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { startMockTwitch } from '../e2e/mock-twitch-server.mjs';
import { buildDirName } from '../../scripts/build-targets.mjs';
import { closeQuietly, launchBrowser } from '../../eval/evaluator/launcher.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const extensionPath = resolve(root, 'dist', buildDirName('e2e', 'chrome'));

/** Presupuestos que definen un "pass". Ajustar aquí, no en el código. */
const BUDGET = {
  /** Crecimiento del heap sostenido, en KB por minuto. */
  heapSlopeKbPerMin: 64,
  /** Heap máximo atribuible a la extensión, en MB sobre la línea base. */
  heapPeakMb: 12,
  /** Latencia p95 de procesado de una lista, en ms. */
  latencyP95Ms: 50,
  /** Tareas largas (> 50 ms) por minuto en el hilo principal. */
  longTasksPerMin: 2,
};

const args = process.argv.slice(2);
/** @param {string} flag @param {number} fallback */
const num = (flag, fallback) => {
  const at = args.indexOf(flag);
  return at === -1 ? fallback : Number(args[at + 1]) || fallback;
};

const MINUTES = num('--minutes', 10);
const INTERVAL_S = num('--interval', 5);

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Regresión lineal simple: devuelve la pendiente en unidades de `y` por unidad
 * de `x`.
 * @param {number[]} xs
 * @param {number[]} ys
 * @returns {number}
 */
function slope(xs, ys) {
  const n = xs.length;
  if (n < 2) return 0;
  const meanX = xs.reduce((a, b) => a + b, 0) / n;
  const meanY = ys.reduce((a, b) => a + b, 0) / n;
  let num = 0;
  let den = 0;
  for (let i = 0; i < n; i++) {
    num += (xs[i] - meanX) * (ys[i] - meanY);
    den += (xs[i] - meanX) ** 2;
  }
  return den === 0 ? 0 : num / den;
}

/** @param {number[]} values @param {number} q */
function quantile(values, q) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))];
}

async function main() {
  if (!existsSync(resolve(extensionPath, 'manifest.json'))) {
    console.error('Falta el build de pruebas. Ejecuta: npm run build:e2e');
    process.exit(2);
  }

  const mock = await startMockTwitch({ adEverySeconds: 20, adDuration: 6 });

  // El lanzador común pone el sandbox, el perfil temporal, la copia del build,
  // el control por tubería y la comprobación de códecs, y deja al navegador
  // sin salida a Internet. `--js-flags=--expose-gc` solo lo admite contra el
  // servidor simulado.
  const session = await launchBrowser({
    target: 'simulated',
    extensionDir: extensionPath,
    headless: process.env.HEADFUL !== '1',
    extraArgs: ['--js-flags=--expose-gc'],
  });

  // Si la medición falla a medias (un tiempo agotado de `page.goto`, por
  // ejemplo), la sesión y el servidor simulado se cierran igual: ni el
  // navegador ni su perfil temporal se quedan atrás. Y al revés: un fallo al
  // cerrar (`closeQuietly` lo avisa, no lanza) ni descarta lo ya medido ni
  // tapa el error de la medición.
  let measured;
  try {
    measured = await measure(session.browser, mock);
  } finally {
    await closeQuietly(session);
    await mock.close();
  }
  analyze(measured);
}

/**
 * La medición en sí, con el navegador ya abierto.
 *
 * @param {import('puppeteer').Browser} browser
 * @param {{url:string}} mock
 */
async function measure(browser, mock) {
  const page = await browser.newPage();

  // Instrumentación del hilo principal antes de que cargue nada de la página.
  // Toda la instrumentación usa memoria constante (buffers circulares
  // preasignados). Si el propio medidor creciera, su consumo se sumaría al de
  // la extensión y la detección de fugas daría falsos positivos.
  await page.evaluateOnNewDocument(() => {
    window.__longTaskCount = 0;
    window.__longTaskMax = 0;
    try {
      new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          window.__longTaskCount++;
          if (entry.duration > window.__longTaskMax) window.__longTaskMax = entry.duration;
        }
      }).observe({ entryTypes: ['longtask'] });
    } catch {
      /* longtask no soportado en este canal de Chrome */
    }

    // Deriva del temporizador: mide directamente cuánto se retrasa el event
    // loop respecto del plazo pedido. Complementa a `longtask`, que solo
    // contabiliza tareas del hilo principal por encima de 50 ms.
    const PERIOD = 100;
    const CAPACITY = 8192;
    const ring = new Float64Array(CAPACITY);
    let cursor = 0;
    let filled = 0;
    window.__driftSnapshot = () => Array.from(ring.subarray(0, filled));

    let expected = performance.now() + PERIOD;
    setInterval(() => {
      const now = performance.now();
      ring[cursor] = Math.max(0, now - expected);
      cursor = (cursor + 1) % CAPACITY;
      if (filled < CAPACITY) filled++;
      expected = now + PERIOD;
    }, PERIOD);
  });

  const client = await page.createCDPSession();
  await client.send('HeapProfiler.enable');
  await client.send('Performance.enable');

  await page.goto(mock.url, { waitUntil: 'domcontentloaded' });
  console.log(`Perfilado en curso: ${MINUTES} min, muestreo cada ${INTERVAL_S} s.\n`);

  // Línea base tras el arranque, ya con el reproductor girando.
  await wait(10000);

  /** @type {Array<{t:number, heapMb:number, taskDurationS:number, playlists:number}>} */
  const samples = [];
  const startedAt = Date.now();
  const totalMs = MINUTES * 60 * 1000;

  while (Date.now() - startedAt < totalMs) {
    await wait(INTERVAL_S * 1000);

    // GC forzado antes de medir: sin esto la curva mide basura pendiente de
    // recoger, no memoria retenida, y cualquier conclusión sobre fugas es falsa.
    await client.send('HeapProfiler.collectGarbage');
    await wait(250);

    const { usedSize } = await client.send('Runtime.getHeapUsage');
    const metrics = await client.send('Performance.getMetrics');
    const taskDuration = metrics.metrics.find((m) => m.name === 'TaskDuration')?.value || 0;
    // Se drena el buffer del reproductor simulado en cada muestra: solo
    // interesa el contador acumulado, y retener los textos falsearía la curva.
    const playlists = await page.evaluate(() => {
      window.__received.length = 0;
      return window.__total || 0;
    });

    const sample = {
      t: (Date.now() - startedAt) / 60000,
      heapMb: usedSize / 1024 / 1024,
      taskDurationS: taskDuration,
      playlists,
    };
    samples.push(sample);

    process.stdout.write(
      `\r  t=${sample.t.toFixed(1)} min  heap=${sample.heapMb.toFixed(2)} MB  ` +
        `listas=${playlists}  CPU=${taskDuration.toFixed(1)} s   `,
    );
  }
  process.stdout.write('\n\n');

  const longTaskCount = await page.evaluate(() => window.__longTaskCount || 0);
  const longTaskMax = await page.evaluate(() => window.__longTaskMax || 0);
  const drift = await page.evaluate(() => window.__driftSnapshot?.() || []);

  // Latencia que reporta la propia extensión (medida dentro del worker).
  const stats = await readExtensionStats(browser);

  await page.close();
  return { samples, longTaskCount, longTaskMax, drift, stats };
}

/**
 * Análisis e informe. Termina el proceso con 0 si se cumplen los presupuestos.
 *
 * @param {Awaited<ReturnType<typeof measure>>} measured
 */
function analyze({ samples, longTaskCount, longTaskMax, drift, stats }) {
  /* --- Análisis ---------------------------------------------------------- */

  const baseline = samples[0]?.heapMb ?? 0;
  const heapSlopeKbPerMin =
    slope(samples.map((s) => s.t), samples.map((s) => s.heapMb)) * 1024;
  const heapPeakMb = Math.max(...samples.map((s) => s.heapMb)) - baseline;
  const longTasksPerMin = longTaskCount / MINUTES;
  const driftP95 = quantile(drift, 0.95);
  const driftMax = drift.length ? Math.max(...drift) : 0;
  const cpuSeconds = (samples.at(-1)?.taskDurationS ?? 0) - (samples[0]?.taskDurationS ?? 0);

  const checks = [
    {
      name: 'Crecimiento del heap (fuga de memoria)',
      value: `${heapSlopeKbPerMin.toFixed(1)} KB/min`,
      budget: `< ${BUDGET.heapSlopeKbPerMin} KB/min`,
      pass: heapSlopeKbPerMin < BUDGET.heapSlopeKbPerMin,
    },
    {
      name: 'Pico de heap sobre la línea base',
      value: `${heapPeakMb.toFixed(2)} MB`,
      budget: `< ${BUDGET.heapPeakMb} MB`,
      pass: heapPeakMb < BUDGET.heapPeakMb,
    },
    {
      name: 'Latencia p95 de procesado de lista',
      value: `${Number(stats.latencyP95 || 0).toFixed(2)} ms`,
      budget: `< ${BUDGET.latencyP95Ms} ms`,
      pass: Number(stats.latencyP95 || 0) < BUDGET.latencyP95Ms,
    },
    {
      name: 'Tareas largas en el hilo principal',
      value: `${longTasksPerMin.toFixed(2)}/min`,
      budget: `< ${BUDGET.longTasksPerMin}/min`,
      pass: longTasksPerMin < BUDGET.longTasksPerMin,
    },
  ];

  const report = {
    generatedAt: new Date().toISOString(),
    durationMinutes: MINUTES,
    sampleIntervalSeconds: INTERVAL_S,
    heap: {
      baselineMb: Number(baseline.toFixed(3)),
      peakDeltaMb: Number(heapPeakMb.toFixed(3)),
      slopeKbPerMin: Number(heapSlopeKbPerMin.toFixed(2)),
      samples: samples.map((s) => ({ minute: Number(s.t.toFixed(2)), heapMb: Number(s.heapMb.toFixed(3)) })),
    },
    eventLoop: {
      longTasks: longTaskCount,
      longTasksPerMinute: Number(longTasksPerMin.toFixed(3)),
      longestTaskMs: Number(longTaskMax.toFixed(2)),
      timerDriftP95Ms: Number(driftP95.toFixed(2)),
      timerDriftMaxMs: Number(driftMax.toFixed(2)),
    },
    cpu: { taskDurationSeconds: Number(cpuSeconds.toFixed(2)) },
    extension: stats,
    checks,
    pass: checks.every((c) => c.pass),
  };

  const reportsDir = resolve(root, 'reports');
  mkdirSync(reportsDir, { recursive: true });
  const outFile = resolve(reportsDir, 'perf-profile.json');
  writeFileSync(outFile, JSON.stringify(report, null, 2));

  console.log('=== Perfil de rendimiento ===\n');
  for (const check of checks) {
    console.log(`${check.pass ? '✓' : '✗'} ${check.name}`);
    console.log(`    medido: ${check.value}   presupuesto: ${check.budget}`);
  }
  console.log(`\nDeriva del event loop: p95 ${driftP95.toFixed(1)} ms, máx ${driftMax.toFixed(1)} ms`);
  console.log(`CPU acumulada del renderizador: ${cpuSeconds.toFixed(2)} s en ${MINUTES} min`);
  console.log(`Listas procesadas por la extensión: ${stats.playlists ?? 0}`);
  console.log(`Anuncios interceptados: ${stats.adsBlocked ?? 0}`);
  console.log(`\nInforme: ${relative(root, outFile)}\n`);

  process.exit(report.pass ? 0 : 1);
}

/**
 * Lee las estadísticas acumuladas desde el storage de la extensión.
 * @param {import('puppeteer').Browser} browser
 * @returns {Promise<Record<string, number|string>>}
 */
async function readExtensionStats(browser) {
  const target = browser
    .targets()
    .find((t) => t.url().startsWith('chrome-extension://') && t.type() === 'service_worker');
  if (!target) return {};
  const id = new URL(target.url()).host;
  const page = await browser.newPage();
  try {
    await page.goto(`chrome-extension://${id}/ui/popup.html`, { waitUntil: 'domcontentloaded' });
    return await page.evaluate(
      () => new Promise((r) => chrome.storage.local.get({ stats: {} }, (items) => r(items.stats))),
    );
  } catch {
    return {};
  } finally {
    await page.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(2);
});
