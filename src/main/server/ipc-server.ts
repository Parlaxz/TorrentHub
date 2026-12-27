/**
 * IPC registration for the Server Mode bridge (`window.vikingRelayServer`)
 * and the Client Mode bridge (`window.vikingClientBridge`).
 *
 * Every channel is a narrow, validated surface: no raw ipcRenderer, no
 * arbitrary fetch, no fs/shell access leaks through to the renderer.
 */
import { BrowserWindow, clipboard, ipcMain } from 'electron'

import { getLogger } from '../logger'
import type { ServerController } from './controller'
import type { ClientRelayService } from '../client-relay/service'
import { ClientIpc } from '../client-relay/ipc-channels'
import { ServerEvents, ServerIpc } from './ipc-channels'

/** Sent direct-download job view (server side). */
export interface SentDirectJob {
  id: string;
  source: string;
  sourceKind: string;
  targetName: string;
  fromName?: string;
  state: string;
  receivedAt?: string | null;
  progress?: {
    progressPct: number | null;
    dlSpeedBps: number | null;
    downloadedBytes: number | null;
    totalBytes: number | null;
    status?: string | null;
    seeds?: number | null;
    peers?: number | null;
    etaSeconds?: number | null;
    updatedAt: string;
  } | null;
  createdAt: string;
}

/**
 * Wraps a handler so failures are logged (file + console) before the
 * rejection reaches the renderer. Without this, packaged-app IPC errors
 * vanish silently and leave an empty console to debug against.
 */
function makeHandle(): (channel: string, fn: (...args: never[]) => unknown) => void {
  return (channel, fn) => {
    ipcMain.handle(channel, async (_event, ...args: unknown[]) => {
      try {
        return await (fn as (...a: unknown[]) => unknown)(...args)
      } catch (error) {
        try {
          getLogger().error({ err: error, channel }, 'IPC handler failed')
        } catch {
          /* logger not initialized yet */
        }
        console.error(`[ipc:${channel}]`, error)
        throw error
      }
    })
  }
}

