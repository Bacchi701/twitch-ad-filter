/**
 * Proveedor de alternativa del núcleo sobre `alt-source` (diseño §4.5 y
 * §4.7; incrementos 8 y 9): traduce `peek`/`getList` al formato que espera
 * `createCore` (`latest`/`next` → `{ text }`), no mezcla canales y hace el
 * precalentamiento P2 sin temporizadores.
 */

import { jest } from '@jest/globals';
import { createAltProvider, NEXT_DEADLINE_MS, NEXT_RETRY_MS } from '../../src/core/alt-provider.js';
import { PAUSE_BUDGET_MS } from '../../src/core/session.js';
import { parseMediaPlaylist, serializeOriginal } from '../../src/core/m3u8.js';
import { ALT_LIMITS, REASON } from '../../src/core/alt-source.js';
import { createClock, flush } from './helpers/virtual-clock.mjs';

const MASTER_A = 'https://usher.ttvnw.net/api/v2/channel/hls/canala.m3u8';
const MASTER_B = 'https://usher.ttvnw.net/api/v2/channel/hls/canalb.m3u8';

function listText(first, n = 4) {
  const lines = ['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-TARGETDURATION:2', `#EXT-X-MEDIA-SEQUENCE:${first}`];
  for (let i = 0; i < n; i++) lines.push('#EXTINF:2.000,live', `https://x.playlist.ttvnw.net/v1/segment/s${first + i}.ts`);
  return `${lines.join('\n')}\n`;
}

function result(login, first, clock, age = 0) {
  const playlist = parseMediaPlaylist(listText(first));
  return { ok: true, type: 'embed', login, variantId: '720p60', playlist, g: [], gFirst: first, gLast: first + 3, fetchedAt: clock.now() - age, age, restarted: false };
}

function variant(masterUrl = MASTER_A, id = '720p60') {
  return Object.freeze({ id, url: `https://pop.playlist.ttvnw.net/v1/playlist/${id}-${masterUrl.length}.m3u8`, resolution: '1280x720', frameRate: 60, codecs: 'avc1.4D401F,mp4a.40.2', bandwidth: 3000000, masterUrl });
}

function fakeSource() {
  return {
    confirm: jest.fn(async () => ({ ok: true, type: 'embed' })),
    start: jest.fn(async () => ({ ok: true, type: 'embed' })),
    getList: jest.fn(async () => ({ ok: false, reason: REASON.SIN_LOGIN })),
    peek: jest.fn(() => null),
    setPause: jest.fn(),
    markDirtyByPause: jest.fn(),
    stop: jest.fn(),
  };
}

function setup() {
  const clock = createClock();
  const source = fakeSource();
  const provider = createAltProvider({ source, now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout });
  return { clock, source, provider };
}

describe('maestras y login', () => {
  test('la maestra de site confirma su login, en minúsculas', () => {
    const { source, provider } = setup();
    provider.onMaster('https://usher.ttvnw.net/api/v2/channel/hls/CanalA.m3u8?allow_source=true');
    expect(source.confirm).toHaveBeenCalledWith('canala');
  });

  test('una maestra sin login válido no pide nada', () => {
    const { source, provider } = setup();
    provider.onMaster('https://usher.ttvnw.net/api/v2/channel/hls/directory.m3u8');
    provider.onMaster('https://usher.ttvnw.net/api/v2/channel/hls/no-vale!.m3u8');
    provider.onMaster(42);
    expect(source.confirm).not.toHaveBeenCalled();
  });

  test('el login de la página arranca la cadena sin confirmar (P1)', () => {
    const { source, provider } = setup();
    provider.hint('Streamer');
    provider.hint('settings');
    provider.hint({ toString: () => 'x' });
    expect(source.start).toHaveBeenCalledTimes(1);
    expect(source.start).toHaveBeenCalledWith('streamer');
    expect(source.confirm).not.toHaveBeenCalled();
  });

  test('un rechazo de la cadena no se escapa', async () => {
    const { source, provider } = setup();
    source.confirm.mockImplementation(() => Promise.reject(new Error('x')));
    source.start.mockImplementation(() => {
      throw new Error('y');
    });
    expect(() => provider.onMaster(MASTER_A)).not.toThrow();
    expect(() => provider.hint('canala')).not.toThrow();
    await flush();
  });
});

