/**
 * DirectJobStore — persisted queue of download jobs the server user has sent
 * to paired clients ("friend mode"). The friend's app polls for jobs targeted
 * at its clientId, then accepts (downloads locally) or declines.
 *
 * JSON-backed like job history; small scale by design.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

export type DirectJobState = 'queued' | 'accepted' | 'declined';

/** Last progress snapshot reported by the RECEIVING client (its own qBittorrent). */
export interface DirectJobProgress {
  progressPct: number | null;
  dlSpeedBps: number | null;
  downloadedBytes: number | null;
  totalBytes: number | null;
  /** Receiver-reported semantic status, e.g. "downloading" or "waiting_for_peers". */
  status: string | null;
  seeds: number | null;
  peers: number | null;
  etaSeconds: number | null;
  updatedAt: string;
}

export interface DirectJob {
  id: string;
  source: string;
  sourceKind: 'magnet' | 'url' | 'direct';
  /** File indexes the sender picked; null = the whole torrent. */
  selection?: number[] | null;
  targetClientId: string;
  targetName: string;
  /** Who sent it: the server user or another paired client. */
  fromClientId: string;
  fromName: string;
  state: DirectJobState;
  /** Sender hid this row from their own "Sent to friends" list. */
  dismissedBySender?: boolean;
  /** Sender requested the receiver remove its torrent/files for this link. */
  deleteRequested?: boolean;
  /** Receiver confirmed the requested local cleanup finished. */
  deleteCompletedAt?: string | null;
  /** First recipient acknowledgment (receipt); only the target client can set it. */
  receivedAt?: string | null;
  /** Receiver-reported download progress; null until the first report lands. */
  progress?: DirectJobProgress | null;
  createdAt: string;
  updatedAt: string;
}

interface StoreFile {
  version: 1;
  jobs: DirectJob[];
}

export class DirectJobStore {
  readonly #filePath: string;

  constructor(filePath: string) {
    this.#filePath = filePath;
  }

