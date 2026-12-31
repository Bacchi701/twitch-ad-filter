#!/usr/bin/env node
/**
 * Agrega varios informes de `live-check.mjs` en una sola tabla de fiabilidad.
 *
 * Cada ejecución de `live-check` cubre una ventana temporal corta y unos pocos
 * canales; la publicidad es un evento poco frecuente, así que las conclusiones
 * solo tienen sentido sobre la unión de varios lotes.
 *
 * La métrica central es la **tasa de detección**: listas con marcadores de
 * anuncio que la extensión detectó, sobre las que Twitch sirvió realmente
 * (medidas en el cable por CDP, antes de cualquier reescritura nuestra).
 *
 * Uso:
 *   node scripts/aggregate-live.mjs reports/live-check-lote1.json reports/live-check-lote2.json
 *   node scripts/aggregate-live.mjs            (toma todos los reports/live-check*.json)
 */

import { readFileSync, readdirSync, writeFileSync, mkdirSync } from 'node:fs';
import { resolve, dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const reportsDir = resolve(root, 'reports');

let files = process.argv.slice(2);
if (files.length === 0) {
  // Solo lotes con el filtro activo: `control` (filtro apagado) y `baseline`
  // (sin extensión) miden otra cosa y no deben agregarse aquí.
  files = readdirSync(reportsDir)
    .filter(
      (f) =>
        f.startsWith('live-check') &&
        f.endsWith('.json') &&
        !f.includes('control') &&
        !f.includes('baseline'),
    )
    .map((f) => resolve(reportsDir, f));
}
if (files.length === 0) {
  console.error('No hay informes que agregar. Ejecuta antes: npm run live-check');
  process.exit(2);
}

/** @type {Array<any>} */
const runs = [];
for (const file of files) {
  try {
    const report = JSON.parse(readFileSync(file, 'utf8'));
    if (Array.isArray(report.results)) runs.push({ file, report });
  } catch {
    console.warn(`Omitido (ilegible): ${file}`);
  }
}

/** Observaciones por canal, deduplicadas: un canal puede salir en varios lotes. */
const perChannel = new Map();
let observedSeconds = 0;

for (const { report } of runs) {
  for (const r of report.results) {
    observedSeconds += r.seconds || 0;
    const prev = perChannel.get(r.channel) || {
      channel: r.channel,
      appearances: 0,
      seconds: 0,
      wirePlaylists: 0,
      wireAdPlaylists: 0,
      wireAdSegments: 0,
      adSegmentDownloads: 0,
      extPlaylists: 0,
      adsBlocked: 0,
      segmentsReplaced: 0,
      segmentsRemoved: 0,
      backupHits: 0,
      backupMisses: 0,
      blockedScreen: 0,
      frozen: 0,
      samples: 0,
      waiting: 0,
      stalled: 0,
      videoErrors: 0,
    };
    prev.appearances++;
    prev.seconds += r.seconds || 0;
    prev.wirePlaylists += r.wire?.playlists || 0;
    prev.wireAdPlaylists += r.wire?.adPlaylists || 0;
    prev.wireAdSegments += r.wire?.adSegments || 0;
    prev.adSegmentDownloads += r.leaks?.downloads || 0;
    prev.extPlaylists += r.extension?.playlists || 0;
    prev.adsBlocked += r.extension?.adsBlocked || 0;
    prev.segmentsReplaced += r.extension?.segmentsReplaced || 0;
    prev.segmentsRemoved += r.extension?.segmentsRemoved || 0;
    prev.backupHits += r.extension?.backupHits || 0;
    prev.backupMisses += r.extension?.backupMisses || 0;
    prev.blockedScreen += r.playback?.blockedScreenSamples || 0;
    prev.frozen += r.playback?.frozenSamples || 0;
    prev.samples += r.playback?.totalSamples || 0;
    prev.waiting += r.playback?.waiting || 0;
    prev.stalled += r.playback?.stalled || 0;
    prev.videoErrors += (r.playback?.videoErrors || []).length;
    perChannel.set(r.channel, prev);
  }
}

const channels = [...perChannel.values()].sort((a, b) => b.wireAdPlaylists - a.wireAdPlaylists);
const sum = (key) => channels.reduce((acc, c) => acc + c[key], 0);

const totals = {
  runs: runs.length,
  channels: channels.length,
  observations: channels.reduce((a, c) => a + c.appearances, 0),
  observedMinutes: Number((observedSeconds / 60).toFixed(1)),
  wirePlaylists: sum('wirePlaylists'),
  wireAdPlaylists: sum('wireAdPlaylists'),
  wireAdSegments: sum('wireAdSegments'),
  adSegmentDownloads: sum('adSegmentDownloads'),
  extPlaylists: sum('extPlaylists'),
  adsBlocked: sum('adsBlocked'),
  segmentsReplaced: sum('segmentsReplaced'),
  segmentsRemoved: sum('segmentsRemoved'),
  backupHits: sum('backupHits'),
  backupMisses: sum('backupMisses'),
  blockedScreen: sum('blockedScreen'),
  frozen: sum('frozen'),
  samples: sum('samples'),
  waiting: sum('waiting'),
  stalled: sum('stalled'),
  videoErrors: sum('videoErrors'),
};

const channelsWithAds = channels.filter((c) => c.wireAdPlaylists > 0);
const detectionRate = totals.wireAdPlaylists > 0 ? (totals.adsBlocked / totals.wireAdPlaylists) * 100 : null;
const backupRate =
  totals.backupHits + totals.backupMisses > 0
    ? (totals.backupHits / (totals.backupHits + totals.backupMisses)) * 100
    : null;

console.log('\n=== Fiabilidad agregada en twitch.tv real ===\n');
console.log(
  `  ${runs.length} lotes · ${channels.length} canales distintos · ` +
    `${totals.observations} observaciones · ${totals.observedMinutes} min de emisión\n`,
);

console.log('  canal               obs   cable  seg.anun  DESCARG  detect  sustit  recort  backup');
for (const c of channels) {
  const detect = c.wireAdPlaylists === 0 ? '—' : `${c.adsBlocked}/${c.wireAdPlaylists}`;
  console.log(
    `  ${c.channel.padEnd(18)} ${String(c.appearances).padStart(4)}` +
      ` ${String(c.wirePlaylists).padStart(7)}` +
      ` ${String(c.wireAdSegments).padStart(9)}` +
      ` ${String(c.adSegmentDownloads).padStart(8)}` +
      ` ${detect.padStart(7)}` +
      ` ${String(c.segmentsReplaced).padStart(7)}` +
      ` ${String(c.segmentsRemoved).padStart(7)}` +
      ` ${String(c.backupHits).padStart(7)}`,
  );
}

console.log('\n  Exposición a publicidad (verdad de referencia en el cable)');
console.log(`    Canales que sirvieron publicidad       : ${channelsWithAds.length} / ${channels.length}`);
console.log(`    Listas con marcadores de anuncio       : ${totals.wireAdPlaylists}`);
console.log(`    Segmentos de anuncio servidos por Twitch: ${totals.wireAdSegments}`);

console.log('\n  Respuesta de la extensión');
console.log(`    Bloques de anuncio detectados          : ${totals.adsBlocked}`);
console.log(
  `    SEGMENTOS DE ANUNCIO DESCARGADOS       : ${totals.adSegmentDownloads}` +
    `${totals.wireAdSegments > 0 ? ` de ${totals.wireAdSegments} servidos` : ''}`,
);
console.log(`    Segmentos sustituidos / recortados     : ${totals.segmentsReplaced} / ${totals.segmentsRemoved}`);
console.log(
  `    Uso de señal limpia (vs. recorte)      : ${
    backupRate === null ? 'n/d' : `${backupRate.toFixed(1)} % de aciertos de caché`
  }`,
);

console.log('\n  Salud de la reproducción');
console.log(`    Pantalla de bloqueo                    : ${totals.blockedScreen} / ${totals.samples} muestras`);
console.log(`    Vídeo congelado                        : ${totals.frozen} / ${totals.samples} muestras`);
console.log(`    Eventos waiting / stalled              : ${totals.waiting} / ${totals.stalled}`);
console.log(`    Errores del elemento <video>           : ${totals.videoErrors}`);

// Aviso metodológico: sin él, la cifra se puede sobreinterpretar.
console.log('\n  Notas de interpretación');
console.log('    · La métrica válida es "segmentos de anuncio descargados": cuenta');
console.log('      publicidad que el espectador habría visto. Cero es cero.');
console.log('    · "listas con anuncio en el cable" NO sirve de denominador para una');
console.log('      tasa de detección: incluye las listas de la señal alternativa que');
console.log('      pide el prefetch, que a veces también traen anuncios (eso es');
console.log('      justamente lo que provoca un backupMiss).');
console.log('    · La publicidad es un evento poco frecuente y no se puede forzar:');
console.log('      un número bajo de canales con anuncios limita la potencia de la');
console.log('      muestra, no indica un fallo del filtro.');

mkdirSync(reportsDir, { recursive: true });
const outFile = resolve(reportsDir, 'live-reliability.json');
writeFileSync(
  outFile,
  JSON.stringify(
    {
      generatedAt: new Date().toISOString(),
      sources: files.map((f) => relative(root, f)),
      totals,
      detectionRatePercent: detectionRate,
      backupHitRatePercent: backupRate,
      channels,
    },
    null,
    2,
  ),
);
console.log(`\n  Informe: ${relative(root, outFile)}\n`);
