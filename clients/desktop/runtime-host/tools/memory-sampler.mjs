#!/usr/bin/env node
/**
 * Finer Mac memory sampler for laptop propose-fill runs.
 * Polls `ollama ps` and process RSS every 200–250 ms into a JSONL file.
 * Loopback / local process only. Not for CI.
 *
 * Beside any once-a-second sampler used on measured Mac runs; this catches
 * short peaks the 1 Hz sampler can miss. The product 7.5 GB peak guidance stays.
 *
 * Usage:
 *   node tools/memory-sampler.mjs --out /tmp/invented-memory.jsonl --seconds 60
 */
import {spawn} from 'node:child_process';
import {appendFile, writeFile} from 'node:fs/promises';
import {setTimeout as delay} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';

const DEFAULT_INTERVAL_MS = 220;
const DEFAULT_SECONDS = 60;

export class MemorySampler {
  static parseArgs(argv = process.argv.slice(2)) {
    const out = {outPath: 'memory-sample.jsonl', seconds: DEFAULT_SECONDS, intervalMs: DEFAULT_INTERVAL_MS};
    for (let i = 0; i < argv.length; i++) {
      if (argv[i] === '--out' && argv[i + 1]) out.outPath = argv[++i];
      else if (argv[i] === '--seconds' && argv[i + 1]) out.seconds = Number(argv[++i]);
      else if (argv[i] === '--interval-ms' && argv[i + 1]) out.intervalMs = Number(argv[++i]);
    }
    if (!Number.isFinite(out.seconds) || out.seconds < 1) {
      throw new Error('--seconds must be a positive number');
    }
    if (!Number.isFinite(out.intervalMs) || out.intervalMs < 200 || out.intervalMs > 250) {
      throw new Error('--interval-ms must be between 200 and 250');
    }
    return out;
  }

  static async runCommand(command, args) {
    return new Promise((resolve) => {
      const child = spawn(command, args, {stdio: ['ignore', 'pipe', 'pipe']});
      const chunks = [];
      child.stdout.on('data', (buf) => chunks.push(buf));
      child.on('error', () => resolve({ok: false, text: ''}));
      child.on('close', (code) => {
        resolve({ok: code === 0, text: Buffer.concat(chunks).toString('utf8')});
      });
    });
  }

  static async sampleOnce() {
    const [ps, rss] = await Promise.all([
      MemorySampler.runCommand('ollama', ['ps']),
      MemorySampler.runCommand('/bin/ps', ['-axo', 'pid=,rss=,comm=']),
    ]);
    return {
      t: Date.now(),
      ollamaPs: ps.ok ? ps.text.trim() : null,
      processTable: rss.ok ? rss.text.trim().split('\n').slice(0, 40) : null,
    };
  }

  static async run({outPath, seconds, intervalMs}) {
    await writeFile(outPath, '', 'utf8');
    const ends = Date.now() + seconds * 1000;
    while (Date.now() < ends) {
      const row = await MemorySampler.sampleOnce();
      await appendFile(outPath, `${JSON.stringify(row)}\n`, 'utf8');
      await delay(intervalMs);
    }
    return outPath;
  }
}

const isMain = Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  MemorySampler.run(MemorySampler.parseArgs()).then((path) => {
    console.info(JSON.stringify({scope: 'memory-sampler', out: path, done: true}));
  }).catch((error) => {
    console.error(JSON.stringify({
      scope: 'memory-sampler',
      error: error?.message ?? 'sampler failed',
    }));
    process.exitCode = 1;
  });
}
