import {useEffect,useMemo,useState,type CSSProperties} from 'react';
import {
  DemoFetchGuard,
  HdsDemoEngine,
  createHdsLibCmcPort,
  isHdsDemoEnabled,
  type HdsDemoSessionSnapshot,
} from '../src/hds-demo';

const banner: CSSProperties = {
  padding: '10px 20px',
  background: '#e7efe9',
  color: '#203d32',
  font: '14px system-ui, sans-serif',
};

const panel: CSSProperties = {
  maxWidth: 720,
  margin: '24px auto',
  padding: '0 20px 40px',
  font: '15px/1.45 system-ui, sans-serif',
  color: '#1b2b24',
};

export function HdsDemoLabApp() {
  const enabled = isHdsDemoEnabled();
  // Literal import('hds-lib') so vite.hds-demo-lab alias bundles the TS source.
  // Adapter defaultLoadLib uses @vite-ignore so offline Vitest/CI does not resolve it.
  const engine = useMemo(
    () =>
      new HdsDemoEngine(
        createHdsLibCmcPort({
          loadLib: () => import('hds-lib'),
        }),
      ),
    [],
  );
  const [snap, setSnap] = useState<HdsDemoSessionSnapshot>(() => engine.snapshot());
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');

  useEffect(() => {
    if (!enabled) return;
    DemoFetchGuard.install();
    return () => {
      DemoFetchGuard.restore();
    };
  }, [enabled]);

  async function run(label: string, action: () => Promise<unknown>) {
    setBusy(true);
    setMessage('');
    try {
      await action();
      setSnap(engine.snapshot());
      setMessage(label);
    } catch (error) {
      setSnap(engine.snapshot());
      setMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  }

  if (!enabled) {
    return (
      <>
        <aside style={banner}>
          <strong>HDS demo lab · disabled.</strong> Set{' '}
          <code>COSMABOT_HDS_DEMO_ENABLED=true</code> for this non-prod entry only.
          Production, beta, and enrollment bundles are untouched.
        </aside>
        <main style={panel}>
          <h1>Health Data Safe demo</h1>
          <p>Feature flag is off. No demo network calls are made.</p>
        </main>
      </>
    );
  }

  return (
    <>
      <aside style={banner}>
        <strong>HDS demo lab · synthetic accounts only.</strong> Hard-locked to{' '}
        <code>demo.datasafe.dev</code> (+ static model hosts). Session state stays in this
        tab’s memory. Do not enter real patient information.
      </aside>
      <main style={panel}>
        <h1>Health Data Safe demo</h1>
        <p>
          Clinician invite → patient consent → opaque link → read-only{' '}
          <code>body-weight</code> → revoke → immediate clear.
        </p>
        <div style={{display: 'flex', flexWrap: 'wrap', gap: 8, margin: '16px 0'}}>
          <button
            type="button"
            disabled={busy}
            onClick={() =>
              void run('Linked and read', () => engine.runInviteAcceptLinkAndRead())
            }
          >
            Run invite + accept + read
          </button>
          <button
            type="button"
            disabled={busy || snap.status !== 'linked'}
            onClick={() => void run('Refreshed readings', () => engine.refreshReadings())}
          >
            Refresh readings
          </button>
          <button
            type="button"
            disabled={busy || snap.status !== 'linked'}
            onClick={() =>
              void run('Patient revoked — refresh to clear', async () => {
                await engine.revokeAsPatient();
                await engine.refreshReadings();
              })
            }
          >
            Patient revoke + clinician re-read
          </button>
        </div>
        {message ? <p role="status">{message}</p> : null}
        <pre
          style={{
            background: '#f3f6f4',
            padding: 12,
            overflow: 'auto',
            fontSize: 13,
          }}
        >
          {JSON.stringify(snap, null, 2)}
        </pre>
      </main>
    </>
  );
}
