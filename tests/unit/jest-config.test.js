/**
 * Jest tiene que encontrar las pruebas también cuando el repositorio vive bajo
 * `.claude/worktrees/` (los worktrees del `implementador`).
 *
 * El fallo original: `jest-util` convierte las `\` de `<rootDir>` a `/` para
 * usarlo como glob, pero deja intacta la que precede a un punto (la toma por
 * un escape), así que en Windows el glob de un repositorio en
 * `...\.claude\worktrees\x` no casaba con ningún archivo. El arreglo es no
 * poner `<rootDir>` dentro de `testMatch` y acotar la búsqueda con `roots`,
 * que no es un glob.
 *
 * Aquí se ejecuta el Jest real con `--listTests` sobre copias mínimas del
 * repositorio (solo la configuración y una prueba de mentira) en una carpeta
 * temporal, y sobre el repositorio de verdad.
 */

import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import config from '../../jest.config.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const jestBin = resolve(root, 'node_modules', 'jest', 'bin', 'jest.js');

/**
 * Lista las pruebas que Jest encuentra en `dir` para un proyecto.
 * @param {string} dir
 * @param {'unit'|'e2e'} project
 * @returns {string[]} Rutas relativas a `dir`, con `/` y ordenadas.
 */
function listTests(dir, project) {
  const result = spawnSync(
    process.execPath,
    ['--experimental-vm-modules', jestBin, '--listTests', '--json', '--selectProjects', project],
    { cwd: dir, encoding: 'utf8', env: { ...process.env, NODE_OPTIONS: '' } },
  );
  if (result.status !== 0) {
    throw new Error(`jest --listTests falló (${result.status}):\n${result.stdout}\n${result.stderr}`);
  }
  const line = result.stdout.split('\n').find((l) => l.trim().startsWith('['));
  const base = realpathSync(dir);
  return JSON.parse(line)
    .map((file) => relative(base, realpathSync(file)).split(sep).join('/'))
    .sort();
}

/**
 * Crea un repositorio mínimo: la configuración real de Jest y una prueba por
 * proyecto.
 * @param {string} dir
 * @param {string} name Nombre que distingue las pruebas de este repositorio.
 */
function makeRepo(dir, name) {
  mkdirSync(join(dir, 'tests', 'unit'), { recursive: true });
  mkdirSync(join(dir, 'tests', 'e2e'), { recursive: true });
  mkdirSync(join(dir, 'src'), { recursive: true });
  copyFileSync(join(root, 'jest.config.mjs'), join(dir, 'jest.config.mjs'));
  writeFileSync(join(dir, 'package.json'), '{"type":"module"}\n');
  writeFileSync(join(dir, 'tests', 'unit', `${name}.test.js`), "test('x', () => {});\n");
  writeFileSync(join(dir, 'tests', 'e2e', `${name}.e2e.test.js`), "test('x', () => {});\n");
}

/**
 * @param {string} dir
 * @returns {string[]} Todos los `*.test.js` bajo `dir`, relativos a la raíz.
 */
function walkTests(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkTests(full));
    else if (entry.name.endsWith('.test.js')) out.push(relative(root, full).split(sep).join('/'));
  }
  return out.sort();
}

describe('configuración de Jest', () => {
  test('ningún glob de testMatch depende de <rootDir>', () => {
    for (const project of config.projects) {
      expect(project.testMatch.length).toBeGreaterThan(0);
      for (const glob of project.testMatch) expect(glob).not.toContain('<rootDir>');
      // `testPathIgnorePatterns` con `<rootDir>` tiene el mismo defecto.
      for (const pattern of project.testPathIgnorePatterns ?? []) expect(pattern).not.toContain('<rootDir>');
    }
  });

  test('la búsqueda queda acotada a src/ y tests/ del propio repositorio', () => {
    for (const project of config.projects) {
      expect(project.roots).toEqual(['<rootDir>/src', '<rootDir>/tests']);
    }
  });
});

describe('Jest encuentra las pruebas', () => {
  /** @type {string} */ let tmp;
  /** @type {string} */ let main;
  /** @type {string} */ let worktree;

  beforeAll(() => {
    tmp = mkdtempSync(join(tmpdir(), 'ttvab-jest-'));
    main = join(tmp, 'repo');
    worktree = join(main, '.claude', 'worktrees', 'x');
    makeRepo(main, 'principal');
    makeRepo(worktree, 'worktree');
  });

  afterAll(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  test('dentro de un worktree de .claude/worktrees/', () => {
    expect(listTests(worktree, 'unit')).toEqual(['tests/unit/worktree.test.js']);
    expect(listTests(worktree, 'e2e')).toEqual(['tests/e2e/worktree.e2e.test.js']);
  }, 60000);

  test('en el checkout principal, sin colarse las pruebas de sus worktrees', () => {
    expect(listTests(main, 'unit')).toEqual(['tests/unit/principal.test.js']);
    expect(listTests(main, 'e2e')).toEqual(['tests/e2e/principal.e2e.test.js']);
  }, 60000);

  test('en este repositorio no se pierde ninguna: las mismas que hay en disco', () => {
    const unit = walkTests(join(root, 'tests', 'unit'));
    expect(unit.length).toBeGreaterThanOrEqual(8);
    expect(listTests(root, 'unit')).toEqual(unit);
    expect(listTests(root, 'e2e')).toEqual(walkTests(join(root, 'tests', 'e2e')));
  }, 60000);
});
