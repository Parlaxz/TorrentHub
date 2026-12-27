import { app, nativeTheme, powerMonitor, session, shell, BrowserWindow, Menu, Notification, Tray } from 'electron'
import { SLOW_SPEED_BPS, TransferAlerts, toastXml } from './transfer-alerts'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { Logger } from 'pino'
import { initAppPaths, type AppPaths } from './app-paths'
import { initLogger, getLogger, attachWindowLogMirror } from './logger'
import { AppSettingsStore } from './settings-store'
import { SecretStore } from './secrets'
import { registerIpcHandlers } from './ipc'
import { AppUpdater } from './updater'
import { ClientRelayService } from './client-relay/service'
import { DirectDownloadsService } from './client-relay/direct-downloads'
import { registerClientBridgeIpc } from './server/ipc-server'
import { registerServerBridgeIpc } from './server/ipc-server'
import { ServerController } from './server/controller'
import { SECRET_QBIT_API_KEY } from './server/composition'
import { DirectJobStore } from './server/direct-job-store'
import { applyLoginItem } from './login-item'

// ---------------------------------------------------------------------------
// Window + security
// ---------------------------------------------------------------------------

let mainWindow: BrowserWindow | null = null
let tray: Tray | null = null
let quitting = false

function isDev(): boolean {
  return !!process.env['ELECTRON_RENDERER_URL']
}

function createMainWindow(): BrowserWindow {
  // Login-item launches pass --hidden: start in the tray, no window pop.
  const startHidden = process.argv.includes('--hidden')
  const win = new BrowserWindow({
    width: 1100,
    height: 760,
    minWidth: 820,
    minHeight: 560,
    show: false,
    autoHideMenuBar: true,
    title: 'Viking Relay',
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      // Electron security defaults (explicit on purpose):
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      spellcheck: false
    }
  })

  win.on('ready-to-show', () => {
    if (!startHidden) win.show()
  })

  // Resident-by-default: closing hides to tray (both modes) unless the user
  // disabled tray-minimize. Actual exit goes through the tray / requestAppExit.
  win.on('close', (event) => {
    if (quitting) return
    if (settings?.get().minimizeToTrayOnClose !== false) {
      event.preventDefault()
      win.hide()
    }
  })

  // Reject all navigation away from the app origin. In dev, allow the Vite dev server.
  const devOrigin = process.env['ELECTRON_RENDERER_URL']
    ? new URL(process.env.ELECTRON_RENDERER_URL).origin
    : null
  win.webContents.on('will-navigate', (event, url) => {
    if (devOrigin && url.startsWith(devOrigin)) return
    if (win.webContents.getURL() === url) return
    event.preventDefault()
    getLogger().warn({ url }, 'blocked navigation attempt')
  })

  // Deny window.open entirely; validated http(s) links go to the external browser.
  win.webContents.setWindowOpenHandler(({ url }) => {
    void openExternalSafe(url)
    return { action: 'deny' }
  })

  if (isDev() && process.env['ELECTRON_RENDERER_URL']) {
    void win.loadURL(process.env.ELECTRON_RENDERER_URL)
  } else {
    void win.loadFile(join(__dirname, '../renderer/index.html'))
  }

  return win
}

/** Only http(s) URLs may reach the OS browser handler. */
async function openExternalSafe(url: string): Promise<void> {
  if (/^https?:\/\//i.test(url)) {
    await shell.openExternal(url)
  } else {
    getLogger().warn({ url }, 'refused to open non-http(s) URL externally')
  }
}

function applySessionSecurity(): void {
  // Deny every permission request (mic, cam, notifications, ...). None are needed.
  session.defaultSession.setPermissionRequestHandler((_wc, permission, callback) => {
    getLogger().warn({ permission }, 'denied permission request')
    callback(false)
  })
}

// ---------------------------------------------------------------------------
// Theme sync (Tailwind v4 class-based dark variant)
// ---------------------------------------------------------------------------

function syncThemeClass(): void {
  const dark = nativeTheme.shouldUseDarkColors
  for (const win of BrowserWindow.getAllWindows()) {
    win.webContents.executeJavaScript(
      `document.documentElement.classList.toggle('dark', ${dark ? 'true' : 'false'})`,
    ).catch(() => {})
  }
}

// ---------------------------------------------------------------------------
// Tray
// ---------------------------------------------------------------------------

