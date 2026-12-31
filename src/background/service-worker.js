/**
 * Service worker (MV3).
 *
 * Deliberadamente pasivo: no mantiene temporizadores, no hace polling y no
 * conserva estado en memoria entre activaciones. Todo el estado vive en
 * `chrome.storage.local`, de modo que el worker puede ser suspendido por el
 * navegador en cualquier momento sin pérdida de datos y sin consumir RAM
 * mientras no hay actividad.
 */

import { MSG, COUNTERS } from '../core/constants.js';
import { DIAG_LIMITS, PAGE_ID, appendStored, emptyStored, normalizeStored, sanitizeEvents } from '../core/diag.js';

const DEFAULT_STATE = {
  enabled: true,
  blockTelemetry: false,
  /** Modo diagnóstico: apagado por defecto; solo lo cambia el popup. */
  diagnostics: false,
  stats: {
    ...Object.fromEntries(COUNTERS.map((k) => [k, 0])),
    latencyP95: 0,
    mode: 'passthrough',
    since: 0,
  },
};

const ADS_RULESET = 'ads';
const TELEMETRY_RULESET = 'telemetry';

/**
 * `storage.local` solo para contextos de confianza (el service worker y el
 * popup): los content scripts reciben la configuración por mensajes
 * (S1, incremento 10). Donde no existe `setAccessLevel` (Firefox), no cambia
 * nada: el puente ya no lee `storage`.
 */
async function restrictStorage() {
  try {
    if (typeof chrome.storage.local.setAccessLevel === 'function') {
      await chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
    }
  } catch {
    /* sin soporte: el puente tampoco lo usa */
  }
}
void restrictStorage();

/** Configuración que ven los puentes: solo el interruptor y el diagnóstico. */
async function bridgeConfig() {
  const { enabled, diagnostics } = await chrome.storage.local.get({ enabled: true, diagnostics: false });
  return { enabled: enabled !== false, diagnostics: diagnostics === true };
}

/**
 * Avisa a los puentes de las pestañas de Twitch de que la configuración cambió.
 * `tabs.query` filtra por URL gracias a los permisos de host (sin `tabs`).
 */
async function broadcastConfig() {
  try {
    const config = await bridgeConfig();
    // En el build E2E, también el servidor simulado (en producción, vacío).
    const url = E2E_ORIGIN ? ['https://*.twitch.tv/*', `${E2E_ORIGIN}/*`] : ['https://*.twitch.tv/*'];
    const tabs = await chrome.tabs.query({ url });
    for (const tab of tabs) {
      if (typeof tab.id !== 'number') continue;
      try {
        const sent = chrome.tabs.sendMessage(tab.id, { type: MSG.RUNTIME_CONFIG, ...config });
        if (sent && typeof sent.catch === 'function') sent.catch(() => {});
      } catch {
        /* esa pestaña no tiene puente */
      }
    }
  } catch {
    /* una pestaña sin puente o sin la API: la verá al recargar */
  }
}

chrome.runtime.onInstalled.addListener(async () => {
  const current = await chrome.storage.local.get(DEFAULT_STATE);
  if (!current.stats.since) current.stats = { ...DEFAULT_STATE.stats, since: Date.now() };
  await chrome.storage.local.set(current);
  await syncRulesets(current);
});

chrome.runtime.onStartup.addListener(async () => {
  const current = await chrome.storage.local.get(DEFAULT_STATE);
  await syncRulesets(current);
});

/**
 * Sincroniza los conjuntos de reglas DNR con el estado del interruptor.
 *
 * El conjunto `ads` sigue al interruptor principal. Esto no es cosmético: si al
 * desactivar el filtro se siguieran bloqueando los dominios de anuncios, el
 * usuario creería tener la extensión apagada mientras sigue alterando la carga
 * de la página, y cualquier comparación "con filtro / sin filtro" quedaría
 * viciada.
 *
 * El conjunto `telemetry` es opcional y está deshabilitado por defecto:
 * bloquearlo no hace falta para eliminar los anuncios y algunos usuarios
 * prefieren no alterar la analítica del canal que ven.
 *
 * @param {{enabled:boolean, blockTelemetry:boolean}} state
 */
async function syncRulesets(state) {
  const desired = {
    [ADS_RULESET]: state.enabled !== false,
    [TELEMETRY_RULESET]: state.enabled !== false && state.blockTelemetry === true,
  };
  try {
    const active = await chrome.declarativeNetRequest.getEnabledRulesets();
    const enableRulesetIds = [];
    const disableRulesetIds = [];
    for (const [id, shouldBeOn] of Object.entries(desired)) {
      const isOn = active.includes(id);
      if (shouldBeOn && !isOn) enableRulesetIds.push(id);
      if (!shouldBeOn && isOn) disableRulesetIds.push(id);
    }
    if (enableRulesetIds.length === 0 && disableRulesetIds.length === 0) return;
    await chrome.declarativeNetRequest.updateEnabledRulesets({ enableRulesetIds, disableRulesetIds });
  } catch {
    /* la API no está disponible en algunos canales de Firefox: degradación suave */
  }
}

