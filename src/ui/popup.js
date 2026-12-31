/**
 * Lógica del popup.
 *
 * Nota de seguridad: todo el texto se escribe con `textContent`. No hay ni una
 * sola asignación a `innerHTML` en la extensión, de modo que ningún dato
 * proveniente de la página puede convertirse en marcado (XSS en la UI de la
 * extensión, que corre con privilegios elevados).
 */

import { MSG } from '../core/constants.js';
import { buildExport } from '../core/diag.js';

const MODE_LABEL = {
  passthrough: 'Sin anuncios',
  backup: 'Señal limpia',
  strip: 'Recortando',
};

/** @param {string} id */
const $ = (id) => document.getElementById(id);

/**
 * @param {{enabled:boolean, blockTelemetry:boolean, stats:Record<string,number|string>}} state
 */
function render(state) {
  $('enabled').checked = state.enabled !== false;
  $('blockTelemetry').checked = state.blockTelemetry === true;
  $('diagnostics').checked = state.diagnostics === true;

  const stats = state.stats || {};
  $('adsBlocked').textContent = String(stats.adsBlocked || 0);
  $('segmentsReplaced').textContent = String(stats.segmentsReplaced || 0);
  $('segmentsRemoved').textContent = String(stats.segmentsRemoved || 0);
  $('backupHits').textContent = String(stats.backupHits || 0);
  // Diagnóstico clave: veces que no se pudo producir una lista segura y se
  // devolvió el original con publicidad. Si esto sube, el anuncio se vio. Se
  // resalta en cuanto deja de ser cero porque es el dato que hay que reportar.
  const failOpen = Number(stats.failOpen || 0);
  $('failOpen').textContent = String(failOpen);
  $('failOpen').dataset.warn = failOpen > 0 ? 'true' : 'false';
  $('playlists').textContent = String(stats.playlists || 0);
  $('latencyP95').textContent = `${Number(stats.latencyP95 || 0).toFixed(1)} ms`;

  const status = $('status');
  if (state.enabled === false) {
    status.dataset.state = 'off';
    status.textContent = 'Desactivado';
  } else {
    const mode = MODE_LABEL[stats.mode] ? stats.mode : 'passthrough';
    status.dataset.state = mode;
    status.textContent = MODE_LABEL[mode];
  }

  $('since').textContent = stats.since
    ? `desde ${new Date(Number(stats.since)).toLocaleDateString()}`
    : '';
}

/**
 * @param {object} message
 * @returns {Promise<any>}
 */
function send(message) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(message, (response) => {
      void chrome.runtime.lastError;
      resolve(response);
    });
  });
}

async function refresh() {
  const state = await send({ type: MSG.RUNTIME_GET_STATE });
  if (state) render(state);
  const got = await send({ type: MSG.RUNTIME_GET_DIAG, summary: true });
  const events = got && Number.isInteger(got.events) ? got.events : 0;
  $('diagCount').textContent = events > 0 ? `Lleva ${events} eventos.` : '';
}

/** Navegador y versión mayor, sin el user agent completo. */
function browserInfo() {
  if ('brave' in navigator) return { browser: 'brave', major: chromiumMajor() };
  const ff = /Firefox\/(\d+)/.exec(navigator.userAgent);
  if (ff) return { browser: 'firefox', major: Number(ff[1]) };
  return { browser: 'chrome', major: chromiumMajor() };
}

function chromiumMajor() {
  const brand = navigator.userAgentData?.brands?.find((b) => b.brand === 'Chromium');
  const v = Number(brand ? brand.version : /Chrome\/(\d+)/.exec(navigator.userAgent)?.[1]);
  return Number.isInteger(v) ? v : null;
}

/** Descarga el diagnóstico como JSON (Blob y enlace: sin el permiso `downloads`). */
async function exportDiag() {
  const got = await send({ type: MSG.RUNTIME_GET_DIAG });
  if (!got || !got.diag) return;
  const manifest = chrome.runtime.getManifest();
  const { browser, major } = browserInfo();
  const now = new Date();
  const data = buildExport(got.diag, {
    version: manifest.version_name || manifest.version,
    browser,
    browserMajor: major,
    loggedIn: $('diagLoggedIn').checked,
    browserGuard: $('diagGuard').checked,
    exportedMin: Math.floor(now.getTime() / 60000),
    stats: got.stats,
  });
  const pad = (n) => String(n).padStart(2, '0');
  const name = `ttv-diagnostico-${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}.json`;
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 1)], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

$('diagnostics').addEventListener('change', async (event) => {
  await send({ type: MSG.RUNTIME_SET_DIAG, on: event.target.checked });
  await refresh();
});

$('diagExport').addEventListener('click', () => void exportDiag());

$('diagClear').addEventListener('click', async () => {
  await send({ type: MSG.RUNTIME_CLEAR_DIAG });
  await refresh();
});

$('enabled').addEventListener('change', async (event) => {
  const state = await send({ type: MSG.RUNTIME_SET_ENABLED, enabled: event.target.checked });
  if (state) render(state);
});

$('blockTelemetry').addEventListener('change', async (event) => {
  const state = await send({
    type: MSG.RUNTIME_SET_ENABLED,
    blockTelemetry: event.target.checked,
  });
  if (state) render(state);
});

$('reset').addEventListener('click', async () => {
  await send({ type: MSG.RUNTIME_RESET_STATS });
  await refresh();
});

// Refresco mientras el popup está abierto; el intervalo muere con el documento.
const timer = setInterval(refresh, 2000);
window.addEventListener('pagehide', () => clearInterval(timer), { once: true });

void refresh();
