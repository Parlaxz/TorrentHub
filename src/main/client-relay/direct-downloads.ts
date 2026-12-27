/**
 * DirectDownloadsService — "friend mode" receiver on the CLIENT PC.
 *
 * Polls the paired server for direct-download jobs, then either auto-accepts
 * them (trust switch ON) or queues them locally for manual approval. Accepted
 * jobs go into the friend's OWN qBittorrent (magnet/.torrent) or are fetched
 * straight to disk (direct links). Nothing is zipped or uploaded.
 */
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { AppSettingsStore } from '../settings-store';
import type { SecretStore } from '../secrets';
import { ApiRoutes } from '@shared/api';
import { HttpDirectDownloadGateway } from '../integration/direct-gateway';
import { parseTorrentSource } from '../qbit/magnet';
import { normalizePath, pathWithin } from '../qbit/ownership';
import { QbitTorrentService } from '../qbit/service';
import { classifyState, normalizeEta } from '../qbit/statemap';
import type { QbitTorrentInfo } from '../qbit/types';
import type { Logger } from 'pino';
import type { ClientRelayService } from './service';
import { RelayClientError } from './http-client';

export const SECRET_CLIENT_QBIT_KEY = 'client.qbitApiKey';

export interface DirectDownloadItem {
  id: string;
  source: string;
  sourceKind: 'magnet' | 'url' | 'direct';
  /** File indexes picked by the sender; null/empty = whole torrent. */
  selection?: number[] | null;
  /** pending | downloading | done | failed | declined */
  state: 'pending' | 'downloading' | 'done' | 'failed' | 'declined';
  error?: string | null;
  createdAt: string;
  /** qBittorrent infohash (v1 hex) for magnet/url items handed to qBittorrent. */
  torrentHash?: string | null;
  /** Exact file path for a direct HTTP download (owned local artifact). */
  localPath?: string | null;
  /** Last qBittorrent/direct progress snapshot (null until the first one lands). */
  progressPct?: number | null;
  dlSpeedBps?: number | null;
  downloadedBytes?: number | null;
  totalBytes?: number | null;
  status?: string | null;
  seeds?: number | null;
  peers?: number | null;
  etaSeconds?: number | null;
  progressAt?: string | null;
  /** True once the relay confirmed our delivery acknowledgment. */
  receivedAck?: boolean;
}

/** Progress snapshot reported to the relay so the SENDER can read it on demand. */
export interface DirectDownloadProgress {
  progressPct: number | null;
  dlSpeedBps: number | null;
  downloadedBytes: number | null;
  totalBytes: number | null;
  status: string | null;
  seeds: number | null;
  peers: number | null;
  etaSeconds: number | null;
}

interface QueueFile {
  version: 1;
  items: DirectDownloadItem[];
}

export interface DirectDownloadSettingsView {
  autoAccept: boolean;
  qbitUrl: string;
  qbitKeySet: boolean;
  downloadDir: string | null;
}

export class DirectDownloadsService {
  readonly #gateway = new HttpDirectDownloadGateway();
  #polling = false;

  constructor(
    private readonly settings: AppSettingsStore,
    private readonly secrets: SecretStore,
    private readonly relay: ClientRelayService,
    private readonly userDataDir: string,
    private readonly log: Logger,
  ) {}

  // ------------------------------------------------------------- settings

  getSettings(): DirectDownloadSettingsView {
    const s = this.settings.get();
    return {
      autoAccept: s.directAutoAccept,
      qbitUrl: s.clientQbitUrl,
      qbitKeySet: this.secrets.get(SECRET_CLIENT_QBIT_KEY) !== null,
      downloadDir: s.clientDownloadDir,
    };
  }