function trayIconPath(): string | null {
  const candidates = [
    join(app.getAppPath(), 'build', 'icon.png'),
    app.isPackaged ? join(process.resourcesPath ?? '', 'icon.png') : ''
  ].filter((p) => p.length > 0)
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return null
}

function createTray(controller: ServerController | null): void {
  if (tray || process.platform !== 'win32') return
  const iconPath = trayIconPath()
  if (!iconPath) {
    getLogger().warn('tray icon unavailable')
    return
  }
  try {
    tray = new Tray(iconPath)
  } catch {
    getLogger().warn('tray icon unavailable')
    return
  }
  const menu = Menu.buildFromTemplate([
    { label: 'Open Viking Relay', click: () => mainWindow?.show() },
    {
      label: controller?.hasActiveTransfer() ? 'Status: transferring' : 'Status: idle',
      enabled: false
    },
    { type: 'separator' },
    {
      label: 'Exit',
      click: () => {
        quitting = true
        app.quit()
      }
    }
  ])
  tray.setToolTip('Viking Relay')
  tray.setContextMenu(menu)
  tray.on('double-click', () => mainWindow?.show())
}

// ---------------------------------------------------------------------------
// Bootstrap
// ---------------------------------------------------------------------------

let settings: AppSettingsStore | null = null

// Match electron-builder's appId so Windows delivers toasts for the installed app.
if (process.platform === 'win32') app.setAppUserModelId('com.vikingrelay.app')

const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      mainWindow.show()
      if (mainWindow.isMinimized()) mainWindow.restore()
      mainWindow.focus()
    }
  })

/**
 * Headless beta -> stable downgrade for revert-to-stable.bat.
 *
 * Reuses the EXISTING electron-updater flow: flipping the persisted channel
 * to stable + allowDowngrade makes it fetch latest.yml and download the
 * older installer via its DIFFERENTIAL (blockmap) downloader - only blocks
 * that differ from the previously downloaded installer cross the network.
 * Runs with NO window; installs as soon as staged; never opens the UI.
 */
