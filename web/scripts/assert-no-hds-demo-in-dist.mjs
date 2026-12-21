#!/usr/bin/env node
/**
 * M4: Assert production/beta/enrollment `web/dist` never ships HDS demo code.
 * Scans built assets for forbidden markers.
 */
import {readdirSync, readFileSync, statSync} from 'node:fs';
import {join} from 'node:path';

const distRoot = join(process.cwd(), 'dist');
const forbidden = [
  'hds-lib',
  'demo.datasafe.dev',
  'hds-demo',
  'COSMABOT_HDS_DEMO_ENABLED',
  // CB-HDS-2 MedGemma bridge / runner markers (must never ship in prod dist)
  'hds-medgemma-bridge',
  'LoopbackMedGemmaPort',
  'toHdsModelContext',
  'visit-prep-prompt',
  'derived-store',
  'run-medgemma-demo-e2e',
  'COSMABOT_HDS_DEMO_MODEL',
  'COSMABOT_HDS_DEMO_MODEL_TAG',
];

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    const st = statSync(path);
    if (st.isDirectory()) walk(path, out);
    else out.push(path);
  }
  return out;
}

function main() {
  let files;
  try {
    files = walk(distRoot);
  } catch {
    console.error(`assert-no-hds-demo-in-dist: missing ${distRoot}`);
    process.exit(1);
  }

  const hits = [];
  for (const file of files) {
    if (!/\.(js|css|html|json|map|txt)$/i.test(file)) continue;
    let text;
    try {
      text = readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    for (const needle of forbidden) {
      if (text.includes(needle)) hits.push({file, needle});
    }
  }

  if (hits.length > 0) {
    console.error('assert-no-hds-demo-in-dist: forbidden markers found in dist/');
    for (const hit of hits.slice(0, 20)) {
      console.error(`  ${hit.needle} in ${hit.file}`);
    }
    process.exit(1);
  }
  console.log(`assert-no-hds-demo-in-dist: ok (${files.length} files, no HDS demo markers)`);
}

main();
