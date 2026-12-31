/**
 * El servidor simulado tiene que arrancar al ejecutarlo directamente
 * (`npm run mock-server`), también en Windows.
 *
 * El fallo original: para saber si era el módulo principal comparaba
 * `import.meta.url` con `file://` + `process.argv[1]`. En Windows eso da
 * `file://C:/...` frente a `file:///C:/...`, la comparación nunca se cumplía y
 * el proceso terminaba con código 0 sin escuchar en ningún puerto.
 */

import { spawn } from 'node:child_process';
import { Server } from 'node:http';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDirectRun, startMockTwitch } from '../e2e/mock-twitch-server.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const script = resolve(root, 'tests', 'e2e', 'mock-twitch-server.mjs');

/**
 * Arranca el servidor como proceso aparte y espera a que anuncie su URL.
 * @param {string[]} args
 * @returns {Promise<{url:string, stop:()=>Promise<void>}>}
 */
function startDirect(args) {
  return new Promise((resolveStart, rejectStart) => {
    const child = spawn(process.execPath, [script, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    const stop = () =>
      new Promise((done) => {
        if (child.exitCode !== null) return done();
        child.once('exit', () => done());
        child.kill();
        return undefined;
      });
    const onData = (chunk) => {
      output += chunk;
      const match = output.match(/escuchando en (http:\/\/localhost:\d+\/)/);
      if (match) resolveStart({ url: match[1], stop });
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.once('error', rejectStart);
    child.once('exit', (code) => {
      rejectStart(new Error(`El servidor terminó (código ${code}) sin llegar a escuchar. Salida: ${output || '(vacía)'}`));
    });
  });
}

describe('servidor simulado: ejecución directa', () => {
  test('arranca, anuncia su URL y responde', async () => {
    // Puerto 0: el sistema elige uno libre, para no chocar con las e2e ni con
    // un `npm run mock-server` que ya esté en marcha en el 8899.
    const server = await startDirect(['--port', '0']);
    try {
      const res = await fetch(`${server.url}__state`);
      expect(res.status).toBe(200);
      const state = await res.json();
      expect(state).toMatchObject({ masterRequests: 0, mediaRequests: 0, tokenRequests: 0 });

      // El puerto anunciado es el real: las listas apuntan a él.
      const master = await (await fetch(`${server.url}api/channel/hls/streamer.m3u8`)).text();
      expect(master).toContain(`${server.url}video-weaver/`);
    } finally {
      await server.stop();
    }
  }, 30000);
});

describe('isDirectRun', () => {
  test('reconoce la ruta del propio script tal y como la entrega Node', () => {
    expect(isDirectRun(pathToFileURL(script).href, script)).toBe(true);
  });

  test('no se activa al importarlo desde otro módulo (Jest, el perfilado…)', () => {
    const other = resolve(root, 'tests', 'perf', 'profile.mjs');
    expect(isDirectRun(pathToFileURL(script).href, other)).toBe(false);
    expect(isDirectRun(pathToFileURL(script).href, undefined)).toBe(false);
    expect(isDirectRun(pathToFileURL(script).href, resolve(root, 'no-existe.mjs'))).toBe(false);
  });
});

describe('servidor simulado: arranque dentro del proceso', () => {
  /**
   * Arranca el servidor y captura el objeto de Node que hay detrás, que
   * `startMockTwitch` no expone.
   * @param {Parameters<typeof startMockTwitch>[0]} options
   */
  async function startAndCapture(options) {
    const listen = Server.prototype.listen;
    /** @type {Server|null} */ let captured = null;
    Server.prototype.listen = function patched(...args) {
      captured = this;
      return listen.apply(this, args);
    };
    try {
      return { mock: await startMockTwitch(options), server: captured };
    } finally {
      Server.prototype.listen = listen;
    }
  }

  test('una vez escuchando, no deja puesto el manejador de error del arranque', async () => {
    const { mock, server } = await startAndCapture({ port: 0 });
    try {
      expect(server.listening).toBe(true);
      // Con el manejador del arranque todavía puesto, un error posterior del
      // servidor se perdería en silencio: llamaría al `reject` de una promesa
      // que ya se resolvió.
      expect(server.listenerCount('error')).toBe(0);
    } finally {
      await mock.close();
    }
  });

  test('con hevc=1, la maestra de site trae una calidad 2K HEVC que la alternativa no tiene', async () => {
    const mock = await startMockTwitch({ port: 0 });
    try {
      const get = async (path) => (await fetch(`http://localhost:${mock.port}${path}`)).text();
      const rungs = (text) => text.split('\n').filter((l) => l.startsWith('#EXT-X-STREAM-INF:'));
      const site = rungs(await get('/api/channel/hls/streamer.m3u8?allow_source=true&hevc=1'));
      const plain = rungs(await get('/api/channel/hls/streamer.m3u8?allow_source=true'));
      const alt = rungs(await get('/api/v2/channel/hls/streamer.m3u8?sig=00&token=00&hevc=1'));
      expect(site).toHaveLength(plain.length + 1);
      expect(site[0]).toMatch(/CODECS="hev1\.[^"]*",RESOLUTION=2560x1440,.*STABLE-VARIANT-ID="1440p60"/);
      expect(plain.some((l) => l.includes('hev1'))).toBe(false);
      expect(alt.some((l) => l.includes('hev1'))).toBe(false);
      // Y su lista de medios se sirve como las demás.
      expect(await get('/video-weaver/v1/playlist/1440p60.m3u8')).toMatch(/^#EXTM3U/);
    } finally {
      await mock.close();
    }
  });

  test('si no puede escuchar porque el puerto está ocupado, rechaza con ese error', async () => {
    const first = await startMockTwitch({ port: 0 });
    try {
      await expect(startMockTwitch({ port: first.port })).rejects.toMatchObject({ code: 'EADDRINUSE' });
    } finally {
      await first.close();
    }
  });
});