  setSettings(patch: {
    autoAccept?: boolean;
    qbitUrl?: string;
    qbitKey?: string;
    downloadDir?: string | null;
  }): DirectDownloadSettingsView {
    const mapped: Record<string, unknown> = {};
    if (patch.autoAccept !== undefined) mapped.directAutoAccept = patch.autoAccept;
    if (patch.qbitUrl !== undefined) mapped.clientQbitUrl = patch.qbitUrl.trim();
    if (patch.downloadDir !== undefined) mapped.clientDownloadDir = patch.downloadDir;
    if (Object.keys(mapped).length > 0) this.settings.update(mapped);
    if (typeof patch.qbitKey === 'string' && patch.qbitKey.trim().length > 0) {
      this.secrets.set(SECRET_CLIENT_QBIT_KEY, patch.qbitKey.trim());
    }
    return this.getSettings();
  }

  // ---------------------------------------------------------------- queue

  async listLocal(): Promise<DirectDownloadItem[]> {
    return (await this.#loadQueue()).slice().reverse();
  }

  async accept(id: string): Promise<DirectDownloadItem[]> {
    await this.#ackReceipt(id).catch(() => false);
    await this.#downloadPending(id);
    await this.#remoteAction(id, 'accept').catch(() => {});
    // Fresh progress snapshot right away so the sender's first Check has data.
    await this.#refreshProgress().catch(() => {});
    return this.listLocal();
  }

  async decline(id: string): Promise<DirectDownloadItem[]> {
    await this.#ackReceipt(id).catch(() => false);
    await this.#markLocal(id, { state: 'declined' });
    await this.#remoteAction(id, 'decline').catch(() => {});
    return this.listLocal();
  }

  /** One poll cycle; safe to call on a timer. Failures are logged, never thrown. */
  async pollOnce(): Promise<void> {
    if (this.#polling) return;
    this.#polling = true;
    try {
      const status = await this.relay.connectionStatus();
      if (status.state !== 'connected') return;
      const token = this.relay.tokenForPolling();
      const client = this.relay.httpClient();
      if (!token || !client) return;

      const response = await client.request<{
        jobs: Array<{
          id: string;
          source: string;
          sourceKind: 'magnet' | 'url' | 'direct';
          selection?: number[] | null;
        }>;
        deletions?: string[];
      }>('GET', ApiRoutes.directJobs, undefined, { token });

      const known = new Set((await this.#loadQueue()).map((i) => i.id));
      const received: string[] = [];
      for (const job of response.jobs) {
        if (known.has(job.id)) continue;
        await this.#appendLocal({
          id: job.id,
          source: job.source,
          sourceKind: job.sourceKind,
          selection: job.selection ?? null,
          state: 'pending',
          receivedAck: false,
          createdAt: new Date().toISOString(),
        });
        received.push(job.id);
        this.log.info({ jobId: job.id }, 'direct download received');
      }

      // Sender-requested cleanup: remove the owned torrent + files, then ack
      // so the relay stops offering the deletion. Failures retry next poll.
      for (const id of response.deletions ?? []) {
        try {
          await this.#deleteLocal(id);
          await this.#remoteDeletionAck(id);
        } catch (err) {
          this.log.warn({ err: String(err), jobId: id }, 'direct download delete failed');
        }
      }

      // Acknowledge delivery for every local item the relay has not yet
      // confirmed. Retried each cycle, so a lost ack never hides the receipt.
      await this.#ackPendingReceipts().catch(() => {});

      if (this.settings.get().directAutoAccept) {
        for (const id of received) {
          await this.accept(id).catch((err) => {
            this.log.warn({ err: String(err), jobId: id }, 'auto-accept failed');
          });
        }
      }

      // Receiver-side progress: refresh local qBittorrent snapshots and push
      // them to the relay so the sender can show live telemetry.
      await this.#refreshProgress();
    } catch (error) {
      this.log.debug?.({ err: String(error) }, 'direct-jobs poll skipped');
    } finally {
      this.#polling = false;
    }
  }

  // ------------------------------------------------------------ internals

  async #downloadPending(id: string): Promise<void> {
    const items = await this.#loadQueue();
    const item = items.find((i) => i.id === id);
    if (!item || item.state === 'done' || item.state === 'downloading') return;

    const s = this.settings.get();
    if (!s.clientDownloadDir) {
      await this.#markLocal(id, { state: 'failed', error: 'set a download folder first' });
      return;
    }

    item.state = 'downloading';
    item.error = null;
    await this.#saveQueue(items);

    try {
      if (item.sourceKind === 'direct') {
        const filename = directFilename(item.source);
        const dest = join(s.clientDownloadDir, filename);
        item.localPath = dest;
        await mkdir(dirname(dest), { recursive: true });
        let lastBytes = 0;
        let lastAt = Date.now();
        let lastReportAt = 0;
        await this.#gateway.fetchTo(item.source, dest, (downloaded, total) => {
          const now = Date.now();
          const elapsed = Math.max(1, now - lastAt);
          const speed = Math.max(0, Math.round(((downloaded - lastBytes) * 1000) / elapsed));
          lastBytes = downloaded;
          lastAt = now;
          const pct =
            total !== null && total > 0
              ? Math.round((downloaded / total) * 1000) / 10
              : null;
          item.progressPct = pct;
          item.dlSpeedBps = speed;
          item.downloadedBytes = downloaded;
          item.totalBytes = total;
          item.status = 'downloading';
          item.seeds = null;
          item.peers = null;
          item.etaSeconds =
            total !== null && pct !== null && speed > 0
              ? Math.max(0, Math.round((total - downloaded) / speed))
              : null;
          item.progressAt = new Date(now).toISOString();
          if (now - lastReportAt >= 1000) {
            lastReportAt = now;
            void this.#saveQueue(items);
            void this.#remoteReport(item.id, progressReport(item)).catch(() => {});
          }
        });
        item.status = 'completed';
        item.progressPct = 100;
        item.dlSpeedBps = 0;
        item.etaSeconds = 0;
        item.totalBytes = item.totalBytes ?? item.downloadedBytes ?? 0;
        item.progressAt = new Date().toISOString();
        await this.#saveQueue(items);
        await this.#remoteReport(item.id, progressReport(item)).catch(() => {});
      } else {
        const apiKey = this.secrets.get(SECRET_CLIENT_QBIT_KEY) ?? undefined;
        if (!s.clientQbitUrl) throw new Error('qBittorrent URL is not configured');
        const qbit = new QbitTorrentService({ baseUrl: s.clientQbitUrl, apiKey });
        const wantsSelection = (item.selection?.length ?? 0) > 0;
        const hash = item.sourceKind === 'magnet' ? torrentHashFor(item.source) : null;
        const needsTag = wantsSelection || hash === null;
        const tag = `vr_direct_${item.id}`;
        await qbit.client.addTorrent({
          urls: [item.source],
          savePath: s.clientDownloadDir,
          autoTMM: false,
          ...(needsTag ? { tags: [tag] } : {}),
        });
        // Remember the infohash so later polls can report progress/seeders.
        // Magnet: known upfront. .torrent URL: find it by the tag we just added.
        item.torrentHash = hash;
        if (needsTag) {
          // Do not block the accept IPC / receive poll on slow metadata.
          void (async () => {
            const resolved = hash ?? (await this.#hashForTag(qbit, tag));
            if (!resolved) return;
            if (item.torrentHash !== resolved) {
              item.torrentHash = resolved;
              const queued = await this.#loadQueue();
              const stored = queued.find((entry) => entry.id === item.id);
              if (stored) {
                stored.torrentHash = resolved;
                await this.#saveQueue(queued);
              }
            }
            if (wantsSelection) await this.#applySelection(qbit, resolved, item.selection!);
            await qbit.client.removeTags([resolved], [tag]).catch(() => {});
          })().catch(() => {});
        }
      }
      item.state = 'done';
      this.log.info({ id, kind: item.sourceKind }, 'direct download accepted and started');
    } catch (error) {
      item.state = 'failed';
      item.status = 'error';
      item.error = error instanceof Error ? error.message : String(error);
      this.log.warn({ err: item.error, id }, 'direct download failed');
      await this.#saveQueue(items);
      await this.#remoteReport(id, {
        ...progressReport(item),
        status: 'error',
        dlSpeedBps: 0,
      }).catch(() => {});
    }
    await this.#saveQueue(items);
  }

  async #remoteAction(id: string, action: 'accept' | 'decline'): Promise<void> {
    const token = this.relay.tokenForPolling();
    const client = this.relay.httpClient();
    if (!token || !client) return;
    await client.request('POST', ApiRoutes.directJobAction(id, action), undefined, { token });
  }

  /** Sends the recipient's delivery receipt. Idempotent on the relay. */
  async #ackReceipt(id: string): Promise<boolean> {
    const items = await this.#loadQueue();
    const item = items.find((i) => i.id === id);
    if (!item || item.receivedAck) return true;
    const token = this.relay.tokenForPolling();
    const client = this.relay.httpClient();
    if (!token || !client) return false;
    try {
      await client.request('POST', ApiRoutes.directJobReceived(id), undefined, { token });
      item.receivedAck = true;
      await this.#saveQueue(items);
      return true;
    } catch (error) {
      // A missing job (e.g. cleaned up server-side) will never ack; stop retrying.
      if (error instanceof RelayClientError && error.status === 404) {
        item.receivedAck = true;
        await this.#saveQueue(items);
        return true;
      }
      return false;
    }
  }

  async #ackPendingReceipts(): Promise<void> {
    const items = await this.#loadQueue();
    for (const item of items) {
      if (!item.receivedAck) await this.#ackReceipt(item.id);
    }
  }

  async #remoteReport(id: string, report: DirectDownloadProgress): Promise<void> {
    const token = this.relay.tokenForPolling();
    const client = this.relay.httpClient();
    if (!token || !client) return;
    await client.request('POST', ApiRoutes.directJobReport(id), report, { token });
  }

  /** Find a just-added .torrent URL's hash by its temporary tag. */
  async #hashForTag(qbit: QbitTorrentService, tag: string): Promise<string | null> {
    const deadline = Date.now() + 60_000;
    for (;;) {
      try {
        const infos = await qbit.client.getTorrents();
        const match = infos.find((info) => tagList(info.tags).includes(tag));
        if (match) return match.hash;
      } catch {
        /* keep polling */
      }
      if (Date.now() > deadline) return null;
      await sleep(1000);
    }
  }

  /**
   * Apply the sender's file indexes once metadata is available.
   * Unselected files get priority 0; selected files get normal priority.
   */
  async #applySelection(
    qbit: QbitTorrentService,
    hash: string,
    selection: number[],
  ): Promise<void> {
    const wanted = new Set(selection);
    const deadline = Date.now() + 60_000;
    for (;;) {
      try {
        const files = await qbit.client.getTorrentFiles(hash);
        if (files.length > 0) {
          const all = files.map((f) => f.index);
          const selected = all.filter((i) => wanted.has(i));
          const unselected = all.filter((i) => !wanted.has(i));
          await qbit.client.setFilePriority(hash, unselected, 0);
          await qbit.client.setFilePriority(hash, selected, 1);
          return;
        }
      } catch {
        /* metadata not ready yet */
      }
      if (Date.now() > deadline) return;
      await sleep(1000);
    }
  }

  /**
   * Refreshes qBittorrent telemetry (%, speed, status, seeders, peers, ETA)
   * for accepted torrent items that aren't complete yet, persists the snapshot
   * locally, and pushes it to the relay for the sender's automatic view.
   * Best-effort: qBittorrent failures are swallowed — they must never break
   * the receive poll.
   */
  async #refreshProgress(): Promise<void> {
    const items = await this.#loadQueue();
    const active = items.filter(
      (i) =>
        i.sourceKind !== 'direct' &&
        i.state === 'done' &&
        i.status !== 'completed' &&
        (i.progressPct ?? 0) < 100,
    );
    if (active.length === 0) return;
    const s = this.settings.get();
    if (!s.clientQbitUrl) return;
    const apiKey = this.secrets.get(SECRET_CLIENT_QBIT_KEY) ?? undefined;
    const qbit = new QbitTorrentService({ baseUrl: s.clientQbitUrl, apiKey });
    const hashes = active
      .map((i) => i.torrentHash)
      .filter((h): h is string => typeof h === 'string' && h.length > 0);
    const needAll = hashes.length !== active.length;
    let infos: QbitTorrentInfo[] = [];
    try {
      infos = await qbit.client.getTorrents(needAll ? undefined : hashes);
    } catch {
      return;
    }
    const byHash = new Map(infos.map((info) => [info.hash.toLowerCase(), info]));
    const byTag = new Map<string, QbitTorrentInfo>();
    for (const info of infos) {
      for (const tag of tagList(info.tags)) {
        if (tag.startsWith('vr_direct_')) byTag.set(tag, info);
      }
    }
    let changed = false;
    const reports: Array<{ id: string; report: DirectDownloadProgress }> = [];
    for (const item of active) {
      const info = item.torrentHash
        ? byHash.get(item.torrentHash.toLowerCase())
        : byTag.get(`vr_direct_${item.id}`);
      if (!info) continue;
      if (!item.torrentHash) {
        item.torrentHash = info.hash.toLowerCase();
        changed = true;
      }
      let progressPct = Math.round(info.progress * 1000) / 10;
      let downloadedBytes = info.downloaded;
      let totalBytes = info.total_size;
      // A selected subset never reaches 100% on the whole-torrent counter.
      if (item.selection?.length) {
        try {
          const wanted = new Set(item.selection);
          const files = await qbit.client.getTorrentFiles(info.hash);
          const chosen = files.filter((f) => wanted.has(f.index));
          if (chosen.length > 0) {
            totalBytes = chosen.reduce((sum, f) => sum + f.size, 0);
            downloadedBytes = chosen.reduce((sum, f) => sum + f.size * f.progress, 0);
            progressPct =
              totalBytes > 0
                ? Math.round((downloadedBytes / totalBytes) * 1000) / 10
                : 0;
          }
        } catch {
          /* fall back to whole-torrent progress */
        }
      }
      item.progressPct = progressPct;
      item.dlSpeedBps = Math.max(0, Number(info.dlspeed) || 0);
      item.downloadedBytes = downloadedBytes;
      item.totalBytes = totalBytes;
      item.status = progressPct >= 100 ? 'completed' : classifyState(info.state);
      item.seeds = Math.max(0, Number(info.num_seeds) || 0);
      item.peers = Math.max(0, Number(info.num_leechs) || 0);
      item.etaSeconds =
        progressPct >= 100 ? 0 : normalizeEta(Number(info.eta) || 0);
      item.progressAt = new Date().toISOString();
      changed = true;
      reports.push({ id: item.id, report: progressReport(item) });
    }
    if (changed) await this.#saveQueue(items);
    for (const r of reports) {
      await this.#remoteReport(r.id, r.report).catch(() => {});
    }
  }

  /** Remove the receiver's own local copy of a direct download. */
  async #deleteLocal(id: string): Promise<void> {
    const items = await this.#loadQueue();
    const item = items.find((i) => i.id === id);
    if (!item) return;
    const s = this.settings.get();
    const downloadDir = s.clientDownloadDir;

    if (s.clientQbitUrl && (item.torrentHash || item.sourceKind !== 'direct')) {
      const apiKey = this.secrets.get(SECRET_CLIENT_QBIT_KEY) ?? undefined;
      const qbit = new QbitTorrentService({ baseUrl: s.clientQbitUrl, apiKey });
      let info: QbitTorrentInfo | undefined;
      if (item.torrentHash) {
        const infos = await qbit.client.getTorrents([item.torrentHash]);
        info = infos.find((i) => i.hash.toLowerCase() === item.torrentHash!.toLowerCase());
      } else {
        const infos = await qbit.client.getTorrents();
        info = infos.find((i) => tagList(i.tags).includes(`vr_direct_${item.id}`));
      }
      if (info) {
        const ownedByTag = tagList(info.tags).includes(`vr_direct_${item.id}`);
        const ownedByHash =
          Boolean(item.torrentHash) &&
          info.hash.toLowerCase() === item.torrentHash!.toLowerCase();
        if (!ownedByTag && !ownedByHash) {
          throw new Error('refusing to delete a torrent this client does not own');
        }
        if (!downloadDir || !pathWithin(info.save_path, downloadDir)) {
          throw new Error('refusing to delete a torrent outside the download folder');
        }
        await qbit.client.deleteTorrents([info.hash], true);
      }
    }

    if (item.sourceKind === 'direct' && downloadDir) {
      const target =
        item.localPath ??
        (item.state === 'done' ? join(downloadDir, directFilename(item.source)) : null);
      if (
        target &&
        pathWithin(target, downloadDir) &&
        normalizePath(target) !== normalizePath(downloadDir)
      ) {
        await rm(target, { force: true }).catch(() => {});
      }
    }

    const latest = await this.#loadQueue();
    await this.#saveQueue(latest.filter((i) => i.id !== id));
  }

  async #remoteDeletionAck(id: string): Promise<void> {
    const token = this.relay.tokenForPolling();
    const client = this.relay.httpClient();
    if (!token || !client) return;
    await client.request('POST', ApiRoutes.directJobDeletionAck(id), undefined, { token });
  }

  async #markLocal(id: string, patch: Partial<DirectDownloadItem>): Promise<void> {
    const items = await this.#loadQueue();
    const item = items.find((i) => i.id === id);
    if (!item) return;
    Object.assign(item, patch);
    await this.#saveQueue(items);
  }

  async #appendLocal(item: DirectDownloadItem): Promise<void> {
    const items = await this.#loadQueue();
    items.push(item);
    await this.#saveQueue(items);
  }

  #queuePath(): string {
    return join(this.userDataDir, 'data', 'direct-downloads.json');
  }

  async #loadQueue(): Promise<DirectDownloadItem[]> {
    try {
      const raw = await readFile(this.#queuePath(), 'utf8');
      const parsed = JSON.parse(raw) as QueueFile;
      return parsed.version === 1 && Array.isArray(parsed.items) ? parsed.items : [];
    } catch {
      return [];
    }
  }

  async #saveQueue(items: DirectDownloadItem[]): Promise<void> {
    const file = this.#queuePath();
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify({ version: 1, items } satisfies QueueFile, null, 2), 'utf8');
  }
}

