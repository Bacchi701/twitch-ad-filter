/**
 * Replay sin red del congelamiento al abrir un canal (pre-roll en frío con la
 * alternativa embed limpia): `tests/fixtures/twitch-replay-preroll-frio/`,
 * explicado en el `manifest.json` del fixture.
 *
 * Incremento 5 de la Fase 4:
 *  - aserción 0: el procesador heredado real (`src/core/legacy-processor.js`,
 *    el mismo que usa el worker) reproduce el tap de la sesión A y los cuerpos
 *    dorados de A y B;
 *  - aserción de seguridad: nada publicado lleva un título distinto de `live`;
 *  - caracterización: con el heredado, el verificador de invariantes de §3.3
 *    encuentra exactamente las violaciones firmes de `violaciones-esperadas.json`.
 *    Es la constancia de que las aserciones de invariantes fallan con el
 *    heredado, sin dejar pruebas en rojo.
 *
 * Incremento 6: `replayViolations(manifest, createCoreReplayProcessor)` es la
 * comprobación de «cero violaciones» con el núcleo nuevo (`src/core/core.js`,
 * adaptador en `helpers/core-replay.mjs`); va al final.
 *
 * Discriminante de C8: no se hace aquí. Decidir si un hueco
 * de 6-8 s en el cambio de 360p a 720p es lo que congela exige un reproductor
 * que reaccione a los huecos (saltarlos o pararse), y este arnés solo modela lo
 * que se le entrega. Queda para el reproductor simulado de L1 y para la
 * comprobación previa 10 contra IVS real.
 */

import { createHash } from 'node:crypto';
import {
  loadManifest,
  loadJson,
  readFixture,
  runReplay,
  createLegacyReplayProcessor,
} from './helpers/replay.mjs';
import {
  INVARIANTS,
  onlyPlan,
  readPlaylist,
  summarize,
  verifyReplay,
  differentialSteps,
  replayViolations,
} from './helpers/replay-invariants.mjs';
import { createCoreReplayProcessor } from './helpers/core-replay.mjs';

const manifest = loadManifest();
const golden = loadJson('legacy-golden.json');
const expected = loadJson('violaciones-esperadas.json');

const scenarioOf = (id) => manifest.scenarios.find((s) => s.id === id);
const goldenOf = (id) => golden.scenarios.find((s) => s.id === id).responses;
const expectedOf = (id) => expected.scenarios.find((s) => s.id === id);

/** @type {Record<string, Awaited<ReturnType<typeof runReplay>>['responses']>} */
const legacy = {};

beforeAll(async () => {
  for (const scenario of manifest.scenarios) {
    legacy[scenario.id] = (await runReplay(scenario, createLegacyReplayProcessor)).responses;
  }
});

/** Resumen con el formato de `observedLegacy` del manifiesto. */
function tapSummary(text) {
  const list = readPlaylist(text);
  return {
    mediaSequence: list.mediaSequence,
    discontinuitySequence: list.discontinuitySequence,
    discontinuityBefore: list.segments.findIndex((s) => s.discontinuity),
    segments: list.segments.map((s) => s.name.short),
  };
}

