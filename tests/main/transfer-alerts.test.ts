import test from 'node:test'
import assert from 'node:assert/strict'
import { SLOW_SPEED_BPS, TransferAlerts, toastXml } from '../../src/main/transfer-alerts.ts'
import type { JobSnapshot } from '../../src/shared/domain.ts'

const job = (patch: Partial<JobSnapshot> = {}): JobSnapshot => ({ id: 'j1', state: 'downloading', createdAt: new Date(0).toISOString(), updatedAt: new Date().toISOString(), goal: 'order', source: { kind: 'magnet', value: 'magnet:x' }, stages: {}, metadata: { name: 'Film & <Show>', files: [], totalSizeBytes: 100 }, telemetry: { speedBps: 0, selectedComplete: false, progressPct: 0, downloadedBytes: 0, totalSelectedBytes: 100, etaSeconds: null, seeds: 0, peers: 0 }, ...patch })

test('alerts complete orders only once', () => {
  const a = new TransferAlerts(0)
  const done = job({ state: 'complete', result: { url: 'https://viking/x' }, updatedAt: new Date(1).toISOString() })
  assert.equal(a.observe([done]).length, 1)
  assert.equal(a.observe([done]).length, 0)
  assert.equal(a.observe([{ ...done, updatedAt: '2020-01-01T00:00:00.000Z' }]).length, 0)
})

test('slow alert uses the contract speed and resets on fast samples', () => {
  const a = new TransferAlerts(0)
  const slow = job()
  const fast = job({ telemetry: { ...slow.telemetry!, speedBps: SLOW_SPEED_BPS } })
  for (let t = 0; t < 180_000; t += 5_000) assert.equal(a.observe([slow], t).length, 0)
  assert.equal(a.observe([slow], 180_000)[0]?.kind, 'slow')
  assert.equal(a.observe([fast], 185_000).length, 0)
  for (let t = 190_000; t < 370_000; t += 5_000) assert.equal(a.observe([slow], t).length, 0)
  assert.equal(a.observe([slow], 370_000)[0]?.kind, 'slow')
  assert.equal(a.observe([slow], 375_000).length, 0)
})

test('XML breaks the torrent name out of markup and slow alerts use a negative sound', () => {
  const xml = toastXml({ kind: 'slow', name: 'Film & <Show>' })
  assert.match(xml, />Film &amp; &lt;Show&gt;:/)
  assert.match(xml, /ms-winsoundevent:Notification\.Reminder/)
  assert.match(xml, /🔴 Slow torrent/)
  assert.equal(toastXml({ kind: 'complete', name: '\ud800ok' }).includes('\ud800'), false)
  assert.match(toastXml({ kind: 'complete', name: 'ok' }), /Notification\.Default/)
})
