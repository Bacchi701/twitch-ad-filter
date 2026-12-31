/**
 * Content script en el mundo AISLADO.
 *
 * Único puente entre la página (mundo MAIN, sin acceso a `chrome.*`) y el
 * service worker. Actúa como frontera de confianza: valida y normaliza todo lo
 * que llega antes de reenviarlo.
 *
 * Desde el incremento 10 no escucha la ventana:
 *  - en `document_start` crea el canal de control y lo entrega al mundo MAIN
 *    (con el token del build; su escucha en captura lo detiene antes que la
 *    página);
 *  - por ese canal recibe el puerto privado de cada worker, y por los puertos
 *    envía la configuración y recibe métricas y diagnóstico;
 *  - la configuración la pide al service worker y la recibe de él por
 *    mensajes, sin leer `storage` (que queda solo para contextos de confianza).
 */

import { CONTROL_MSG, MSG, COUNTERS } from '../core/constants.js';
import { DIAG_LIMITS, UI_DETECTORS, sanitizeEvent } from '../core/diag.js';

/** Acumulador de métricas: se envía agregado, no por evento (menos IPC). */
const pending = {
  ...Object.fromEntries(COUNTERS.map((k) => [k, 0])),
  latencyP95: 0,
  mode: 'passthrough',
};
let dirty = false;

const NUMERIC_KEYS = COUNTERS;

const VALID_MODES = new Set(['passthrough', 'backup', 'strip']);

/**
 * Saneado estricto: solo se aceptan números finitos y un `mode` de la lista
 * blanca. Todo lo demás se descarta en silencio.
 * @param {unknown} raw
 * @returns {boolean} true si se aceptó algo.
 */
function absorb(raw) {
  if (!raw || typeof raw !== 'object') return false;
  let accepted = false;
  for (const key of NUMERIC_KEYS) {
    const value = raw[key];
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0 && value < 1e6) {
      pending[key] += value;
      accepted = true;
    }
  }
  const p95 = raw.latencyP95;
  if (typeof p95 === 'number' && Number.isFinite(p95) && p95 >= 0 && p95 < 60000) {
    pending.latencyP95 = Math.max(pending.latencyP95, p95);
    accepted = true;
  }
  if (typeof raw.mode === 'string' && VALID_MODES.has(raw.mode)) {
    pending.mode = raw.mode;
    accepted = true;
  }
  return accepted;
}

/* -------------------------------------------------------------------------- */
/* Canal de control y puertos de los workers                                  */
/* -------------------------------------------------------------------------- */

/** Puertos de los workers vivos (acotado: los más antiguos se cierran). */
const workerPorts = [];
const MAX_WORKER_PORTS = 16;

const control = new MessageChannel();
control.port1.onmessage = (event) => {
  const data = event.data;
  const port = event.ports && event.ports[0];
  if (!port) return;
  const w = data && data.worker;
  if (typeof w !== 'number' || !Number.isInteger(w) || w < 1 || w > 999) {
    port.close();
    return;
  }
  port.onmessage = (e) => onWorkerMessage(w, e.data);
  workerPorts.push(port);
  if (workerPorts.length > MAX_WORKER_PORTS) workerPorts.shift().close();
  if (configKnown) port.postMessage({ [MSG.CONFIG]: { enabled: enabledNow, diag: diagOn } });
};
try {
  window.postMessage({ [CONTROL_MSG]: true }, location.origin, [control.port2]);
} catch {
  // Un marco de origen opaco (iframe con sandbox) no admite su origen como
  // destino: ese marco sigue sin canal, con el filtro encendido.
}

/** Lo que manda un worker por su puerto. */
function onWorkerMessage(w, data) {
  if (!data || typeof data !== 'object') return;
  if (Object.hasOwn(data, MSG.METRICS)) {
    if (absorb(data[MSG.METRICS])) dirty = true;
  } else if (Object.hasOwn(data, MSG.DIAG) && diagOn) {
    absorbDiag(w, data[MSG.DIAG]);
  }
}

/* -------------------------------------------------------------------------- */
/* Diagnóstico: apagado por defecto; sin coste mientras lo está        */
/* -------------------------------------------------------------------------- */