describe('aserción 0: el procesador heredado reproduce la sesión real', () => {
  test('escenario A: las 10 respuestas del tap (MEDIA-SEQUENCE, DS, discontinuidad y segmentos)', () => {
    const observed = scenarioOf('A').observedLegacy.responses;
    const responses = legacy.A;
    expect(responses).toHaveLength(observed.length);
    responses.forEach((r, i) => {
      expect({ request: r.request, ...tapSummary(r.text) }).toEqual({
        request: observed[i].request,
        mediaSequence: observed[i].mediaSequence,
        discontinuitySequence: observed[i].discontinuitySequence,
        discontinuityBefore: observed[i].discontinuityBefore,
        segments: observed[i].segments,
      });
      // El tap anotó la entrega entre 0 y 0,04 s después que el reloj del replay.
      expect(observed[i].at - r.at).toBeGreaterThanOrEqual(-0.005);
      expect(observed[i].at - r.at).toBeLessThanOrEqual(0.045);
    });
  });

  test.each(['A', 'B'])('escenario %s: cuerpos, instantes y contadores de legacy-golden.json', (id) => {
    const gold = goldenOf(id);
    const responses = legacy[id];
    expect(responses.map((r) => r.step)).toEqual(gold.map((g) => g.step));
    responses.forEach((r, i) => {
      const g = gold[i];
      expect(r.request).toBe(g.request);
      expect(r.t).toBe(g.t);
      expect(r.at).toBe(g.at);
      expect(r.text).toBe(readFixture(g.file));
      expect(createHash('sha256').update(r.text).digest('hex')).toBe(g.sha256);
      expect(Buffer.byteLength(r.text)).toBe(g.bytes);
      expect(r.extra).toEqual(g.counters);
    });
  });
});

describe('aserción de seguridad', () => {
  test.each(['A', 'B'])('escenario %s: ningún segmento publicado con título distinto de «live»', (id) => {
    const titles = legacy[id].flatMap((r) => readPlaylist(r.text).segments.map((s) => s.title));
    expect(titles.length).toBeGreaterThan(0);
    expect(titles.filter((t) => t !== 'live')).toEqual([]);
    expect(verifyReplay(legacy[id]).filter((v) => v.invariant === 'I7')).toEqual([]);
  });
});

