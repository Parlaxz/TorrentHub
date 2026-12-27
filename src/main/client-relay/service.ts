/**
 * ClientRelayService — Client Mode backend in ELECTRON MAIN.
 *
 * Owns the saved Server PC connection (host/port as normal settings; bearer
 * token encrypted via safeStorage) and every REST call the Client UI needs.
 * The renderer only ever sees narrow IPC results — never the token, never
 * qBittorrent/Viking credentials, never server filesystem paths.
 */
import { ApiRoutes } from '@shared/api'
import type { IntakeDraftView, JobSnapshot } from '@shared/domain'
import type { AppSettingsStore } from '../settings-store'
import type { SecretStore } from '../secrets'
import { RelayClientError, RelayHttpClient, isValidServerHost } from './http-client'

export const SECRET_CLIENT_BEARER = 'client.bearerToken'

export interface SavedConnection {
  host: string
  port: number
}

export type ConnectionState = 'connected' | 'reconnecting' | 'offline' | 'unpaired'

export interface ConnectionStatus {
  state: ConnectionState
  host?: string
  port?: number
  /** This client's stable id on the server (authenticated status probe). */
  clientId?: string
}

/** Authoritative storage preflight (server-computed; renderer never does math). */
export interface StoragePreflight {
  selectedFiles: number
  selectedBytes: number
  tempZipBytes: number | null
  safetyReserveBytes: number | null
  peakRequiredBytes: number | null
  /** Null when the volume could not be stat'd — unknown, not insufficient. */
  serverFreeBytes: number | null
  enough: boolean
  missingBytes: number | null
  blocked: boolean
}

export type BridgeResult<T> = { ok: true; value: T } | { ok: false; error: string }

/** A saved friend: paired-client identity plus an optional local nickname. */
export interface Friend {
  clientId: string
  name: string
  alias?: string
}

/** Sender-side view of a link previously sent to a friend. */
export interface SentDirectJobStatus {
  id: string
  targetClientId: string
  targetName: string
  /** Sender client id (defensive scoping check in the renderer). */
  fromClientId?: string
  /** Short source label for the downloads list after a restart. */
  sourcePreview?: string | null
  /** File indexes the sender picked; null = whole torrent. */
  selection?: number[] | null
  state: string
  /** Recipient acknowledgment timestamp; null until the friend's app acks. */
  receivedAt?: string | null
  /** Last receiver-reported progress; null until the first report lands. */
  progress: {
    progressPct: number | null
    dlSpeedBps: number | null
    downloadedBytes: number | null
    totalBytes: number | null
    status?: string | null
    seeds?: number | null
    peers?: number | null
    etaSeconds?: number | null
    updatedAt: string
  } | null
  createdAt: string
  updatedAt: string
}

export interface HistoryEntry {
  id: string
  name: string
  state: string
  sizeBytes: number | null
  completedAt: string | null
  url: string | null
}

interface JobResponse extends JobSnapshot {
  storagePreflight?: StoragePreflight | null
}

function startKey(jobId: string): string {
  return `start-${jobId}`
}

export class ClientRelayService {
  constructor(
    private readonly settings: AppSettingsStore,
    private readonly secrets: SecretStore,
    private readonly log?: { warn: (obj: Record<string, unknown>, msg: string) => void },
  ) {}

  // ----------------------------------------------------------- connection

  getConnection(): SavedConnection | null {
    const s = this.settings.get()
    if (!s.clientServerHost) return null
    return { host: s.clientServerHost, port: s.clientServerPort }
  }

