/**
 * Incremento 6: el núcleo entero (`src/core/core.js`
 * y `session.js`) con fixtures reales y escenarios sintéticos.
 *
 *  - Series reales `tests/fixtures/twitch-seq-*`: los sondeos site como
 *    peticiones del reproductor y la alternativa reconstruida a la cadencia de
 *    un refresco cada 2 s (`helpers/core-walk.mjs`), con la comprobación de
 *    series (monotonía, URIs propias, nada de anuncio salvo fail-open, cada
 *    cambio de fuente con su DISCONTINUITY) y las etiquetas de verdad.
 *  - Escenarios sintéticos con la nomenclatura del replay, juzgados por el
 *    verificador independiente de §3.3 (`helpers/replay-invariants.mjs`).
 *  - Fachada: dos maestras del mismo canal, A → B → A y que nunca lance.
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { createCore, MAX_SESSIONS } from '../../src/core/core.js';
import { STATE, PAUSE_BUDGET_MS } from '../../src/core/session.js';
import { MAX_PLAYLIST_CHARS, MAX_PLAYLIST_LINES } from '../../src/core/m3u8.js';
import { createCoreReplayProcessor } from './helpers/core-replay.mjs';
import { runEvents, seriesScenario, checkSeries, adKeysOf, synthScenario, synthSite, synthEmbed, synthMaster } from './helpers/core-walk.mjs';
import { verifyReplay, summarize, readPlaylist } from './helpers/replay-invariants.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const fixture = (name) =>
  readFileSync(join(here, '..', 'fixtures', name), 'utf8')
    .split('\n')
    .filter((l) => !l.startsWith('# '))
    .join('\n');

/** Recorre una serie real con el núcleo y la comprueba. */
async function walkSeries(name, options) {
  const { scenario } = seriesScenario(name, options);
  const { responses } = await runEvents(scenario, createCoreReplayProcessor);
  return { responses, ...checkSeries(responses, { adKeys: adKeysOf(name) }) };
}

/** Recorre un escenario sintético; el verificador independiente lo juzga. */
async function walkSynth(options) {
  const { responses } = await runEvents(synthScenario(options), (env) => {
    const p = createCoreReplayProcessor(env);
    return { process: p.process, afterResponse: () => p.afterResponse() };
  });
  return { responses, violations: verifyReplay(responses), series: checkSeries(responses, { allowAds: options.alt === 'absent' || options.alt === 'poisoned' }) };
}

const empty = (summary) => Object.values(summary).every((steps) => steps.length === 0);
const titles = (responses) => responses.flatMap((r) => readPlaylist(r.text).segments.map((s) => s.title));

