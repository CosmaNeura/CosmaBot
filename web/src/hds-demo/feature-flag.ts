import {HDS_DEMO_FLAG_ENV} from './constants';

type ProcessLike = {env?: Record<string, string | undefined>};

function nodeProcess(): ProcessLike | undefined {
  const g = globalThis as typeof globalThis & {process?: ProcessLike};
  return g.process;
}

/**
 * Reads `COSMABOT_HDS_DEMO_ENABLED` from Node `process.env` or Vite
 * `import.meta.env`. Returns true only when the value is exactly `'true'`.
 */
export class HdsDemoFeatureFlag {
  static readRaw(env: Record<string, string | undefined> | undefined = undefined): string | undefined {
    if (env && Object.prototype.hasOwnProperty.call(env, HDS_DEMO_FLAG_ENV)) {
      return env[HDS_DEMO_FLAG_ENV];
    }
    const proc = nodeProcess();
    if (proc?.env && HDS_DEMO_FLAG_ENV in proc.env) {
      return proc.env[HDS_DEMO_FLAG_ENV];
    }
    try {
      const meta = import.meta as ImportMeta & {env?: Record<string, string | undefined>};
      if (meta.env && HDS_DEMO_FLAG_ENV in meta.env) return meta.env[HDS_DEMO_FLAG_ENV];
    } catch {
      /* import.meta.env unavailable outside Vite */
    }
    return undefined;
  }

  static isEnabled(env?: Record<string, string | undefined>): boolean {
    return HdsDemoFeatureFlag.readRaw(env) === 'true';
  }
}

/** Convenience export matching the ticket surface. */
export function isHdsDemoEnabled(env?: Record<string, string | undefined>): boolean {
  return HdsDemoFeatureFlag.isEnabled(env);
}