describe('caracterización: el heredado incumple los invariantes de §3.3', () => {
  test.each(['A', 'B'])('escenario %s: exactamente las violaciones firmes, invariante por invariante', (id) => {
    const found = onlyPlan(summarize(verifyReplay(legacy[id])));
    const firm = Object.fromEntries(INVARIANTS.map((k) => [k, expectedOf(id).summary[k].firm]));
    expect(found).toEqual(firm);
  });

  test.each([
    // Fuera de §3.3. Los pasos 0 y 1 son el frío de C1: lo más antiguo de la
    // alternativa (22 s por detrás) y, 70 ms después, una ventana que sigue a
    // 12-14 s de su borde. En B, el paso 3 publica t0007-t0010 de 720p con la
    // alternativa ya en t0015: 8 s por detrás, por el lastPdt heredado de 360p.
    ['A', [0, 1]],
    ['B', [0, 1, 3]],
  ])('escenario %s: vivacidad, el borde publicado lejos de la alternativa limpia', (id, steps) => {
    expect(summarize(verifyReplay(legacy[id])).viva).toEqual(steps);
  });

  test.each(['A', 'B'])('escenario %s: EXT-X-START de la cabecera site en todas las respuestas sustituidas (H-04)', (id) => {
    // Fuera de §3.3. El heredado conserva la
    // cabecera de la lista site, con TIME-OFFSET=0.000, y sirve la alternativa.
    expect(summarize(verifyReplay(legacy[id])).etiquetas).toEqual(legacy[id].map((r) => r.step));
  });

  test.each(['A', 'B'])('escenario %s: por cláusula, las firmes y, aparte, solo dependientes de la lectura adoptada', (id) => {
    const violations = verifyReplay(legacy[id]);
    for (const step of expectedOf(id).steps) {
      const mine = new Set(
        violations
          .filter((v) => v.step === step.step && INVARIANTS.includes(v.invariant))
          .map((v) => `${v.invariant}.${v.clause}`),
      );
      const firm = step.violations.filter((v) => v.confidence === 'firme').map((v) => `${v.invariant}.${v.clause}`);
      const dependent = step.violations.filter((v) => v.confidence === 'depende').map((v) => `${v.invariant}.${v.clause}`);
      for (const clause of firm) expect([step.step, clause, mine.has(clause)]).toEqual([step.step, clause, true]);
      const extra = [...mine].filter((c) => !firm.includes(c));
      expect([step.step, extra.filter((c) => !dependent.includes(c))]).toEqual([step.step, []]);
    }
  });

  test('R3-04 y R2-05: la cabeza de (a) y (d\') en los pasos que exige el plan', () => {
    const steps = (id, invariant, clause) =>
      [...new Set(verifyReplay(legacy[id]).filter((v) => v.invariant === invariant && (!clause || v.clause === clause)).map((v) => v.step))];
    const r304 = expected.planRequirements['R3-04'].mustDetect;
    expect(steps('A', 'a', 'cabeza')).toEqual(r304.A);
    expect(steps('B', 'a', 'cabeza')).toEqual(r304.B);
    expect(steps('A', 'd-prima')).toEqual(expected.planRequirements['R2-05'].mustDetect.A);
  });

  test('los mensajes que anunciaba el informe', () => {
    const detail = (id, step, invariant) =>
      verifyReplay(legacy[id]).find((v) => v.step === step && v.invariant === invariant)?.detail;
    expect(detail('A', 1, 'a')).toBe('salen 3 segmentos (6 s) en 0.07 s');
    expect(legacy.A[1].at).toBe(4.39);
    expect(detail('A', 2, 'c')).toMatch(/^5 URIs que no son de site-720p60 ni de la alternativa-720p60: embed-360p30-t0003/);
    expect(detail('B', 5, 'd')).toBe('MEDIA-SEQUENCE 11 → 10');
  });

  test.each([
    // El contrafactual de (b): la 720p cambia desde su primera respuesta, porque
    // hereda la ventana, la numeración y el lastPdt de la 360p (C2). Incluye el
    // paso 2 (firme) y el 3 (dependiente en violaciones-esperadas.json); los
    // demás son la misma herencia arrastrada por la numeración.
    ['A', [2, 3, 4, 5, 6, 7, 8, 9]],
    ['B', [2, 3, 4, 5, 6, 7, 8]],
  ])('escenario %s: (b) diferencial, las respuestas de 720p cambian sin los eventos de 360p', async (id, steps) => {
    const scenario = scenarioOf(id);
    const alone720 = await runReplay(scenario, createLegacyReplayProcessor, { omitVariants: ['360p30'] });
    expect(differentialSteps(legacy[id], alone720.responses, '720p60')).toEqual(steps);
    const alone360 = await runReplay(scenario, createLegacyReplayProcessor, { omitVariants: ['720p60'] });
    expect(differentialSteps(legacy[id], alone360.responses, '360p30')).toEqual([]);
  });

  test('replayViolations, la comprobación de «cero violaciones», no da cero con el heredado', async () => {
    const all = await replayViolations(manifest, createLegacyReplayProcessor);
    expect(summarize(all.A)).toEqual({ ...summarize(verifyReplay(legacy.A)), b: [2, 3, 4, 5, 6, 7, 8, 9] });
    expect(summarize(all.B)).toEqual({ ...summarize(verifyReplay(legacy.B)), b: [2, 3, 4, 5, 6, 7, 8] });
  });
});

