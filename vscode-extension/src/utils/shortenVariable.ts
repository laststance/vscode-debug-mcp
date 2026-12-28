import { MAX_FUNCTION_SIGNATURE_LENGTH, MAX_VARIABLE_VALUE_LENGTH } from "../constants";

/** One variable as the bridge returns it. */
export interface DebugVariable {
  name: string;
  value: string;
  type?: string;
  variablesReference: number;
  /** Present when `value` was cut. Ask again with `full: true` to get all of it. */
  truncated?: true;
}

/**
 * Cuts a variable to a size an agent can read: a function keeps its signature, any other value its first characters.
 * {@link DebugController} calls it for every variable unless the request says `full: true`.
 *
 * @param variable - Variable as the debug adapter reported it.
 * @returns
 * - the same variable when its value is already short
 * - a copy with a cut `value` and `truncated: true` otherwise
 * @example
 * shortenVariable({ name: "add", value: "ƒ add(a, b) {\n  return a + b;\n}", type: "Function", variablesReference: 3 })
 * // => { name: "add", value: "ƒ add(a, b) …", type: "Function", variablesReference: 3, truncated: true }
 */
export function shortenVariable(variable: DebugVariable): DebugVariable {
  const isFunction =
    variable.type?.toLowerCase() === "function" || variable.value.startsWith("ƒ");
  const shortValue = isFunction
    ? readSignature(variable.value).slice(0, MAX_FUNCTION_SIGNATURE_LENGTH)
    : variable.value.slice(0, MAX_VARIABLE_VALUE_LENGTH);

  if (shortValue.length === variable.value.length) return variable;
  return { ...variable, value: `${shortValue.trimEnd()} …`, truncated: true };
}

/** Text of a function or class up to where its body starts. */
function readSignature(source: string): string {
  // `class Foo extends Bar { ... }` has no parameter list
  if (/^(ƒ\s*)?class\b/.test(source)) return source.split("{", 1)[0];

  const parametersStart = source.indexOf("(");
  const arrowStart = source.indexOf("=>");
  // `x => x * 2` has no parentheses around its parameter
  if (arrowStart !== -1 && (parametersStart === -1 || arrowStart < parametersStart)) {
    return source.slice(0, arrowStart);
  }
  if (parametersStart === -1) return source;

  // Find the matching ")", because a parameter default may hold its own parentheses
  let depth = 0;
  for (let index = parametersStart; index < source.length; index++) {
    if (source[index] === "(") depth++;
    if (source[index] === ")") depth--;
    if (depth === 0) return source.slice(0, index + 1);
  }
  return source;
}
