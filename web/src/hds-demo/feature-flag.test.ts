import {afterEach,describe,expect,it} from 'vitest';
import {HDS_DEMO_FLAG_ENV} from './constants';
import {HdsDemoFeatureFlag,isHdsDemoEnabled} from './feature-flag';

type ProcessLike = {env?: Record<string, string | undefined>};

function nodeEnv(): Record<string, string | undefined> {
  const g = globalThis as typeof globalThis & {process?: ProcessLike};
  if (!g.process) g.process = {env: {}};
  if (!g.process.env) g.process.env = {};
  return g.process.env;
}

describe('HdsDemoFeatureFlag', () => {
  const env = nodeEnv();
  const previous = env[HDS_DEMO_FLAG_ENV];

  afterEach(() => {
    if (previous === undefined) delete env[HDS_DEMO_FLAG_ENV];
    else env[HDS_DEMO_FLAG_ENV] = previous;
  });

  it('is off by default when the env var is unset', () => {
    delete env[HDS_DEMO_FLAG_ENV];
    expect(isHdsDemoEnabled({})).toBe(false);
    expect(HdsDemoFeatureFlag.isEnabled({})).toBe(false);
  });

  it('is off for false, 1, TRUE, and empty string (mutation: only exact true)', () => {
    expect(isHdsDemoEnabled({[HDS_DEMO_FLAG_ENV]: 'false'})).toBe(false);
    expect(isHdsDemoEnabled({[HDS_DEMO_FLAG_ENV]: '1'})).toBe(false);
    expect(isHdsDemoEnabled({[HDS_DEMO_FLAG_ENV]: 'TRUE'})).toBe(false);
    expect(isHdsDemoEnabled({[HDS_DEMO_FLAG_ENV]: ''})).toBe(false);
    expect(isHdsDemoEnabled({[HDS_DEMO_FLAG_ENV]: 'true '})).toBe(false);
  });

  it('is on only when the value is exactly true', () => {
    expect(isHdsDemoEnabled({[HDS_DEMO_FLAG_ENV]: 'true'})).toBe(true);
  });
});