export function registerServerBridgeIpc(controller: ServerController): void {
  const handle = makeHandle()

  handle(ServerIpc.getWorkingFolderStatus, () => controller.getWorkingFolderStatus())
  handle(ServerIpc.setWorkingFolderPath, (p: unknown) =>
    controller.setWorkingFolderPath(String(p)),
  )
  handle(ServerIpc.chooseWorkingFolder, () => controller.chooseWorkingFolder())
  handle(ServerIpc.getRadminStatus, () => controller.getRadminStatus())
  handle(ServerIpc.selectRadminInterface, (id: unknown) =>
    controller.selectRadminInterface(String(id)),
  )
  handle(ServerIpc.probeQbittorrent, (config: unknown) => {
    const c = (config ?? {}) as { webUiUrl?: unknown; apiKey?: unknown }
    return controller.probeQbittorrent({
      webUiUrl: String(c.webUiUrl ?? ''),
      apiKey: typeof c.apiKey === 'string' && c.apiKey.length > 0 ? c.apiKey : undefined,
    })
  })
  handle(ServerIpc.getVikingConfig, () => controller.getVikingConfig())
  handle(ServerIpc.setVikingUserHash, (hash: unknown) =>
    controller.setVikingUserHash(String(hash ?? '')),
  )
  handle(ServerIpc.startServer, () => controller.startServer())
  handle(ServerIpc.stopServer, () => controller.stopServer())
  handle(ServerIpc.getHealth, () => controller.getHealth())
  handle(ServerIpc.generatePairingCode, () => controller.generatePairingCode())
  handle(ServerIpc.listPairedClients, () => controller.listPairedClients())
  handle(ServerIpc.revokePairedClient, (clientId: unknown) =>
    controller.revokePairedClient(String(clientId ?? '')),
  )
  handle(ServerIpc.resetProfile, () => controller.resetProfile())
  handle(ServerIpc.sendDirectJob, (source: unknown, targetClientId: unknown) =>
    controller.sendDirectJob(String(source ?? ''), String(targetClientId ?? '')),
  )
  handle(ServerIpc.listDirectJobs, () => controller.listDirectJobs())
  handle(ServerIpc.deleteDirectJob, (id: unknown, cleanup: unknown) =>
    controller.deleteDirectJob(String(id ?? ''), cleanup !== false),
  )
  handle(ServerIpc.getActiveJob, () => controller.getActiveJob())
  handle(ServerIpc.getHistory, (limit: unknown) => controller.getHistory(Number(limit) || 20))
  handle(ServerIpc.getArchivedHistory, (limit: unknown) =>
    controller.getHistory(Number(limit) || 50, true),
  )
  handle(ServerIpc.setJobArchived, (jobId: unknown, archived: unknown) =>
    controller.setJobArchived(String(jobId ?? ''), Boolean(archived)),
  )
  handle(ServerIpc.deleteHistoryEntry, (jobId: unknown, cleanup: unknown) =>
    controller.deleteHistoryEntry(String(jobId ?? ''), cleanup !== false),
  )
  handle(ServerIpc.copyText, (text: unknown) => {
    clipboard.writeText(String(text ?? ''))
    return true
  })
  handle(ServerIpc.openExternal, (url: unknown) => controller.openExternal(String(url ?? '')))
  handle(ServerIpc.dismissInterruptedJob, (jobId: unknown) =>
    controller.dismissInterruptedJob(String(jobId)),
  )
  handle(ServerIpc.cleanJobData, (jobId: unknown) => controller.cleanJobData(String(jobId)))
  handle(ServerIpc.openQBittorrentWebUi, () => controller.openQBittorrentWebUi())
  handle(ServerIpc.getSettings, () => controller.getSettings())
  handle(ServerIpc.updateSettings, (patch: unknown) =>
    controller.updateSettings(patch as Parameters<ServerController['updateSettings']>[0]),
  )
  handle(ServerIpc.setQbitApiKey, (apiKey: unknown) => controller.setQbitApiKey(String(apiKey ?? '')))
  handle(ServerIpc.capabilities, () => controller.capabilities())
  handle(ServerIpc.requestAppExit, () => controller.requestAppExit())

  // Event push: health/job ~1/s while running; pairing on demand.
  controller.onHealth((snapshot) => {
    for (const win of allWindows()) {
      win.webContents.send(ServerEvents.channel, { type: 'health', payload: snapshot })
    }
  })
  controller.onJob((job) => {
    for (const win of allWindows()) {
      win.webContents.send(ServerEvents.channel, { type: 'job', payload: job })
    }
  })
  controller.onPairing((pairing) => {
    for (const win of allWindows()) {
      win.webContents.send(ServerEvents.channel, { type: 'pairing', payload: pairing })
    }
  })
}

