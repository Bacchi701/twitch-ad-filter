/**
 * Incremento 6a: línea temporal (`out = g + K` y
 * `out = local + Kloc` por épocas, identidades por `out`, anclas por URL) y la
 * autocomprobación en ejecución (`src/core/invariants.js`).
 */

import { createTimeline, createAnchors, clash, MAX_ANCHORS, MAX_IDENTITIES } from '../../src/core/timeline.js';
import { checkWindow } from '../../src/core/invariants.js';

describe('timeline: épocas', () => {
  test('out = g + K por g y out = local + Kloc por posición local', () => {
    const t = createTimeline();
    expect(t.epoch).toBeNull();
    const g = t.open('g', 0);
    expect(t.outOf(g, { g: 1000, local: 3 })).toBe(1000);
    const local = t.open('local', -1800);
    expect(t.epoch).toBe(local);
    expect(t.outOf(local, { g: null, local: 1900 })).toBe(100);
    expect(t.last('g')).toBe(g);
    expect(t.last('local')).toBe(local);
    expect(local.id).toBeGreaterThan(g.id);
  });

  test('sin base o con un out negativo no hay out', () => {
    const t = createTimeline();
    const g = t.open('g', -5000);
    expect(t.outOf(g, { g: null, local: 1 })).toBeNull();
    expect(t.outOf(g, { g: 10, local: null })).toBeNull();
  });

  test('rechaza manera u offset inválidos', () => {
    const t = createTimeline();
    expect(() => t.open('x', 0)).toThrow(TypeError);
    expect(() => t.open('g', 1.5)).toThrow(RangeError);
    expect(() => t.open('g', Number.MAX_SAFE_INTEGER + 2)).toThrow(RangeError);
  });
});

describe('timeline: identidad por out (I4: el mismo out es el mismo contenido)', () => {
  test('clash: directo con g frente a directo de site sin g no se compara; un anuncio solo es igual a sí mismo', () => {
    expect(clash('g:1', 'g:1')).toBe(false);
    expect(clash('g:1', 'g:2')).toBe(true);
    expect(clash('g:1', 'l:7')).toBe(false);
    expect(clash('l:7', 'g:1')).toBe(false);
    expect(clash('a:7', 'g:1')).toBe(true);
    expect(clash('a:7', 'a:7')).toBe(false);
    expect(clash('l:7', 'a:7')).toBe(true);
  });

  test('remember y conflicts', () => {
    const t = createTimeline();
    expect(t.remember(10, 'g:100')).toBe(true);
    expect(t.remember(10, 'g:100')).toBe(true);
    expect(t.remember(10, 'g:101')).toBe(false);
    expect(t.identity(10)).toBe('g:100');
    expect(t.conflicts(10, 'a:5')).toBe(true);
    expect(t.conflicts(10, 'l:5')).toBe(false);
    expect(t.conflicts(11, 'a:5')).toBe(false);
  });

  test('acotada: descarta la más antigua', () => {
    const t = createTimeline();
    for (let i = 0; i <= MAX_IDENTITIES; i++) t.remember(i, `g:${i}`);
    expect(t.identity(0)).toBeUndefined();
    expect(t.identity(MAX_IDENTITIES)).toBe(`g:${MAX_IDENTITIES}`);
  });
});

describe('anclas por URL de lista', () => {
  test('guarda una copia, sustituye y descarta la más antigua al llenarse', () => {
    const a = createAnchors();
    const anchor = { lastOut: 5, ds: 0, dsOn: false, localOffset: 0, head: 1 };
    a.set('u0', anchor);
    anchor.lastOut = 99;
    expect(a.get('u0').lastOut).toBe(5);
    a.set('u0', { ...anchor, lastOut: 6 });
    expect(a.get('u0').lastOut).toBe(6);
    for (let i = 1; i <= MAX_ANCHORS; i++) a.set(`u${i}`, anchor);
    expect(a.size).toBe(MAX_ANCHORS);
    expect(a.get('u0')).toBeNull();
    a.set('', anchor);
    expect(a.get('')).toBeNull();
  });
});

