import { ExactDecimal, JsonSourcePolicy, IdentifierPolicy, TextPolicy, ValidationPolicy } from '../components/cedar-validation-policy.mjs';
export { ExactDecimal, JsonSourcePolicy, IdentifierPolicy, TextPolicy, ValidationPolicy };
// The artifact parser requires an object; the wrapper also permits HTTP arrays and primitives.
export function parseJson(source) {
  const wrapper = JsonSourcePolicy.parse('{"value":' + source + '}');
  if (Object.keys(wrapper).length !== 1) throw new SyntaxError('Unexpected trailing JSON content');
  return wrapper.value;
}
export function canonicalJson(value) {
  if (value === undefined) return 'undefined';
  function write(node) {
    if (node === null) return 'null';
    if (typeof node === 'string' || typeof node === 'boolean') return JSON.stringify(node);
    if (typeof node === 'number') return Number.isSafeInteger(node) ? (node === 0 ? '0' : String(node)) : JsonSourcePolicy.stringify(node);
    if (ExactDecimal.isExact(node)) return node.toString();
    if (Array.isArray(node)) {
      if (!node.length) return '[]';
      const parts = new Array(node.length);
      for (let i = 0; i < node.length; i++) parts[i] = node[i] === undefined ? 'null' : write(node[i]);
      return '[' + parts.join(',') + ']';
    }
    if (typeof node === 'object') {
      const keys = Object.keys(node).sort();
      if (!keys.length) return '{}';
      const parts = [];
      for (let i = 0; i < keys.length; i++) {
        const key = keys[i];
        const child = node[key];
        if (child !== undefined) parts.push(JSON.stringify(key) + ':' + write(child));
      }
      return '{' + parts.join(',') + '}';
    }
    return JsonSourcePolicy.stringify(node);
  }
  return write(value);
}
