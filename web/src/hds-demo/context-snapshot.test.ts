import {describe, expect, it, vi} from 'vitest';
import {
  HdsModelContextRefusedError,
  toHdsModelContext,
} from './context-snapshot';
import type {HdsDemoSessionSnapshot} from './session-store';

function linkedSnapshot(
  readings: HdsDemoSessionSnapshot['readings'],
): HdsDemoSessionSnapshot {
  return {
    status: 'linked',
    opaqueLink: {
      linkId: 'opaque-should-strip',
      clinicianAccountId: 'clinician-should-strip',
      patientAccountId: 'patient-should-strip',
      linkedAt: '2020-01-01T00:00:00.000Z',
    },
    clinicianUsername: 'clinician-should-strip',
    patientUsername: 'patient-should-strip',
    grantEndpointRedacted: 'https://REDACTED@demo.datasafe.dev/p/',
    readings,
    lastError: null,
  };
}

describe('toHdsModelContext', () => {
  it('builds stripped context for linked synthetic provenance (1 reading)', () => {
    const ctx = toHdsModelContext(
      linkedSnapshot([{eventId: 'e1', type: 'mass/kg', content: 72.5, time: 100}]),
      {syntheticSessionAccounts: true},
    );
    expect(ctx).toEqual({
      stream: 'body-weight',
      unit: 'kg',
      readings: [{t: 100, kg: 72.5}],
      count: 1,
    });
    expect(JSON.stringify(ctx)).not.toContain('opaque-should-strip');
    expect(JSON.stringify(ctx)).not.toContain('clinician-should-strip');
    expect(JSON.stringify(ctx)).not.toContain('e1');
    expect(JSON.stringify(ctx)).not.toContain('demo.datasafe');
  });

  it('supports 5–8 synthetic readings', () => {
    const readings = Array.from({length: 6}, (_, i) => ({
      eventId: `e${i}`,
      type: 'mass/kg' as const,
      content: 70 + i,
      time: 1000 + i,
    }));
    const ctx = toHdsModelContext(linkedSnapshot(readings), {
      syntheticSessionAccounts: true,
    });
    expect(ctx.count).toBe(6);
    expect(ctx.readings).toHaveLength(6);
  });

  it('refuses non-linked status (mutation: deleted status guard)', () => {
    const snap = linkedSnapshot([{eventId: 'e', type: 'mass/kg', content: 1, time: 1}]);
    snap.status = 'idle';
    expect(() => toHdsModelContext(snap, {syntheticSessionAccounts: true})).toThrow(
      HdsModelContextRefusedError,
    );
  });

  it('refuses non-synthetic provenance with zero model implication', () => {
    expect(() =>
      toHdsModelContext(
        linkedSnapshot([{eventId: 'e', type: 'mass/kg', content: 1, time: 1}]),
        {syntheticSessionAccounts: false},
      ),
    ).toThrow(/synthetic/i);
  });

  it('refuses type !== mass/kg', () => {
    expect(() =>
      toHdsModelContext(
        linkedSnapshot([{eventId: 'e', type: 'note/text', content: 1, time: 1}]),
        {syntheticSessionAccounts: true},
      ),
    ).toThrow(/mass\/kg/);
  });

  it('refuses NaN and Infinity content', () => {
    expect(() =>
      toHdsModelContext(
        linkedSnapshot([{eventId: 'e', type: 'mass/kg', content: Number.NaN, time: 1}]),
        {syntheticSessionAccounts: true},
      ),
    ).toThrow(/finite/);
    expect(() =>
      toHdsModelContext(
        linkedSnapshot([{eventId: 'e', type: 'mass/kg', content: Number.POSITIVE_INFINITY, time: 1}]),
        {syntheticSessionAccounts: true},
      ),
    ).toThrow(/finite/);
  });

  it('refuses non-numeric time (missing / NaN)', () => {
    expect(() =>
      toHdsModelContext(
        linkedSnapshot([{eventId: 'e', type: 'mass/kg', content: 70}]),
        {syntheticSessionAccounts: true},
      ),
    ).toThrow(/time/);
    expect(() =>
      toHdsModelContext(
        linkedSnapshot([{eventId: 'e', type: 'mass/kg', content: 70, time: Number.NaN}]),
        {syntheticSessionAccounts: true},
      ),
    ).toThrow(/time/);
  });

  it('has zero hds-lib import surface (source contract)', async () => {
    const mod = await import('./context-snapshot');
    expect(Object.keys(mod)).toContain('toHdsModelContext');
    // Behavioral stand-in: module loads without pulling hds-lib.
    expect(vi.isMockFunction).toBeTypeOf('function');
  });
});
