import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { configure } from '../scripts/designer.mjs';

// This check fails when the host's configuration declares a key that nothing reads. The written
// keys come from running the writers or from the literal the host assigns. The read keys come
// from the host's served source, read as text: a property access, a bracket access with a string,
// a destructuring pattern, or, for a global, a bare identifier. Comments do not count as reads.

const root = fileURLToPath(new URL('../', import.meta.url));

// Keys that something outside this repository reads, which text search here cannot see.
const EXTERNAL_READS = [
  { surface: 'version.js', key: 'cedarSourceCommit', reason: 'The cache smoke in cedar-development (ops/e2e/frontend-cache-smoke.mjs) compares it with the commit it expects.' },
  { surface: 'version.js', key: 'cedarDevelopmentMode', reason: 'The cache smoke in cedar-development checks it against the cache policy, and the performance lab sets it to false.' },
];

// The tokenizer handles comments, strings, template literals and regular expression literals well
// enough for the host's modules. A template literal becomes a template token holding its static
// parts, followed by the tokens of its interpolations.
export function tokenize(source) {
  const tokens = [];
  const regexAfter = /[(,=:[!&|?{};+\-*%<>~^]$|^$|\b(?:return|typeof|case|throw|await)$/;
  let i = 0;
  const previous = () => tokens.at(-1)?.value ?? '';
  function template() {
    const parts = [''], inner = [];
    i++;
    while (i < source.length && source[i] !== '`') {
      if (source[i] === '\\') { parts[parts.length - 1] += source.slice(i, i + 2); i += 2; continue; }
      if (source.startsWith('${', i)) {
        i += 2;
        let depth = 1;
        const start = i;
        while (depth) {
          if (source[i] === '{') depth++;
          if (source[i] === '}') depth--;
          i++;
        }
        inner.push(...tokenize(source.slice(start, i - 1)));
        parts.push('');
        continue;
      }
      parts[parts.length - 1] += source[i++];
    }
    i++;
    tokens.push({ type: 'template', value: parts.join(''), parts }, ...inner);
  }
  while (i < source.length) {
    const c = source[i];
    if (/\s/.test(c)) { i++; continue; }
    if (source.startsWith('//', i)) { i = source.indexOf('\n', i) + 1 || source.length; continue; }
    if (source.startsWith('/*', i)) { i = source.indexOf('*/', i + 2) + 2; continue; }
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (source[j] !== c) j += source[j] === '\\' ? 2 : 1;
      tokens.push({ type: 'string', value: source.slice(i + 1, j) });
      i = j + 1;
      continue;
    }
    if (c === '`') { template(); continue; }
    if (c === '/' && regexAfter.test(previous())) {
      let j = i + 1, klass = false;
      while (klass || source[j] !== '/') {
        if (source[j] === '\\') j++;
        else if (source[j] === '[') klass = true;
        else if (source[j] === ']') klass = false;
        j++;
      }
      j++;
      while (/[a-z]/.test(source[j])) j++;
      tokens.push({ type: 'regex', value: source.slice(i, j) });
      i = j;
      continue;
    }
    const word = /^[\p{L}_$][\p{L}\p{N}_$]*|^\d[\w.]*/u.exec(source.slice(i, i + 200));
    if (word) { tokens.push({ type: 'word', value: word[0] }); i += word[0].length; continue; }
    const punct = /^(?:\?\.|===|!==|==|!=|=>|&&|\|\||\?\?|\.\.\.|[^\s])/.exec(source.slice(i, i + 3));
    tokens.push({ type: 'punct', value: punct[0] });
    i += punct[0].length;
  }
  return tokens;
}

const opens = { '(': ')', '[': ']', '{': '}' };
function closing(tokens, start) {
  let depth = 0;
  for (let j = start; j < tokens.length; j++) {
    if (tokens[j].type !== 'punct') continue;
    if (opens[tokens[j].value]) depth++;
    else if (Object.values(opens).includes(tokens[j].value) && --depth === 0) return j;
  }
  return tokens.length;
}

// The keys of the object literal whose opening brace is tokens[start]. A spread or computed key
// cannot be read as text, so it is reported as null.
function literalKeys(tokens, start) {
  const end = closing(tokens, start), keys = [];
  for (let j = start + 1, depth = 0; j < end; j++) {
    const value = tokens[j].type === 'punct' ? tokens[j].value : null;
    if (opens[value]) { depth++; continue; }
    if (Object.values(opens).includes(value)) { depth--; continue; }
    if (depth || !['{', ','].includes(tokens[j - 1].value) || tokens[j - 1].type !== 'punct') continue;
    if (value === '...' || value === '[') keys.push(null);
    else if (['word', 'string'].includes(tokens[j].type)) keys.push(tokens[j].value);
  }
  return keys;
}

/**
 * The names source text reads. A property access counts unless it is an assignment target; a
 * bracket access counts when its key is a string literal; a destructuring pattern counts for each
 * key it takes. With `globals`, a bare identifier that is not an assignment target counts too.
 */
export function readNames(tokens, { globals = false } = {}) {
  const read = new Set();
  tokens.forEach((token, j) => {
    const before = tokens[j - 1], after = tokens[j + 1];
    const assigned = after?.value === '=';
    if (token.type === 'word' && ['.', '?.'].includes(before?.value) && !assigned) read.add(token.value);
    if (token.type === 'word' && globals && !['.', '?.'].includes(before?.value) && !assigned && after?.value !== ':') read.add(token.value);
    if (token.type === 'string' && before?.value === '[' && after?.value === ']' && tokens[j + 2]?.value !== '=') read.add(token.value);
    if (token.value === '{' && token.type === 'punct' && tokens[closing(tokens, j) + 1]?.value === '=') {
      for (const key of literalKeys(tokens, j)) if (key) read.add(key);
    }
  });
  return read;
}

/** The keys of every `<target>.config = {...}` assignment, by target. */
export function configAssignments(tokens) {
  const found = [];
  tokens.forEach((token, j) => {
    if (token.value === 'config' && tokens[j - 1]?.value === '.' && tokens[j + 1]?.value === '=' && tokens[j + 2]?.value === '{') {
      found.push({ target: tokens[j - 2]?.value, keys: literalKeys(tokens, j + 2) });
    }
  });
  return found;
}

/** The property names of one TypeScript interface, read from a declaration or source file. */
export function interfaceKeys(source, name) {
  const text = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  const body = new RegExp(`interface\\s+${name}\\s*\\{([^{}]*)\\}`).exec(text);
  if (!body) throw new Error(`No interface ${name} found.`);
  return new Set([...body[1].matchAll(/([A-Za-z_$][\w$]*)\??\s*:/g)].map(match => match[1]));
}

/** The dotted leaf keys of a translation map. */
export function translationKeys(map, prefix = '') {
  return Object.entries(map).flatMap(([key, value]) => typeof value === 'string'
    ? [prefix + key] : translationKeys(value, `${prefix}${key}.`));
}

/**
 * Whether source text reads a translation key: as a string literal, as a template literal whose
 * static text starts with a dotted key and whose interpolations may fill the rest, as the first
 * argument of counted() with `One` appended, or as a data-i18n attribute in HTML.
 */
export function translationReader(tokens, html) {
  const exact = new Set(tokens.filter(token => token.type === 'string').map(token => token.value));
  const escape = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const patterns = tokens.filter(token => token.type === 'template' && /^[A-Z]\w*\./.test(token.parts[0]))
    .map(token => token.parts.map(escape).join('.*'));
  tokens.forEach((token, j) => {
    if (token.value !== 'counted' || tokens[j + 1]?.value !== '(') return;
    const first = tokens[j + 2];
    if (first?.type === 'string') exact.add(first.value + 'One');
    if (first?.type === 'template') patterns.push(first.parts.map(escape).join('.*') + 'One');
  });
  for (const match of html.matchAll(/\bdata-i18n(?:-[\w-]+)?="([^"]+)"/g)) exact.add(match[1]);
  const regex = new RegExp(`^(?:${patterns.join('|') || '(?!)'})$`);
  return key => exact.has(key) || regex.test(key);
}

/** The unread keys among `written`, apart from the allowlisted ones. */
export function unread(written, read, allowed = new Set()) {
  return [...written].filter(key => !read(key) && !allowed.has(key)).sort();
}

// The host's own served code: its modules, its handler script and the inline scripts of its pages.
// The vendored Keycloak adapter and the staged component bundles are not the host's code.
async function hostSources() {
  const scripts = [], pages = [];
  async function walk(directory) {
    for (const entry of await readdir(join(root, directory), { withFileTypes: true })) {
      const path = `${directory}/${entry.name}`;
      if (entry.isDirectory()) { if (entry.name !== 'keycloak') await walk(path); }
      else if (/\.(?:mjs|js)$/.test(entry.name)) scripts.push(await readFile(join(root, path), 'utf8'));
    }
  }
  await walk('app/scripts');
  for (const name of (await readdir(join(root, 'app'))).filter(name => name.endsWith('.html')).sort()) {
    const html = await readFile(join(root, 'app', name), 'utf8');
    pages.push(html);
    for (const match of html.matchAll(/<script\b(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)) scripts.push(match[1]);
  }
  return { tokens: scripts.flatMap(tokenize), html: pages.join('\n') };
}

// Run the configuration writer as a build would, so the written keys are the ones it writes today.
async function writtenConfiguration(t) {
  const base = await mkdtemp(join(tmpdir(), 'designer-config-keys-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  await mkdir(join(base, 'app/host'), { recursive: true });
  await writeFile(join(base, 'app/host/manifest.json'), JSON.stringify({
    script: { file: 'host/host.mjs', sha256: 'a' }, style: { file: 'host/host.css', sha256: 'b' },
  }));
  await configure(base, {
    CEDAR_FRONTEND_TARGET: 'local', CEDAR_FRONTEND_local_REST_HOST: 'example.test',
    CEDAR_FRONTEND_local_UI_HOST: 'example.test', CEDAR_FRONTEND_BEHAVIOR: 'server',
    CEDAR_VERSION: '0.0.0', CEDAR_SOURCE_COMMIT: 'a'.repeat(40),
  });
  const version = await readFile(join(base, 'app/config/version.js'), 'utf8');
  return {
    globals: new Set([...version.matchAll(/^window\.([\w$]+)\s*=/gm)].map(match => match[1])),
    host: new Set(Object.keys(JSON.parse(await readFile(join(base, 'app/config/host.json'), 'utf8')))),
  };
}

const allowed = surface => new Set(EXTERNAL_READS.filter(entry => entry.surface === surface).map(entry => entry.key));

test('the reader sees each kind of read and fails on an unread key', () => {
  const tokens = tokenize(`
    // config.commented is only mentioned here.
    const a = config.dotted, b = config?.optional, c = config['bracketed'];
    const { destructured, renamed: local } = config;
    config.assignedOnly = 1;
    use(window.windowGlobal, bareGlobal);
    t('Group.Exact'); t(\`Group.Kind.\${kind}\`); counted('Group.Count', n);`);
  const read = readNames(tokens, { globals: true });
  const has = key => read.has(key);
  assert.deepEqual(unread(['dotted', 'optional', 'bracketed', 'destructured', 'renamed', 'windowGlobal', 'bareGlobal'], has), []);
  assert.deepEqual(unread(['commented', 'assignedOnly', 'missing'], has), ['assignedOnly', 'commented', 'missing']);
  assert.deepEqual(unread(['missing'], has, new Set(['missing'])), []);
  const translated = translationReader(tokens, '<p data-i18n="Page.Html"></p>');
  assert.deepEqual(unread(['Group.Exact', 'Group.Kind.field', 'Group.Count', 'Group.CountOne', 'Page.Html', 'Group.Unused'], translated),
    ['Group.Unused']);
  const [assignment] = configAssignments(tokenize('el.config = { known: x.known, extra, ...more };'));
  assert.deepEqual(assignment, { target: 'el', keys: ['known', 'extra', null] });
  const accepted = interfaceKeys('export interface Config {\n  /** A: comment. */\n  known?: string;\n}', 'Config');
  assert.deepEqual(unread(assignment.keys.filter(Boolean), key => accepted.has(key)), ['extra']);
});

test('every external-read allowance has a reason and names a key nothing here reads', async t => {
  const written = await writtenConfiguration(t);
  const read = readNames((await hostSources()).tokens, { globals: true });
  for (const entry of EXTERNAL_READS) {
    assert.ok(entry.reason?.trim(), `${entry.key} needs a reason`);
    assert.ok(written.globals.has(entry.key), `${entry.key} is allowed but no longer written`);
    assert.ok(!read.has(entry.key), `${entry.key} is allowed but the host reads it, so the allowance is stale`);
  }
});

test('every global written to version.js is read by the host', async t => {
  const { globals } = await writtenConfiguration(t);
  // cedarHostAssets comes from stage-host.mjs, so its presence shows that writer ran as well.
  assert.ok(globals.has('cedarHostAssets') && globals.has('cedarCacheControl'));
  const read = readNames((await hostSources()).tokens, { globals: true });
  assert.deepEqual(unread(globals, key => read.has(key), allowed('version.js')), []);
});

test('every key written to host.json is read by the host', async t => {
  const { host } = await writtenConfiguration(t);
  const read = readNames((await hostSources()).tokens);
  assert.deepEqual(unread(host, key => read.has(key)), []);
});

// The host assigns configuration to CED (`designer`) and CEVCD (`valueConstraintDesigner`).
// CED configures the CEE it embeds itself, so the host writes no CEE configuration; any other
// assignment target needs its own comparison here.
async function configKeysFor(target) {
  const assignments = configAssignments((await hostSources()).tokens);
  const targets = [...new Set(assignments.map(entry => entry.target))].sort();
  assert.deepEqual(targets, ['designer', 'valueConstraintDesigner'],
    'The host assigns configuration to an element this check does not know.');
  const keys = assignments.filter(entry => entry.target === target).flatMap(entry => entry.keys);
  assert.ok(!keys.includes(null), `The ${target} configuration holds a spread or computed key, which this check cannot read.`);
  return new Set(keys);
}

test('every key the host writes to CED configuration is one the installed CED accepts', async () => {
  const declaration = await readFile(join(root, 'node_modules/cedar-embeddable-designer/cedar-embeddable-designer.d.ts'), 'utf8');
  const accepted = interfaceKeys(declaration, 'CedConfig');
  assert.deepEqual(unread(await configKeysFor('designer'), key => accepted.has(key)), []);
});

const cedSource = join(root, '../cedar-embeddable-designer/src/app/ced-public-api.ts');
test('every key the host writes to CED configuration is one the CED source accepts', {
  skip: !existsSync(cedSource) && 'No cedar-embeddable-designer checkout beside this repository.',
}, async () => {
  const accepted = interfaceKeys(await readFile(cedSource, 'utf8'), 'CedConfig');
  assert.deepEqual(unread(await configKeysFor('designer'), key => accepted.has(key)), []);
});

const cevcdSource = join(root, '../cedar-embeddable-value-constraint-designer/src/app/cevcd-public-api.ts');
test('every key the host writes to CEVCD configuration is one the CEVCD source accepts', {
  skip: !existsSync(cevcdSource) && 'No cedar-embeddable-value-constraint-designer checkout beside this repository.',
}, async () => {
  const accepted = interfaceKeys(await readFile(cevcdSource, 'utf8'), 'CevcdConfig');
  assert.deepEqual(unread(await configKeysFor('valueConstraintDesigner'), key => accepted.has(key)), []);
});

test('every translation key in the shipped maps is read by the host', async () => {
  const { tokens, html } = await hostSources();
  const read = translationReader(tokens, html);
  for (const language of ['en', 'hu']) {
    const map = JSON.parse(await readFile(join(root, `app/i18n/${language}.json`), 'utf8'));
    assert.deepEqual(unread(translationKeys(map), read), [], `${language}.json`);
  }
});
