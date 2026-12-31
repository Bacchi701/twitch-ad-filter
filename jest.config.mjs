/**
 * Dos proyectos separados: las pruebas unitarias son puras y rápidas (sin
 * navegador); las e2e levantan Chrome con la extensión cargada y necesitan
 * ejecutarse en serie.
 *
 * Los globs de `testMatch` no llevan `<rootDir>` a propósito. Jest convierte
 * las `\` de la ruta a `/` para usarla como glob, salvo la que precede a un
 * punto (la toma por un escape), así que en Windows un repositorio bajo
 * `...\.claude\worktrees\<nombre>` no encontraba ninguna prueba. Por el mismo
 * motivo, tampoco debe usarse `<rootDir>` en `testPathIgnorePatterns`.
 *
 * `roots` (que es una lista de carpetas, no un glob) acota la búsqueda a este
 * checkout: sin él, el `**` inicial haría que el checkout principal ejecutara
 * también las pruebas de sus worktrees.
 */
const roots = ['<rootDir>/src', '<rootDir>/tests'];

/**
 * La cobertura se configura aquí arriba porque jest solo lee estas opciones en
 * la configuración global: dentro de `projects` se ignoraban y el umbral no se
 * aplicaba nunca. Proveedor v8, porque sin `transform` no hay instrumentación
 * de babel. `test:unit` la activa con `--coverage`.
 */
export default {
  coverageProvider: 'v8',
  collectCoverageFrom: ['src/core/**/*.js'],
  coverageThreshold: {
    global: { branches: 75, functions: 85, lines: 85, statements: 85 },
  },
  projects: [
    {
      displayName: 'unit',
      testEnvironment: 'node',
      roots,
      testMatch: ['**/tests/unit/**/*.test.js'],
      transform: {},
    },
    {
      displayName: 'e2e',
      testEnvironment: 'node',
      roots,
      testMatch: ['**/tests/e2e/**/*.test.js'],
      transform: {},
      // Los timeouts se declaran por prueba (tercer argumento de `test`):
      // `testTimeout` no es una opción válida dentro de un proyecto.
    },
  ],
};