describe('latest', () => {
  test('traduce la copia de peek a { text }, sin esperar', () => {
    const { clock, source, provider } = setup();
    provider.onMaster(MASTER_A);
    const r = result('canala', 100, clock, 3000);
    source.peek.mockReturnValue(r);
    const v = variant();
    expect(provider.latest(v)).toEqual({ text: serializeOriginal(r.playlist) });
    expect(source.peek).toHaveBeenCalledWith({ stableVariantId: '720p60', resolution: '1280x720', frameRate: 60, codecs: 'avc1.4D401F,mp4a.40.2' });
  });

  test('sin copia, null', () => {
    const { provider } = setup();
    provider.onMaster(MASTER_A);
    expect(provider.latest(variant())).toBeNull();
  });

  test('nunca da la alternativa de otro canal', () => {
    const { clock, source, provider } = setup();
    provider.onMaster(MASTER_A);
    provider.onMaster(MASTER_B);
    source.peek.mockReturnValue(result('canalb', 100, clock));
    // La variante es de la maestra de A: la sesión de A ya no tiene alternativa.
    expect(provider.latest(variant(MASTER_A))).toBeNull();
    expect(provider.latest(variant(MASTER_B))).not.toBeNull();
    // Y una copia que dice ser de otro login tampoco vale.
    source.peek.mockReturnValue(result('canala', 100, clock));
    expect(provider.latest(variant(MASTER_B))).toBeNull();
  });

  test('una variante de una maestra que no se vio no tiene alternativa', () => {
    const { clock, source, provider } = setup();
    source.peek.mockReturnValue(result('canala', 100, clock));
    expect(provider.latest(variant())).toBeNull();
    expect(source.peek).not.toHaveBeenCalled();
  });

  test('peek que lanza no se escapa', () => {
    const { source, provider } = setup();
    provider.onMaster(MASTER_A);
    source.peek.mockImplementation(() => {
      throw new Error('x');
    });
    expect(provider.latest(variant())).toBeNull();
  });
});

