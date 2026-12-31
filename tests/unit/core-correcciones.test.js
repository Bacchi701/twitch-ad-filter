/**
 * Ronda de corrección del incremento 6: un caso por hallazgo de la revisión de
 * código y de seguridad, cada uno escrito antes de su arreglo.
 */

import { createCore } from '../../src/core/core.js';
import { STATE, PAUSE_BUDGET_MS } from '../../src/core/session.js';
import { createCoreReplayProcessor } from './helpers/core-replay.mjs';
import { runEvents, synthScenario, synthSite, synthEmbed, synthMaster, checkSeries } from './helpers/core-walk.mjs';
import { verifyReplay, summarize, readPlaylist } from './helpers/replay-invariants.mjs';

const withState = (env) => {
  const p = createCoreReplayProcessor(env);
  return { process: p.process, afterResponse: () => ({ state: p.afterResponse(), stats: p.core.stats() }) };
};
const nonEmpty = (summary) => Object.fromEntries(Object.entries(summary).filter(([, steps]) => steps.length > 0));

describe('1 · la alternativa deja de avanzar en plena pausa', () => {
  test('el borde parado se carga al presupuesto: fail-open poco después, sin congelar', async () => {
    const sc = synthScenario({ durationS: 240, ads: [{ fromS: 40, toS: 160 }] });
    sc.events = sc.events.filter((e) => e.kind !== 'embed' || e.t <= 60);
    const { responses } = await runEvents(sc, withState);
    const firstFailOpen = responses.find((r) => r.extra.state === STATE.FAILOPEN);
    // La última alternativa (58,6 s) se ve en la petición de los 60 s: una
    // duración de segmento (2 s) y la espera después, en la primera petición
    // (van cada 2 s).
    expect(firstFailOpen).toBeDefined();
    expect(firstFailOpen.t).toBe(Math.ceil((60 + 2 + PAUSE_BUDGET_MS / 1000) / 2) * 2);
    expect(responses.at(-1).extra.stats.budgetExhausted).toBe(1);
    // No vuelve a la alternativa parada (sin alternar FAILOPEN/SUBSTITUTE).
    const after = responses.filter((r) => r.t >= firstFailOpen.t && r.t < 160);
    expect(after.every((r) => r.extra.state === STATE.FAILOPEN)).toBe(true);
    // Al soltar la espera, el borde recupera de golpe lo que no salió durante
    // el corte (a.borde), una sola vez. Nada más: ni huecos (e), ni contenido
    // que salga de la ventana antes de tiempo (a.cabeza), ni numeración rota.
    const others = verifyReplay(responses).filter((v) => v.invariant !== 'I7');
    expect(others.map((v) => `${v.invariant}.${v.clause}`)).toEqual(['a.borde']);
  });

  test('tres cortes en la misma pausa: cada uno tiene su espera entera y no se ve anuncio', async () => {
    const sc = synthScenario({ durationS: 180, ads: [{ fromS: 40, toS: 130 }] });
    const cuts = [[60, 65], [80, 85], [100, 105]];
    sc.events = sc.events.filter((e) => e.kind !== 'embed' || !cuts.some(([a, b]) => e.t > a && e.t < b));
    const { responses } = await runEvents(sc, withState);
    expect(responses.some((r) => r.extra.state === STATE.FAILOPEN)).toBe(false);
    const ads = responses.flatMap((r) => readPlaylist(r.text).segments).filter((x) => /-ad\d+/.test(x.uri));
    expect(ads).toEqual([]);
  });

  test('una alternativa que va 3,2 s por detrás pero sigue avanzando no gasta el presupuesto', async () => {
    const { responses } = await runEvents(synthScenario({ durationS: 200, ads: [{ fromS: 40, toS: 70 }], altLagS: 3.2 }), withState);
    expect(responses.some((r) => r.extra.state === STATE.FAILOPEN)).toBe(false);
    expect(responses.at(-1).extra.stats.budgetExhausted).toBeUndefined();
    expect(nonEmpty(summarize(verifyReplay(responses)))).toEqual({});
  });
});