  private async load(): Promise<DirectJob[]> {
    try {
      const raw = await readFile(this.#filePath, 'utf8');
      const parsed = JSON.parse(raw) as StoreFile;
      return parsed.version === 1 && Array.isArray(parsed.jobs) ? parsed.jobs : [];
    } catch {
      return [];
    }
  }

  private async save(jobs: DirectJob[]): Promise<void> {
    await mkdir(dirname(this.#filePath), { recursive: true });
    const file: StoreFile = { version: 1, jobs };
    await writeFile(this.#filePath, JSON.stringify(file, null, 2), 'utf8');
  }

  async add(
    source: string,
    sourceKind: DirectJob['sourceKind'],
    targetClientId: string,
    targetName: string,
    from: { clientId: string; name: string } = { clientId: 'server', name: 'Server' },
    selection: number[] | null = null,
  ): Promise<DirectJob> {
    const jobs = await this.load();
    const now = new Date().toISOString();
    const job: DirectJob = {
      id: `dj_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`,
      source,
      sourceKind,
      selection: selection && selection.length > 0 ? [...new Set(selection)].sort((a, b) => a - b) : null,
      targetClientId,
      targetName,
      fromClientId: from.clientId,
      fromName: from.name,
      state: 'queued',
      createdAt: now,
      updatedAt: now,
    };
    jobs.push(job);
    await this.save(jobs);
    return job;
  }

  async listAll(): Promise<DirectJob[]> {
    return (await this.load()).slice().reverse(); // newest first
  }

  async queuedFor(clientId: string): Promise<DirectJob[]> {
    return (await this.load()).filter((j) => j.targetClientId === clientId && j.state === 'queued');
  }

  /** Jobs this client sent (newest first) — the sender's on-demand status view. */
  async sentBy(clientId: string): Promise<DirectJob[]> {
    return (await this.load())
      .filter((j) => j.fromClientId === clientId && !j.dismissedBySender)
      .slice()
      .reverse(); // newest first
  }

  /** Hide a sent row for its sender. The receiver's queue is untouched. */
  async dismissBySender(id: string, clientId: string): Promise<DirectJob | null> {
    const jobs = await this.load();
    const job = jobs.find((j) => j.id === id);
    if (!job || job.fromClientId !== clientId) return null;
    job.dismissedBySender = true;
    job.updatedAt = new Date().toISOString();
    await this.save(jobs);
    return job;
  }

  /**
   * Sender deletes a sent link from their own list. Only the original sender
   * may act. cleanup=true also asks the receiver to remove its torrent/files.
   */
  async deleteBySender(
    id: string,
    clientId: string,
    cleanup: boolean,
  ): Promise<DirectJob | null> {
    const jobs = await this.load();
    const job = jobs.find((j) => j.id === id);
    if (!job || job.fromClientId !== clientId) return null;
    job.dismissedBySender = true;
    if (cleanup) {
      job.deleteRequested = true;
      // Never hand a deleted queued link to the receiver later.
      if (job.state === 'queued') job.state = 'declined';
    }
    job.updatedAt = new Date().toISOString();
    await this.save(jobs);
    return job;
  }

  /** Pending cleanup requests for the target receiver only. */
  async deletionsFor(clientId: string): Promise<string[]> {
    return (await this.load())
      .filter(
        (j) =>
          j.targetClientId === clientId &&
          j.deleteRequested === true &&
          !j.deleteCompletedAt,
      )
      .map((j) => j.id);
  }

  /** Receiver confirms local cleanup. Only the target client may ack. */
  async ackDeletion(id: string, receiverClientId: string): Promise<DirectJob | null> {
    const jobs = await this.load();
    const job = jobs.find((j) => j.id === id);
    if (!job || job.targetClientId !== receiverClientId) return null;
    job.deleteRequested = false;
    job.deleteCompletedAt = new Date().toISOString();
    job.updatedAt = job.deleteCompletedAt;
    await this.save(jobs);
    return job;
  }

  async getById(id: string): Promise<DirectJob | null> {
    return (await this.load()).find((j) => j.id === id) ?? null;
  }

  /**
   * Records the recipient's delivery acknowledgment. Only the target client
   * may ack; idempotent so retries keep the first receipt timestamp.
   */
  async markReceived(id: string, receiverClientId: string): Promise<DirectJob | null> {
    const jobs = await this.load();
    const job = jobs.find((j) => j.id === id);
    if (!job || job.targetClientId !== receiverClientId) return null;
    if (!job.receivedAt) {
      job.receivedAt = new Date().toISOString();
      job.updatedAt = job.receivedAt;
      await this.save(jobs);
    }
    return job;
  }

  async setState(id: string, state: Exclude<DirectJobState, 'queued'>): Promise<DirectJob | null> {
    const jobs = await this.load();
    const job = jobs.find((j) => j.id === id);
    if (!job || job.state !== 'queued') return null;
    job.state = state;
    job.updatedAt = new Date().toISOString();
    await this.save(jobs);
    return job;
  }

  /**
   * Records a download-progress snapshot for a job. ONLY the receiving
   * client (targetClientId) may report — anyone else gets null (the route
   * maps that to 404, so there is no cross-tenant oracle). Numbers are
   * clamped/sanitized; garbage becomes null rather than a throw.
   */
  async reportProgress(
    id: string,
    report: {
      progressPct?: number | null;
      dlSpeedBps?: number | null;
        downloadedBytes?: number | null;
        totalBytes?: number | null;
        status?: string | null;
        seeds?: number | null;
        peers?: number | null;
        etaSeconds?: number | null;
      },
      reporterClientId: string,
    ): Promise<DirectJob | null> {
    const jobs = await this.load();
    const job = jobs.find((j) => j.id === id);
    if (!job || job.targetClientId !== reporterClientId) return null;
    job.progress = {
      progressPct: clampPct(report.progressPct),
      dlSpeedBps: clampNonNegativeInt(report.dlSpeedBps),
      downloadedBytes: clampNonNegativeInt(report.downloadedBytes),
      totalBytes: clampNonNegativeInt(report.totalBytes),
      status: clampStatus(report.status),
      seeds: clampNonNegativeInt(report.seeds),
      peers: clampNonNegativeInt(report.peers),
      etaSeconds: clampNonNegativeInt(report.etaSeconds),
      updatedAt: new Date().toISOString(),
    };
    await this.save(jobs);
    return job;
  }
}

function clampStatus(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const clean = value.trim().toLowerCase();
  return clean.length > 0 && clean.length <= 32 ? clean : null;
}

function clampPct(value: number | null | undefined): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return Math.min(100, Math.max(0, Math.round(value * 10) / 10));
}

function clampNonNegativeInt(value: number | null | undefined): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  return Math.floor(value);
}