  async pair(host: string, port: number, code: string): Promise<BridgeResult<SavedConnection>> {
    const cleanHost = host.trim()
    if (!isValidServerHost(cleanHost)) {
      return { ok: false, error: 'enter a valid server IPv4 address' }
    }
    const client = new RelayHttpClient({ host: cleanHost, port })
    try {
      const result = await client.request<{ clientId: string; name: string; token: string }>(
        'POST',
        ApiRoutes.pair,
        { code: code.trim().toUpperCase() },
        { timeoutMs: 8000 },
      )
      if (!this.secrets.set(SECRET_CLIENT_BEARER, result.token)) {
        return { ok: false, error: 'secure storage unavailable — cannot save the pairing token' }
      }
      this.settings.update({ clientServerHost: cleanHost, clientServerPort: port })
      return { ok: true, value: { host: cleanHost, port } }
    } catch (error) {
      return { ok: false, error: describe(error) }
    }
  }

  forgetConnection(): void {
    this.secrets.delete(SECRET_CLIENT_BEARER)
    this.settings.update({ clientServerHost: null })
  }

  private token(): string | null {
    return this.secrets.get(SECRET_CLIENT_BEARER)
  }

  /** Token access for the direct-downloads poller (stays in main). */
  tokenForPolling(): string | null {
    return this.token()
  }

  /** Raw client bound to the saved connection (direct-downloads poller). */
  httpClient(): RelayHttpClient | null {
    return this.client()
  }

  private client(): RelayHttpClient | null {
    const conn = this.getConnection()
    return conn ? new RelayHttpClient(conn) : null
  }

  async connectionStatus(): Promise<ConnectionStatus> {
    const conn = this.getConnection()
    if (!conn || !this.token()) return { state: 'unpaired' }
    try {
      // AUTHENTICATED probe: public /v1/health never 401s, so a revoked token
      // would keep reporting "connected". /v1/server/status requires the
      // bearer token and is the truthful liveness+authorization check.
      const status = await this.client()!.serverStatus(this.token())
      return {
        state: 'connected',
        host: conn.host,
        port: conn.port,
        clientId: status.clientId,
      }
    } catch {
      return {
        state: 'offline',
        host: conn.host,
        port: conn.port,
      }
    }
  }

  // --------------------------------------------------------------- intake

  async createIntake(sourceInput: string): Promise<{ jobId: string }> {
    const value = sourceInput.trim()
    const kind = value.startsWith('magnet:') ? 'magnet' : 'url'
    if (kind === 'url' && !/^https?:\/\//i.test(value)) {
      throw new RelayClientError({
        kind: 'validation',
        message: 'paste a magnet link or an http(s) torrent URL',
      })
    }
    const view = await this.authed<JobSnapshot & { id: string }>('POST', ApiRoutes.intakes, {
      source: { kind, value },
    })
    return { jobId: view.id }
  }

  async getDraft(intakeId: string): Promise<IntakeDraftView> {
    return this.authed<IntakeDraftView>(
      'GET',
      ApiRoutes.intakeById(encodeURIComponent(intakeId)),
    )
  }

  // ----------------------------------------------------------------- jobs

  /**
   * Server-authoritative storage check for a selection. Never starts the job.
   * The goal decides whether a temp ZIP is part of the peak requirement.
   */
  async preflightSelection(
    jobId: string,
    fileIndexes: number[],
    goal: 'order' | 'download' = 'order',
  ): Promise<BridgeResult<StoragePreflight>> {
    const indexes = [...new Set(fileIndexes)].sort((a, b) => a - b)
    if (indexes.length === 0) {
      return { ok: false, error: 'select at least one file' }
    }
    try {
      const preflight = await this.authed<StoragePreflight>('POST', ApiRoutes.jobPreflight, {
        intakeId: jobId,
        selection: indexes,
        goal,
      })
      if (preflight.blocked) {
        this.log?.warn(
          { jobId, freeBytes: preflight.serverFreeBytes, requiredBytes: preflight.peakRequiredBytes },
          'storage preflight blocked',
        )
      }
      return { ok: true, value: preflight }
    } catch (error) {
      this.log?.warn(
        { jobId, err: error instanceof Error ? error.message : String(error) },
        'selection preflight failed',
      )
      return { ok: false, error: describe(error) }
    }
  }

