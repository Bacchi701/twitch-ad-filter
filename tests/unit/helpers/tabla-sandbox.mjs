/**
 * La tabla de `chrome://sandbox`, para los dobles de las pruebas unitarias del
 * lanzador (que no abren ningún navegador).
 *
 * Es una copia de lo que escribe Chrome for Testing 155.0.8059.39 en Windows
 * 11 con el lanzador (destino simulado, sin ventana), medida al añadir la
 * barrera del sandbox: la cabecera y una fila por proceso, cada una con el
 * texto de sus nueve celdas. Los PID y el identificador del AppContainer son
 * inventados; lo demás (tipos, nombres, niveles) es lo que se leyó. Con un
 * Chrome de verdad lo vigila `tests/e2e/lanzador.e2e.test.js`.
 */

/** La cabecera, tal como la escribe la página. */
export const SANDBOX_HEADER = Object.freeze([
  'Process',
  'Type',
  'Name',
  'Sandbox',
  'Lockdown',
  'Integrity',
  'Mitigations',
  'Component Filter',
  'Lowbox/AppContainer',
]);

/** El botón de desplegar con el que la página encabeza algunas celdas (U+2795). */
const EXPANDER = String.fromCodePoint(0x2795);

/** Un AppContainer inventado, con la forma de los de verdad. */
export const APP_CONTAINER = `${EXPANDER}S-1-15-2-1000000000-2000000000-3000000000-4000000000-500000000-600000000-700000000`;

/**
 * La fila de un proceso con política de sandbox.
 *
 * @param {number} pid
 * @param {string} type      «GPU», «Utility», «Renderer»…
 * @param {string} name      El nombre del servicio; vacío en los renderizadores.
 * @param {string} sandbox   «GPU», «Network», «Service», «Audio», «Renderer»…
 * @param {string} lockdown
 * @param {string} integrity
 * @param {string} [container]
 * @returns {string[]}
 */
export const sandboxedRow = (pid, type, name, sandbox, lockdown, integrity, container = '') => [
  String(pid),
  type,
  name,
  sandbox,
  lockdown,
  integrity,
  `${EXPANDER}01111001010110000100000000010000`,
  '00000001',
  container,
];

/**
 * La fila de un proceso SIN política de sandbox: la página pone «Not
 * Sandboxed» y deja vacías las demás celdas.
 *
 * @param {number} pid
 * @param {string} type
 * @param {string} name
 * @returns {string[]}
 */
export const unsandboxedRow = (pid, type, name) => [String(pid), type, name, 'Not Sandboxed', '', '', '', '', ''];

/** Cada fila medida, por separado, para que las pruebas cambien una sola. */
export const ROWS = Object.freeze({
  gpu: () => sandboxedRow(15588, 'GPU', 'GPU', 'GPU', 'Limited', 'S-1-16-4096 Low'),
  network: () => sandboxedRow(16084, 'Utility', 'Network Service', 'Network', 'None', 'Default', APP_CONTAINER),
  storage: () => sandboxedRow(23864, 'Utility', 'Storage Service', 'Service', 'Lockdown', 'S-1-16-0 Untrusted'),
  // El que nace al reproducir sonido.
  audio: () => sandboxedRow(25272, 'Utility', 'Audio Service', 'Audio', 'Restricted Non Admin', 'S-1-16-4096 Low'),
  renderer: (pid = 25892) => sandboxedRow(pid, 'Renderer', '', 'Renderer', 'Lockdown', 'S-1-16-0 Untrusted'),
});

/**
 * La tabla de un navegador recién lanzado en el que todo va con sandbox.
 *
 * @param {Object} [changes]
 * @param {Partial<Record<'gpu'|'network'|'storage', string[]|null>>} [changes.replace]
 *   Otra fila en lugar de la medida, o `null` para quitarla.
 * @param {string[][]} [changes.extra]  Filas de más, detrás de las de los servicios.
 * @returns {string[][]}
 */
export function sandboxTable({ replace = {}, extra = [] } = {}) {
  const services = ['gpu', 'network', 'storage']
    .map((key) => (Object.hasOwn(replace, key) ? replace[key] : ROWS[key]()))
    .filter((row) => row !== null);
  return [[...SANDBOX_HEADER], ...services, ...extra, ROWS.renderer(25892), ROWS.renderer(9752)];
}

/** Lo que el lanzador cuenta de cada proceso de esa tabla: sin PID ni identificador del AppContainer. */
export const SANDBOX_PROCESSES = Object.freeze([
  { type: 'GPU', name: 'GPU', sandbox: 'GPU', lockdown: 'Limited', integrity: 'S-1-16-4096 Low', appContainer: false },
  { type: 'Utility', name: 'Network Service', sandbox: 'Network', lockdown: 'None', integrity: 'Default', appContainer: true },
  { type: 'Utility', name: 'Storage Service', sandbox: 'Service', lockdown: 'Lockdown', integrity: 'S-1-16-0 Untrusted', appContainer: false },
  { type: 'Renderer', name: '', sandbox: 'Renderer', lockdown: 'Lockdown', integrity: 'S-1-16-0 Untrusted', appContainer: false },
  { type: 'Renderer', name: '', sandbox: 'Renderer', lockdown: 'Lockdown', integrity: 'S-1-16-0 Untrusted', appContainer: false },
]);
