/**
 * Content script en el mundo MAIN, ejecutado en `document_start`.
 *
 * Una sola responsabilidad: envolver `Worker` para anteponer nuestro payload
 * al código del worker HLS de Twitch antes de que se instancie, darle su puerto
 * privado y el login validado de la URL (P1).
 *
 * Canal de control: en
 * `document_start`, antes que cualquier script de la página, el puente envía
 * un `MessagePort` con un token del build y este script lo guarda en una
 * clausura (su escucha en captura, registrada antes que cualquiera de la
 * página, lo detiene). Por ese canal llegan la configuración y salen los
 * puertos de cada worker; nada viaja ya por `window.postMessage`. Fallo
 * cerrado: sin canal, el filtro sigue encendido y nada de la ventana lo cambia.
 *
 * Ya no observa `fetch` ni `XMLHttpRequest` de la página: el Client-ID de la
 * página deja de capturarse (§4.5 del plan, §5.5 de los requisitos; la cadena usa
 * el público) y las maestras del hilo principal, con sus URIs firmadas, no se
 * difunden a los workers (la sesión la abre la maestra que ve el worker).
 *
 * Restricción crítica: nada aquí puede bloquear el hilo principal más de unos
 * pocos milisegundos, y solo una vez por worker creado.
 */

import PAYLOAD_SOURCE from 'virtual:payload-source';
import { CONTROL_MSG, MSG } from '../core/constants.js';
import { normalizeLogin } from '../core/alt-source.js';
import { createLogger } from '../core/logger.js';

const log = createLogger('injector');

const NativeWorker = window.Worker;
const nativeXhrOpen = XMLHttpRequest.prototype.open;
const nativeXhrSend = XMLHttpRequest.prototype.send;
const createObjectURL = URL.createObjectURL.bind(URL);
const revokeObjectURL = URL.revokeObjectURL.bind(URL);

// Todo lo que toca los puertos, capturado antes de que corra la página: si
// después sustituyera `postMessage` o los getters de `port1`/`port2`, se
// quedaría con un puerto y podría apagar el filtro del worker.
const NativeMessageChannel = window.MessageChannel;
const getPort1 = Object.getOwnPropertyDescriptor(NativeMessageChannel.prototype, 'port1').get;
const getPort2 = Object.getOwnPropertyDescriptor(NativeMessageChannel.prototype, 'port2').get;
const portPost = MessagePort.prototype.postMessage;
const portClose = MessagePort.prototype.close;
const portStart = MessagePort.prototype.start;
const workerPost = NativeWorker.prototype.postMessage;
const addListener = EventTarget.prototype.addEventListener;
const removeListener = EventTarget.prototype.removeEventListener;
const stopImmediate = Event.prototype.stopImmediatePropagation;
const getEventData = Object.getOwnPropertyDescriptor(MessageEvent.prototype, 'data').get;
const getEventPorts = Object.getOwnPropertyDescriptor(MessageEvent.prototype, 'ports').get;
const getEventSource = Object.getOwnPropertyDescriptor(MessageEvent.prototype, 'source').get;
const hasOwn = Object.hasOwn;

/** Filtro encendido mientras el puente no diga otra cosa por el canal de control. */
let enabled = true;
/** Ordinal del último worker instrumentado en esta página (diagnóstico). */
let workerSeq = 0;
/** @type {MessagePort|null} */
let control = null;
/** Puertos de workers creados antes de que llegue el canal (acotado). */
const pendingPorts = [];
const MAX_PENDING_PORTS = 16;

/* -------------------------------------------------------------------------- */
/* Envoltura de Worker                                                        */
/* -------------------------------------------------------------------------- */

/**
 * Lee de forma síncrona el código de un worker.
 *
 * Se usa XHR síncrono deliberadamente: el constructor de `Worker` es síncrono y
 * debe devolver una instancia ya funcional. El coste es de microsegundos porque
 * la URL es un `blob:` local (memoria del propio proceso) y ocurre una sola vez
 * por worker. Para URLs de red no se hace esto: se recurre a `importScripts`.
 *
 * @param {string} url
 * @returns {string|null}
 */
function readBlobSource(url) {
  try {
    const xhr = new XMLHttpRequest();
    nativeXhrOpen.call(xhr, 'GET', url, false);
    nativeXhrSend.call(xhr);
    return xhr.status === 0 || xhr.status === 200 ? xhr.responseText : null;
  } catch (err) {
    log('no se pudo leer el blob del worker', err);
    return null;
  }
}

/**
 * Construye una URL de blob con el payload antepuesto al código original.
 * @param {string} url
 * @returns {string|null}
 */
function buildPatchedUrl(url) {
  let source;
  if (url.startsWith('blob:')) {
    const original = readBlobSource(url);
    if (original === null) return null;
    source = `${PAYLOAD_SOURCE}\n;${original}`;
  } else {
    // Worker desde una URL de red: no se descarga (evita CORS y duplicar
    // tráfico); se delega en importScripts, que preserva la URL base.
    source = `${PAYLOAD_SOURCE}\n;importScripts(${JSON.stringify(new URL(url, location.href).href)});`;
  }
  const blob = new Blob([source], { type: 'text/javascript' });
  const patched = createObjectURL(blob);
  // El blob queda retenido por el worker en ejecución; se revoca la URL en el
  // siguiente turno del bucle de eventos para no filtrar entradas en el
  // registro de object URLs (fuga de memoria clásica de este patrón).
  setTimeout(() => revokeObjectURL(patched), 0);
  return patched;
}