  /** Commit the selection and start the transfer with the chosen goal. */
  async startJob(
    jobId: string,
    options: {
      selection: number[]
      goal: 'order' | 'download'
      cleanup?: { deleteTorrent?: boolean; deleteFiles?: boolean; deleteZip?: boolean }
    },
  ): Promise<void> {
    if (options.selection.length === 0) {
      throw new RelayClientError({
        kind: 'validation',
        message: 'confirm the file selection first',
      })
    }
    await this.authed<JobResponse>('POST', ApiRoutes.jobs, {
      intakeId: jobId,
      selection: options.selection,
      goal: options.goal,
      idempotencyKey: startKey(jobId),
      ...(options.cleanup ? { cleanup: options.cleanup } : {}),
    })
  }

  async listJobs(): Promise<JobSnapshot[]> {
    const response = await this.authed<{ jobs: JobSnapshot[] }>('GET', ApiRoutes.jobs)
    return response.jobs
  }

  async preflightOrder(jobIds: string[]): Promise<StoragePreflight> {
    return this.authed<StoragePreflight>('POST', ApiRoutes.orderPreflight, { jobIds })
  }

  async createOrder(
    jobIds: string[],
    cleanup?: { deleteTorrent?: boolean; deleteFiles?: boolean; deleteZip?: boolean },
  ): Promise<JobSnapshot> {
    return this.authed<JobSnapshot>('POST', ApiRoutes.orders, {
      jobIds,
      ...(cleanup ? { cleanup } : {}),
    })
  }

  async dismissJob(jobId: string): Promise<void> {
    await this.authed('POST', ApiRoutes.dismissJob(encodeURIComponent(jobId)))
  }

  async discardJob(jobId: string, cleanup = true): Promise<void> {
    await this.authed('POST', ApiRoutes.discardJob(encodeURIComponent(jobId)), { cleanup })
  }

  async deleteJob(jobId: string, cleanup = true): Promise<void> {
    await this.authed('POST', ApiRoutes.deleteJob(encodeURIComponent(jobId)), { cleanup })
  }

  async getJob(jobId: string): Promise<JobSnapshot> {
    return this.authed<JobSnapshot>('GET', ApiRoutes.jobById(encodeURIComponent(jobId)))
  }

  async cancelJob(jobId: string): Promise<void> {
    await this.authed('POST', ApiRoutes.cancelJob(encodeURIComponent(jobId)))
  }

  async retryPackaging(jobId: string): Promise<void> {
    await this.authed('POST', ApiRoutes.retryPackaging(encodeURIComponent(jobId)))
  }

  async retryUpload(jobId: string): Promise<void> {
    await this.authed('POST', ApiRoutes.retryUpload(encodeURIComponent(jobId)))
  }

  /** Fresh disk check, then packaging continues when safe. */
  async retryStorageCheck(jobId: string): Promise<void> {
    await this.authed('POST', ApiRoutes.recheckStorage(encodeURIComponent(jobId)))
  }

  async listHistory(): Promise<HistoryEntry[]> {
    const response = await this.authed<{ history: JobSnapshot[] }>(
      'GET',
      `${ApiRoutes.history}?limit=50`,
    )
    return response.history.map((j) => ({
      id: j.id,
      name: j.metadata?.name ?? j.source.value,
      state: j.state,
      sizeBytes: j.selectedBytes ?? j.metadata?.totalSizeBytes ?? null,
      completedAt: j.updatedAt ?? null,
      url: j.result?.url ?? null,
    }))
  }

  // --------------------------------------------------------------- friends

  /** Other paired clients on the same server (potential friends). */
  async listAvailableClients(): Promise<Array<{ clientId: string; name: string }>> {
    try {
      const response = await this.authed<{ clients: Array<{ clientId: string; name: string }> }>(
        'GET',
        ApiRoutes.clients,
      )
      return response.clients
    } catch (error) {
      // Version-skew hint: /v1/clients only exists on servers >= v0.4.0.
      if (error instanceof RelayClientError && error.status === 404) {
        throw new RelayClientError({
          kind: 'not_found',
          status: 404,
          message:
            'the server is running an older version — update it to v0.4.0+ and restart, then try again',
        })
      }
      throw error
    }
  }

