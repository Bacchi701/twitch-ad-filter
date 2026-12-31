/**
 * Service worker (incremento 11; §5 de los requisitos, S1/F8 del plan): quién puede
 * pedir qué, y el registro del diagnóstico.
 *
 *  - Los mensajes privilegiados (estado, interruptor, estadísticas y
 *    diagnóstico) solo se atienden desde páginas de la propia extensión: un
 *    content script en twitch.tv no puede ni leerlos ni cambiarlos.
 *  - Las métricas y los lotes del diagnóstico, solo desde content scripts en
 *    twitch.tv por https, y los lotes solo con el diagnóstico encendido.
 *  - El lote se revalida entero y la página va por ordinal.
 */

import { MSG } from '../../src/core/constants.js';

const EXT = 'chrome-extension://abcdefghijklmnop/';
const POPUP = { id: 'yo', url: `${EXT}ui/popup.html` };
const POPUP_TAB = { id: 'yo', url: `${EXT}ui/popup.html`, tab: { id: 3 } };
const TWITCH = { id: 'yo', url: 'https://www.twitch.tv/alguien', tab: { id: 1 } };

/** chrome.* falso, con storage en memoria. */
function fakeChrome() {
  const data = {};
  const listeners = [];
  const accessLevels = [];
  const sent = [];
  const queries = [];
  const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
  return {
    data,
    listeners,
    accessLevels,
    sent,
    queries,
    tabs: {
      async query(q) {
        queries.push(q);
        return [{ id: 1 }, { id: 2 }, {}];
      },
      sendMessage(id, message) {
        sent.push([id, message]);
        return id === 2 ? Promise.reject(new Error('sin puente')) : Promise.resolve();
      },
    },
    runtime: {
      id: 'yo',
      getURL: (p) => `${EXT}${p}`,
      onMessage: { addListener: (fn) => listeners.push(fn) },
      onInstalled: { addListener: () => {} },
      onStartup: { addListener: () => {} },
    },
    storage: {
      local: {
        async get(defaults) {
          const out = {};
          for (const [k, v] of Object.entries(defaults)) out[k] = k in data ? clone(data[k]) : clone(v);
          return out;
        },
        async set(patch) {
          for (const [k, v] of Object.entries(patch)) data[k] = clone(v);
        },
        async setAccessLevel(o) {
          accessLevels.push(o);
        },
      },
    },
    declarativeNetRequest: { getEnabledRulesets: async () => [], updateEnabledRulesets: async () => {} },
    action: { setBadgeBackgroundColor: async () => {}, setBadgeText: async () => {} },
  };
}

const chromeFake = fakeChrome();
globalThis.chrome = chromeFake;
await import('../../src/background/service-worker.js');

/** Envía un mensaje y devuelve la respuesta, o `undefined` si no se atiende. */
function send(message, sender) {
  return new Promise((resolve) => {
    const keep = chromeFake.listeners[0](message, sender, resolve);
    if (keep !== true) resolve(undefined);
  });
}

/** Deja correr la fila de escrituras del diagnóstico. */
async function drain() {
  for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
}

const batch = (page, events, startMin = Math.floor(Date.now() / 60000)) => ({ type: MSG.RUNTIME_DIAG, payload: { page, startMin, events } });
const PAGE_A = '0123456789abcdef';
const PAGE_B = 'fedcba9876543210';

beforeEach(() => {
  for (const k of Object.keys(chromeFake.data)) delete chromeFake.data[k];
  chromeFake.sent.length = 0;
});

