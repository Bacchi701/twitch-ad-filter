/**
 * Incremento 11: esquema, topes y exportación del
 * modo diagnóstico (`src/core/diag.js`).
 *
 *  - Cada tipo de evento acepta solo sus campos, con tipos y rangos; nada de
 *    texto libre: un campo de más se cae y un valor fuera de la lista blanca
 *    descarta el evento.
 *  - El registro guardado tiene topes de eventos, de pausas y de tamaño
 *    (FIFO), y los resúmenes de pausa sobreviven al FIFO de eventos.
 *  - La exportación no lleva nada que no haya pasado por el esquema.
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { REASON } from '../../src/core/alt-source.js';
import { FAILOPEN_WHY as SESSION_FAILOPEN_WHY } from '../../src/core/session.js';
import {
  COUNTER_NAMES,
  DIAG_LIMITS,
  FAILOPEN_WHY,
  PAGE_ID,
  appendStored,
  buildExport,
  describeVariantForDiag,
  emptyStored,
  normalizeStored,
  sanitizeEvent,
  sanitizeEvents,
} from '../../src/core/diag.js';

const SRC = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src', 'core');

describe('sanitizeEvent', () => {
  test.each([
    [{ e: 'ms', t: 10, w: 1, s: 1, n: 5 }],
    [{ e: 'st', t: 10, w: 1, s: 1, to: 'SUBSTITUTE' }],
    [{ e: 'st', t: 10, w: 2, s: 3, to: 'DISABLED' }],
    [{ e: 'ps', t: 10, w: 1, s: 1, p: 2, dur: 30000, fo: false, ex: false, lists: 15 }],
    [{ e: 'c', t: 10, w: 1, k: { pauses: 1, 'violation:d-prima.cc': 2, 'alt:tiempo': 3, altGql: 1 } }],
    [{ e: 'v', t: 10, ev: 'waiting' }],
    [{ e: 'fz', t: 10, on: true }],
    [{ e: 'fz', t: 10, on: false, dur: 4200 }],
    [{ e: 'ui', t: 10, k: 'ad-label', on: true }],
    [{ e: 'vis', t: 10, on: false }],
    [{ e: 'wd', t: 10, gap: 8000 }],
  ])('acepta %j tal cual', (ev) => {
    expect(sanitizeEvent(ev)).toEqual(ev);
  });

  test('los campos de más se caen', () => {
    const ev = sanitizeEvent({ e: 'v', t: 1, ev: 'pause', url: 'https://usher.ttvnw.net/x', channel: 'alguien' });
    expect(ev).toEqual({ e: 'v', t: 1, ev: 'pause' });
  });

  test.each([
    ['tipo desconocido', { e: 'url', t: 1 }],
    ['sin tiempo', { e: 'vis', on: true }],
    ['tiempo negativo', { e: 'vis', t: -1, on: true }],
    ['tiempo con decimales', { e: 'vis', t: 1.5, on: true }],
    ['tiempo enorme', { e: 'vis', t: DIAG_LIMITS.MAX_MS + 1, on: true }],
    ['estado desconocido', { e: 'st', t: 1, s: 1, to: 'https://x' }],
    ['evento de vídeo desconocido', { e: 'v', t: 1, ev: 'timeupdate' }],
    ['detector desconocido', { e: 'ui', t: 1, k: 'canal', on: true }],
    ['booleano como texto', { e: 'vis', t: 1, on: 'true' }],
    ['worker fuera de rango', { e: 'vis', t: 1, w: 1000, on: true }],
    ['contador con URL', { e: 'c', t: 1, k: { 'https://usher.ttvnw.net': 1 } }],
    ['contador con espacios', { e: 'c', t: 1, k: { 'a b': 1 } }],
    ['contador con texto', { e: 'c', t: 1, k: { pauses: 'uno' } }],
    ['contador a cero', { e: 'c', t: 1, k: { pauses: 0 } }],
    ['contadores vacíos', { e: 'c', t: 1, k: {} }],
    ['contadores como lista', { e: 'c', t: 1, k: [1] }],
    ['pausa sin fallo abierto', { e: 'ps', t: 1, s: 1, p: 1, dur: 1, ex: false, lists: 1 }],
    ['congelado sin duración al acabar', { e: 'fz', t: 1, on: false }],
    ['lista', [{ e: 'vis', t: 1, on: true }]],
    ['nulo', null],
  ])('descarta: %s', (_, ev) => {
    expect(sanitizeEvent(ev)).toBeNull();
  });
});

describe('variantes y emparejamiento', () => {
  const D1080 = { f: 'h264', w: 1920, h: 1080, r: 60 };
  const D1440 = { f: 'h265', w: 2560, h: 1440, r: 60 };

  test.each([
    [{ e: 'ms', t: 10, w: 1, s: 1, n: 6, v: [D1440, D1080, { f: 'audio', w: 0, h: 0, r: 0 }] }],
    [{ e: 'al', t: 10, w: 1, ty: 'embed', v: [D1080, { f: 'h264', w: 1280, h: 720, r: 60 }] }],
    [{ e: 'vm', t: 10, w: 1, s: 1, v: D1080, ok: true, ty: 'popout' }],
    [{ e: 'vm', t: 10, w: 1, s: 1, v: D1440, ok: false, why: 'familia', ty: 'embed' }],
    [{ e: 'vm', t: 10, w: 1, s: 1, v: { f: 'sin-codecs', w: 0, h: 0, r: 0 }, ok: false, why: 'sin-describir' }],
  ])('acepta %j tal cual', (ev) => {
    expect(sanitizeEvent(ev)).toEqual(ev);
  });

  test('los campos de más de una variante se caen', () => {
    expect(sanitizeEvent({ e: 'vm', t: 1, s: 1, v: { ...D1080, id: '1080p60', url: 'https://x' }, ok: true })).toEqual({ e: 'vm', t: 1, s: 1, v: D1080, ok: true });
    expect(sanitizeEvent({ e: 'vm', t: 1, s: 1, v: D1080, ok: true, why: 'familia' })).toEqual({ e: 'vm', t: 1, s: 1, v: D1080, ok: true });
  });

  test.each([
    ['familia desconocida', { e: 'vm', t: 1, s: 1, v: { ...D1080, f: 'https://x' }, ok: true }],
    ['alto con decimales', { e: 'vm', t: 1, s: 1, v: { ...D1080, h: 1080.5 }, ok: true }],
    ['alto enorme', { e: 'vm', t: 1, s: 1, v: { ...D1080, h: 99999 }, ok: true }],
    ['fps negativo', { e: 'vm', t: 1, s: 1, v: { ...D1080, r: -1 }, ok: true }],
    ['sin motivo', { e: 'vm', t: 1, s: 1, v: D1080, ok: false }],
    ['motivo desconocido', { e: 'vm', t: 1, s: 1, v: D1080, ok: false, why: 'canal' }],
    ['tipo de alternativa desconocido', { e: 'vm', t: 1, s: 1, v: D1080, ok: true, ty: 'site' }],
    ['ok como texto', { e: 'vm', t: 1, s: 1, v: D1080, ok: 'true' }],
    ['variantes que no son lista', { e: 'ms', t: 1, s: 1, n: 1, v: D1080 }],
    ['una variante mala en la maestra', { e: 'ms', t: 1, s: 1, n: 2, v: [D1080, { f: 'h264', w: '1280', h: 720, r: 60 }] }],
    ['demasiadas variantes', { e: 'ms', t: 1, s: 1, n: 17, v: Array.from({ length: DIAG_LIMITS.VARIANTS + 1 }, () => D1080) }],
    ['escalera de un tipo desconocido', { e: 'al', t: 1, ty: 'site', v: [D1080] }],
    ['escalera sin variantes', { e: 'al', t: 1, ty: 'embed' }],
  ])('descarta: %s', (_, ev) => {
    expect(sanitizeEvent(ev)).toBeNull();
  });

  test('la lista de motivos es la misma que la del núcleo', () => {
    expect([...FAILOPEN_WHY]).toEqual([...SESSION_FAILOPEN_WHY]);
  });

  test('el motivo de un fallo abierto: solo de la lista y solo con fallo abierto', () => {
    const ps = { e: 'ps', t: 1, s: 1, p: 1, dur: 90000, lists: 37, ex: true };
    for (const why of ['sin-alternativa', 'espera', 'parada', 'vueltas', 'violacion', 'sin-ventana', 'otro']) {
      expect(sanitizeEvent({ ...ps, fo: true, why })).toEqual({ ...ps, fo: true, why });
    }
    expect(sanitizeEvent({ ...ps, fo: true })).toEqual({ ...ps, fo: true });
    expect(sanitizeEvent({ ...ps, fo: false, ex: false, why: 'parada' })).toEqual({ ...ps, fo: false, ex: false });
    expect(sanitizeEvent({ ...ps, fo: true, why: 'https://x' })).toBeNull();
    expect(sanitizeEvent({ ...ps, fo: true, why: 3 })).toBeNull();
  });

  test('describeVariantForDiag: familia, tamaño y fps redondeados, nada más', () => {
    expect(describeVariantForDiag({ codecs: 'avc1.64002A,mp4a.40.2', resolution: '1920x1080', frameRate: 60, id: '1080p60', url: 'https://x' })).toEqual(D1080);
    expect(describeVariantForDiag({ codecs: 'hev1.1.6.L150.90,mp4a.40.2', resolution: '2560x1440', frameRate: 59.94 })).toEqual(D1440);
    expect(describeVariantForDiag({ codecs: 'av01.0.08M.08', resolution: '1920x1080', frameRate: 30 })).toEqual({ f: 'av1', w: 1920, h: 1080, r: 30 });
    expect(describeVariantForDiag({ codecs: 'mp4a.40.2' })).toEqual({ f: 'audio', w: 0, h: 0, r: 0 });
    expect(describeVariantForDiag({ codecs: '', resolution: '1280x720', frameRate: 60 })).toEqual({ f: 'sin-codecs', w: 1280, h: 720, r: 60 });
    expect(describeVariantForDiag({ codecs: 'xyz.1', resolution: 'grande', frameRate: Infinity })).toEqual({ f: 'desconocido', w: 0, h: 0, r: 0 });
    expect(describeVariantForDiag({ codecs: 'avc1', resolution: '99999x99999', frameRate: 5000 })).toEqual({ f: 'h264', w: 0, h: 0, r: 0 });
    expect(describeVariantForDiag(null)).toEqual({ f: 'sin-codecs', w: 0, h: 0, r: 0 });
    for (const d of [D1080, D1440]) expect(sanitizeEvent({ e: 'vm', t: 1, s: 1, v: d, ok: true })).not.toBeNull();
  });
});

describe('contadores: solo nombres de la lista blanca (auditoría M1)', () => {
  test('un nombre con texto libre no llega al registro, aunque tenga la forma permitida', () => {
    const ev = sanitizeEvent({ e: 'c', t: 1, k: { 'login:canalficticio': 1, 'url:usher.ttvnw.net': 1, pauses: 2 } });
    expect(ev).toEqual({ e: 'c', t: 1, k: { pauses: 2 } });
    expect(sanitizeEvent({ e: 'c', t: 1, k: { 'tok:abcdef0123456789': 1 } })).toBeNull();
  });

  test('con todos los nombres de la lista cambiados a la vez, el evento se conserva entero (B4)', () => {
    const k = Object.fromEntries([...COUNTER_NAMES].map((n) => [n, 1]));
    expect(sanitizeEvent({ e: 'c', t: 1, k })).toEqual({ e: 'c', t: 1, k });
  });

  test('todos los contadores que puede emitir el núcleo están en la lista', () => {
    const src = (f) => readFileSync(join(SRC, f), 'utf8');
    const names = new Set();
    for (const f of ['session.js', 'core.js']) for (const m of src(f).matchAll(/count\('([^']+)'\)/g)) names.add(m[1]);
    for (const m of src('invariants.js').matchAll(/found\.add\('([^']+)'\)|found\.push\('([^']+)'\)/g)) names.add(`violation:${m[1] || m[2]}`);
    for (const m of src('session.js').matchAll(/\['(site-renumerada|reintento)'\]|found\.push\('([^']+)'\)/g)) names.add(`violation:${m[1] || m[2]}`);
    for (const reason of Object.values(REASON)) names.add(`alt:${reason}`);
    for (const n of ['altGql', 'altUsher', 'altLists']) names.add(n);
    expect(names.size).toBeGreaterThan(40);
    for (const name of names) expect([name, COUNTER_NAMES.has(name)]).toEqual([name, true]);
  });
});

describe('sanitizeEvents', () => {
  test('descarta los inválidos uno a uno y corta en el tope del lote', () => {
    const many = Array.from({ length: DIAG_LIMITS.BATCH + 50 }, (_, i) => (i % 2 ? { e: 'vis', t: i, on: true } : { e: 'nada', t: i }));
    const out = sanitizeEvents(many);
    expect(out).toHaveLength(DIAG_LIMITS.BATCH / 2);
    expect(out.every((e) => e.e === 'vis')).toBe(true);
    expect(sanitizeEvents('no')).toEqual([]);
  });
});

describe('registro guardado', () => {
  const vis = (t) => ({ e: 'vis', t, on: true });
  const pause = (t) => ({ e: 'ps', t, s: 1, p: t, dur: 1000, fo: false, ex: false, lists: 3 });

  test('FIFO de eventos con su tope; las pausas se guardan aparte y sobreviven', () => {
    const stored = emptyStored();
    appendStored(stored, { pageOrdinal: 1, startMin: 100, events: [pause(0)] });
    for (let i = 0; i < 5; i++) {
      appendStored(stored, { pageOrdinal: 1, startMin: 100, events: Array.from({ length: DIAG_LIMITS.BATCH }, (_, k) => vis(i * 1000 + k + 1)) });
    }
    for (let i = 0; i < 6; i++) appendStored(stored, { pageOrdinal: 2, startMin: 101, events: Array.from({ length: DIAG_LIMITS.BATCH }, (_, k) => vis(k)) });
    expect(stored.events.length).toBeLessThanOrEqual(DIAG_LIMITS.STORED);
    expect(stored.events.some((e) => e.e === 'ps')).toBe(false);
    expect(stored.pauses).toEqual([{ pg: 1, ...pause(0) }]);
    expect(stored.pages).toEqual([
      { n: 1, startMin: 100 },
      { n: 2, startMin: 101 },
    ]);
  });

  test('tope de pausas y de páginas', () => {
    const stored = emptyStored();
    for (let i = 0; i < DIAG_LIMITS.PAUSES + 10; i++) appendStored(stored, { pageOrdinal: i + 1, startMin: i, events: [pause(i)] });
    expect(stored.pauses).toHaveLength(DIAG_LIMITS.PAUSES);
    expect(stored.pauses[0].p).toBe(10);
    expect(stored.pages).toHaveLength(DIAG_LIMITS.PAGES);
  });

  test('tope de tamaño', () => {
    const stored = emptyStored();
    const big = { e: 'c', t: 1, k: Object.fromEntries([...COUNTER_NAMES].map((n) => [n, 999999])) };
    expect(sanitizeEvent(big)).not.toBeNull();
    for (let i = 0; i < 20; i++) appendStored(stored, { pageOrdinal: 1, startMin: 1, events: Array.from({ length: 100 }, () => big) });
    expect(JSON.stringify(stored).length).toBeLessThanOrEqual(DIAG_LIMITS.STORED_CHARS);
    expect(stored.events.length).toBeGreaterThan(0);
  });

  test('normalizeStored se queda solo con lo que valida', () => {
    const raw = {
      pages: [{ n: 1, startMin: 5, extra: 'x' }, { n: 'dos' }],
      events: [{ pg: 1, e: 'vis', t: 1, on: true, url: 'https://x' }, { pg: 1, e: 'mal', t: 1 }, { e: 'vis', t: 1, on: true }],
      pauses: 'no',
      otra: 1,
    };
    expect(normalizeStored(raw)).toEqual({ pages: [{ n: 1, startMin: 5 }], events: [{ pg: 1, e: 'vis', t: 1, on: true }], pauses: [] });
    expect(normalizeStored(null)).toEqual(emptyStored());
  });
});

describe('exportación', () => {
  test('lleva la meta de la lista blanca y el registro normalizado', () => {
    const stored = appendStored(emptyStored(), { pageOrdinal: 1, startMin: 9, events: [{ e: 'fz', t: 5, on: true }] });
    const out = buildExport(stored, {
      version: '1.0.0 beta',
      browser: 'brave',
      browserMajor: 155,
      loggedIn: true,
      browserGuard: false,
      exportedMin: 10,
      stats: { adsBlocked: 3, mode: 'backup', nombre: 'https://x', raro: {} },
    });
    expect(out).toEqual({
      // 2 desde el incremento 11b: el ordinal `s` es por sesión del núcleo, y
      // hay variantes (`ms.v`), escalera alternativa (`al`) y emparejamiento (`vm`).
      formato: 'ttv-diagnostico/2',
      version: '1.0.0 beta',
      navegador: 'brave',
      navegadorVersion: 155,
      sesionIniciada: true,
      browserGuard: false,
      exportadoMin: 10,
      estadisticas: { adsBlocked: 3, mode: 'backup' },
      pages: [{ n: 1, startMin: 9 }],
      events: [{ pg: 1, e: 'fz', t: 5, on: true }],
      pauses: [],
    });
    expect(buildExport(stored, { version: 'x', browser: 'edge', exportedMin: 1 }).navegador).toBe('otro');
  });

  test('los eventos salen ordenados por página y por tiempo (revisión, bajo 6)', () => {
    const stored = emptyStored();
    appendStored(stored, { pageOrdinal: 2, startMin: 1, events: [{ e: 'vis', t: 50, on: true }] });
    appendStored(stored, { pageOrdinal: 1, startMin: 1, events: [{ e: 'vis', t: 30, on: true }, { e: 'vis', t: 10, on: false }] });
    const out = buildExport(stored, { version: 'x', browser: 'chrome', exportedMin: 1 });
    expect(out.events.map((e) => [e.pg, e.t])).toEqual([
      [1, 10],
      [1, 30],
      [2, 50],
    ]);
  });

  test('las estadísticas no llevan la hora absoluta de la instalación (auditoría M2)', () => {
    const out = buildExport(emptyStored(), { version: 'x', browser: 'chrome', exportedMin: 1, stats: { since: 1761000000123, adsBlocked: 1, latencyP95: 3.5, mode: 'backup' } });
    expect(out.estadisticas).toEqual({ adsBlocked: 1, latencyP95: 3.5, mode: 'backup' });
  });

  test('el identificador de página son 16 hexadecimales', () => {
    expect(PAGE_ID.test('0123456789abcdef')).toBe(true);
    expect(PAGE_ID.test('https://twitch.tv')).toBe(false);
  });
});