  /** Client-to-client: drop a link into another paired client's queue. */
  async sendToFriend(
    source: string,
    targetClientId: string,
    selection: number[] = [],
  ): Promise<BridgeResult<{ id: string }>> {
    try {
      const result = await this.authed<{ id: string }>('POST', ApiRoutes.directJobs, {
        source: source.trim(),
        targetClientId,
        ...(selection.length > 0 ? { selection } : {}),
      })
      return { ok: true, value: result }
    } catch (error) {
      this.log?.warn(
        { err: describe(error), targetClientId },
        'send to friend failed',
      )
      return { ok: false, error: describe(error) }
    }
  }

  /** Links THIS client sent — newest first. On-demand only; never polled. */
  async listSentDirectJobs(): Promise<SentDirectJobStatus[]> {
    const response = await this.authed<{ jobs: SentDirectJobStatus[] }>(
      'GET',
      ApiRoutes.directJobsSent,
    )
    return response.jobs
  }

  /** One-shot status check for a single sent link (the "ping"). */
  async getDirectJobStatus(id: string): Promise<SentDirectJobStatus> {
    return this.authed<SentDirectJobStatus>('GET', ApiRoutes.directJobById(id))
  }

  /** Hide a sent link from this client's list; the friend's queue is untouched. */
  async dismissDirectJob(id: string): Promise<void> {
    await this.authed('POST', ApiRoutes.directJobDismiss(encodeURIComponent(id)))
  }

  /**
   * Delete a sent link from this client's list. cleanup=true asks the friend's
   * app to remove its qBittorrent torrent and downloaded files; false is
   * dismiss-only.
   */
  async deleteSentDirectJob(id: string, cleanup: boolean): Promise<void> {
    await this.authed('POST', ApiRoutes.directJobDelete(encodeURIComponent(id)), { cleanup })
  }

  getFriends(): Friend[] {
    return this.settings.get().friends
  }

  addFriend(friend: { clientId: string; name: string }): Friend[] {
    const current: Friend[] = this.settings.get().friends
    if (!current.some((f) => f.clientId === friend.clientId)) {
      this.settings.update({ friends: [...current, friend] })
    }
    return this.getFriends()
  }

  /**
   * Rename a friend locally (nickname). Empty/blank clears back to the
   * paired client name. 1..32 chars; returns the updated list.
   */
  renameFriend(clientId: string, alias: string): BridgeResult<Friend[]> {
    const nickname = alias.trim()
    if (nickname.length > 32) {
      return { ok: false, error: 'nicknames are at most 32 characters' }
    }
    const current: Friend[] = this.settings.get().friends
    if (!current.some((f) => f.clientId === clientId)) {
      return { ok: false, error: 'that friend is no longer in your list' }
    }
    this.settings.update({
      friends: current.map((f) =>
        f.clientId === clientId
          ? nickname.length > 0
            ? { ...f, alias: nickname }
            : { clientId: f.clientId, name: f.name }
          : f,
      ),
    })
    return { ok: true, value: this.getFriends() }
  }

  removeFriend(clientId: string): Friend[] {
    const friends: Friend[] = this.settings.get().friends
    this.settings.update({
      friends: friends.filter((f) => f.clientId !== clientId),
    })
    return this.getFriends()
  }

  // ------------------------------------------------------------- internals

  private async authed<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
    const client = this.client()
    const token = this.token()
    if (!client || !token) {
      throw new RelayClientError({ kind: 'unauthorized', message: 'not paired to a server yet' })
    }
    return client.request<T>(method, path, body, { token })
  }
}

function describe(error: unknown): string {
  if (error instanceof RelayClientError) return error.message
  if (error instanceof Error) return error.message
  return String(error)
}