describe('2 · cambio de calidad en plena pausa con la copia de esa variante vieja', () => {
  const scenario = () => {
    const sc = synthScenario({
      durationS: 120,
      variants: ['360p30', '720p60'],
      variantAt: (t) => (t <= 48 ? '720p60' : '360p30'),
      ads: [{ fromS: 40, toS: 80 }],
    });
    sc.events = sc.events.filter((e) => e.kind !== 'embed' || e.variant === '720p60' || e.t === 0.6 || e.t >= 50.6);
    return sc;
  };

  test('la primera respuesta de 360p espera una alternativa al día y nada viola §3.3', async () => {
    const { responses } = await runEvents(scenario(), withState);
    const first360 = responses.find((r) => r.variant === '360p30');
    expect(first360.t).toBe(50);
    expect(first360.at).toBeCloseTo(50.6, 6);
    const last720 = readPlaylist(responses.filter((r) => r.variant === '720p60').at(-1).text).segments.at(-1).name.id;
    expect(readPlaylist(first360.text).segments.at(-1).name.id >= last720).toBe(true);
    expect(responses.some((r) => r.extra.state === STATE.FAILOPEN)).toBe(false);
    expect(nonEmpty(summarize(verifyReplay(responses)))).toEqual({});
  });
});

describe('3 · un proveedor que responde al momento con listas que se rechazan', () => {
  test('con temporizadores reales: resuelve dentro del presupuesto y con pocas llamadas a next', async () => {
    let calls = 0;
    const bad = synthEmbed('720p60', 101, { poisoned: true });
    const core = createCore({
      now: () => performance.now(),
      setTimeout,
      clearTimeout,
      budgetMs: 300,
      alternative: {
        latest: () => null,
        next: () => {
          calls++;
          return Promise.resolve({ text: bad });
        },
      },
    });
    core.onMaster('https://usher.ttvnw.net/api/v2/channel/hls/canal.m3u8', synthMaster(['720p60']));
    const url = 'https://pop00.playlist.ttvnw.net/v1/playlist/REDACTED-site-720p60.m3u8';
    const started = performance.now();
    const out = await core.processMedia(url, synthSite('720p60', 102, { ads: [{ from: 100, to: 115 }], from: 100 }));
    expect(performance.now() - started).toBeLessThanOrEqual(300 + 50);
    expect(calls).toBeLessThanOrEqual(8);
    expect(core.sessionOf(url).state).toBe(STATE.FAILOPEN);
    expect(out.text).toContain('Amazon|1');
  });
});

describe('4 · la MEDIA-SEQUENCE de una URL baja en la misma sesión', () => {
  test('se sigue publicando el directo nuevo, con numeración monótona, y se cuenta', async () => {
    const sc = synthScenario({ durationS: 100 });
    sc.events = sc.events.map((e) => {
      if (e.kind !== 'site') return e;
      const n = 100 + Math.floor(e.t / 2);
      return { ...e, text: synthSite(e.variant, n, { localBase: n >= 125 ? -100 : 0 }) };
    });
    const { responses } = await runEvents(sc, withState);
    const lastSeg = readPlaylist(responses.at(-1).text).segments.at(-1).name.id;
    expect(lastSeg).toBe(`t${String(100 + 50).padStart(4, '0')}`);
    expect(nonEmpty(summarize(verifyReplay(responses)))).toEqual({});
    expect(responses.at(-1).extra.stats.localRenumbered).toBeGreaterThanOrEqual(1);
  });
});

describe('5 · al volver a site, el g anunciado como PREFETCH de la alternativa sale de la alternativa', () => {
  test.each([false, true])('fMP4 %s', async (fmp4) => {
    const { responses } = await runEvents(synthScenario({ durationS: 200, ads: [{ fromS: 40, toS: 70 }], fmp4 }), withState);
    const prefetchedFromAlt = new Map();
    for (const r of responses) {
      const list = readPlaylist(r.text);
      for (const seg of list.segments) {
        const id = seg.name.id;
        if (prefetchedFromAlt.has(id)) expect([id, seg.name.origin]).toEqual([id, 'embed']);
      }
      for (const uri of list.prefetch) {
        const m = /REDACTED-embed-[^-]+-(t\d+)/.exec(uri);
        if (m) prefetchedFromAlt.set(m[1], true);
      }
      // Lo que se anuncia desde site deja de contar como de la alternativa.
      for (const uri of list.prefetch) {
        const m = /REDACTED-site-[^-]+-(t\d+)/.exec(uri);
        if (m) prefetchedFromAlt.delete(m[1]);
      }
    }
    expect(nonEmpty(summarize(verifyReplay(responses)))).toEqual({});
    expect(checkSeries(responses).violations).toEqual([]);
  });
});
