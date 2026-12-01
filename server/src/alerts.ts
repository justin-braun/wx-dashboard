import type { DriverStatus, LogLevel } from './types.js';

/**
 * Watches station health and pushes ntfy notifications: one when a problem
 * has persisted, one when it clears.
 */

export interface AlertSettings {
  /** Full topic URL, e.g. https://ntfy.sh/my-secret-topic. Unset disables notifications. */
  ntfyUrl?: string;
  ntfyToken?: string;
  /** Opened when the notification is tapped. */
  dashboardUrl?: string;
  /** How long a station error must last before alerting. */
  errorAfterMs: number;
  /** Alert when the newest reading is older than this (0 disables). */
  staleAfterMs: number;
}

export interface HealthInput {
  status: DriverStatus;
  /** Stations the driver is serving in this run. */
  stations: { name: string; lastReadingAt?: number }[];
}

interface AlertState {
  /** Epoch ms the current problem was detected; unset when healthy. */
  since?: number;
  problem?: string;
  /** The problem notification was delivered. */
  notified?: boolean;
}

export interface AlertDeps {
  log(level: LogLevel, message: string): void;
  load(): string | undefined;
  save(value: string): void;
}

/** Healthy this long before announcing recovery, so a brief blip doesn't. */
const RECOVER_AFTER_MS = 60_000;
/** Wait between delivery attempts when a notification fails to send. */
const RETRY_AFTER_MS = 60_000;

export function formatDuration(ms: number): string {
  const min = Math.max(1, Math.round(ms / 60_000));
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  if (h < 48) return min % 60 ? `${h} h ${min % 60} min` : `${h} h`;
  return `${Math.round(h / 24)} days`;
}

interface Notification {
  title: string;
  message: string;
  priority: number;
  tags: string[];
}

export class AlertMonitor {
  private state: AlertState = {};
  private errorSince?: number;
  private healthySince?: number;
  private readonly startedAt: number;
  private busy = false;
  private retryAt = 0;

  constructor(
    private readonly settings: AlertSettings,
    private readonly deps: AlertDeps,
    now = Date.now(),
  ) {
    this.startedAt = now;
    try {
      this.state = JSON.parse(deps.load() ?? '{}');
    } catch {
      this.state = {};
    }
  }

  get enabled(): boolean {
    return !!this.settings.ntfyUrl;
  }

  /** The problem currently being tracked, if any. */
  get problem(): string | undefined {
    return this.state.since ? this.state.problem : undefined;
  }

  private detect(now: number, input: HealthInput): string | undefined {
    const { errorAfterMs, staleAfterMs } = this.settings;
    if (input.status.state === 'error') this.errorSince ??= Math.min(now, input.status.since);
    else this.errorSince = undefined;

    if (this.errorSince !== undefined && now - this.errorSince >= errorAfterMs) {
      return `Station error: ${input.status.message ?? 'unknown error'}`;
    }
    if (staleAfterMs <= 0) return undefined;
    if (!input.stations.length) {
      return now - this.startedAt >= staleAfterMs ? 'No readings received since the dashboard started' : undefined;
    }
    for (const s of input.stations) {
      const last = s.lastReadingAt ?? this.startedAt;
      // Give a freshly started server time to catch up before judging old stored data.
      if (now - last >= staleAfterMs && now - this.startedAt >= Math.min(errorAfterMs, staleAfterMs)) {
        return `No new readings from ${s.name} for ${formatDuration(now - last)}`;
      }
    }
    return undefined;
  }

  private isHealthy(now: number, input: HealthInput): boolean {
    const { state } = input.status;
    if (state !== 'connected' && state !== 'degraded') return false;
    const { staleAfterMs } = this.settings;
    return (
      input.stations.length > 0 &&
      input.stations.every(
        (s) => s.lastReadingAt !== undefined && (staleAfterMs <= 0 || now - s.lastReadingAt < staleAfterMs),
      )
    );
  }

  async check(input: HealthInput, now = Date.now()): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      const problem = this.detect(now, input);
      if (!this.state.since) {
        if (!problem) return;
        this.state = { since: now, problem, notified: false };
        this.deps.log('error', problem);
        this.persist();
      }

      if (this.isHealthy(now, input)) {
        this.healthySince ??= now;
        if (now - this.healthySince < RECOVER_AFTER_MS) return;
        const lasted = formatDuration(this.healthySince - this.state.since!);
        const message = `Station recovered after ${lasted}`;
        // Sent even if the problem alert never got out (e.g. the internet was down).
        if (this.enabled) {
          const sent = await this.deliver(now, {
            title: 'Weather station recovered',
            message: `${message}.\nWas: ${this.state.problem}`,
            priority: 3,
            tags: ['white_check_mark'],
          });
          if (!sent) return; // retry later
        }
        this.deps.log('info', message);
        this.state = {};
        this.healthySince = undefined;
        this.persist();
        return;
      }

      this.healthySince = undefined;
      if (problem) this.state.problem = problem;
      if (!this.state.notified && this.enabled) {
        const sent = await this.deliver(now, {
          title: 'Weather station problem',
          message: this.state.problem!,
          priority: 4,
          tags: ['warning'],
        });
        if (sent) {
          this.state.notified = true;
          this.deps.log('info', 'Alert sent');
        }
      }
      this.persist();
    } finally {
      this.busy = false;
    }
  }

  private async deliver(now: number, n: Notification): Promise<boolean> {
    if (now < this.retryAt) return false;
    const sent = await this.send(n);
    this.retryAt = sent ? 0 : now + RETRY_AFTER_MS;
    return sent;
  }

  sendTest(): Promise<boolean> {
    return this.send({
      title: 'Weather dashboard test',
      message: 'Alerts are working. You will be notified if the station has a problem.',
      priority: 3,
      tags: ['partly_sunny'],
    });
  }

  private persist(): void {
    this.deps.save(JSON.stringify(this.state));
  }

  private async send(n: Notification): Promise<boolean> {
    if (!this.settings.ntfyUrl) return false;
    try {
      // JSON publishing (POST to the server root) keeps non-ASCII text intact.
      const url = new URL(this.settings.ntfyUrl);
      const parts = url.pathname.split('/').filter(Boolean);
      const topic = parts.pop();
      if (!topic) throw new Error('NTFY_URL must end with a topic name');
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (this.settings.ntfyToken) headers.Authorization = `Bearer ${this.settings.ntfyToken}`;
      const res = await fetch(`${url.origin}/${parts.join('/')}`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ topic, ...n, click: this.settings.dashboardUrl }),
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) throw new Error(`ntfy server answered HTTP ${res.status}`);
      return true;
    } catch (err) {
      // Never include the URL: the topic name is effectively a password.
      const cause = (err as { cause?: { code?: string } })?.cause?.code;
      const reason = cause ?? (err instanceof Error ? err.message : String(err));
      this.deps.log('warn', `Could not send alert: ${reason.replaceAll(this.settings.ntfyUrl, 'NTFY_URL')}`);
      return false;
    }
  }
}
