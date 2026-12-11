import { ExactDecimal, JsonSourcePolicy, IdentifierPolicy, TextPolicy, ValidationPolicy } from '../components/cedar-validation-policy.mjs';
export { ExactDecimal, JsonSourcePolicy, IdentifierPolicy, TextPolicy, ValidationPolicy };
// The artifact parser requires an object; the wrapper also permits HTTP arrays and primitives.
export function parseJson(source) {
  const wrapper = JsonSourcePolicy.parse('{"value":' + source + '}');
  if (Object.keys(wrapper).length !== 1) throw new SyntaxError('Unexpected trailing JSON content');
  return wrapper.value;
}
const MAXIMUM_NESTING = 1000;
export function canonicalJson(value) {
  if (value === undefined) return 'undefined';
  const active = new Set();
  function write(node, depth) {
    if (node === null) return 'null';
    if (typeof node === 'string' || typeof node === 'boolean') return JSON.stringify(node);
    if (typeof node === 'number') {
      return Number.isSafeInteger(node) ? (node === 0 ? '0' : String(node)) : JsonSourcePolicy.stringify(node);
    }
    if (ExactDecimal.isExact(node)) return node.toString();
    if (typeof node === 'object') {
      if (depth >= MAXIMUM_NESTING || active.has(node)) {
        throw new TypeError('Cyclic JSON value or nesting limit exceeded');
      }
      const isArray = Array.isArray(node);
      if (!isArray) {
        const proto = Object.getPrototypeOf(node);
        if (proto !== Object.prototype && proto !== null) {
          throw new TypeError('Expected a plain JSON object');
        }
      }
      if (typeof node.toJSON === 'function') {
        throw new TypeError('Unexpected toJSON method on JSON value');
      }
      active.add(node);
      try {
        if (isArray) {
          if (!node.length) return '[]';
          const parts = new Array(node.length);
          for (let i = 0; i < node.length; i++) parts[i] = node[i] === undefined ? 'null' : write(node[i], depth + 1);
          return '[' + parts.join(',') + ']';
        }
        const keys = Object.keys(node).sort();
        if (!keys.length) return '{}';
        const parts = [];
        for (let i = 0; i < keys.length; i++) {
          const key = keys[i];
          const child = node[key];
          if (child !== undefined) parts.push(JSON.stringify(key) + ':' + write(child, depth + 1));
        }
        return '{' + parts.join(',') + '}';
      } finally {
        active.delete(node);
      }
    }
    return JsonSourcePolicy.stringify(node);
  }
  return write(value, 0);
}