describe('next', () => {
  test('devuelve la lista de getList en el formato del núcleo', async () => {
    const { clock, source, provider } = setup();
    provider.onMaster(MASTER_A);
    const r = result('canala', 100, clock);
    source.getList.mockResolvedValue(r);
    await expect(provider.next(variant())).resolves.toEqual({ text: serializeOriginal(r.playlist) });
  });

  test('las peticiones simultáneas de la misma variante comparten una sola', async () => {
    const { clock, source, provider } = setup();
    provider.onMaster(MASTER_A);
    let resolve;
    source.getList.mockImplementation(() => new Promise((r) => (resolve = r)));
    const v = variant();
    const a = provider.next(v);
    const b = provider.next(v);
    await flush();
    expect(source.getList).toHaveBeenCalledTimes(1);
    resolve(result('canala', 100, clock));
    expect(await a).toEqual(await b);
  });

  test('si getList da la copia que ya se entregó, pide una nueva sin caché', async () => {
    const { clock, source, provider } = setup();
    provider.onMaster(MASTER_A);
    const old = result('canala', 100, clock, 800);
    const fresh = result('canala', 101, clock);
    source.peek.mockReturnValue(old);
    source.getList.mockImplementation(async (_d, opts) => (opts && opts.maxAgeMs === 0 ? fresh : old));
    const v = variant();
    expect(provider.latest(v)).toEqual({ text: serializeOriginal(old.playlist) });
    await expect(provider.next(v)).resolves.toEqual({ text: serializeOriginal(fresh.playlist) });
    expect(source.getList).toHaveBeenLastCalledWith(expect.any(Object), { maxAgeMs: 0 });
  });

  test('nunca devuelve otra vez la misma lista: una copia nueva con el mismo borde no cuenta', async () => {
    const { clock, source, provider } = setup();
    provider.onMaster(MASTER_A);
    const v = variant();
    source.getList.mockImplementation(async () => result('canala', 100, clock));
    await expect(provider.next(v)).resolves.not.toBeNull();
    const calls = source.getList.mock.calls.length;
    // Cada getList trae un objeto nuevo, pero con el mismo borde: next espera.
    let out = 'pendiente';
    provider.next(v).then((x) => (out = x));
    await flush();
    expect(out).toBe('pendiente');
    await clock.advance(NEXT_RETRY_MS * 2);
    expect(out).toBe('pendiente');
    // Llega una lista que avanza: esa sí.
    const fresh = result('canala', 101, clock);
    source.getList.mockImplementation(async () => fresh);
    await clock.advance(NEXT_RETRY_MS);
    expect(out).toEqual({ text: serializeOriginal(fresh.playlist) });
    // Con espera entre intentos: nada de pedir en bucle.
    expect(source.getList.mock.calls.length - calls).toBeLessThanOrEqual(5);
  });

  test('si no llega ninguna lista nueva, null al vencer el plazo', async () => {
    const { clock, source, provider } = setup();
    provider.onMaster(MASTER_A);
    const v = variant();
    source.getList.mockImplementation(async () => result('canala', 100, clock));
    await provider.next(v);
    let out = 'pendiente';
    provider.next(v).then((x) => (out = x));
    await clock.advance(NEXT_DEADLINE_MS + NEXT_RETRY_MS);
    expect(out).toBeNull();
  });

  test('una lista reiniciada (emisión nueva) sí cuenta como nueva', async () => {
    const { clock, source, provider } = setup();
    provider.onMaster(MASTER_A);
    const v = variant();
    source.getList.mockResolvedValueOnce(result('canala', 100, clock)).mockResolvedValue({ ...result('canala', 5, clock), restarted: true });
    await provider.next(v);
    await expect(provider.next(v)).resolves.not.toBeNull();
  });

  test('ante un error que no se arregla esperando, null enseguida (fail-open)', async () => {
    const { source, provider } = setup();
    provider.onMaster(MASTER_A);
    source.getList.mockResolvedValue({ ok: false, reason: REASON.ERROR_GQL });
    await expect(provider.next(variant())).resolves.toBeNull();
    expect(source.getList).toHaveBeenCalledTimes(1);
  });

  test.each([REASON.TIEMPO, REASON.RED, REASON.HTTP])('un fallo pasajero de la red (%s) se reintenta', async (reason) => {
    const { clock, source, provider } = setup();
    provider.onMaster(MASTER_A);
    const r = result('canala', 100, clock);
    source.getList.mockResolvedValueOnce({ ok: false, reason }).mockResolvedValue(r);
    let out = 'pendiente';
    provider.next(variant()).then((x) => (out = x));
    await clock.advance(NEXT_RETRY_MS);
    expect(out).toEqual({ text: serializeOriginal(r.playlist) });
  });

  test('el plazo de next cubre toda la espera del núcleo', () => {
    expect(NEXT_DEADLINE_MS).toBeGreaterThan(PAUSE_BUDGET_MS);
  });

  test('con el tope de peticiones, reintenta y sale con null al vencer su plazo', async () => {
    const { clock, source, provider } = setup();
    provider.onMaster(MASTER_A);
    source.getList.mockResolvedValue({ ok: false, reason: REASON.TOPE });
    let out = 'pendiente';
    provider.next(variant()).then((x) => (out = x));
    await clock.advance(NEXT_RETRY_MS);
    expect(out).toBe('pendiente');
    expect(source.getList.mock.calls.length).toBeGreaterThanOrEqual(2);
    await clock.advance(NEXT_DEADLINE_MS);
    expect(out).toBeNull();
    const calls = source.getList.mock.calls.length;
    expect(calls).toBeLessThanOrEqual(Math.ceil(NEXT_DEADLINE_MS / NEXT_RETRY_MS) + 1);
    await clock.advance(5000);
    expect(source.getList.mock.calls.length).toBe(calls);
  });

  test('un reintento que llega a tiempo se entrega', async () => {
    const { clock, source, provider } = setup();
    provider.onMaster(MASTER_A);
    const r = result('canala', 100, clock);
    source.getList.mockResolvedValueOnce({ ok: false, reason: REASON.PREROLL_PROPIO }).mockResolvedValue(r);
    let out = 'pendiente';
    provider.next(variant()).then((x) => (out = x));
    await clock.advance(NEXT_RETRY_MS);
    expect(out).toEqual({ text: serializeOriginal(r.playlist) });
  });

  test('si mientras tanto cambia el canal, null', async () => {
    const { clock, source, provider } = setup();
    provider.onMaster(MASTER_A);
    let resolve;
    source.getList.mockImplementation(() => new Promise((r) => (resolve = r)));
    const p = provider.next(variant(MASTER_A));
    await flush();
    provider.onMaster(MASTER_B);
    resolve(result('canala', 100, clock));
    await expect(p).resolves.toBeNull();
  });

  test('getList que rechaza da null', async () => {
    const { source, provider } = setup();
    provider.onMaster(MASTER_A);
    source.getList.mockRejectedValue(new Error('x'));
    await expect(provider.next(variant())).resolves.toBeNull();
  });

  test('una variante de otro canal no pide nada', async () => {
    const { source, provider } = setup();
    provider.onMaster(MASTER_A);
    provider.onMaster(MASTER_B);
    await expect(provider.next(variant(MASTER_A))).resolves.toBeNull();
    expect(source.getList).not.toHaveBeenCalled();
  });
});