export function registerClientBridgeIpc(client: ClientRelayService): void {
  const handle = makeHandle()

  handle(ClientIpc.getConnection, () => client.getConnection())
  // Clipboard writes MUST go through the main process: sandboxed preload
  // clipboard.writeText is unreliable (returns false) in current Electron.
  handle(ClientIpc.copyText, (text: unknown) => {
    clipboard.writeText(String(text ?? ''))
    return true
  })
  // Clipboard reads MUST also go through main: the sandboxed renderer has no
  // clipboard-read permission; main-process clipboard.readText is reliable.
  handle(ClientIpc.readText, () => clipboard.readText())
  handle(ClientIpc.pair, (host: unknown, port: unknown, code: unknown) =>
    client.pair(String(host ?? ''), Number(port) || 47821, String(code ?? '')),
  )
  handle(ClientIpc.forgetConnection, () => client.forgetConnection())
  handle(ClientIpc.connectionStatus, () => client.connectionStatus())
  handle(ClientIpc.createIntake, (input: unknown) => client.createIntake(String(input ?? '')))
  handle(ClientIpc.getDraft, (jobId: unknown) => client.getDraft(String(jobId)))
  handle(ClientIpc.cancelJob, (jobId: unknown) => client.cancelJob(String(jobId)))
  handle(ClientIpc.confirmSelection, (jobId: unknown, indexes: unknown, goal: unknown) =>
    client.preflightSelection(
      String(jobId),
      Array.isArray(indexes) ? indexes.map((i) => Number(i)) : [],
      goal === 'download' ? 'download' : 'order',
    ),
  )
  handle(ClientIpc.preflightSelection, (jobId: unknown, indexes: unknown, goal: unknown) =>
    client.preflightSelection(
      String(jobId),
      Array.isArray(indexes) ? indexes.map((i) => Number(i)) : [],
      goal === 'download' ? 'download' : 'order',
    ),
  )
  handle(ClientIpc.startJob, (jobId: unknown, options: unknown) => {
    const opts = (options ?? {}) as {
      selection?: unknown
      goal?: unknown
      cleanup?: unknown
    }
    return client.startJob(String(jobId), {
      selection: Array.isArray(opts.selection)
        ? opts.selection.map((i) => Number(i))
        : [],
      goal: opts.goal === 'download' ? 'download' : 'order',
      cleanup:
        typeof opts.cleanup === 'object' && opts.cleanup !== null
          ? (opts.cleanup as {
              deleteTorrent?: boolean
              deleteFiles?: boolean
              deleteZip?: boolean
            })
          : undefined,
    })
  })
  handle(ClientIpc.listJobs, () => client.listJobs())
  handle(ClientIpc.preflightOrder, (jobIds: unknown) =>
    client.preflightOrder(Array.isArray(jobIds) ? jobIds.map((id) => String(id)) : []),
  )
  handle(ClientIpc.createOrder, (jobIds: unknown, cleanup: unknown) =>
    client.createOrder(
      Array.isArray(jobIds) ? jobIds.map((id) => String(id)) : [],
      typeof cleanup === 'object' && cleanup !== null
        ? (cleanup as { deleteTorrent?: boolean; deleteFiles?: boolean; deleteZip?: boolean })
        : undefined,
    ),
  )
  handle(ClientIpc.dismissJob, (jobId: unknown) => client.dismissJob(String(jobId)))
  handle(ClientIpc.discardJob, (jobId: unknown, cleanup: unknown) =>
    client.discardJob(String(jobId), cleanup !== false),
  )
  handle(ClientIpc.deleteJob, (jobId: unknown, cleanup: unknown) =>
    client.deleteJob(String(jobId), cleanup !== false),
  )
  handle(ClientIpc.getJob, (jobId: unknown) => client.getJob(String(jobId)))
  handle(ClientIpc.retryPackaging, (jobId: unknown) => client.retryPackaging(String(jobId)))
  handle(ClientIpc.retryUpload, (jobId: unknown) => client.retryUpload(String(jobId)))
  handle(ClientIpc.retryStorageCheck, (jobId: unknown) =>
    client.retryStorageCheck(String(jobId)),
  )
  handle(ClientIpc.listHistory, () => client.listHistory())
  handle(ClientIpc.clientsList, () => client.listAvailableClients())
  handle(ClientIpc.sendToFriend, (source: unknown, targetClientId: unknown, selection: unknown) =>
    client.sendToFriend(
      String(source ?? ''),
      String(targetClientId ?? ''),
      Array.isArray(selection) ? selection.map((i) => Number(i)) : [],
    ),
  )
  handle(ClientIpc.friendsGet, () => client.getFriends())
  handle(ClientIpc.friendsAdd, (friend: unknown) => {
    const f = (friend ?? {}) as { clientId?: unknown; name?: unknown }
    return client.addFriend({ clientId: String(f.clientId ?? ''), name: String(f.name ?? '') })
  })
  handle(ClientIpc.friendsRename, (clientId: unknown, alias: unknown) =>
    client.renameFriend(String(clientId ?? ''), String(alias ?? '')),
  )
  handle(ClientIpc.friendsRemove, (clientId: unknown) =>
    client.removeFriend(String(clientId ?? '')),
  )
  handle(ClientIpc.directJobsSent, () => client.listSentDirectJobs())
  handle(ClientIpc.directJobStatus, (id: unknown) =>
    client.getDirectJobStatus(String(id ?? '')),
  )
  handle(ClientIpc.directJobDismiss, (id: unknown) =>
    client.dismissDirectJob(String(id ?? '')),
  )
  handle(ClientIpc.directJobDelete, (id: unknown, cleanup: unknown) =>
    client.deleteSentDirectJob(String(id ?? ''), cleanup !== false),
  )
}

function allWindows(): Electron.BrowserWindow[] {
  return BrowserWindow.getAllWindows()
}
