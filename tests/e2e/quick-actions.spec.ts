import { test, expect } from '@playwright/test'
import {
  launchServer,
  pairClient,
  E2E_MAGNET,
  type PairedClient,
  type ServerCluster
} from './harness/cluster'

/**
 * QUICK lane — Home-screen quick actions outside the selection flow.
 * QUICK-001: quick send a link to a friend from Home (old b87adab behavior).
 * QUICK-002: quick add a link to the downloads list (all files, goal download).
 */

let server: ServerCluster | null = null
const clients: PairedClient[] = []

test.afterEach(async () => {
  while (clients.length) {
    const c = clients.pop()!
    await c.close().catch(() => undefined)
  }
  if (server) {
    const s = server
    server = null
    await s.close().catch(() => undefined)
  }
})

test('QUICK-001: quick send to a friend from Home without opening selection', async () => {
  const srv = await launchServer({ testId: 'QUICK-001' })
  server = srv
  const a = await pairClient({ testId: 'QUICK-001', server: srv, label: 'client-a' })
  const b = await pairClient({ testId: 'QUICK-001', server: srv, label: 'client-b' })
  clients.push(a, b)
  const page = a.app.page

  await page.getByTestId('quick-send-panel').waitFor({ state: 'visible', timeout: 10_000 })
  await page.getByTestId('add-friend').click()
  await page.getByTestId('add-friend-panel').waitFor({ state: 'visible', timeout: 10_000 })
  await page.getByTestId('add-friend-confirm').click()
  await page.getByTestId('add-friend-panel').waitFor({ state: 'hidden', timeout: 10_000 })

  await page.getByTestId('friend-link-input').fill(E2E_MAGNET)
  await page.getByTestId('send-to-friend').click()

  await a.app.waitFor(
    'sent friend row appears on Home',
    async () => (await page.locator('[data-testid^="friend-download-"]').count()) > 0,
    { timeoutMs: 20_000 }
  )
  await a.app.waitFor('sender direct-jobs sent list records the link', async () => {
    const sent = await a.app.clientBridge<Array<Record<string, unknown>>>('directJobsSent()')
    return sent.some(
      (j) =>
        String(j['sourcePreview'] ?? '').includes('0123456789abcdef') &&
        j['state'] === 'queued'
    )
  })
  await expect(page.getByTestId('quick-send-message')).toHaveText('Sent ✓')
  expect(await page.getByRole('tree', { name: 'Torrent files' }).count()).toBe(0)
  await a.app.screenshot('quick-001-send-from-home')
})

test('QUICK-002: quick add to downloads list skips the selection screen', async () => {
  const srv = await launchServer({ testId: 'QUICK-002' })
  server = srv
  const a = await pairClient({ testId: 'QUICK-002', server: srv, label: 'client-a' })
  clients.push(a)
  const page = a.app.page

  const input = page.getByRole('textbox', { name: 'Torrent magnet link or URL' })
  await input.waitFor({ state: 'visible', timeout: 10_000 })
  await input.fill(E2E_MAGNET)
  await page.getByTestId('quick-add-downloads').click()

  await a.app.waitFor(
    'download row appears on Home',
    async () => (await page.locator('[data-testid^="download-"]').count()) > 0,
    { timeoutMs: 30_000 }
  )
  await a.app.waitFor('goal download job has all file indexes', async () => {
    const jobs = await a.app.clientBridge<Array<Record<string, unknown>>>('listJobs()')
    return jobs.some(
      (j) =>
        j['goal'] === 'download' &&
        Array.isArray(j['selection']) &&
        (j['selection'] as number[]).join(',') === '0,1,2'
    )
  })
  await expect(input).toHaveValue('')
  expect(await page.getByRole('tree', { name: 'Torrent files' }).count()).toBe(0)

  const jobs = await a.app.clientBridge<Array<Record<string, unknown>>>('listJobs()')
  const job = jobs.find((j) => j['goal'] === 'download')
  if (job) {
    await a.app.clientBridge(`cancelJob(${JSON.stringify(String(job['id']))})`)
  }
  await a.app.screenshot('quick-002-add-download-from-home')
})