describe('precalentamiento P2', () => {
  test('con la copia de más de 1,5 s, pide un refresco sin esperarlo', async () => {
    const { clock, source, provider } = setup();
    provider.onMaster(MASTER_A);
    source.peek.mockReturnValue(result('canala', 100, clock, ALT_LIMITS.FRESH_MS + 1));
    source.getList.mockImplementation(() => new Promise(() => {}));
    expect(provider.prewarm(variant())).toBe(true);
    await flush();
    expect(source.getList).toHaveBeenCalledTimes(1);
    expect(source.getList).toHaveBeenCalledWith({ stableVariantId: '720p60', resolution: '1280x720', frameRate: 60, codecs: 'avc1.4D401F,mp4a.40.2' });
  });

  test('sin copia todavía, también', async () => {
    const { provider, source } = setup();
    provider.onMaster(MASTER_A);
    expect(provider.prewarm(variant())).toBe(true);
    await flush();
    expect(source.getList).toHaveBeenCalledTimes(1);
  });

  test('con una copia reciente no pide nada', async () => {
    const { clock, source, provider } = setup();
    provider.onMaster(MASTER_A);
    source.peek.mockReturnValue(result('canala', 100, clock, ALT_LIMITS.FRESH_MS));
    expect(provider.prewarm(variant())).toBe(false);
    await flush();
    expect(source.getList).not.toHaveBeenCalled();
  });

  test('con otro refresco en vuelo no pide otro', async () => {
    const { clock, source, provider } = setup();
    provider.onMaster(MASTER_A);
    let resolve;
    source.getList.mockImplementation(() => new Promise((r) => (resolve = r)));
    const v = variant();
    expect(provider.prewarm(v)).toBe(true);
    expect(provider.prewarm(v)).toBe(false);
    await flush();
    expect(source.getList).toHaveBeenCalledTimes(1);
    resolve(result('canala', 100, clock, 2000));
    await flush();
    // Terminado el anterior, la siguiente lista de site sí refresca.
    expect(provider.prewarm(v)).toBe(true);
  });

  test('un next en vuelo cuenta como refresco', async () => {
    const { source, provider } = setup();
    provider.onMaster(MASTER_A);
    source.getList.mockImplementation(() => new Promise(() => {}));
    const v = variant();
    provider.next(v);
    expect(provider.prewarm(v)).toBe(false);
  });

  test('al cambiar de canal, las variantes del anterior dejan de pedir', async () => {
    const { source, provider } = setup();
    provider.onMaster(MASTER_A);
    provider.onMaster(MASTER_B);
    expect(provider.prewarm(variant(MASTER_A))).toBe(false);
    expect(provider.prewarm(variant(MASTER_B))).toBe(true);
    await flush();
    expect(source.getList).toHaveBeenCalledTimes(1);
  });

  test('un fallo del refresco no se escapa y libera el turno', async () => {
    const { source, provider } = setup();
    provider.onMaster(MASTER_A);
    source.getList.mockRejectedValue(new Error('x'));
    const v = variant();
    expect(provider.prewarm(v)).toBe(true);
    await flush();
    expect(provider.prewarm(v)).toBe(true);
  });
});

describe('pausa, interruptor y parada', () => {
  test('setPause solo llega a la fuente cuando cambia', () => {
    const { source, provider } = setup();
    provider.setPause(true);
    provider.setPause(true);
    provider.setPause(false);
    provider.setPause(false);
    expect(source.setPause.mock.calls).toEqual([[true], [false]]);
  });

  test('apagado no pide nada; al encender, confirma el último login', async () => {
    const { clock, source, provider } = setup();
    provider.setEnabled(false);
    provider.onMaster(MASTER_A);
    provider.hint('canala');
    expect(source.confirm).not.toHaveBeenCalled();
    expect(source.start).not.toHaveBeenCalled();
    source.peek.mockReturnValue(result('canala', 100, clock, 5000));
    expect(provider.prewarm(variant())).toBe(false);
    await expect(provider.next(variant())).resolves.toBeNull();
    expect(provider.latest(variant())).toBeNull();
    expect(source.getList).not.toHaveBeenCalled();
    provider.setEnabled(true);
    expect(source.confirm).toHaveBeenCalledWith('canala');
  });

  test('al apagar, la pausa se da por terminada en la fuente', () => {
    const { source, provider } = setup();
    provider.setPause(true);
    provider.setEnabled(false);
    expect(source.setPause.mock.calls).toEqual([[true], [false]]);
  });

  test('stop para la fuente', () => {
    const { source, provider } = setup();
    provider.stop();
    expect(source.stop).toHaveBeenCalled();
  });
});
