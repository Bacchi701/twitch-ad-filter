/**
 * Lectura de llamadas en el texto de un archivo, para las guardas estáticas de
 * `tests/unit/` que necesitan mirar los argumentos de una llamada («¿en qué
 * dirección escucha?», «¿con qué señal?»).
 *
 * No es un analizador de JavaScript. Sigue paréntesis, corchetes y llaves, y se
 * salta cadenas y comentarios; no entiende las expresiones regulares literales
 * ni las expresiones `${…}` de una plantilla. Para lo que se le pide basta, y
 * ante lo que no entiende (una llamada que no se cierra) no calla: devuelve
 * `null`, y quien la usa lo cuenta como un hallazgo.
 */

const QUOTES = '\'"`';

/**
 * Los argumentos de una llamada, texto a texto, separados por sus comas de
 * primer nivel y sin los comentarios que lleven dentro.
 *
 * @param {string} source
 * @param {number} open  Posición del paréntesis que abre la llamada.
 * @returns {string[]|null}  `null` si la llamada no se cierra.
 */
export function callArguments(source, open) {
  const args = [];
  let current = '';
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    const char = source[i];
    if (QUOTES.includes(char)) {
      // La cadena entera, tal cual: lo que lleve dentro no abre ni cierra nada.
      let end = i + 1;
      while (end < source.length && source[end] !== char) end += source[end] === '\\' ? 2 : 1;
      current += source.slice(i, end + 1);
      i = end;
    } else if (char === '/' && source[i + 1] === '/') {
      const end = source.indexOf('\n', i);
      i = end === -1 ? source.length : end - 1;
    } else if (char === '/' && source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2);
      i = end === -1 ? source.length : end + 1;
    } else if ('([{'.includes(char)) {
      if (depth > 0) current += char;
      depth++;
    } else if (')]}'.includes(char)) {
      depth--;
      if (depth === 0) {
        // Una coma final (`f(a, b,)`) no es un argumento más.
        if (current.trim() !== '' || args.length === 0) args.push(current.trim());
        return args.length === 1 && args[0] === '' ? [] : args;
      }
      current += char;
    } else if (char === ',' && depth === 1) {
      args.push(current.trim());
      current = '';
    } else {
      current += char;
    }
  }
  return null;
}

/**
 * Todas las llamadas a algo, con su línea y sus argumentos.
 *
 * @param {string} source
 * @param {RegExp} callee  Con la bandera `g`. Tiene que casar hasta el paréntesis que abre la llamada, incluido.
 * @returns {Array<{line:number, args:string[]|null}>}  `args` es `null` si la llamada no se cierra.
 */
export function findCalls(source, callee) {
  return [...source.matchAll(callee)].map((match) => ({
    line: source.slice(0, match.index).split('\n').length,
    args: callArguments(source, match.index + match[0].length - 1),
  }));
}

/**
 * El valor de un argumento que es una cadena literal, sin interpolaciones.
 *
 * @param {string|undefined} arg
 * @returns {string|null}  `null` si no lo es (una variable, una expresión, una plantilla con `${…}`).
 */
export function stringLiteral(arg) {
  const match = /^(['"`])([^'"`\\$\n]*)\1$/.exec(String(arg ?? '').trim());
  return match ? match[2] : null;
}