async function handleRollbackStable(log: Logger, paths: AppPaths): Promise<number> {
  if (!app.isPackaged) {
    // The updater only runs in packaged builds; nothing to do in dev.
    console.log('[rollback] skipped: unpackaged dev build')
    return 0
  }

  const store = new AppSettingsStore(paths.settingsFile, log)
  store.update({ updateChannel: 'stable' })

  console.log('[rollback] channel=stable - fetching latest stable (differential where possible)...')
  let done = false
  const updater = new AppUpdater(log, app.getVersion(), 'stable', () => {
    done = true
  })
  void updater.check()

  const deadline = Date.now() + 10 * 60_000
  while (!done && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
  if (!done) {
    console.error('[rollback] FAILED: could not stage the stable update in time.')
    console.error('[rollback] manual fallback: https://github.com/Parlaxz/TorrentHub/releases/latest')
    return 1
  }

  console.log('[rollback] stable staged - restarting into installer...')
  updater.install() // quitAndInstall(false, true): applies + relaunches
  return 0
}

app.whenReady().then(() => {
  const paths = initAppPaths()
  const log = initLogger(paths.logsDir, isDev())

  // Headless rollback entry point (revert-to-stable.bat): must run BEFORE
  // any window/backend init so a broken beta never has to open the UI.
  if (process.argv.includes('--rollback-stable')) {
    handleRollbackStable(log, paths)
      .then((code) => {
        if (!app.isPackaged) console.log(`[rollback] exit ${code}`)
        // Deferred: app.exit() synchronously inside the ready microtask can
        // race GPU/child teardown and die with STATUS_ACCESS_VIOLATION.
        setTimeout(() => app.exit(code), 100)
      })
      .catch((err) => {
        getLogger().error({ err }, 'rollback failed')
        setTimeout(() => app.exit(1), 100)
      })
    return
  }

  log.info(
    { version: app.getVersion(), electron: process.versions.electron, dev: isDev() },
    'Viking Relay starting'
  )

    settings = new AppSettingsStore(paths.settingsFile, log)
    const secrets = new SecretStore(paths.secretsFile, log)

    // The toggle is the only other writer, so re-apply the persisted value on
    // every start. Without this, a missing or stale OS entry (cleaned up by
    // Windows, lost on reinstall, or set by a build that never registered it)
    // stays broken while the UI still shows "on".
    applyLoginItem(settings.get().startWithWindows)

    // Mirror warn/error logs into every window's DevTools console.
    attachWindowLogMirror(() => BrowserWindow.getAllWindows())

    const updater = new AppUpdater(log, app.getVersion(), settings.get().updateChannel)
    updater.checkOnStartup()

    // Client Mode backend (token stays in main via safeStorage).
    const clientRelay = new ClientRelayService(settings, secrets, {
      warn: (obj, msg) => log.warn(obj, msg),
    })
    registerClientBridgeIpc(clientRelay)

    // "Friend mode" receiver: poll the paired server for direct downloads.
    const directDownloads = new DirectDownloadsService(
      settings,
      secrets,
      clientRelay,
      paths.userDataDir,
      log,
    )
    setInterval(() => void directDownloads.pollOnce(), 5000).unref?.()

    registerIpcHandlers({
      store: settings,
      secrets,
      log,
      updater,
      logsDir: paths.logsDir,
      directDownloads,
      versions: {
        app: app.getVersion(),
        electron: process.versions.electron ?? 'unknown',
        chrome: process.versions.chrome ?? 'unknown',
        node: process.versions.node ?? 'unknown'
      }
    })

    // Server Mode composition + bridge.
    const directJobStore = new DirectJobStore(join(paths.userDataDir, 'data', 'direct-jobs.json'))
    let serverController: ServerController | null = null
    serverController = new ServerController({
      host: { settings, secrets, log, userDataDir: paths.userDataDir },
      directJobs: directJobStore,
      requestAppExit: () => {
        // Exit confirmation for active transfers happens in the renderer UI;
        // reaching this callback means the user confirmed.
        quitting = true
        app.quit()
      }
    })
    registerServerBridgeIpc(serverController)

    if (process.platform === 'win32' && Notification.isSupported()) {
      let scope = ''
      let alerts = new TransferAlerts()
      let polling = false
      const currentScope = () => {
        const s = settings!.get()
        return s.mode === 'server' ? `server:${s.dataDir}` : s.mode === 'client' && s.clientServerHost ? `client:${s.clientServerHost}:${s.clientServerPort}` : ''
      }
      const tick = async () => {
        if (polling || quitting) return
        const key = currentScope()
        if (scope !== key) { scope = key; alerts = new TransferAlerts() }
        if (!key) return
        polling = true
        try {
          const jobs = key.startsWith('server:') ? await serverController.jobsForAlerts() : await clientRelay.listJobs()
          if (currentScope() !== key || quitting) return
          for (const alert of alerts.observe(jobs)) {
            if (key.startsWith('client:') && alert.kind === 'complete' && !jobs.some(j => j.id === alert.key && j.goal === 'order')) continue
            if (alert.kind === 'slow') log.warn({ jobId: alert.key, speedBps: SLOW_SPEED_BPS }, 'torrent below speed threshold for 3 minutes')
            const toast = new Notification({ toastXml: toastXml(alert) })
            toast.on('click', () => { mainWindow?.show(); mainWindow?.focus() })
            toast.on('failed', (_event, error) => log.warn({ error }, 'Windows notification failed'))
            toast.show()
          }
        } catch (err) {
          log.debug({ err }, 'transfer notifications unavailable')
        } finally { polling = false }
      }
      void tick()
      const timer = setInterval(() => void tick(), 5000)
      timer.unref()
      app.once('before-quit', () => clearInterval(timer))
    }

    // Auto-start the relay when setup is already complete so paired clients
    // reconnect on their own after an app restart (incl. tray/hidden starts).
    if (settings.get().dataDir && secrets.get(SECRET_QBIT_API_KEY)) {
      void serverController
        .startServer()
        .then((health) => {
          log.info({ online: health.online, address: health.address }, 'server auto-started')
        })
        .catch((err) => {
          log.warn({ err }, 'server auto-start failed; start it manually from the dashboard')
        })
    }

    applySessionSecurity()

    mainWindow = createMainWindow()
    createTray(serverController)
    syncThemeClass()
    nativeTheme.on('updated', syncThemeClass)

    // Release OS sleep blockers cleanly on shutdown.
    powerMonitor.on('shutdown', () => {
      quitting = true
    })

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) mainWindow = createMainWindow()
      else mainWindow?.show()
    })
  })

  app.on('before-quit', () => {
    quitting = true
  })

  app.on('window-all-closed', () => {
    // Resident unless the user disabled tray-minimize (then X = real exit).
    const resident = settings?.get().minimizeToTrayOnClose !== false
    if (quitting || !resident) {
      app.quit()
    }
  })
}