/** Solo lo enciende el popup (lo comunica el service worker): la página no puede. */
let diagOn = false;
const pageStart = performance.now();
const startMin = Math.floor(Date.now() / 60000);
const pageId = Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, '0')).join('');
/** @type {Object[]} */
let diagPending = [];
/** Lo único que puede venir de los workers; lo del DOM lo construye el puente. */
const WORKER_KINDS = new Set(['ms', 'st', 'ps', 'c', 'al', 'vm']);

const sinceStart = () => Math.max(0, Math.round(performance.now() - pageStart));

function pushDiag(ev) {
  const clean = sanitizeEvent(ev);
  if (!clean) return;
  diagPending.push(clean);
  if (diagPending.length > DIAG_LIMITS.WORKER_RING) diagPending.shift();
}

/**
 * Lote de un worker: cada evento trae el reloj del worker y el lote, el «ahora»
 * de ese reloj, así que se sitúa en el reloj de la página sin fiarse de nada
 * más. Todo pasa por el esquema; lo demás se descarta.
 */
function absorbDiag(w, payload) {
  if (!payload || typeof payload !== 'object' || !Array.isArray(payload.events)) return;
  const workerNow = payload.now;
  if (typeof workerNow !== 'number' || !Number.isInteger(workerNow) || workerNow < 0) return;
  if (typeof w !== 'number' || !Number.isInteger(w) || w < 1 || w > 999) return;
  const at = sinceStart();
  for (const raw of payload.events.slice(0, DIAG_LIMITS.BATCH)) {
    if (!raw || typeof raw !== 'object' || !WORKER_KINDS.has(raw.e) || typeof raw.t !== 'number') continue;
    const t = Math.round(at - (workerNow - raw.t));
    if (!(t >= 0 && t <= at)) continue;
    pushDiag({ ...raw, t, w });
  }
}

/**
 * Tope de eventos del `<video>` por volcado (5 s). En directo se vio una ráfaga
 * de 349 pares waiting/pause en 1,2 s que desalojaba del registro pendiente
 * los eventos de los workers; con el tope, la ráfaga queda en su principio.
 */
const VIDEO_EVENTS_PER_FLUSH = 40;
let videoEventsThisFlush = 0;

const MEDIA_EVENTS = ['waiting', 'stalled', 'playing', 'pause', 'emptied', 'error', 'seeking'];

/** Detectores del DOM y del vídeo: solo leen; no guardan textos ni escriben en la página. */
const detectors = (() => {
  let installed = false;
  let observer = null;
  let checkTimer = null;
  let tickTimer = null;
  let lastTick = 0;
  const uiState = Object.fromEntries(Object.keys(UI_DETECTORS).map((k) => [k, false]));
  let frozenSince = null;
  let lastVideoTime = null;
  let lastVideoAt = 0;

  const onMedia = (event) => {
    if (!(event.target instanceof HTMLVideoElement) || videoEventsThisFlush >= VIDEO_EVENTS_PER_FLUSH) return;
    videoEventsThisFlush++;
    pushDiag({ e: 'v', t: sinceStart(), ev: event.type });
  };
  const onVisibility = () => pushDiag({ e: 'vis', t: sinceStart(), on: document.visibilityState === 'visible' });

  function checkUi() {
    checkTimer = null;
    for (const [k, selector] of Object.entries(UI_DETECTORS)) {
      const on = document.querySelector(selector) !== null;
      if (on !== uiState[k]) {
        uiState[k] = on;
        pushDiag({ e: 'ui', t: sinceStart(), k, on });
      }
    }
  }

  /** Cada segundo: vídeo que no avanza sin estar en pausa, y el perro guardián. */
  function tick() {
    const at = performance.now();
    if (lastTick && at - lastTick > 3000) pushDiag({ e: 'wd', t: sinceStart(), gap: Math.round(at - lastTick) });
    lastTick = at;
    const video = document.querySelector('video');
    const time = video && !video.paused && !video.ended ? video.currentTime : null;
    if (time !== null && lastVideoTime !== null && Math.abs(time - lastVideoTime) < 0.1) {
      if (frozenSince === null && at - lastVideoAt >= 2000) {
        frozenSince = lastVideoAt;
        pushDiag({ e: 'fz', t: sinceStart(), on: true });
      }
      return;
    }
    if (frozenSince !== null) pushDiag({ e: 'fz', t: sinceStart(), on: false, dur: Math.round(at - frozenSince) });
    frozenSince = null;
    lastVideoTime = time;
    lastVideoAt = at;
  }

  return {
    install() {
      if (installed) return;
      installed = true;
      // Los eventos de medios no burbujean, pero pasan por la captura del documento.
      for (const type of MEDIA_EVENTS) document.addEventListener(type, onMedia, true);
      document.addEventListener('visibilitychange', onVisibility);
      observer = new MutationObserver(() => {
        if (checkTimer === null) checkTimer = setTimeout(checkUi, 500);
      });
      observer.observe(document.documentElement, { childList: true, subtree: true });
      lastTick = 0;
      tickTimer = setInterval(tick, 1000);
      checkUi();
    },
    uninstall() {
      if (!installed) return;
      installed = false;
      for (const type of MEDIA_EVENTS) document.removeEventListener(type, onMedia, true);
      document.removeEventListener('visibilitychange', onVisibility);
      observer.disconnect();
      observer = null;
      if (checkTimer !== null) clearTimeout(checkTimer);
      checkTimer = null;
      clearInterval(tickTimer);
      tickTimer = null;
      frozenSince = null;
      lastVideoTime = null;
      // Al volver a encender, se parte de cero (sin un `ui on:false` huérfano).
      for (const k of Object.keys(uiState)) uiState[k] = false;
    },
  };
})();

