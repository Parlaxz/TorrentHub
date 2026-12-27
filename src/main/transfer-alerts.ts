import type { JobSnapshot } from '../shared/domain'

type ObservedJob = Pick<JobSnapshot, 'id' | 'state' | 'updatedAt' | 'goal' | 'source' | 'result' | 'metadata' | 'telemetry' | 'archived'> & { historyDeleted?: boolean }
export type TransferAlert = { kind: 'complete' | 'slow'; name: string; key?: string }
export const SLOW_SPEED_BPS = 500 * 1024
export const SLOW_DURATION_MS = 180_000

export class TransferAlerts {
  private readonly completed = new Set<string>()
  private readonly slow = new Map<string, { elapsed: number; last: number; warned: boolean }>()
  private readonly startedAt: number
  constructor(startedAt = Date.now()) { this.startedAt = startedAt }

  observe(jobs: ObservedJob[], now = Date.now()): TransferAlert[] {
    const alerts: TransferAlert[] = []
    const active = new Set<string>()
    for (const job of jobs) {
      const name = job.metadata?.name || (job.source.kind === 'bundle' ? 'Bundle order' : 'Your transfer')
      if (job.state === 'complete' && job.goal !== 'download' && job.result?.url && !this.completed.has(job.id)) {
        this.completed.add(job.id)
        if (!job.archived && !job.historyDeleted && Date.parse(job.updatedAt) >= this.startedAt) {
          alerts.push({ kind: 'complete', name, key: job.id })
        }
      }
      if (job.archived || job.historyDeleted) continue
      if (job.state !== 'downloading' || !['magnet', 'url'].includes(job.source.kind) || job.telemetry?.selectedComplete) continue
      // The UI shows speed in KB/s, so 500 KB/s is the threshold.
      if (!job.telemetry || job.telemetry.speedBps >= SLOW_SPEED_BPS) continue
      active.add(job.id)
      let sample = this.slow.get(job.id)
      if (!sample || now - sample.last > 30_000) {
        sample = { elapsed: 0, last: now, warned: false }
      } else {
        sample.elapsed += now - sample.last
        sample.last = now
      }
      if (!sample.warned && sample.elapsed >= SLOW_DURATION_MS) {
        sample.warned = true
        alerts.push({ kind: 'slow', name, key: job.id })
      }
      this.slow.set(job.id, sample)
    }
    for (const id of this.slow.keys()) if (!active.has(id)) this.slow.delete(id)
    return alerts
  }
}

export function toastXml(alert: TransferAlert): string {
  const slow = alert.kind === 'slow'
  const name = Array.from(alert.name.slice(0, 160)).filter(c => {
    const n = c.codePointAt(0)!
    return n >= 32 && !(n >= 0xd800 && n <= 0xdfff) && n !== 0xfffe && n !== 0xffff
  }).join('').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  const title = slow ? '🔴 Slow torrent' : 'Order complete'
  const body = slow ? `${name}: below 500 KB/s for over 3 minutes.` : `${name}: your download link is ready.`
  return `<toast><visual><binding template="ToastGeneric"><text>${title}</text><text>${body}</text></binding></visual><audio src="ms-winsoundevent:Notification.${slow ? 'Reminder' : 'Default'}"/></toast>`
}