describe('configuración para los puentes', () => {
  test('storage.local queda solo para contextos de confianza', () => {
    expect(chromeFake.accessLevels).toEqual([{ accessLevel: 'TRUSTED_CONTEXTS' }]);
  });

  test('GET_CONFIG: solo desde twitch.tv, y solo el interruptor y el diagnóstico', async () => {
    chromeFake.data.enabled = false;
    chromeFake.data.stats = { adsBlocked: 3 };
    expect(await send({ type: MSG.RUNTIME_GET_CONFIG }, TWITCH)).toEqual({ enabled: false, diagnostics: false });
    expect(await send({ type: MSG.RUNTIME_GET_CONFIG }, { ...TWITCH, url: 'https://evil.example/x' })).toBeUndefined();
    expect(await send({ type: MSG.RUNTIME_GET_CONFIG }, { ...TWITCH, url: 'http://www.twitch.tv/x' })).toBeUndefined();
  });

  test('al cambiar el interruptor o el diagnóstico, avisa a las pestañas de twitch.tv', async () => {
    await send({ type: MSG.RUNTIME_SET_DIAG, on: true }, POPUP);
    expect(chromeFake.queries.at(-1)).toEqual({ url: ['https://*.twitch.tv/*'] });
    expect(chromeFake.sent).toEqual([
      [1, { type: MSG.RUNTIME_CONFIG, enabled: true, diagnostics: true }],
      [2, { type: MSG.RUNTIME_CONFIG, enabled: true, diagnostics: true }],
    ]);
    chromeFake.sent.length = 0;
    await send({ type: MSG.RUNTIME_SET_ENABLED, enabled: false }, POPUP);
    expect(chromeFake.sent.map(([, m]) => m.enabled)).toEqual([false, false]);
  });
});

describe('mensajes privilegiados', () => {
  test.each([
    [{ type: MSG.RUNTIME_GET_STATE }],
    [{ type: MSG.RUNTIME_SET_ENABLED, enabled: false }],
    [{ type: MSG.RUNTIME_RESET_STATS }],
    [{ type: MSG.RUNTIME_SET_DIAG, on: true }],
    [{ type: MSG.RUNTIME_GET_DIAG }],
    [{ type: MSG.RUNTIME_CLEAR_DIAG }],
  ])('un content script de twitch.tv no puede: %j', async (message) => {
    expect(await send(message, TWITCH)).toBeUndefined();
    await drain();
    expect(chromeFake.data).toEqual({});
  });

  test('otra extensión no puede', async () => {
    expect(await send({ type: MSG.RUNTIME_SET_DIAG, on: true }, { ...POPUP, id: 'otra' })).toBeUndefined();
    await drain();
    expect(chromeFake.data).toEqual({});
  });

  test.each([
    ['el popup', POPUP],
    ['el popup abierto en una pestaña', POPUP_TAB],
  ])('%s sí puede', async (_, sender) => {
    expect(await send({ type: MSG.RUNTIME_SET_DIAG, on: true }, sender)).toEqual({ ok: true });
    expect(chromeFake.data.diagnostics).toBe(true);
    expect((await send({ type: MSG.RUNTIME_GET_STATE }, sender)).diagnostics).toBe(true);
    expect(await send({ type: MSG.RUNTIME_SET_ENABLED, enabled: false }, sender)).toMatchObject({ enabled: false });
  });

  test('SET_DIAG sin booleano no cambia nada', async () => {
    expect(await send({ type: MSG.RUNTIME_SET_DIAG, on: 'sí' }, POPUP)).toBeUndefined();
    expect(chromeFake.data.diagnostics).toBeUndefined();
  });
});