describe('autocomprobación (checkWindow)', () => {
  const entry = (out, extra = {}) => ({ out, key: `g:${out + 1000}`, disc: false, ad: false, duration: 2, ...extra });
  const win = (entries, extra = {}) => ({ entries, ds: 0, dsOn: false, at: 0, ...extra });
  const range = (a, b, extra) => Array.from({ length: b - a + 1 }, (_, i) => entry(a + i, extra));

  test('una ventana que avanza al ritmo del reloj no viola nada', () => {
    expect(checkWindow(null, win(range(0, 14)), { allowAds: false, built: true })).toEqual([]);
    expect(checkWindow(win(range(0, 14)), win(range(1, 15), { at: 2 }), { allowAds: false, built: true })).toEqual([]);
  });

  test('vacía, no consecutiva y anuncio nuevo fuera de fail-open', () => {
    expect(checkWindow(null, win([]), { allowAds: false, built: true })).toEqual(['vacia']);
    expect(checkWindow(null, win([entry(0), entry(2)]), { allowAds: false, built: true })).toEqual(['consecutivas']);
    const ad = [entry(0), entry(1, { ad: true, key: 'a:1' })];
    expect(checkWindow(null, win(ad), { allowAds: false, built: false })).toEqual(['I7']);
    expect(checkWindow(null, win(ad), { allowAds: true, built: false })).toEqual([]);
    // Un anuncio ya publicado que sigue en la ventana no es nuevo.
    expect(checkWindow(win(ad), win([...ad, entry(2)], { at: 2 }), { allowAds: false, built: false })).toEqual([]);
  });

  test('(d) monotonía y contenido; (a) cabeza en ventanas construidas', () => {
    const prev = win(range(5, 19));
    expect(checkWindow(prev, win(range(4, 19), { at: 2 }), { allowAds: false, built: false })).toEqual(['d.monotonia']);
    const changed = range(5, 19).map((e) => (e.out === 10 ? { ...e, key: 'g:1' } : e));
    expect(checkWindow(prev, win(changed, { at: 2 }), { allowAds: false, built: false })).toEqual(['d.contenido']);
    // Salen 3 segmentos (6 s) en 0,1 s: más que el tiempo más la mayor duración.
    expect(checkWindow(prev, win(range(8, 22), { at: 0.1 }), { allowAds: false, built: true })).toEqual(['a.cabeza']);
    expect(checkWindow(prev, win(range(8, 22), { at: 0.1 }), { allowAds: false, built: false })).toEqual([]);
  });

  test("(d') con DS en las dos: el cc no cambia y la DS sube solo por lo que sale", () => {
    const withDisc = range(0, 4).map((e) => (e.out === 2 ? { ...e, disc: true } : e));
    const prev = win(withDisc, { dsOn: true });
    // La DISCONTINUITY desaparece sin salir: cambia el cc de los out 2-4.
    expect(checkWindow(prev, win(range(0, 4), { dsOn: true, at: 2 }), { allowAds: false, built: false })).toEqual(['d-prima.cc']);
    // Sale el out 2 con su DISCONTINUITY: la DS tiene que subir (si no, cambia también el cc).
    const after = range(3, 5);
    expect(checkWindow(prev, win(after, { dsOn: true, at: 10 }), { allowAds: false, built: false })).toEqual(['d-prima.cc', 'd-prima.ds']);
    expect(checkWindow(prev, win(after, { dsOn: true, ds: 1, at: 10 }), { allowAds: false, built: false })).toEqual([]);
    // Sin DS (la lista de Twitch tal cual), no se exige.
    expect(checkWindow(win(withDisc), win(range(0, 4), { at: 2 }), { allowAds: false, built: false })).toEqual([]);
  });
});