/**
 * Login del canal que se está viendo, leído de la ruta (`/<login>`), o null.
 * @returns {string|null}
 */
function loginFromLocation() {
  try {
    return normalizeLogin(location.pathname.split('/')[1] || '');
  } catch {
    return null;
  }
}

/**
 * ¿Es un worker que se puede instrumentar? Solo los clásicos del mismo
 * origen que la página (el de IVS es un `blob:` de twitch.tv). Los de módulo,
 * los `data:` y los de otro origen se crean con el constructor nativo, sin
 * tocar: forzarlos a clásico o cargarlos con `importScripts` cambiaría su
 * comportamiento (un módulo dejaría de funcionar y uno de otro origen, que el
 * navegador rechaza, se cargaría).
 *
 * @param {string} url
 * @param {WorkerOptions} [options]
 * @returns {boolean}
 */
function canPatch(url, options) {
  if (options && typeof options === 'object' && options.type !== undefined && options.type !== 'classic') return false;
  const parsed = new URL(url, location.href);
  if (parsed.protocol !== 'blob:' && parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
  return parsed.origin === location.origin;
}

/**
 * @param {Worker} worker
 */
function instrument(worker) {
  const ordinal = workerSeq < 999 ? ++workerSeq : workerSeq;

  // Su puerto privado, en el primer mensaje: el worker solo acepta ese. El
  // otro extremo va al puente por el canal de control.
  const channel = new NativeMessageChannel();
  workerPost.call(worker, { [MSG.PORT]: true }, [getPort1.call(channel)]);
  handOver({ worker: ordinal }, getPort2.call(channel));

  // P1: el login de la URL de la página, para que el
  // worker empiece la cadena alternativa al crearse, sin esperar a la
  // maestra. Viaja por el canal heredado (el mapa, sin entradas); el worker
  // lo vuelve a validar y la maestra de site siempre manda sobre él.
  const login = loginFromLocation();
  if (login) workerPost.call(worker, { [MSG.WEAVER_MAP]: { channel: login, entries: [] } });
}

/** Entrega al puente el puerto de un worker, o lo guarda hasta que llegue el canal. */
function handOver(message, port) {
  if (control) {
    portPost.call(control, message, [port]);
    return;
  }
  pendingPorts.push({ message, port });
  if (pendingPorts.length > MAX_PENDING_PORTS) portClose.call(pendingPorts.shift().port);
}

/**
 * @param {string|URL} scriptUrl
 * @param {WorkerOptions} [options]
 */
function PatchedWorker(scriptUrl, options) {
  let target = null;
  try {
    const url = String(scriptUrl);
    if (enabled && canPatch(url, options)) target = buildPatchedUrl(url);
  } catch (err) {
    log('fallo al parchear el worker, se usa el original', err);
    target = null;
  }
  // Cualquier worker que no se instrumenta, con sus argumentos tal cual.
  if (!target) return new NativeWorker(scriptUrl, options);

  // Solo llegan aquí workers clásicos: el payload es un IIFE.
  const worker = new NativeWorker(target, { ...options, type: 'classic' });
  instrument(worker);
  return worker;
}

PatchedWorker.prototype = NativeWorker.prototype;
Object.defineProperty(PatchedWorker, 'name', { value: 'Worker' });
// Algunos scripts detectan parcheos comparando `toString`. Se devuelve la firma
// nativa para no alterar el comportamiento del reproductor.
PatchedWorker.toString = () => NativeWorker.toString();

try {
  Object.defineProperty(window, 'Worker', {
    value: PatchedWorker,
    writable: true,
    configurable: true,
  });
} catch (err) {
  log('no se pudo sustituir Worker', err);
}

/* -------------------------------------------------------------------------- */
/* Canal de control con el mundo aislado                                      */
/* -------------------------------------------------------------------------- */

/** Configuración del puente: solo decide si se instrumentan los workers nuevos. */
function onControl(event) {
  try {
    const data = getEventData.call(event);
    const cfg = data && typeof data === 'object' ? data[MSG.CONFIG] : null;
    if (cfg && typeof cfg === 'object' && typeof cfg.enabled === 'boolean') enabled = cfg.enabled;
  } catch {
    // Un mensaje raro no cambia nada.
  }
}

function onHandshake(event) {
  try {
    const data = getEventData.call(event);
    if (!data || typeof data !== 'object' || !hasOwn(data, CONTROL_MSG)) return;
    // Nuestro: nadie más lo ve (esta escucha en captura es la primera de la ventana).
    stopImmediate.call(event);
    const port = getEventPorts.call(event)[0];
    // `isTrusted` es propio de cada evento y no se puede falsificar: un
    // `dispatchEvent` sintético de la página no vale.
    if (control || event.isTrusted !== true || getEventSource.call(event) !== window || data[CONTROL_MSG] !== true || !port) return;
    control = port;
    addListener.call(control, 'message', onControl);
    portStart.call(control);
    removeListener.call(window, 'message', onHandshake, true);
    for (const { message, port: p } of pendingPorts.splice(0)) portPost.call(control, message, [p]);
  } catch (err) {
    log('canal de control no establecido', err);
  }
}

addListener.call(window, 'message', onHandshake, true);

log('inyector instalado');