describe('controles del arnés y del verificador', () => {
  /** Entrega tal cual la alternativa de la variante pedida (esperándola si aún no está). */
  const servesAlternative = (env) => ({
    async process(body, request) {
      const entry = env.alternative.latest(request.variant) ?? (await env.alternative.next(request.variant));
      return entry ? entry.text : body;
    },
  });

  test('una salida fluida da cero violaciones: la propia alternativa, por variante', async () => {
    const all = await replayViolations(manifest, servesAlternative);
    expect(all).toEqual({ A: [], B: [] });
  });

  /** Siempre una lista sin segmentos. */
  const servesEmpty = () => ({
    async process() {
      return '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:6\n#EXT-X-MEDIA-SEQUENCE:0\n';
    },
  });
  /** La primera alternativa de cada variante, para siempre: un núcleo atascado en HOLD. */
  const servesFrozen = (env) => {
    const first = new Map();
    return {
      async process(body, request) {
        if (!first.has(request.variant)) {
          const entry = env.alternative.latest(request.variant) ?? (await env.alternative.next(request.variant));
          if (!entry) return body;
          first.set(request.variant, entry.text);
        }
        return first.get(request.variant);
      },
    };
  };
  const stepsOf = (violations, invariant, clause) =>
    [...new Set(violations.filter((v) => v.invariant === invariant && v.clause === clause).map((v) => v.step))];

  test('control «vacía»: una lista sin segmentos viola la vivacidad en todos los pasos', async () => {
    const all = await replayViolations(manifest, servesEmpty);
    expect(stepsOf(all.A, 'viva', 'vacia')).toEqual(legacy.A.map((r) => r.step));
    expect(stepsOf(all.B, 'viva', 'vacia')).toEqual(legacy.B.map((r) => r.step));
  });

  test('control «congelada»: repetir la primera alternativa viola la vivacidad en cuanto la fuente avanza', async () => {
    const all = await replayViolations(manifest, servesFrozen);
    // En A, la 720p60 se queda en embed-720p60-00 (borde en t0014); desde el
    // paso 6 (10,18 s) la caché ya tiene dos segmentos más. En B no hay otra
    // alternativa de 720p60 hasta 7,54 s, después de la última petición: ahí
    // repetir es lo correcto y no se cuenta.
    expect(stepsOf(all.A, 'viva', 'borde')).toEqual([6, 7, 8, 9]);
    expect(all.A.filter((v) => v.invariant !== 'viva')).toEqual([]);
    expect(stepsOf(all.B, 'viva', 'borde')).toEqual([]);
  });

  /** La alternativa de la variante, con sus URIs reescritas por `rewrite`. */
  const servesRewritten = (rewrite) => (env) => {
    const inner = servesAlternative(env);
    return { process: async (body, request) => rewrite(await inner.process(body, request)) };
  };

  test('control «otro host»: (c) es por pertenencia, no por el nombre del archivo', async () => {
    const rewrite = (text) => text.replaceAll('https://000000000000.j.cloudfront.hls.ttvnw.net/', 'https://otro-host.example/');
    const all = await replayViolations(manifest, servesRewritten(rewrite));
    expect(stepsOf(all.A, 'c', 'uri-ajena')).toEqual(legacy.A.map((r) => r.step));
    expect(stepsOf(all.B, 'c', 'uri-ajena')).toEqual(legacy.B.map((r) => r.step));
    expect(stepsOf(all.A, 'b', 'primera-respuesta')).toEqual([0, 2]);
  });

  test('control «segmento cualquiera»: una URI desconocida viola (c) y no cuenta como directo en I7', async () => {
    const rewrite = (text) => text.replace(/REDACTED-embed-([^-]+)-t0005\.ts/, 'segmento-cualquiera.ts');
    const all = await replayViolations(manifest, servesRewritten(rewrite));
    // Todas las alternativas servidas traen t0005 salvo la última de A (la
    // embed-720p60-06, que empieza más tarde).
    for (const [id, steps] of [
      ['A', [0, 1, 2, 3, 4, 5, 6, 7, 8]],
      ['B', [0, 1, 2, 3, 4, 5, 6, 7, 8]],
    ]) {
      expect(stepsOf(all[id], 'c', 'uri-ajena')).toEqual(steps);
      expect(stepsOf(all[id], 'I7', 'anuncio')).toEqual(steps);
    }
  });

  test('control «EXT-X-START»: la alternativa con TIME-OFFSET=0 arrancaría lo más antiguo (C1, H-04)', async () => {
    const rewrite = (text) => text.replace('#EXTM3U\n', '#EXTM3U\n#EXT-X-START:TIME-OFFSET=0.000\n');
    const all = await replayViolations(manifest, servesRewritten(rewrite));
    expect(stepsOf(all.A, 'etiquetas', 'ext-x-start')).toEqual(legacy.A.map((r) => r.step));
    expect(stepsOf(all.B, 'etiquetas', 'ext-x-start')).toEqual(legacy.B.map((r) => r.step));
    // La lista site tal cual (el pre-roll mostrado) sí puede llevarla.
    const site = readFixture('site-360p30-00.m3u8');
    expect(site).toContain('#EXT-X-START:');
    const own = { step: 0, at: 0, variant: '360p30', text: site, site, alternative: null };
    expect(verifyReplay([own]).filter((v) => v.invariant === 'etiquetas')).toEqual([]);
  });

  test('en frío la espera se resuelve con el siguiente embed de la misma variante', async () => {
    const { responses } = await runReplay(scenarioOf('A'), servesAlternative);
    expect(responses.slice(0, 3).map((r) => [r.step, r.variant, r.t, r.at])).toEqual([
      [0, '360p30', 3.35, 4.32],
      [1, '360p30', 4.39, 4.39],
      [2, '720p60', 4.6, 4.66],
    ]);
  });

  test('lo que sigue esperando al acabar los eventos se entrega con null al final', async () => {
    const scenario = { ...scenarioOf('A'), events: scenarioOf('A').events.filter((e) => e.kind === 'site').slice(0, 1) };
    const { responses } = await runReplay(scenario, servesAlternative);
    expect(responses).toHaveLength(1);
    expect(responses[0]).toMatchObject({ atEnd: true, at: 3.35, alternative: null });
    expect(responses[0].text).toBe(readFixture('site-360p30-00.m3u8'));
  });

  test('un procesador que lanza hace fallar el replay, no lo silencia', async () => {
    const throws = () => ({
      async process() {
        throw new Error('roto');
      },
    });
    await expect(runReplay(scenarioOf('B'), throws)).rejects.toThrow('roto');
    await expect(runReplay({ ...scenarioOf('B'), events: [{ t: 1, kind: 'otro' }] }, throws)).rejects.toThrow(
      'evento desconocido',
    );
  });

  // Casos construidos para las cláusulas que el heredado no ejercita en estos
  // escenarios: sin ellos, un verificador que nunca las diera pasaría igual.
  const base = readFixture('embed-720p60-00.m3u8');
  // Por defecto, la respuesta es a la vez su lista site y su alternativa.
  const response = (step, at, text, sources = {}) => ({
    step,
    at,
    variant: '720p60',
    text,
    site: sources.site ?? text,
    alternative: sources.alternative ?? text,
  });
  const clauses = (responses) => [...new Set(verifyReplay(responses).map((v) => `${v.step}:${v.invariant}.${v.clause}`))];

  test('(e) un hueco sin DISCONTINUITY dentro de la lista o entre respuestas', () => {
    const lines = base.split('\n');
    // Quita el segmento t0005 entero: su PDT, su EXTINF y su URI.
    const at = lines.findIndex((l) => l.endsWith('t0005.ts'));
    const inner = [...lines.slice(0, at - 2), ...lines.slice(at + 1)].join('\n');
    expect(clauses([response(0, 0, inner)])).toEqual(['0:e.hueco-publicado']);
    const declared = [...lines.slice(0, at - 2), '#EXT-X-DISCONTINUITY', ...lines.slice(at + 1)].join('\n');
    expect(clauses([response(0, 0, declared)])).toEqual([]);

    // Una respuesta que acaba en t0003 y la siguiente que empieza más tarde.
    const short = lines.slice(0, lines.findIndex((l) => l.endsWith('t0003.ts')) + 1).join('\n');
    const later = readFixture('embed-720p60-06.m3u8');
    expect(readPlaylist(later).segments[0].name.short).not.toBe('embed-720p60-t0004');
    expect(clauses([response(0, 0, short), response(1, 100, later)])).toContain('1:e.hueco-publicado');
  });

  test('I7: título, URI y DATERANGE de anuncio, y etiquetas colgando al final', () => {
    expect(clauses([response(0, 0, base.replace(',live\n', ',Amazon|1\n'))])).toEqual(['0:I7.anuncio']);
    expect(clauses([response(0, 0, base.replace('-t0003.ts', '-ad0003.ts'))])).toContain('0:I7.anuncio');
    expect(
      clauses([response(0, 0, base.replace('X-TV-TWITCH-STREAM-SOURCE="live"', 'X-TV-TWITCH-STREAM-SOURCE="Amazon|1"'))]),
    ).toEqual(['0:I7.anuncio']);
    expect(clauses([response(0, 0, `${base}#EXT-X-DISCONTINUITY\n`)])).toEqual(['0:I7.anuncio']);
    // La alternativa ya trae las PREFETCH de directo t0014 y t0015; se añade la siguiente.
    const prefetch = 'https://000000000000.j.cloudfront.hls.ttvnw.net/v1/segment/REDACTED-embed-720p60-t0016.ts';
    expect(clauses([response(0, 0, `${base}#EXT-X-TWITCH-PREFETCH:${prefetch}\n`)])).toEqual([]);
    expect(clauses([response(0, 0, `${base}#EXT-X-TWITCH-PREFETCH:${prefetch.replace('t0016', 'ad0016')}\n`)])).toEqual([
      '0:I7.anuncio',
    ]);
    // Un nombre sin catalogar no cuenta como directo.
    expect(clauses([response(0, 0, base.replace(/REDACTED-embed-720p60-t0003\.ts/, 'otro.ts'))])).toEqual(['0:I7.anuncio']);
  });

  test('(c) también mira las PREFETCH y el EXT-X-MAP; (d) el mismo out con otro instante', () => {
    const map = '#EXT-X-MAP:URI="https://000000000000.j.cloudfront.hls.ttvnw.net/v1/segment/REDACTED-embed-360p30-t0000.ts"';
    const withMap = base.replace('#EXT-X-PROGRAM-DATE-TIME', `${map}\n#EXT-X-PROGRAM-DATE-TIME`);
    expect(clauses([response(0, 0, withMap, { site: base, alternative: base })])).toEqual([
      '0:c.uri-ajena',
      '0:b.primera-respuesta',
    ]);
    // Una PREFETCH con nombre de la propia variante, pero que no está en
    // ninguna de sus fuentes (las de la alternativa son t0014 y t0015).
    const prefetch = 'https://000000000000.j.cloudfront.hls.ttvnw.net/v1/segment/REDACTED-embed-720p60-t0016.ts';
    const withPrefetch = `${base}#EXT-X-TWITCH-PREFETCH:${prefetch}\n`;
    expect(clauses([response(0, 0, withPrefetch, { site: base, alternative: base })])).toEqual([
      '0:c.uri-ajena',
      '0:b.primera-respuesta',
    ]);
    expect(clauses([response(0, 0, withPrefetch, { site: base, alternative: withPrefetch })])).toEqual([]);

    const shifted = base.replace('#EXT-X-MEDIA-SEQUENCE:1000', '#EXT-X-MEDIA-SEQUENCE:1001');
    expect(clauses([response(0, 0, base), response(1, 3, shifted)])).toEqual(['1:d.contenido']);
  });
});