function progressReport(item: DirectDownloadItem): DirectDownloadProgress {
  return {
    progressPct: item.progressPct ?? null,
    dlSpeedBps: item.dlSpeedBps ?? null,
    downloadedBytes: item.downloadedBytes ?? null,
    totalBytes: item.totalBytes ?? null,
    status: item.status ?? null,
    seeds: item.seeds ?? null,
    peers: item.peers ?? null,
    etaSeconds: item.etaSeconds ?? null,
  };
}

function directFilename(source: string): string {
  const raw = source.split('/').pop() ?? 'download.bin';
  try {
    return decodeURIComponent(raw) || 'download.bin';
  } catch {
    return raw || 'download.bin';
  }
}

/** v1 infohash (lowercase hex) for magnet sources; null when unresolvable. */
function torrentHashFor(source: string): string | null {
  try {
    const parsed = parseTorrentSource(source);
    return parsed.kind === 'magnet' ? (parsed.infoHashV1 ?? null) : null;
  } catch {
    return null;
  }
}

function tagList(tags: string[] | string | undefined): string[] {
  if (Array.isArray(tags)) return tags;
  if (typeof tags === 'string') {
    return tags
      .split(',')
      .map((tag) => tag.trim())
      .filter(Boolean);
  }
  return [];
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
