import { ExactDecimal, JsonSourcePolicy, canonicalJson } from './json-policy.mjs';
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value) && !ExactDecimal.isExact(value);
const keyOf = canonicalJson;
const definition = value => object(value) && object(value._ui) && object(value.properties) &&
  typeof value['@id'] === 'string' && value['@id'];

/** Key-order-independent JSON equality matching `canonicalJson(a) === canonicalJson(b)` without allocations. */
export function sameJson(a, b) {
  if (typeof a === 'number' && !Number.isFinite(a)) keyOf(a);
  if (typeof b === 'number' && !Number.isFinite(b)) keyOf(b);
  if (Object.is(a, b)) return true;
  if (a === undefined || b === undefined) return false;
  if (a === null || b === null) return false;
  const aExact = ExactDecimal.isExact(a), bExact = ExactDecimal.isExact(b);
  if (aExact || bExact) {
    if (aExact && bExact) return a.toString() === b.toString();
    if (typeof a === 'number' || typeof b === 'number') return keyOf(a) === keyOf(b);
    return false;
  }
  if (typeof a !== 'object' || typeof b !== 'object') return a === b;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      const av = a[i] === undefined ? null : a[i];
      const bv = b[i] === undefined ? null : b[i];
      if (!sameJson(av, bv)) return false;
    }
    return true;
  }
  const aKeys = Object.keys(a), bKeys = Object.keys(b);
  let aDefined = 0;
  for (let i = 0; i < aKeys.length; i++) {
    const k = aKeys[i], av = a[k];
    if (av === undefined) continue;
    aDefined++;
    if (!Object.hasOwn(b, k) || !sameJson(av, b[k])) return false;
  }
  let bDefined = 0;
  for (let i = 0; i < bKeys.length; i++) if (b[bKeys[i]] !== undefined) bDefined++;
  return aDefined === bDefined;
}

function setProp(target, key, value) {
  Object.defineProperty(target, key, { value, enumerable: true, configurable: true, writable: true });
}

// A key is a placement name, not the identity of the definition placed there.
// Reused definitions can share an @id: their property IRI disambiguates placements.
// Neither index chooses arbitrarily when an identity occurs more than once.
function childIndex(properties, placement = false) {
  const index = new Map();
  for (const [key, value] of Object.entries(properties)) {
    const child = object(value?.items) ? value.items : value;
    if (!object(child) || !object(child._ui) || !object(child.properties) ||
      typeof child['@id'] !== 'string' || !child['@id']) continue;
    const iri = properties['@context']?.properties?.[key]?.enum?.[0];
    if (placement && (typeof iri !== 'string' || !iri)) continue;
    const identity = placement ? JSON.stringify([child['@id'], iri]) : child['@id'];
    index.set(identity, index.has(identity) ? null : key);
  }
  return index;
}
function childSources(opened, edited) {
  const sources = new Map();
  for (const placement of [false, true]) {
    const before = childIndex(opened, placement), after = childIndex(edited, placement);
    for (const [identity, key] of after) {
      const source = before.get(identity);
      if (key !== null && source != null && !sources.has(key)) sources.set(key, source);
    }
  }
  return sources;
}

/**
 * The component projects an older artifact into its current schema vocabulary.
 * Compare edits with that initial projection, not with the stored representation:
 * rebuilding the same document must not become an implicit schema migration.
 * Arrays are complete authored values (order, types, choices and constraints).
 */
export function applyAuthorChanges(stored, opened, edited, replacements = []) {
  if (sameJson(opened, edited)) return JsonSourcePolicy.clone(stored);
  if (!object(opened) || !object(edited)) return JsonSourcePolicy.clone(edited);
  // An explicit reusable-version replacement adopts that complete definition. Hidden branches
  // retained for ordinary editing must not be carried from the old identity into the new one.
  if (definition(opened) && definition(edited) && opened['@id'] !== edited['@id']) {
    const source = replacements.find(entry => entry.artifact['@id'] === edited['@id']);
    if (!source) return JsonSourcePolicy.clone(edited);
    const raw = JsonSourcePolicy.clone(source.artifact), projection = JsonSourcePolicy.clone(source.projection);
    // These flags belong to the field's placement. Preserve explicit false in an older source
    // when CED omits the default, while applying any deliberate placement change.
    for (const [group, keys] of [['_ui', ['hidden', 'continuePreviousLine', 'valueRecommendationEnabled']],
      ['_valueConstraints', ['requiredValue', 'recommendedValue']]]) {
      for (const key of keys) {
        const value = edited[group]?.[key];
        if (Object.hasOwn(edited[group] ?? {}, key)) {
          (projection[group] ??= {})[key] = value; (raw[group] ??= {})[key] = value;
        } else {
          if (projection[group]) delete projection[group][key];
          if (raw[group]?.[key] === true) raw[group][key] = false;
        }
      }
    }
    return applyAuthorChanges(raw, projection, edited, replacements);
  }
  // Repeat cardinality moves a definition under `items`; it does not replace
  // that definition with the component's normalized projection of it.
  if (edited.type === 'array' && definition(opened) && definition(edited.items))
    return { ...JsonSourcePolicy.clone(edited), items: applyAuthorChanges(stored, opened, edited.items, replacements) };
  if (opened.type === 'array' && definition(opened.items) && definition(edited))
    return applyAuthorChanges(stored?.items, opened.items, edited, replacements);
  const result = {};
  const sources = childSources(opened, edited);
  const hasStored = object(stored);
  const resolved = key => {
    const source = sources.get(key) ?? key;
    return Object.hasOwn(opened, source)
      ? applyAuthorChanges(hasStored && Object.hasOwn(stored, source) ? stored[source] : undefined, opened[source], edited[key], replacements)
      : JsonSourcePolicy.clone(edited[key]);
  };
  if (hasStored) {
    for (const key of Object.keys(stored)) {
      if (!Object.hasOwn(opened, key) && !Object.hasOwn(edited, key)) {
        setProp(result, key, JsonSourcePolicy.clone(stored[key]));
      } else if (Object.hasOwn(edited, key)) {
        const value = resolved(key);
        if (value !== undefined) setProp(result, key, value);
      }
    }
  }
  for (const key of Object.keys(edited)) {
    if (hasStored && Object.hasOwn(stored, key)) continue;
    const value = resolved(key);
    if (value !== undefined) setProp(result, key, value);
  }
  return result;
}

/**
 * The stored artifact with each shape the designer reports having superseded put as its projection holds
 * it: the projection's value where it has one, and nothing where it has none. These are shapes the
 * designer cannot represent and the server refuses, so retaining them would carry a refusal into every
 * save. Every other stored branch is left exactly as it was, to be retained as before.
 */
export function supersede(stored, shapes = []) {
  const result = JsonSourcePolicy.clone(stored);
  for (const shape of shapes) {
    const parts = shape.location.split('/').slice(1).map(part => part.replaceAll('~1', '/').replaceAll('~0', '~'));
    const key = parts.pop();
    // A location whose container is missing no longer describes this artifact, and is left alone.
    let parent = result;
    for (const part of parts) parent = object(parent) && Object.hasOwn(parent, part) ? parent[part] : undefined;
    if (!object(parent) || key === undefined) continue;
    if (Object.hasOwn(shape, 'value'))
      Object.defineProperty(parent, key, {value: JsonSourcePolicy.clone(shape.value), enumerable: true, configurable: true, writable: true});
    else delete parent[key];
  }
  return result;
}