describe('series reales', () => {
  test('mid-roll de 4 pods: sin anuncio, dos cambios de fuente (site → alternativa → site), cada uno con su DISCONTINUITY', async () => {
    const { responses, violations, switches, discOuts } = await walkSeries('twitch-seq-midroll');
    expect(violations).toEqual([]);
    expect(titles(responses).every((t) => t === 'live')).toBe(true);
    expect(switches).toHaveLength(2);
    // La tercera DISCONTINUITY es el hueco de la serie: faltan los sondeos 031-048
    // de site y 019-030 de embed, y el núcleo lo declara en vez de inventarlo.
    expect(discOuts).toEqual([switches[0], expect.any(Number), switches[1]]);
    const states = responses.map((r) => r.extra);
    expect(states[0]).toBe(STATE.IDLE);
    expect(states.at(-1)).toBe(STATE.RECOVER);
    // Primera respuesta: la lista site tal cual (sesión sin pre-roll).
    expect(responses[0].text).toBe(responses[0].site);
  });

  test('mid-roll anunciado: en ARMED se quita el bloque de cola y la pausa entra sin anuncio', async () => {
    const { responses, violations, switches } = await walkSeries('twitch-seq-midroll-anunciado');
    expect(violations).toEqual([]);
    expect(responses.map((r) => r.extra)).toEqual([STATE.IDLE, STATE.IDLE, STATE.ARMED, STATE.SUBSTITUTE, STATE.SUBSTITUTE]);
    // site-036 trae el bloque (DATERANGE, DISCONTINUITY y una PREFETCH de anuncio).
    const armed = responses[2];
    expect(armed.site).toContain('twitch-stitched-ad');
    expect(armed.text).not.toContain('#EXT-X-DATERANGE:ID="stitched-ad');
    expect(armed.text).not.toContain('#EXT-X-DISCONTINUITY');
    expect(switches).toHaveLength(1);
  });

  test('LIVE-SEQUENCE:0 (pre-roll, 24 s de directo y mid-roll): misma pausa, ningún cambio de fuente', async () => {
    // §4.3: un solo cambio de fuente en total, de la alternativa a site tras el
    // mid-roll. La serie acaba en pleno mid-roll, así que ese cambio no se ve:
    // lo que sí se ve es que no hay alternativa → site → alternativa.
    const { responses, violations, discOuts } = await walkSeries('twitch-seq-live-seq-cero');
    expect(violations).toEqual([]);
    expect(discOuts).toEqual([]);
    expect(responses.map((r) => r.extra)).toEqual([STATE.SUBSTITUTE, STATE.SUBSTITUTE, STATE.SUBSTITUTE]);
    expect(titles(responses).every((t) => t === 'live')).toBe(true);
  });

  test('pre-roll real: sustituido desde la primera lista y un solo cambio de fuente al volver a site', async () => {
    const { responses, violations, switches } = await walkSeries('twitch-seq-preroll');
    expect(violations).toEqual([]);
    expect(switches).toHaveLength(1);
    expect(responses[0].text).not.toContain('#EXT-X-START');
    expect(readPlaylist(responses[0].text).segments.every((s) => s.uri.includes('REDACTED-embed-'))).toBe(true);
  });

  test.each([
    ['twitch-seq-prefetch-anuncio', null],
    ['twitch-seq-identidad-site-embed', 0],
    ['twitch-seq-midroll-desfase', 2],
    ['twitch-seq-midroll-disc-alternativa', 2],
  ])('%s: sin violaciones de la comprobación de series', async (name, expectedSwitches) => {
    const { scenario } = seriesScenario(name);
    const { responses } = await runEvents(scenario, createCoreReplayProcessor);
    let adKeys = new Set();
    try {
      adKeys = adKeysOf(name);
    } catch {
      // Las series sin etiquetas de verdad se juzgan por los títulos.
    }
    const res = checkSeries(responses, { adKeys });
    expect(res.violations).toEqual([]);
    if (expectedSwitches !== null) expect(res.switches).toHaveLength(expectedSwitches);
  });
});

