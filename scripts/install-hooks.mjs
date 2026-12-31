#!/usr/bin/env node
/**
 * Activa en este clon los hooks de git versionados en .githooks/ (pre-commit,
 * commit-msg y pre-push, que escanean datos sensibles). Lo ejecuta npm al
 * instalar (script «prepare» de package.json), para que ningún clon quede sin
 * protección. Fuera de un repositorio git no hace nada.
 */
import { execFileSync } from 'node:child_process';

const git = (...args) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();

let inside = false;
try {
  inside = git('rev-parse', '--is-inside-work-tree') === 'true';
} catch {
  inside = false;
}
if (!inside) {
  console.log('install-hooks: no es un repositorio git; no hay hooks que activar.');
} else {
  let current = '';
  try {
    current = git('config', '--local', '--get', 'core.hooksPath');
  } catch {
    current = '';
  }
  if (current !== '.githooks') {
    git('config', '--local', 'core.hooksPath', '.githooks');
    console.log('install-hooks: hooks activados (core.hooksPath = .githooks).');
  }
}