/**
 * @param {Record<string, number|string>} delta
 */
async function accumulate(delta) {
  const { stats } = await chrome.storage.local.get({ stats: DEFAULT_STATE.stats });
  const next = { ...stats };
  for (const key of COUNTERS) {
    const value = delta[key];
    if (typeof value === 'number') next[key] = (next[key] || 0) + value;
  }
  if (typeof delta.latencyP95 === 'number' && delta.latencyP95 > 0) next.latencyP95 = delta.latencyP95;
  if (typeof delta.mode === 'string') next.mode = delta.mode;
  if (!next.since) next.since = Date.now();
  await chrome.storage.local.set({ stats: next });
  await updateBadge(next.adsBlocked);
}

/**
 * @param {number} count
 */
async function updateBadge(count) {
  const text = count > 999 ? '999+' : count > 0 ? String(count) : '';
  try {
    await chrome.action.setBadgeBackgroundColor({ color: '#9147ff' });
    await chrome.action.setBadgeText({ text });
  } catch {
    /* la acción puede no existir durante la desinstalación */
  }
}

/**
 * Las escrituras del diagnóstico van en fila: dos pestañas que envían a la vez
 * no se pisan el registro (leer, añadir y guardar no es atómico).
 */
let diagQueue = Promise.resolve();
const enqueue = (fn) => {
  diagQueue = diagQueue.then(fn, fn).catch(() => {});
  return diagQueue;
};

/**
 * Un lote del puente: solo con el diagnóstico encendido, revalidado entero y
 * con la página por ordinal (el identificador aleatorio del puente no se
 * exporta).
 * @param {unknown} payload
 */
async function storeDiag(payload) {
  if (!payload || typeof payload !== 'object' || typeof payload.page !== 'string' || !PAGE_ID.test(payload.page)) return;
  const nowMin = Math.floor(Date.now() / 60000);
  const startMin = payload.startMin;
  if (!Number.isInteger(startMin) || startMin > nowMin + 1 || startMin < nowMin - 30 * 24 * 60) return;
  const events = sanitizeEvents(payload.events);
  if (events.length === 0) return;
  const { diagnostics } = await chrome.storage.local.get({ diagnostics: false });
  if (diagnostics !== true) return;
  const record = await readRecord();
  const pages = record.pages;
  let ordinal = pages[payload.page];
  if (!Number.isInteger(ordinal)) {
    ordinal = record.next++;
    pages[payload.page] = ordinal;
    const ids = Object.keys(pages);
    if (ids.length > DIAG_LIMITS.PAGES) for (const id of ids.slice(0, ids.length - DIAG_LIMITS.PAGES)) delete pages[id];
  }
  appendStored(record.stored, { pageOrdinal: ordinal, startMin, events });
  await diagStore.put(record);
}

/**
 * Dónde vive el registro: IndexedDB del service worker. En `storage.local`,
 * cada lote reescribía hasta 1 MB y `storage.onChanged` se lo entregaba (valor
 * viejo y nuevo) a cada puente de cada marco de Twitch, en su hilo principal.
 * Sin IndexedDB (las pruebas unitarias), `storage.local`.
 */
const diagStore = typeof indexedDB !== 'undefined' ? idbStore() : localStore();

function idbStore() {
  let opening = null;
  const open = () => {
    opening ??= new Promise((resolve, reject) => {
      const req = indexedDB.open('ttv-diagnostico', 1);
      req.onupgradeneeded = () => req.result.createObjectStore('registro');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => {
        opening = null;
        reject(req.error);
      };
    });
    return opening;
  };
  const run = async (mode, fn) => {
    const db = await open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('registro', mode);
      const req = fn(tx.objectStore('registro'));
      tx.oncomplete = () => resolve(req.result);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  };
  return {
    get: () => run('readonly', (s) => s.get('diag')),
    put: (value) => run('readwrite', (s) => s.put(value, 'diag')),
  };
}

function localStore() {
  return {
    get: async () => (await chrome.storage.local.get({ diag: null })).diag,
    put: (value) => chrome.storage.local.set({ diag: value }),
  };
}

