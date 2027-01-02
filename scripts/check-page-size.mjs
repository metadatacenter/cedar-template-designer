/** Budget the manifest-driven page, counting shared deliveries once. */
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { resolve, relative, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { sha256, assetName, deliveryAssets } from './shared-editors.mjs';

export async function pageSize(root) {
  const app = resolve(root, 'app'), files = new Map();
  async function add(path, phase = 'initial', digest) {
    const absolute = resolve(app, path);
    if (!absolute.startsWith(app + '/')) throw new Error(`Invalid page asset: ${path}`);
    const bytes = await readFile(absolute);
    if (digest && sha256(bytes) !== digest) throw new Error(`Served component differs from manifest: ${path}`);
    if (files.has(path)) return;
    files.set(path, { path, phase, bytes: bytes.length, gzip: gzipSync(bytes, { level: 9 }).length, sha256: sha256(bytes) });
    if (path.endsWith('.css')) for (const match of bytes.toString().matchAll(/@import\s+['"]([^'"]+)['"]/g))
      await add(relative(app, resolve(dirname(absolute), match[1])), phase);
    if (path.endsWith('.css')) for (const match of bytes.toString().matchAll(/url\(['"]?([^)'"\s]+)['"]?\)/g)) {
      if (match[1].startsWith('data:') || !/\.woff2(?:[?#]|$)/.test(match[1])) continue;
      if (/^(?:[a-z]+:|\/\/)/i.test(match[1])) throw new Error(`Unmeasured remote font: ${match[1]}`);
      await add(relative(app, resolve(dirname(absolute), match[1].split(/[?#]/)[0])), 'deferred');
    }
  }
  async function scripts(dir) {
    for (const entry of await readdir(resolve(app, dir), { withFileTypes: true })) {
      const path = `${dir}/${entry.name}`;
      if (entry.isDirectory()) await scripts(path);
      else if (/\.[cm]?js$/.test(path)) await add(path);
    }
  }
  // Count the emitted host graph, not its unused source modules. The browser gate checks
  // every actual script, stylesheet and font request against this inventory.
  await add('host/host.mjs');
  await add('host/host.css');
  await scripts('host/keycloak');
  await scripts('scripts/handlers');
  const manifest = JSON.parse(await readFile(resolve(app, 'components/manifest.json'), 'utf8'));
  const shared = Object.values(manifest).every(entry => entry.bundle === 'integration.mjs');
  for (const [name, entry] of Object.entries(manifest)) {
    const file = entry.delivery?.file ?? `${name}.js`;
    if (!/^[\w-]+\.js$/.test(file)) throw new Error(`Invalid component filename: ${file}`);
    await add(`components/${file}`, 'initial', entry.delivery?.sha256 ?? entry.sha256);
    if (entry.delivery) {
      await deliveryAssets(resolve(app, 'components'), entry.delivery);
      for (const [asset, metadata] of Object.entries(entry.delivery.assets ?? {}))
        await add(`components/${assetName(asset)}`, asset.startsWith('cedar-terminology-') ? 'initial' : 'deferred', metadata.sha256);
    }
  }
  const sum = phase => [...files.values()].filter(file => !phase || file.phase === phase)
    .reduce((total, file) => ({ bytes: total.bytes + file.bytes, gzip: total.gzip + file.gzip }), { bytes: 0, gzip: 0 });
  const report = { mode: shared ? 'shared' : 'standalone', initial: sum('initial'), total: sum(), files: [...files.values()] };
  // 2026-12-18: shared editors bundle grew with compositional coded-rule schemas & CEVCD composition UI
  // (measured shared total 4,237,164 raw / 1,039,505 gzip); raise shared limits while preserving headroom.
  // 2026-12-27: the term picker's separate Select buttons, exclusion search and discard question add
  // 29,957 raw / 7,148 gzip (measured shared total 4,413,578 raw / 1,077,746 gzip); raise the raw total only.
  // 2026-12-27: value-constraint UI review fixes (composed picker/preview attribution, vocabulary hint,
  // reference live search, release-history provenance, inline confirmations) grow the shared editors
  // bundle to 4,456,602 raw / 1,089,260 gzip; raise the raw total ceiling to 4,500,000 while keeping gzip fixed.
  // 2026-12-28: aligned CED/CEE/CEVCD/CMTL dev packages (BCP-47 @context/@language meta-schemas and
  // recent editor fixes) measure 4,234,263 raw / 961,373 gzip initial and 4,502,885 raw / 1,102,448 gzip
  // total; raise raw ceilings to 4,260,000 / 4,530,000 while keeping both gzip limits fixed.
  // 2026-12-29: YAML key cleanup in cedar-model-typescript-library and CEE/CEVCD accessibility fixes
  // measure 4,263,294 raw / 965,135 gzip initial; raise raw ceilings to 4,290,000 / 4,560,000 while
  // keeping both gzip limits fixed.
  // 2027-01-01: the model library refuses a prefixed name as the IRI of a property, a term or a class, and
  // both editors hold such a name back so the document still opens. The page would measure 4,293,221 raw
  // bytes initially. Writing accented text as UTF-8 in place of escapes saves 11,132. No limit changes.
  const limits = shared ? { initial: [4290000, 1050000], total: [4560000, 1150000] }
    : { initial: [5200000, 1300000], total: [5350000, 1400000] };
  for (const phase of ['initial', 'total']) {
    const [bytes, gzip] = limits[phase];
    if (report[phase].bytes > bytes || report[phase].gzip > gzip)
      throw new Error(`Designer ${report.mode} ${phase} exceeds page budget: ${JSON.stringify(report[phase])}; limits ${bytes}/${gzip}`);
  }
  return report;
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const report = await pageSize(root);
  await writeFile(resolve(root, 'app/components/page-size.json'), JSON.stringify(report, null, 2) + '\n');
  console.log(`Designer ${report.mode}: initial ${report.initial.bytes} raw / ${report.initial.gzip} gzip; total ${report.total.bytes} / ${report.total.gzip}`);
}