describe('lotes del diagnóstico', () => {
  const vis = (t) => ({ e: 'vis', t, on: true });

  test('con el diagnóstico apagado (por defecto) no se guarda nada', async () => {
    await send(batch(PAGE_A, [vis(1)]), TWITCH);
    await drain();
    expect(chromeFake.data.diag).toBeUndefined();
  });

  test('encendido: se guarda revalidado, con la página por ordinal', async () => {
    await send({ type: MSG.RUNTIME_SET_DIAG, on: true }, POPUP);
    await send(batch(PAGE_A, [vis(1), { e: 'mal', t: 1 }, { e: 'v', t: 2, ev: 'waiting', url: 'https://usher.ttvnw.net/x' }]), TWITCH);
    await send(batch(PAGE_B, [vis(3)]), TWITCH);
    await send(batch(PAGE_A, [vis(4)]), TWITCH);
    await drain();
    const got = await send({ type: MSG.RUNTIME_GET_DIAG }, POPUP);
    expect(got.diag.events).toEqual([
      { pg: 1, e: 'vis', t: 1, on: true },
      { pg: 1, e: 'v', t: 2, ev: 'waiting' },
      { pg: 2, e: 'vis', t: 3, on: true },
      { pg: 1, e: 'vis', t: 4, on: true },
    ]);
    expect(got.diag.pages.map((p) => p.n)).toEqual([1, 2]);
    expect(JSON.stringify(got)).not.toContain(PAGE_A);
  });

  test('el popup puede pedir solo el recuento', async () => {
    await send({ type: MSG.RUNTIME_SET_DIAG, on: true }, POPUP);
    await send(batch(PAGE_A, [vis(1), vis(2)]), TWITCH);
    await drain();
    expect(await send({ type: MSG.RUNTIME_GET_DIAG, summary: true }, POPUP)).toEqual({ events: 2 });
  });

  test('borrar vacía el registro y reinicia los ordinales', async () => {
    await send({ type: MSG.RUNTIME_SET_DIAG, on: true }, POPUP);
    await send(batch(PAGE_A, [vis(1)]), TWITCH);
    await drain();
    expect(await send({ type: MSG.RUNTIME_CLEAR_DIAG }, POPUP)).toEqual({ ok: true });
    await send(batch(PAGE_B, [vis(2)]), TWITCH);
    await drain();
    const got = await send({ type: MSG.RUNTIME_GET_DIAG }, POPUP);
    expect(got.diag.events).toEqual([{ pg: 1, e: 'vis', t: 2, on: true }]);
  });

  test.each([
    ['otro sitio', { ...TWITCH, url: 'https://twitch.tv.example.com/x' }],
    ['twitch por http', { ...TWITCH, url: 'http://www.twitch.tv/x' }],
    ['sin pestaña', { id: 'yo', url: 'https://www.twitch.tv/x' }],
    ['el popup', POPUP],
  ])('se rechaza desde %s', async (_, sender) => {
    await send({ type: MSG.RUNTIME_SET_DIAG, on: true }, POPUP);
    await send(batch(PAGE_A, [vis(1)]), sender);
    await drain();
    expect(chromeFake.data.diag).toBeUndefined();
  });

  test.each([
    ['identificador de página raro', batch('https://x', [{ e: 'vis', t: 1, on: true }])],
    ['minuto de inicio en el futuro', batch(PAGE_A, [{ e: 'vis', t: 1, on: true }], Math.floor(Date.now() / 60000) + 10)],
    ['minuto de inicio con decimales', batch(PAGE_A, [{ e: 'vis', t: 1, on: true }], 1.5)],
    ['sin eventos válidos', batch(PAGE_A, [{ e: 'nada', t: 1 }])],
    ['sin carga', { type: MSG.RUNTIME_DIAG }],
  ])('se descarta un lote con %s', async (_, message) => {
    await send({ type: MSG.RUNTIME_SET_DIAG, on: true }, POPUP);
    await send(message, TWITCH);
    await drain();
    expect(chromeFake.data.diag).toBeUndefined();
  });

  test('dos lotes a la vez no se pisan (sin la fila de escrituras se pierde uno)', async () => {
    await send({ type: MSG.RUNTIME_SET_DIAG, on: true }, POPUP);
    await Promise.all([send(batch(PAGE_A, [vis(1)]), TWITCH), send(batch(PAGE_B, [vis(2)]), TWITCH)]);
    await drain();
    const got = await send({ type: MSG.RUNTIME_GET_DIAG }, POPUP);
    expect(got.diag.events).toHaveLength(2);
  });
});

describe('métricas', () => {
  test('solo desde content scripts de twitch.tv', async () => {
    await send({ type: MSG.RUNTIME_METRICS, payload: { playlists: 3 } }, { ...TWITCH, url: 'https://evil.example/x' });
    await drain();
    expect(chromeFake.data.stats).toBeUndefined();
    await send({ type: MSG.RUNTIME_METRICS, payload: { playlists: 3 } }, TWITCH);
    await drain();
    expect(chromeFake.data.stats.playlists).toBe(3);
  });
});