describe('temporizadores virtuales del arnés', () => {
  /** Espera la alternativa con un presupuesto de `ms` (Promise.race contra un temporizador). */
  const budgeted = (ms) => (env) => ({
    async process(body, request) {
      let timer;
      const timeout = new Promise((resolve) => {
        timer = env.setTimeout(() => resolve(null), ms);
      });
      const entry = env.alternative.latest(request.variant) ?? (await Promise.race([env.alternative.next(request.variant), timeout]));
      env.clearTimeout(timer);
      return entry ? entry.text : body;
    },
  });

  test('una espera con presupuesto caduca dentro del replay y la respuesta sale con su at', async () => {
    const { responses } = await runReplay(scenarioOf('A'), budgeted(500));
    expect(responses[0]).toMatchObject({ step: 0, t: 3.35, at: 3.85, atEnd: false });
    expect(responses[0].text).toBe(readFixture('site-360p30-00.m3u8'));
  });

  test('si la alternativa llega antes, gana ella', async () => {
    const { responses } = await runReplay(scenarioOf('A'), budgeted(1500));
    expect(responses[0]).toMatchObject({ step: 0, at: 4.32 });
    expect(responses[0].text).toBe(readFixture('embed-360p30-00.m3u8'));
  });

  test('sin más eventos, el reloj avanza hasta el siguiente temporizador', async () => {
    const scenario = { ...scenarioOf('A'), events: scenarioOf('A').events.slice(0, 1) };
    const { responses } = await runReplay(scenario, budgeted(1500));
    expect(responses).toHaveLength(1);
    expect(responses[0]).toMatchObject({ at: 4.85, atEnd: false });
  });

  test('se disparan en orden de vencimiento (y de alta si empatan); clearTimeout cancela', async () => {
    const fired = [];
    const ordering = (env) => {
      env.setTimeout(() => fired.push(['a', env.now()]), 300);
      env.setTimeout(() => fired.push(['b', env.now()]), 100);
      const cancelled = env.setTimeout(() => fired.push(['x', env.now()]), 150);
      env.setTimeout(() => fired.push(['c', env.now()]), 100);
      env.clearTimeout(cancelled);
      // Uno armado desde otro temporizador también entra en orden.
      env.setTimeout(() => env.setTimeout(() => fired.push(['d', env.now()]), 50), 200);
      return { process: async (body) => body };
    };
    await runReplay(scenarioOf('B'), ordering);
    const rearms = (env) => {
      const tick = () => env.setTimeout(tick, 1);
      tick();
      return { process: async (body) => body };
    };
    await expect(runReplay(scenarioOf('B'), rearms)).rejects.toThrow('se rearma sin fin');
    expect(fired).toEqual([
      ['b', 0.1],
      ['c', 0.1],
      ['d', 0.25],
      ['a', 0.3],
    ]);
  });
});

