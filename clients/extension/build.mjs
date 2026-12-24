import {build} from 'esbuild';
import {mkdir, readFile, writeFile, copyFile} from 'node:fs/promises';
import {basename} from 'node:path';
import {resolveBuild, resolveDesktopPairing} from './build-config.mjs';
import {assertBuiltBoxApi} from './loopback.mjs';

// Read only the explicitly selected local env file; never discover another app's keys.
if (process.env.COSMABOT_EXTENSION_ENV_FILE) process.loadEnvFile(process.env.COSMABOT_EXTENSION_ENV_FILE);
const config = resolveBuild(process.env, process.argv.includes('--unconfigured'));
const desktopPairing = resolveDesktopPairing(process.env);
const manifest = JSON.parse(await readFile(new URL('./manifest.json', import.meta.url)));
const boxApi = JSON.parse(await readFile(new URL('./local-profile.json', import.meta.url))).apiOrigin;
if (config.issuer) manifest.content_security_policy.extension_pages =
  manifest.content_security_policy.extension_pages.replace('; base-uri', ` ${config.issuer}; base-uri`);
// sql.js references Node fs/path/crypto in dead branches; stub them for Chrome.
const sqlJsNodeStub = './sqljs-node-stub.mjs';
const application = await build({absWorkingDir: import.meta.dirname, entryPoints: {worker: 'src/worker.mjs', panel: 'src/panel.mjs', 'fill-fixture': 'src/executor/fixture.mjs'},
  outdir: 'dist', write: false, bundle: true, platform: 'browser', format: 'esm', target: 'chrome120',
  minify: true, sourcemap: false, metafile: true,
  alias: {fs: sqlJsNodeStub, path: sqlJsNodeStub, crypto: sqlJsNodeStub},
  define: {'__CLERK_CONFIG__': JSON.stringify(config), '__DESKTOP_PAIRING__': JSON.stringify(desktopPairing),
    'process.env.NODE_ENV': '"production"'}});
const content = await build({absWorkingDir: import.meta.dirname, entryPoints: ['src/content.mjs'],
  outfile: 'dist/content.js', write: false, bundle: true, platform: 'browser', format: 'iife', target: 'chrome120', minify: true, metafile: true});
// Every import must be folded into local bundles; no external runtime modules.
for (const result of [application, content])
  if (Object.values(result.metafile.outputs).some(output => output.imports.length))
    throw new Error('Extension bundle contains an unbundled runtime import');
const outputs = [...application.outputFiles, ...content.outputFiles];
const bundles = Object.fromEntries(outputs.map(file => [basename(file.path), file.text]));
assertBuiltBoxApi({origin: boxApi, issuer: config.issuer, bundles, manifest});
// Nothing reaches dist until the checks above have passed.
await mkdir(new URL('./dist/', import.meta.url), {recursive: true});
for (const file of outputs) await writeFile(file.path, file.contents);
await writeFile(new URL('./dist/bundle-audit.json', import.meta.url), JSON.stringify({
  bundled: true, externalImports: [], desktopPairing, inputs: Object.keys(application.metafile.inputs)
}, null, 2) + '\n');
for (const file of ['panel.html', 'panel.css', 'fill-fixture.html']) await copyFile(new URL(`./${file}`, import.meta.url), new URL(`./dist/${file}`, import.meta.url));
// Ship sql.js WASM next to the worker so sql.js never fetches a remote binary.
await copyFile(
  new URL('./node_modules/sql.js/dist/sql-wasm.wasm', import.meta.url),
  new URL('./dist/sql-wasm.wasm', import.meta.url),
);
await writeFile(new URL('./dist/manifest.json', import.meta.url), JSON.stringify(manifest, null, 2) + '\n');
console.log(config.publishableKey ? 'Built local development proof' : 'Built unconfigured inspection artifact (sign-in disabled)');