function setDiag(on) {
  diagOn = on === true;
  try {
    if (diagOn) detectors.install();
    else detectors.uninstall();
  } catch {
    // Los detectores nunca impiden que la configuración llegue al mundo MAIN.
    diagOn = false;
  }
  if (!diagOn) diagPending = [];
}

function flushDiag() {
  videoEventsThisFlush = 0;
  if (!diagOn || diagPending.length === 0) return;
  const events = diagPending.splice(0, DIAG_LIMITS.BATCH);
  try {
    chrome.runtime.sendMessage({ type: MSG.RUNTIME_DIAG, payload: { page: pageId, startMin, events } }, () => {
      void chrome.runtime.lastError;
    });
  } catch {
    /* contexto de extensión invalidado tras una recarga: se ignora */
  }
}

/**
 * Envía las métricas acumuladas. Un único `sendMessage` cada 5 s mantiene el
 * service worker inactivo la mayor parte del tiempo.
 */
function flush() {
  flushDiag();
  if (!dirty) return;
  dirty = false;
  const snapshot = { ...pending };
  for (const key of NUMERIC_KEYS) pending[key] = 0;
  pending.latencyP95 = 0;
  try {
    chrome.runtime.sendMessage({ type: MSG.RUNTIME_METRICS, payload: snapshot }, () => {
      // Se consume `lastError` explícitamente: si el service worker está
      // dormido o la extensión se recargó, no debe emitirse ruido en consola.
      void chrome.runtime.lastError;
    });
  } catch {
    /* contexto de extensión invalidado tras una recarga: se ignora */
  }
}

const flushTimer = setInterval(flush, 5000);

window.addEventListener(
  'pagehide',
  () => {
    clearInterval(flushTimer);
    flush();
  },
  { once: true },
);

/* -------------------------------------------------------------------------- */
/* Configuración (del service worker, nunca de la página)                      */
/* -------------------------------------------------------------------------- */

let enabledNow = true;
/** Hasta tener la configuración, los workers siguen con los valores seguros. */
let configKnown = false;

/** Propaga la configuración al mundo MAIN y a cada worker, por los canales privados. */
function applyConfig(cfg) {
  if (!cfg || typeof cfg !== 'object' || typeof cfg.enabled !== 'boolean' || typeof cfg.diagnostics !== 'boolean') return;
  enabledNow = cfg.enabled;
  setDiag(cfg.diagnostics);
  configKnown = true;
  const message = { [MSG.CONFIG]: { enabled: enabledNow, diag: diagOn } };
  control.port1.postMessage(message);
  for (const port of workerPorts) port.postMessage(message);
}

try {
  chrome.runtime.sendMessage({ type: MSG.RUNTIME_GET_CONFIG }, (cfg) => {
    void chrome.runtime.lastError;
    applyConfig(cfg);
  });
} catch {
  /* contexto de extensión invalidado tras una recarga: valores seguros */
}

chrome.runtime.onMessage.addListener((message, sender) => {
  // Solo del service worker de esta extensión (sin pestaña).
  if (sender.id !== chrome.runtime.id || sender.tab || !message || message.type !== MSG.RUNTIME_CONFIG) return;
  applyConfig(message);
});