describe('incremento 6: el núcleo nuevo pasa el congelamiento a fluido', () => {
  /** @type {Record<string, ReturnType<typeof verifyReplay>>} */
  let all;
  /** @type {Record<string, Awaited<ReturnType<typeof runReplay>>['responses']>} */
  const core = {};
  beforeAll(async () => {
    all = await replayViolations(manifest, createCoreReplayProcessor);
    for (const scenario of manifest.scenarios) core[scenario.id] = (await runReplay(scenario, createCoreReplayProcessor)).responses;
  });

  test('cero violaciones en A y B: §3.3 con (b) diferencial y (c) por pertenencia, más vivacidad y etiquetas', () => {
    // Con el heredado, la misma comprobación da 29 violaciones en A y 31 en B.
    expect(all).toEqual({ A: [], B: [] });
    for (const id of ['A', 'B']) {
      const keys = summarize(all[id]);
      expect(Object.keys(keys)).toEqual([...INVARIANTS, 'viva', 'etiquetas']);
      expect(Object.values(keys).flat()).toEqual([]);
    }
  });

  test.each(['A', 'B'])('escenario %s: ningún segmento publicado con título distinto de «live»', (id) => {
    const titles = core[id].flatMap((r) => readPlaylist(r.text).segments.map((s) => s.title));
    expect(titles.length).toBeGreaterThan(0);
    expect(titles.filter((t) => t !== 'live')).toEqual([]);
  });

  test.each(['A', 'B'])('escenario %s: en frío arranca cerca del borde, sin EXT-X-START, y espera menos de 1,5 s', (id) => {
    const first = core[id][0];
    const list = readPlaylist(first.text);
    const alt = readPlaylist(first.alternative);
    expect(list.start).toBe('');
    expect(list.segments.at(-1).uri).toBe(alt.segments.at(-1).uri);
    expect(first.at - first.t).toBeLessThan(1.5);
    // MEDIA-SEQUENCE monótona por variante en todo el replay.
    for (const variant of ['360p30', '720p60']) {
      const ms = core[id].filter((r) => r.variant === variant).map((r) => readPlaylist(r.text).mediaSequence);
      expect(ms).toEqual([...ms].sort((a, b) => a - b));
    }
  });
});
