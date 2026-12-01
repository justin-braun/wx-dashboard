import { useEffect, useRef, useState } from 'react';
import type { LogEvent, LogLevel } from '../../server/src/types';
import { StatusIcon } from './Cards';
import { ago, dateTime } from './format';
import type { LiveState, Observation } from './hooks';

const LEVEL_ICON = { info: 'muted', warn: 'warning', error: 'critical' } as const;
const LEVEL_LABEL: Record<LogLevel, string> = { info: 'Info', warn: 'Warning', error: 'Error' };

interface Props {
  open: boolean;
  onClose: () => void;
  live: LiveState;
  obs?: Observation;
  now: number;
}

/** Dialog with the current connection details, the station log and alert settings. */
export function StationLog({ open, onClose, live, obs, now }: Props) {
  const ref = useRef<HTMLDialogElement>(null);
  const [events, setEvents] = useState<LogEvent[]>();
  const [error, setError] = useState<string>();
  const [testResult, setTestResult] = useState<string>();

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    else if (!open && dialog.open) dialog.close();
  }, [open]);

  // Reload when opened, when the server logs something new, and after reconnecting.
  useEffect(() => {
    if (!open) return;
    const ctrl = new AbortController();
    fetch('/api/events?limit=200', { signal: ctrl.signal })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((list: LogEvent[]) => {
        setEvents(list);
        setError(undefined);
      })
      .catch((e) => {
        if (e.name !== 'AbortError') setError(String(e.message ?? e));
      });
    return () => ctrl.abort();
  }, [open, live.logVersion, live.socketOpen]);

  const sendTest = async () => {
    setTestResult('Sending…');
    try {
      const res = await fetch('/api/alerts/test', { method: 'POST' });
      const body = await res.json().catch(() => ({}));
      setTestResult(res.ok ? 'Sent. Check your phone.' : (body.error ?? `HTTP ${res.status}`));
    } catch {
      setTestResult('Could not reach the dashboard server.');
    }
  };

  const status = live.status;
  return (
    <dialog
      ref={ref}
      className="log-dialog"
      aria-labelledby="log-title"
      onClose={onClose}
      onClick={(e) => e.target === ref.current && onClose()}
    >
      <div className="log-body">
        <header className="log-head">
          <h2 id="log-title">Station log</h2>
          <button type="button" className="button" onClick={onClose}>Close</button>
        </header>

        <dl className="log-summary">
          <dt>Status</dt>
          <dd>
            {!live.socketOpen
              ? 'Dashboard server unreachable'
              : status
                ? `${status.state[0].toUpperCase()}${status.state.slice(1)} since ${dateTime(status.since)}`
                : '—'}
          </dd>
          {status?.message && (
            <>
              <dt>Details</dt>
              <dd>{status.message}</dd>
            </>
          )}
          <dt>Last reading</dt>
          <dd>{obs ? `${dateTime(obs.time)} (${ago(obs.time, now)})` : 'None yet'}</dd>
          <dt>Alerts</dt>
          <dd>
            {live.alertsEnabled ? (
              <>
                On (ntfy)
                <button type="button" className="button" onClick={sendTest}>Send test alert</button>
                <span role="status" className="muted">{testResult}</span>
              </>
            ) : (
              'Off. Set NTFY_URL in the .env file and restart the container.'
            )}
          </dd>
        </dl>

        <div className="log-list-head">
          <h3>Recent events</h3>
          <a href="/api/events.txt" download>Download log</a>
        </div>
        {error && <p className="muted">Could not load the log: {error}</p>}
        {events && !events.length && <p className="muted">Nothing logged yet.</p>}
        <ol className="log-list">
          {events?.map((e) => (
            <li key={e.id}>
              <span title={LEVEL_LABEL[e.level]}>
                <StatusIcon level={LEVEL_ICON[e.level]} />
                <span className="sr-only">{LEVEL_LABEL[e.level]}</span>
              </span>
              <time dateTime={new Date(e.lastTime).toISOString()}>{logTime(e.lastTime)}</time>
              <span className="log-message">
                {e.message}
                {e.count > 1 && <span className="muted"> · {e.count} times since {logTime(e.firstTime)}</span>}
              </span>
            </li>
          ))}
        </ol>
      </div>
    </dialog>
  );
}

function logTime(t: number): string {
  return new Date(t).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit' });
}
