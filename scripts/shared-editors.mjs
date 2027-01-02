import { createHash } from 'node:crypto';
import { readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { resolve, relative, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { build, transform } from 'esbuild';
import ts from 'typescript';
import { modelRuntimeSha256 } from './model-runtime.mjs';

const json = async path => JSON.parse(await readFile(path, 'utf8'));
export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
export function assetName(name) {
  if (!/^cedar-(?:rdf-(?:jsonld|n3)|terminology)-[a-f0-9]{12}\.js$/.test(name)) throw new Error(`Invalid deferred asset: ${name}`);
  return name;
}
export async function deliveryAssets(directory, delivery) {
  const assets = {};
  for (const [name, expected] of Object.entries(delivery.assets ?? {})) {
    const bytes = await readFile(resolve(directory, assetName(name)));
    if (bytes.length !== expected.bytes || sha256(bytes) !== expected.sha256)
      throw new Error(`Deferred asset differs from manifest: ${name}`);
    assets[name] = bytes;
  }
  return assets;
}
async function modelDigest(dir) {
  const metadata = await json(resolve(dir, 'package.json'));
  const hash = createHash('sha256');
  async function visit(path) {
    hash.update(relative(dir, path) + '\0');
    if ((await stat(path)).isDirectory()) for (const name of (await readdir(path)).sort()) await visit(resolve(path, name));
    else hash.update(await readFile(path));
    hash.update('\0');
  }
  await visit(resolve(dir, 'package.json'));
  const esm = await stat(resolve(dir, 'esm')).then(() => 'esm', () => metadata.module);
  await visit(resolve(dir, esm));
  return hash.digest('hex');
}

/** Refuse tampered modules or incompatible runtimes before replacing any served bytes. */
export async function integrationInputs(root, names) {
  const inputs = {}, runtimes = {};
  for (const name of names) {
    const dir = resolve(root, 'node_modules', name);
    const manifest = await json(resolve(dir, 'integration-manifest.json'));
    const bytes = await readFile(resolve(dir, 'integration.mjs'));
    if (manifest.format !== 'cedar-integration' || manifest.version !== 1 || manifest.bytes !== bytes.length || manifest.sha256 !== sha256(bytes))
      throw new Error(`${name} integration module does not match its published manifest.`);
    for (const [dependency, expected] of Object.entries(manifest.runtimes)) {
      const installed = resolve(root, 'node_modules', dependency);
      const metadata = await json(resolve(installed, 'package.json'));
      const promotedModel = dependency === 'cedar-model-typescript-library' && expected.runtimeSha256;
      const compatible = promotedModel
        ? /^[a-f0-9]{64}$/.test(expected.runtimeSha256) && modelRuntimeSha256(installed) === expected.runtimeSha256
        : metadata.version === expected.version && (!expected.sha256 || await modelDigest(installed) === expected.sha256);
      if (!compatible)
        throw new Error(`${name} requires the same ${dependency} runtime it was built with (${expected.version}). Rebuild the coordinated frontend sources.`);
      runtimes[dependency] = expected;
    }
    const metadata = await json(resolve(dir, 'package.json'));
    inputs[name] = { source: 'package', name: metadata.name, version: metadata.version, bundle: 'integration.mjs', sha256: manifest.sha256 };
  }
  return { inputs, runtimes };
}

// Angular has linked this registration-only entry to the same runtime chunks as
// CED and CEE. Keep those imports in the entry script and pass their bindings
// to the second classic script. This also supports cross-origin classic-script
// embeds without a second Angular runtime, global registry or dynamic evaluation.
export async function splitTerminology(source) {
  const module = ts.createSourceFile('terminology.js', source, ts.ScriptTarget.Latest);
  const imports = [], bindings = [];
  for (const statement of module.statements) {
    if (!ts.isImportDeclaration(statement)) break;
    const clause = statement.importClause;
    if (!clause?.namedBindings || clause.name || !ts.isNamedImports(clause.namedBindings))
      throw new Error('Expected named imports in the linked terminology entry');
    imports.push(statement.getText(module));
    bindings.push(...clause.namedBindings.elements.map(element => element.name.text));
  }
  if (!bindings.length || module.statements.length === imports.length)
    throw new Error('Missing shared terminology dependencies or registration');
  const body = source.slice(module.statements[imports.length].getStart(module));
  const args = bindings.join(',');
  const result = await transform(`((${args}) => { "use strict"; ${body}
    })(...document.currentScript.cedarDependencies);`, { minify: true, charset: 'utf8', legalComments: 'inline' });
  const bytes = Buffer.from(result.code);
  const file = `cedar-terminology-${sha256(bytes).slice(0, 12)}.js`;
  const loader = `${imports.join('\n')}
    const script = document.createElement('script');
    script.src = new URL('${file}', cedarEditorsUrl).href;
    script.cedarDependencies = [${args}];
    script.onload = script.onerror = event => {
      delete script.cedarDependencies;
      script.remove();
      if (event.type === 'error') console.error('CEDAR terminology integration failed to load');
    };
    document.head.append(script);`;
  return { file, bytes, loader };
}

// Angular can inline the same stylesheet in several component definitions in one linked
// chunk. Share only identical, static CSS strings. Each definition keeps its own ordered
// styles array, so Angular still applies scoping and encapsulation for each component.
export function shareComponentStyles(source) {
  if (source.includes('cedarSharedStyles')) return source;
  const module = ts.createSourceFile('chunk.js', source, ts.ScriptTarget.Latest);
  const literals = new Map();
  function visit(node) {
    if (ts.isPropertyAssignment(node) && node.name.text === 'styles' && ts.isArrayLiteralExpression(node.initializer)) {
      for (const item of node.initializer.elements) {
        if (!ts.isStringLiteralLike(item) || item.text.length < 1024) continue;
        const literal = item.getText(module);
        if (!literals.has(literal)) literals.set(literal, []);
        literals.get(literal).push(item);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(module);
  const shared = [...literals].filter(([, uses]) => uses.length > 1);
  if (!shared.length) return source;
  const edits = shared.flatMap(([, uses], index) => uses.map(item => ({
    start: item.getStart(module), end: item.end, index,
  })));
  for (const { start, end, index } of edits.sort((a, b) => b.start - a.start)) {
    source = source.slice(0, start) + `cedarSharedStyles[${index}]` + source.slice(end);
  }
  return `const cedarSharedStyles=[${shared.map(([literal]) => literal).join(',')}];\n${source}`;
}

export async function sharedEditors(root, names) {
  const { inputs, runtimes } = await integrationInputs(root, names);
  const tooling = await Promise.all(['package-lock.json', 'angular.json', 'tsconfig.json', 'src/editors.ts', 'src/integration.d.ts', 'scripts/shared-editors.mjs'].map(path => readFile(resolve(root, path))));
  const key = sha256(Buffer.concat([Buffer.from(JSON.stringify({ inputs, runtimes })), ...tooling]));
  const directory = resolve(root, 'dist/editors');
  let previous;
  try { previous = await json(resolve(directory, 'delivery.json')); } catch { /* First build. */ }
  if (previous?.key === key) {
    const bytes = await readFile(resolve(directory, 'cedar-editors.js')).catch(() => null);
    const assets = await deliveryAssets(directory, previous).catch(() => null);
    if (bytes && assets && sha256(bytes) === previous.sha256) return { inputs, bytes, assets, delivery: previous };
  }
  const result = spawnSync(process.execPath, [resolve(root, 'node_modules/@angular/cli/bin/ng.js'), 'build'], { cwd: root, stdio: 'inherit' });
  if (result.status !== 0) throw result.error || new Error('Shared editor build failed');
  const stats = await json(resolve(directory, 'browser-stats.json'));
  for (const dependency of Object.keys(runtimes)) {
    const marker = `node_modules/${dependency}/`;
    const copies = new Set(Object.keys(stats.inputs).filter(path => path.includes(marker)).map(path => path.slice(0, path.lastIndexOf(marker) + marker.length)));
    if (copies.size > 1) throw new Error(`Shared build contains multiple copies of ${dependency}: ${[...copies].join(', ')}`);
  }
  // Keep RDF processors outside the initial script. Older integration packages already contain
  // them and need no extra files. Hash names let an open page finish using its original build.
  const assets = {}, processors = {};
  for (const name of ['jsonld', 'n3'].filter(name => runtimes[name])) {
    const compiled = await build({ stdin: { contents: name === 'jsonld' ? `export { default } from '${name}';` : `export { DataFactory, Parser, Writer } from '${name}';`, resolveDir: root },
      bundle: true, format: 'esm', platform: 'browser', minify: true, write: false, legalComments: 'inline' });
    const bytes = Buffer.from(compiled.outputFiles[0].contents);
    const file = `cedar-rdf-${name}-${sha256(bytes).slice(0, 12)}.js`;
    processors[name] = file; assets[file] = bytes;
  }
  const [entry, metadata] = Object.entries(stats.outputs).find(([, chunk]) =>
    chunk.entryPoint?.endsWith('/cedar-embeddable-value-constraint-designer/integration.mjs')) ?? [];
  if (!entry || metadata.exports.length) throw new Error('Missing registration-only terminology entry');
  const path = resolve(directory, 'browser', entry);
  const terminology = await splitTerminology(await readFile(path, 'utf8'));
  assets[terminology.file] = terminology.bytes;
  // Capture the URL synchronously, before custom element registration yields.
  // Angular links the libraries. esbuild flattens the remaining eager graph.
  // The page declares UTF-8, so accented text needs no escapes, which take about 11 KB.
  const bundled = await build({ entryPoints: [resolve(directory, 'browser/main.js')], bundle: true, format: 'iife', platform: 'browser', minify: true, charset: 'utf8', write: false, legalComments: 'inline',
    banner: { js: '(() => { const cedarEditorsUrl = document.currentScript.src;' }, footer: { js: '})();' },
    plugins: [{ name: 'editor-assets', setup(build) {
      build.onLoad({ filter: /\.js$/ }, args => args.path === path
        ? { contents: terminology.loader, resolveDir: resolve(directory, 'browser') } : undefined);
      build.onLoad({ filter: /\/chunk-[\w-]+\.js$/ }, async args => {
        if (dirname(args.path) !== resolve(directory, 'browser')) return;
        return { contents: shareComponentStyles(await readFile(args.path, 'utf8')), resolveDir: dirname(args.path) };
      });
      build.onResolve({ filter: /^(jsonld|n3)$/ }, args => {
        if (!processors[args.path]) throw new Error(`Missing deferred processor: ${args.path}`);
        return { path: `./${processors[args.path]}`, external: true };
      });
    } }] });
  const bytes = Buffer.from(bundled.outputFiles[0].contents);
  const notices = await Promise.all([resolve(directory, '3rdpartylicenses.txt'), ...names.map(name => resolve(root, 'node_modules', name, 'integration-licenses.txt'))].map(path => readFile(path)));
  await writeFile(resolve(directory, 'third-party-licenses.txt'), Buffer.concat(notices.map(bytes => Buffer.concat([bytes, Buffer.from('\n')]))));
  const delivery = { file: 'cedar-editors.js', sha256: sha256(bytes), bytes: bytes.length, key,
    assets: Object.fromEntries(Object.entries(assets).map(([name, bytes]) => [name, { sha256: sha256(bytes), bytes: bytes.length }])) };
  for (const [name, bytes] of Object.entries(assets)) await writeFile(resolve(directory, name), bytes);
  await writeFile(resolve(directory, delivery.file), bytes);
  await writeFile(resolve(directory, 'delivery.json'), JSON.stringify(delivery, null, 2) + '\n');
  return { inputs, bytes, assets, delivery };
}