/** El registro normalizado, con el mapa de páginas a ordinal (que no se exporta). */
async function readRecord() {
  let raw = null;
  try {
    raw = await diagStore.get();
  } catch {
    raw = null;
  }
  const pages = {};
  if (raw && raw.pages && typeof raw.pages === 'object') {
    for (const [id, n] of Object.entries(raw.pages)) if (PAGE_ID.test(id) && Number.isInteger(n) && n > 0) pages[id] = n;
  }
  const next = raw && Number.isInteger(raw.next) && raw.next > 0 ? raw.next : 1;
  return { stored: normalizeStored(raw && raw.stored), pages, next };
}

/**
 * Mensaje de una página de la propia extensión (el popup, también abierto en
 * una pestaña), no de un content script: el de un content script lleva la URL
 * de la página de Twitch.
 */
function fromExtensionPage(sender) {
  return typeof sender.url === 'string' && sender.url.startsWith(chrome.runtime.getURL(''));
}

/* global __E2E_LIST_ORIGIN__ */
/**
 * Origen del servidor simulado, solo en el build E2E (`rollup.config.mjs`; en
 * producción queda vacío). Nunca es configurable en ejecución.
 */
const E2E_ORIGIN = typeof __E2E_LIST_ORIGIN__ !== 'undefined' ? __E2E_LIST_ORIGIN__ : '';

/** Mensaje del puente en una pestaña de twitch.tv por https. */
function fromTwitchContent(sender) {
  if (!sender.tab || typeof sender.url !== 'string') return false;
  try {
    const { protocol, hostname, origin } = new URL(sender.url);
    if (E2E_ORIGIN !== '' && origin === E2E_ORIGIN) return true;
    return protocol === 'https:' && (hostname === 'twitch.tv' || hostname.endsWith('.twitch.tv'));
  } catch {
    return false;
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  // Frontera de confianza: las métricas y el diagnóstico, solo de nuestros
  // content scripts en twitch.tv; todo lo demás (estado, interruptor,
  // estadísticas y diagnóstico), solo de páginas de la propia extensión.
  const fromOwnExtension = sender.id === chrome.runtime.id;
  if (!fromOwnExtension || !message || typeof message.type !== 'string') return undefined;

  if (message.type === MSG.RUNTIME_METRICS) {
    if (fromTwitchContent(sender)) void accumulate(message.payload || {});
    return undefined;
  }
  if (message.type === MSG.RUNTIME_DIAG) {
    if (fromTwitchContent(sender)) void enqueue(() => storeDiag(message.payload));
    return undefined;
  }
  if (message.type === MSG.RUNTIME_GET_CONFIG) {
    if (!fromTwitchContent(sender)) return undefined;
    void bridgeConfig().then(sendResponse);
    return true;
  }
  if (!fromExtensionPage(sender)) return undefined;

  switch (message.type) {
    case MSG.RUNTIME_GET_STATE:
      void chrome.storage.local.get(DEFAULT_STATE).then(sendResponse);
      return true; // respuesta asíncrona

    case MSG.RUNTIME_SET_ENABLED: {
      const patch = {};
      if (typeof message.enabled === 'boolean') patch.enabled = message.enabled;
      if (typeof message.blockTelemetry === 'boolean') patch.blockTelemetry = message.blockTelemetry;
      void chrome.storage.local
        .set(patch)
        .then(() => chrome.storage.local.get(DEFAULT_STATE))
        .then(async (state) => {
          await syncRulesets(state);
          if (!state.enabled) await updateBadge(0);
          await broadcastConfig();
          sendResponse(state);
        });
      return true;
    }

    case MSG.RUNTIME_RESET_STATS:
      void chrome.storage.local
        .set({ stats: { ...DEFAULT_STATE.stats, since: Date.now() } })
        .then(() => updateBadge(0))
        .then(() => sendResponse({ ok: true }));
      return true;

    case MSG.RUNTIME_SET_DIAG:
      if (typeof message.on !== 'boolean') return undefined;
      void enqueue(() => chrome.storage.local.set({ diagnostics: message.on }))
        .then(broadcastConfig)
        .then(() => sendResponse({ ok: true }));
      return true;

    case MSG.RUNTIME_GET_DIAG:
      void enqueue(async () => {
        const record = await readRecord();
        // El popup, mientras está abierto, solo pide el recuento.
        if (message.summary === true) {
          sendResponse({ events: record.stored.events.length });
          return;
        }
        const { stats } = await chrome.storage.local.get({ stats: DEFAULT_STATE.stats });
        sendResponse({ diag: record.stored, stats });
      });
      return true;

    case MSG.RUNTIME_CLEAR_DIAG:
      void enqueue(async () => {
        let ok = true;
        try {
          await diagStore.put({ stored: emptyStored(), pages: {}, next: 1 });
        } catch {
          ok = false;
        }
        sendResponse({ ok });
      });
      return true;

    default:
      return undefined;
  }
});