describe('escenarios sintéticos, con el verificador independiente', () => {
  test('dos mid-rolls a menos de 30 s: la misma pausa, dos cambios de fuente (site → alternativa → site)', async () => {
    const { violations, series } = await walkSynth({ durationS: 200, ads: [{ fromS: 40, toS: 70 }, { fromS: 90, toS: 120 }] });
    expect(empty(summarize(violations))).toBe(true);
    expect(series.violations).toEqual([]);
    expect(series.switches).toHaveLength(2);
  });

  test('dos mid-rolls a más de 30 s: dos pausas, cuatro cambios', async () => {
    const { violations, series } = await walkSynth({ durationS: 240, ads: [{ fromS: 40, toS: 70 }, { fromS: 120, toS: 150 }] });
    expect(empty(summarize(violations))).toBe(true);
    expect(series.switches).toHaveLength(4);
  });

  test('pausa de 2 minutos: fluida y sin anuncio de principio a fin', async () => {
    const { responses, violations, series } = await walkSynth({ durationS: 240, ads: [{ fromS: 30, toS: 150 }] });
    expect(empty(summarize(violations))).toBe(true);
    expect(series.switches).toHaveLength(2);
    expect(responses.every((r) => r.at === r.t)).toBe(true);
  });

  test('fMP4 con MAP: cada segmento bajo el MAP de su propia fuente (c\'), nunca el del anuncio', async () => {
    const { responses, violations, series } = await walkSynth({ durationS: 120, fmp4: true, ads: [{ fromS: 0, toS: 30 }] });
    expect(empty(summarize(violations))).toBe(true);
    expect(series.switches).toHaveLength(1);
    for (const r of responses) {
      let map = null;
      for (const line of r.text.split('\n')) {
        if (line.startsWith('#EXT-X-MAP:')) map = /REDACTED-(site|embed)-[^-]+-(t|ad)/.exec(line);
        else if (line !== '' && !line.startsWith('#')) {
          const origin = /REDACTED-(site|embed)-/.exec(line)[1];
          expect([r.step, map?.[1], map?.[2]]).toEqual([r.step, origin, 't']);
        }
      }
    }
  });

  test('fMP4 con fixtures reales: el pre-roll en frío sale con el MAP y los segmentos de la alternativa', async () => {
    const site = fixture('twitch-media-preroll-stitched-fmp4.m3u8');
    const alt = fixture('twitch-media-clean-live-fmp4.m3u8');
    const { responses } = await runEvents(
      {
        masters: { site: synthMaster(['720p60']) },
        events: [
          { t: 1, kind: 'embed', variant: '720p60', text: alt },
          { t: 2, kind: 'site', variant: '720p60', text: site },
        ],
      },
      createCoreReplayProcessor,
    );
    const lines = responses[0].text.split('\n');
    const maps = lines.filter((l) => l.startsWith('#EXT-X-MAP:'));
    expect(maps).toEqual(alt.split('\n').filter((l) => l.startsWith('#EXT-X-MAP:')));
    expect(lines.findIndex((l) => l.startsWith('#EXT-X-MAP:'))).toBeLessThan(lines.findIndex((l) => l.startsWith('https://')));
    expect(readPlaylist(responses[0].text).segments.map((s) => s.uri)).toEqual(readPlaylist(alt).segments.map((s) => s.uri));
    expect(responses[0].text).not.toMatch(/#EXT-X-START|#EXT-X-DATERANGE|Amazon\|/);
  });

  test('cambio de calidad en plena pausa: la variante nueva solo usa sus fuentes', async () => {
    const { violations } = await walkSynth({
      durationS: 160,
      variants: ['360p30', '720p60'],
      variantAt: (t) => (t < 50 ? '360p30' : '720p60'),
      ads: [{ fromS: 40, toS: 80 }],
    });
    expect(empty(summarize(violations))).toBe(true);
  });

  test('pre-roll en frío con la alternativa a 0,6 s: espera con cargo al presupuesto y sustituye', async () => {
    const { responses, violations } = await walkSynth({ durationS: 80, ads: [{ fromS: 0, toS: 30 }], altFromS: 4.5 });
    expect(empty(summarize(violations))).toBe(true);
    expect(Math.round((responses[0].at - responses[0].t) * 1000)).toBe(600);
  });

  // Propiedades con semilla: cambios de calidad, retrasos de la alternativa y
  // pausas al azar, con la alternativa sana (retraso de menos de 2 s).
  const rng = (seed) => {
    let x = seed >>> 0 || 1;
    return () => {
      x ^= x << 13;
      x ^= x >>> 17;
      x ^= x << 5;
      return (x >>> 0) / 4294967296;
    };
  };
  const randomScenario = (seed, { maxLag = 1.9, poisonRate = 0 } = {}) => {
    const r = rng(seed);
    const variants = ['160p30', '360p30', '720p60'];
    const switches = [];
    for (let t = 0; t < 200; t += 5 + r() * 25) switches.push([t, variants[Math.floor(r() * 3)]]);
    const ads = [];
    let at = r() < 0.5 ? 0 : 10 + r() * 20;
    while (at < 160) {
      const len = 10 + Math.floor(r() * 6) * 10;
      ads.push({ fromS: Math.round(at / 2) * 2, toS: Math.round((at + len) / 2) * 2 });
      at += len + 10 + r() * 60;
    }
    return {
      durationS: 200,
      variants,
      variantAt: (t) => [...switches].reverse().find(([s]) => s <= t)[1],
      ads,
      altLagS: Math.round((0.1 + r() * (maxLag - 0.1)) * 100) / 100,
      alt: r() < poisonRate ? 'poisoned' : 'ok',
      requestEvery: Math.round((1.6 + r() * 0.8) * 100) / 100,
      startS: 3 + Math.round(r() * 2),
    };
  };

  test.each(Array.from({ length: 12 }, (_, i) => i + 1))('propiedad, semilla %i: alternativa sana → cero violaciones y ninguna espera pasa del presupuesto', async (seed) => {
    const { responses, violations, series } = await walkSynth(randomScenario(seed));
    expect(summarize(violations)).toEqual(Object.fromEntries(Object.keys(summarize([])).map((k) => [k, []])));
    expect(series.violations).toEqual([]);
    expect(Math.max(...responses.map((r) => r.at - r.t))).toBeLessThanOrEqual(PAUSE_BUDGET_MS / 1000 + 1e-9);
  });

  test.each(Array.from({ length: 8 }, (_, i) => i + 101))('propiedad del presupuesto, semilla %i: alternativa lenta o envenenada → nada espera más que el presupuesto, nada vacío, MEDIA-SEQUENCE monótona y URIs propias', async (seed) => {
    const { responses, violations } = await walkSynth(randomScenario(seed, { maxLag: 4, poisonRate: 0.3 }));
    expect(Math.max(...responses.map((r) => r.at - r.t))).toBeLessThanOrEqual(PAUSE_BUDGET_MS / 1000 + 1e-9);
    const hard = violations.filter((v) => v.invariant === 'c' || v.invariant === 'b' || (v.invariant === 'd' && v.clause !== 'contenido') || v.clause === 'vacia' || v.invariant === 'etiquetas');
    expect(hard).toEqual([]);
  });
});

describe('fail-open coherente', () => {
  test.each(['absent', 'poisoned'])('alternativa %s en frío: el anuncio se ve al agotarse la espera, sin congelar y con MEDIA-SEQUENCE monótona', async (alt) => {
    const { responses, violations } = await walkSynth({ durationS: 90, ads: [{ fromS: 0, toS: 30 }], alt });
    const first = responses[0];
    expect(first.at - first.t).toBeCloseTo(PAUSE_BUDGET_MS / 1000, 6);
    // La lista site con su numeración y su EXT-X-START: el pre-roll se ve.
    expect(readPlaylist(first.text).segments.map((s) => s.uri)).toEqual(readPlaylist(first.site).segments.map((s) => s.uri));
    expect(readPlaylist(first.text).mediaSequence).toBe(readPlaylist(first.site).mediaSequence);
    expect(first.text).toContain('#EXT-X-START');
    expect(first.extra).toBe(STATE.FAILOPEN);
    expect(titles(responses).some((t) => t !== 'live')).toBe(true);
    // Lo único que se incumple es I7 (el anuncio se ve, a propósito).
    const others = summarize(violations.filter((v) => v.invariant !== 'I7'));
    expect(empty(others)).toBe(true);
    // Agotada la espera, ninguna petición posterior vuelve a esperar.
    const later = responses.filter((r) => r.t > first.at);
    expect(later.length).toBeGreaterThan(30);
    expect(later.every((r) => r.at === r.t)).toBe(true);
    expect(responses.at(-1).extra).toBe(STATE.IDLE);
  });

  test('la alternativa llega tarde: fail-open y, al volver sana, se corta el anuncio con DISCONTINUITY', async () => {
    const { responses, violations, series } = await walkSynth({ durationS: 80, ads: [{ fromS: 0, toS: 30 }], altFromS: 9 });
    expect(responses[0].extra).toBe(STATE.FAILOPEN);
    // En cuanto la alternativa (desde 10,6 s) está en caché, se vuelve a ella.
    const back = responses.findIndex((r) => r.extra === STATE.SUBSTITUTE);
    expect(responses[back].t).toBeGreaterThan(10.6);
    expect(responses[back - 1].t).toBeLessThan(10.6);
    expect(empty(summarize(violations.filter((v) => v.invariant !== 'I7')))).toBe(true);
    // Solo se ven los segundos de anuncio que ya se habían publicado.
    const newAds = new Set(responses.slice(back).flatMap((r) => readPlaylist(r.text).segments.filter((s) => s.title !== 'live').map((s) => s.uri)));
    const firstAds = new Set(responses.slice(0, back).flatMap((r) => readPlaylist(r.text).segments.filter((s) => s.title !== 'live').map((s) => s.uri)));
    expect([...newAds].filter((u) => !firstAds.has(u))).toEqual([]);
    expect(series.switches).toHaveLength(2);
  });
});

// ---- la fachada, con un reloj y un proveedor controlados -------------------

function harness({ budgetMs } = {}) {
  let t = 0;
  let seq = 0;
  const timers = [];
  const latest = new Map();
  const waiters = new Map();
  const clock = {
    now: () => t,
    setTimeout: (fn, ms) => {
      const id = ++seq;
      timers.push({ id, due: t + ms, fn });
      return id;
    },
    clearTimeout: (id) => {
      const i = timers.findIndex((x) => x.id === id);
      if (i !== -1) timers.splice(i, 1);
    },
  };
  const alternative = {
    latest: (v) => latest.get(v.id) ?? null,
    next: (v) =>
      new Promise((resolve) => {
        const list = waiters.get(v.id) || [];
        list.push(resolve);
        waiters.set(v.id, list);
      }),
  };
  const core = createCore({ ...clock, alternative, budgetMs });
  const settle = async () => {
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
  };
  return {
    core,
    get now() {
      return t;
    },
    async advance(ms) {
      const end = t + ms;
      for (;;) {
        timers.sort((a, b) => a.due - b.due);
        const next = timers[0];
        if (!next || next.due > end) break;
        timers.shift();
        t = next.due;
        next.fn();
        await settle();
      }
      t = end;
      await settle();
    },
    pushAlt(id, text) {
      latest.set(id, { text });
      const list = waiters.get(id) || [];
      waiters.delete(id);
      for (const wake of list) wake({ text });
    },
  };
}

const masterOf = (prefix, variants = ['720p60']) => synthMaster(variants).replaceAll('REDACTED-site-', `REDACTED-${prefix}-`);
const urlOf = (prefix, v = '720p60') => `https://pop00.playlist.ttvnw.net/v1/playlist/REDACTED-${prefix}-${v}.m3u8`;

describe('fachada: sesiones por maestra', () => {
  test('sin pre-roll, la lista site sale tal cual (I10: original)', async () => {
    const h = harness();
    expect(h.core.onMaster('https://usher.ttvnw.net/api/v2/channel/hls/canal.m3u8', masterOf('a'))).toBe(true);
    const text = synthSite('720p60', 120);
    expect(await h.core.processMedia(urlOf('a'), text)).toEqual({ text, original: true });
  });

  test('dos maestras concurrentes del mismo canal: la segunda (p. ej. picture-by-picture) no toca la pausa de la primera', async () => {
    const h = harness();
    h.core.onMaster('https://usher.ttvnw.net/api/v2/channel/hls/canal.m3u8?n=1', masterOf('a'));
    const ads = [{ from: 100, to: 115 }];
    h.pushAlt('720p60', synthEmbed('720p60', 101));
    const first = await h.core.processMedia(urlOf('a'), synthSite('720p60', 102, { ads, from: 100 }));
    expect(first.original).toBe(false);
    expect(h.core.sessionOf(urlOf('a')).state).toBe(STATE.SUBSTITUTE);
    // Segunda maestra, otras URLs, en directo limpio.
    h.core.onMaster('https://usher.ttvnw.net/api/v2/channel/hls/canal.m3u8?n=2', masterOf('b'));
    await h.advance(2000);
    const clean = synthSite('720p60', 103).replaceAll('REDACTED-site-', 'REDACTED-pbyp-');
    expect(await h.core.processMedia(urlOf('b'), clean)).toEqual({ text: clean, original: true });
    expect(h.core.sessionOf(urlOf('b')).state).toBe(STATE.IDLE);
    // La primera sigue sustituyendo, sin anuncio y con su numeración.
    h.pushAlt('720p60', synthEmbed('720p60', 102));
    const second = await h.core.processMedia(urlOf('a'), synthSite('720p60', 103, { ads, from: 100 }));
    expect(h.core.sessionOf(urlOf('a')).state).toBe(STATE.SUBSTITUTE);
    expect(readPlaylist(second.text).segments.every((s) => s.title === 'live')).toBe(true);
    expect(readPlaylist(second.text).mediaSequence).toBeGreaterThanOrEqual(readPlaylist(first.text).mediaSequence);
    expect(h.core.stats().sessions).toBe(2);
  });

  test('A → B → A: la URL ya publicada sigue desde su ancla, sin retroceder y con DISCONTINUITY', async () => {
    const h = harness();
    const masterA = 'https://usher.ttvnw.net/api/v2/channel/hls/canala.m3u8';
    h.core.onMaster(masterA, masterOf('a'));
    let last = null;
    for (let n = 120; n < 125; n++) {
      last = await h.core.processMedia(urlOf('a'), synthSite('720p60', n));
      await h.advance(2000);
    }
    const msA = readPlaylist(last.text).mediaSequence;
    h.core.onMaster('https://usher.ttvnw.net/api/v2/channel/hls/canalb.m3u8', masterOf('b'));
    await h.core.processMedia(urlOf('b'), synthSite('720p60', 300).replaceAll('REDACTED-site-', 'REDACTED-b-'));
    // Vuelta a A: una sesión nueva con las mismas URLs; Twitch numera desde 0.
    h.core.onMaster(masterA, masterOf('a'));
    const back = await h.core.processMedia(urlOf('a'), synthSite('720p60', 140, { localBase: -130 }));
    const list = readPlaylist(back.text);
    expect(list.mediaSequence).toBeGreaterThan(msA);
    expect(list.segments[0].discontinuity).toBe(true);
    expect(back.text).toContain('#EXT-X-DISCONTINUITY-SEQUENCE:');
    expect(h.core.stats().sessions).toBe(3);
  });

  test(`como mucho ${MAX_SESSIONS} sesiones: la más antigua deja de atender sus URLs`, async () => {
    const h = harness();
    for (let i = 0; i <= MAX_SESSIONS; i++) h.core.onMaster(`https://usher.ttvnw.net/api/v2/channel/hls/c${i}.m3u8`, masterOf(`m${i}`));
    expect(h.core.stats().sessions).toBe(MAX_SESSIONS);
    const text = synthSite('720p60', 120);
    expect(await h.core.processMedia(urlOf('m0'), text)).toEqual({ text, original: true });
    expect(h.core.stats().unknownVariant).toBe(1);
    expect(h.core.sessionOf(urlOf('m0'))).toBeNull();
    expect(h.core.sessionOf(urlOf(`m${MAX_SESSIONS}`)).state).toBe(STATE.IDLE);
  });

  test('presupuesto compartido entre variantes: lo que gasta una ya no lo tiene la otra', async () => {
    const h = harness();
    h.core.onMaster('https://usher.ttvnw.net/api/v2/channel/hls/canal.m3u8', masterOf('a', ['360p30', '720p60']));
    const ads = [{ from: 100, to: 115 }];
    const p360 = h.core.processMedia(urlOf('a', '360p30'), synthSite('360p30', 102, { ads, from: 100 }));
    await h.advance(1000);
    h.pushAlt('360p30', synthEmbed('360p30', 101));
    await h.advance(0);
    expect((await p360).original).toBe(false);
    // La 720p llega en frío con 1 s menos de presupuesto: al agotarlo, fail-open de toda la sesión.
    const p720 = h.core.processMedia(urlOf('a', '720p60'), synthSite('720p60', 102, { ads, from: 100 }));
    await h.advance(PAUSE_BUDGET_MS - 1000 - 1);
    expect(h.core.sessionOf(urlOf('a', '720p60')).state).toBe(STATE.SUBSTITUTE);
    await h.advance(1);
    const r720 = await p720;
    expect(h.core.sessionOf(urlOf('a', '720p60')).state).toBe(STATE.FAILOPEN);
    expect(readPlaylist(r720.text).segments.some((s) => s.title !== 'live')).toBe(true);
    expect(h.core.stats().budgetExhausted).toBe(1);
  });
});

describe('la espera renovable tiene tope', () => {
  const master = 'https://usher.ttvnw.net/api/v2/channel/hls/canal.m3u8';
  const ads = [{ from: 100, to: 160 }];
  const site = (id, n) => synthSite(id, n, { ads, from: 100 });

  test('una alternativa que avanza muy por detrás no alarga la respuesta retenida', async () => {
    const h = harness();
    h.core.onMaster(master, masterOf('a', ['360p30', '720p60']));
    h.pushAlt('720p60', synthEmbed('720p60', 130));
    await h.core.processMedia(urlOf('a', '720p60'), site('720p60', 131));
    // Cambio a 360p: su alternativa avanza, pero 30 segmentos por detrás.
    let done = false;
    h.core.processMedia(urlOf('a', '360p30'), site('360p30', 131)).then(() => (done = true));
    let waited = 0;
    for (; !done && waited < 20000; waited += 500) {
      if (waited % 1000 === 0) h.pushAlt('360p30', synthEmbed('360p30', 100 + waited / 1000));
      await h.advance(500);
    }
    expect(done).toBe(true);
    expect(waited).toBeLessThanOrEqual(PAUSE_BUDGET_MS + 500);
  });

  test('una variante que avanza no renueva sin fin la espera de otra parada', async () => {
    const h = harness();
    h.core.onMaster(master, masterOf('a', ['360p30', '720p60']));
    for (const id of ['360p30', '720p60']) h.pushAlt(id, synthEmbed(id, 110));
    let failedAt = null;
    for (let i = 0; i < 20 && failedAt === null; i++) {
      h.pushAlt('720p60', synthEmbed('720p60', 110 + i));
      for (const id of ['720p60', '360p30']) await h.core.processMedia(urlOf('a', id), site(id, 111 + i));
      if (h.core.sessionOf(urlOf('a', '360p30')).state === STATE.FAILOPEN) failedAt = i * 2000;
      await h.advance(2000);
    }
    expect(failedAt).not.toBeNull();
    // Un segmento (2 s), la espera y como mucho una petición (2 s).
    expect(failedAt).toBeLessThanOrEqual(2000 + PAUSE_BUDGET_MS + 2000);
  });
});

describe('fachada: nunca lanza', () => {
  const master = 'https://usher.ttvnw.net/api/v2/channel/hls/canal.m3u8';

  test('entradas rotas', async () => {
    const h = harness();
    expect(h.core.onMaster(master, '')).toBe(false);
    expect(h.core.onMaster(null, masterOf('a'))).toBe(false);
    expect(h.core.onMaster(master, 42)).toBe(false);
    expect(h.core.onMaster('x'.repeat(5000), masterOf('a'))).toBe(false);
    h.core.onMaster(master, masterOf('a'));
    for (const text of ['', 'basura', '#EXTM3U\n', '#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:abc\n#EXTINF:x,\nseg.ts\n']) {
      const out = await h.core.processMedia(urlOf('a'), text);
      expect(typeof out.text).toBe('string');
    }
    expect(await h.core.processMedia(urlOf('a'), null)).toEqual({ text: null, original: true });
    expect(await h.core.processMedia(undefined, 'x')).toEqual({ text: 'x', original: true });
  });

  test('listas fuera de topes: se devuelve la original', async () => {
    const h = harness();
    h.core.onMaster(master, masterOf('a'));
    const big = `#EXTM3U\n${'#EXT-X-X:1\n'.repeat(Math.ceil(MAX_PLAYLIST_CHARS / 10))}`;
    expect(await h.core.processMedia(urlOf('a'), big)).toEqual({ text: big, original: true });
    const many = `#EXTM3U\n${'#A\n'.repeat(MAX_PLAYLIST_LINES + 1)}`;
    expect(await h.core.processMedia(urlOf('a'), many)).toEqual({ text: many, original: true });
    expect(h.core.stats().exceptions).toBe(2);
  });

  test('tras una excepción con ancla, solo se reescribe la MEDIA-SEQUENCE', async () => {
    const h = harness();
    h.core.onMaster(master, masterOf('a'));
    // Una sesión ya numerada con desplazamiento (vuelta a una URL conocida).
    for (let n = 120; n < 123; n++) await h.core.processMedia(urlOf('a'), synthSite('720p60', n));
    h.core.onMaster(master, masterOf('a'));
    await h.core.processMedia(urlOf('a'), synthSite('720p60', 140, { localBase: -130 }));
    // Una lista que hace lanzar al parser (demasiadas líneas) pero con MEDIA-SEQUENCE.
    const broken = `#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:20\n${'#A\n'.repeat(MAX_PLAYLIST_LINES + 1)}`;
    const out = await h.core.processMedia(urlOf('a'), broken);
    expect(out.original).toBe(false);
    expect(out.text.split('\n')[1]).toMatch(/^#EXT-X-MEDIA-SEQUENCE:\d+$/);
    expect(out.text.split('\n')[1]).not.toBe('#EXT-X-MEDIA-SEQUENCE:20');
  });

  test('un proveedor que lanza o rechaza: fail-open, sin excepción', async () => {
    const throwing = {
      latest: () => {
        throw new Error('roto');
      },
      next: () => Promise.reject(new Error('roto')),
    };
    const core = createCore({ now: () => 0, setTimeout: () => 1, clearTimeout: () => {}, alternative: throwing });
    core.onMaster(master, masterOf('a'));
    const text = synthSite('720p60', 102, { ads: [{ from: 100, to: 115 }], from: 100 });
    const out = await core.processMedia(urlOf('a'), text);
    expect(out.text).toBe(text);
    expect(core.sessionOf(urlOf('a')).state).toBe(STATE.FAILOPEN);
  });

  test('un proveedor que da listas con anuncio no se usa', async () => {
    const h = harness({ budgetMs: 300 });
    h.core.onMaster(master, masterOf('a'));
    h.pushAlt('720p60', synthEmbed('720p60', 101, { poisoned: true }));
    const p = h.core.processMedia(urlOf('a'), synthSite('720p60', 102, { ads: [{ from: 100, to: 115 }], from: 100 }));
    await h.advance(10);
    h.pushAlt('720p60', synthEmbed('720p60', 102, { poisoned: true }));
    await h.advance(10);
    expect(h.core.stats().altRejected).toBe(1);
    await h.advance(280);
    const out = await p;
    expect(out.text).not.toContain('REDACTED-embed-');
    expect(h.core.sessionOf(urlOf('a')).state).toBe(STATE.FAILOPEN);
  });

  test('createCore exige reloj y proveedor', () => {
    expect(() => createCore()).toThrow(TypeError);
    expect(() => createCore({ now: () => 0, setTimeout: () => 0, clearTimeout: () => {} })).toThrow(TypeError);
  });
});
