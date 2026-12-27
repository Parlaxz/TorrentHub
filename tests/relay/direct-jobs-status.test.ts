/**
 * Direct-job sender status ("ping"): GET /v1/direct-jobs/sent + GET /v1/direct-jobs/:id.
 *
 * The sender checks what it sent on demand — never polled. Tenant rule: only
 * the sender or the receiver may read a job; everyone else gets a plain 404.
 */
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { AuthController } from '../../src/main/auth/index.ts';
import { buildRelayServer } from '../../src/main/relay/http/app.ts';
import { DirectJobStore } from '../../src/main/server/direct-job-store.ts';
import { ClientRelayService } from '../../src/main/client-relay/service.ts';
import { DirectDownloadsService } from '../../src/main/client-relay/direct-downloads.ts';
import { FakeJobService, pairClient } from './helpers.ts';

const MAGNET = 'magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567';

async function buildAppWithStore() {
  const dir = await mkdtemp(path.join(tmpdir(), 'vr-direct-status-'));
  const auth = new AuthController();
  const directJobs = new DirectJobStore(path.join(dir, 'direct-jobs.json'));
  const app = buildRelayServer({ auth, jobs: new FakeJobService() as never, logger: false, directJobs });
  await app.ready();
  return { app, auth };
}

describe('relay: on-demand direct-job sender status', () => {
  it('sent + :id report queued/accepted to the sender, 404 to strangers, 401 without token', async () => {
    const { app, auth } = await buildAppWithStore();
    try {
      const senderToken = await pairClient(app, auth, 'sender');
      const receiverToken = await pairClient(app, auth, 'receiver');
      const strangerToken = await pairClient(app, auth, 'stranger');
      const receiverId = auth.listClients().find((c) => c.name === 'receiver')!.clientId;

      const unauth = await app.inject({ method: 'GET', url: '/v1/direct-jobs/sent' });
      assert.equal(unauth.statusCode, 401);

      const created = await app.inject({
        method: 'POST',
        url: '/v1/direct-jobs',
        headers: { authorization: `Bearer ${senderToken}` },
        payload: { source: MAGNET, targetClientId: receiverId, selection: [2, 0, 2] },
      });
      assert.equal(created.statusCode, 201);
      const jobId = (created.json() as { id: string }).id;

      // The receiver gets the sender's file picks, deduped and sorted.
      const queued = await app.inject({
        method: 'GET',
        url: '/v1/direct-jobs',
        headers: { authorization: `Bearer ${receiverToken}` },
      });
      const queuedJob = (queued.json() as { jobs: Array<Record<string, unknown>> }).jobs[0];
      assert.deepEqual(queuedJob['selection'], [0, 2]);

      // /sent: sender sees it WITHOUT the link echoed back.
      const sent = await app.inject({
        method: 'GET',
        url: '/v1/direct-jobs/sent',
        headers: { authorization: `Bearer ${senderToken}` },
      });
      assert.equal(sent.statusCode, 200);
      const jobs = (sent.json() as { jobs: Array<Record<string, unknown>> }).jobs;
      assert.equal(jobs.length, 1);
      assert.equal(jobs[0]['id'], jobId);
      assert.equal(jobs[0]['state'], 'queued');
      assert.equal(jobs[0]['targetClientId'], receiverId);
      assert.deepEqual(jobs[0]['selection'], [0, 2]);
      assert.equal(
        jobs[0]['fromClientId'],
        auth.listClients().find((c) => c.name === 'sender')!.clientId,
      );
      assert.equal(typeof jobs[0]['sourcePreview'], 'string');
      assert.equal('source' in jobs[0], false);

      // Receiver sent nothing.
      const receiverSent = await app.inject({
        method: 'GET',
        url: '/v1/direct-jobs/sent',
        headers: { authorization: `Bearer ${receiverToken}` },
      });
      assert.equal((receiverSent.json() as { jobs: unknown[] }).jobs.length, 0);

      // Sender pings the single job: queued.
      const ping1 = await app.inject({
        method: 'GET',
        url: `/v1/direct-jobs/${jobId}`,
        headers: { authorization: `Bearer ${senderToken}` },
      });
      assert.equal(ping1.statusCode, 200);
      assert.equal((ping1.json() as { state: string }).state, 'queued');

      // Stranger gets a plain 404 — no cross-tenant oracle.
      const snooped = await app.inject({
        method: 'GET',
        url: `/v1/direct-jobs/${jobId}`,
        headers: { authorization: `Bearer ${strangerToken}` },
      });
      assert.equal(snooped.statusCode, 404);

      // Receiver accepts; sender now reads accepted.
      const accepted = await app.inject({
        method: 'POST',
        url: `/v1/direct-jobs/${jobId}/accept`,
        headers: { authorization: `Bearer ${receiverToken}` },
      });
      assert.equal(accepted.statusCode, 200);
      const ping2 = await app.inject({
        method: 'GET',
        url: `/v1/direct-jobs/${jobId}`,
        headers: { authorization: `Bearer ${senderToken}` },
      });
      assert.equal((ping2.json() as { state: string }).state, 'accepted');
      const sent2 = await app.inject({
        method: 'GET',
        url: '/v1/direct-jobs/sent',
        headers: { authorization: `Bearer ${senderToken}` },
      });
      assert.equal((sent2.json() as { jobs: Array<{ state: string }> }).jobs[0].state, 'accepted');

      // Only the sender can dismiss the row from their own list.
      const receiverDismiss = await app.inject({
        method: 'POST',
        url: `/v1/direct-jobs/${jobId}/dismiss`,
        headers: { authorization: `Bearer ${receiverToken}` },
      });
      assert.equal(receiverDismiss.statusCode, 404);
      const dismissed = await app.inject({
        method: 'POST',
        url: `/v1/direct-jobs/${jobId}/dismiss`,
        headers: { authorization: `Bearer ${senderToken}` },
      });
      assert.equal(dismissed.statusCode, 200);
      const sentAfterDismiss = await app.inject({
        method: 'GET',
        url: '/v1/direct-jobs/sent',
        headers: { authorization: `Bearer ${senderToken}` },
      });
      assert.equal((sentAfterDismiss.json() as { jobs: unknown[] }).jobs.length, 0);
      // Dismissing is a sender-side hide, not a receiver-side cancel.
      const stillThere = await app.inject({
        method: 'GET',
        url: `/v1/direct-jobs/${jobId}`,
        headers: { authorization: `Bearer ${receiverToken}` },
      });
      assert.equal(stillThere.statusCode, 200);

      // Unknown id is a clean 404.
      const missing = await app.inject({
        method: 'GET',
        url: '/v1/direct-jobs/dj_missing',
        headers: { authorization: `Bearer ${senderToken}` },
      });
      assert.equal(missing.statusCode, 404);
    } finally {
      await app.close();
    }
  });
});

describe('relay: receiver-reported download progress', () => {
  it('receiver reports % + speed, sender reads it; others get 404; bad bodies get 400', async () => {
    const { app, auth } = await buildAppWithStore();
    try {
      const senderToken = await pairClient(app, auth, 'sender');
      const receiverToken = await pairClient(app, auth, 'receiver');
      const strangerToken = await pairClient(app, auth, 'stranger');
      const receiverId = auth.listClients().find((c) => c.name === 'receiver')!.clientId;

      const created = await app.inject({
        method: 'POST',
        url: '/v1/direct-jobs',
        headers: { authorization: `Bearer ${senderToken}` },
        payload: { source: MAGNET, targetClientId: receiverId },
      });
      const jobId = (created.json() as { id: string }).id;

      // No progress before the first report.
      const before = await app.inject({
        method: 'GET',
        url: `/v1/direct-jobs/${jobId}`,
        headers: { authorization: `Bearer ${senderToken}` },
      });
      assert.equal((before.json() as { progress: unknown }).progress, null);

      // Receiver reports mid-download progress + status/seeders/ETA.
      const report = await app.inject({
        method: 'POST',
        url: `/v1/direct-jobs/${jobId}/report`,
        headers: { authorization: `Bearer ${receiverToken}` },
        payload: {
          progressPct: 42.5,
          dlSpeedBps: 1_245_000,
          downloadedBytes: 4200,
          totalBytes: 10_000,
          status: 'downloading',
          seeds: 7,
          peers: 2,
          etaSeconds: 90,
        },
      });
      assert.equal(report.statusCode, 200);

      // Sender reads it back on both surfaces.
      const ping = await app.inject({
        method: 'GET',
        url: `/v1/direct-jobs/${jobId}`,
        headers: { authorization: `Bearer ${senderToken}` },
      });
      const progress = (ping.json() as { progress: Record<string, unknown> }).progress;
      assert.equal(progress['progressPct'], 42.5);
      assert.equal(progress['dlSpeedBps'], 1_245_000);
      assert.equal(progress['downloadedBytes'], 4200);
      assert.equal(progress['totalBytes'], 10_000);
      assert.equal(progress['status'], 'downloading');
      assert.equal(progress['seeds'], 7);
      assert.equal(progress['peers'], 2);
      assert.equal(progress['etaSeconds'], 90);
      assert.ok(typeof progress['updatedAt'] === 'string');
      const sent = await app.inject({
        method: 'GET',
        url: '/v1/direct-jobs/sent',
        headers: { authorization: `Bearer ${senderToken}` },
      });
      assert.equal(
        (sent.json() as { jobs: Array<{ progress: Record<string, unknown> }> }).jobs[0].progress['progressPct'],
        42.5,
      );

      // Sender is not the receiver: 404, not a write.
      const senderReport = await app.inject({
        method: 'POST',
        url: `/v1/direct-jobs/${jobId}/report`,
        headers: { authorization: `Bearer ${senderToken}` },
        payload: { progressPct: 100 },
      });
      assert.equal(senderReport.statusCode, 404);

      // Stranger: 404, no oracle.
      const strangerReport = await app.inject({
        method: 'POST',
        url: `/v1/direct-jobs/${jobId}/report`,
        headers: { authorization: `Bearer ${strangerToken}` },
        payload: { progressPct: 100 },
      });
      assert.equal(strangerReport.statusCode, 404);

      // No token: 401.
      const unauth = await app.inject({
        method: 'POST',
        url: `/v1/direct-jobs/${jobId}/report`,
        payload: { progressPct: 10 },
      });
      assert.equal(unauth.statusCode, 401);

      // Out-of-range percent and unknown fields: 400.
      const badPct = await app.inject({
        method: 'POST',
        url: `/v1/direct-jobs/${jobId}/report`,
        headers: { authorization: `Bearer ${receiverToken}` },
        payload: { progressPct: 101 },
      });
      assert.equal(badPct.statusCode, 400);
      const unknownField = await app.inject({
        method: 'POST',
        url: `/v1/direct-jobs/${jobId}/report`,
        headers: { authorization: `Bearer ${receiverToken}` },
        payload: { progressPct: 50, injected: true },
      });
      assert.equal(unknownField.statusCode, 400);
      const badSeeds = await app.inject({
        method: 'POST',
        url: `/v1/direct-jobs/${jobId}/report`,
        headers: { authorization: `Bearer ${receiverToken}` },
        payload: { seeds: -1 },
      });
      assert.equal(badSeeds.statusCode, 400);

      // Unknown job id: 404.
      const missing = await app.inject({
        method: 'POST',
        url: '/v1/direct-jobs/dj_missing/report',
        headers: { authorization: `Bearer ${receiverToken}` },
        payload: { progressPct: 50 },
      });
      assert.equal(missing.statusCode, 404);
    } finally {
      await app.close();
    }
  });
});

describe('relay: recipient delivery receipt (acknowledgment)', () => {
  it('only the target client can ack; receipt is idempotent and visible to the sender', async () => {
    const { app, auth } = await buildAppWithStore();
    try {
      const senderToken = await pairClient(app, auth, 'sender');
      const receiverToken = await pairClient(app, auth, 'receiver');
      const strangerToken = await pairClient(app, auth, 'stranger');
      const receiverId = auth.listClients().find((c) => c.name === 'receiver')!.clientId;

      const created = await app.inject({
        method: 'POST',
        url: '/v1/direct-jobs',
        headers: { authorization: `Bearer ${senderToken}` },
        payload: { source: MAGNET, targetClientId: receiverId },
      });
      const jobId = (created.json() as { id: string }).id;

      // No receipt until the recipient acknowledges.
      const before = await app.inject({
        method: 'GET',
        url: `/v1/direct-jobs/${jobId}`,
        headers: { authorization: `Bearer ${senderToken}` },
      });
      assert.equal((before.json() as { receivedAt: unknown }).receivedAt, null);

      // Sender and stranger cannot ack on the recipient's behalf.
      for (const token of [senderToken, strangerToken]) {
        const denied = await app.inject({
          method: 'POST',
          url: `/v1/direct-jobs/${jobId}/received`,
          headers: { authorization: `Bearer ${token}` },
        });
        assert.equal(denied.statusCode, 404);
      }
      const unauth = await app.inject({
        method: 'POST',
        url: `/v1/direct-jobs/${jobId}/received`,
      });
      assert.equal(unauth.statusCode, 401);

      // Recipient acks; sender sees the receipt on both surfaces.
      const ack = await app.inject({
        method: 'POST',
        url: `/v1/direct-jobs/${jobId}/received`,
        headers: { authorization: `Bearer ${receiverToken}` },
      });
      assert.equal(ack.statusCode, 200);
      const firstReceivedAt = (ack.json() as { receivedAt: string }).receivedAt;
      assert.equal(typeof firstReceivedAt, 'string');
      const ping = await app.inject({
        method: 'GET',
        url: `/v1/direct-jobs/${jobId}`,
        headers: { authorization: `Bearer ${senderToken}` },
      });
      assert.equal((ping.json() as { receivedAt: string }).receivedAt, firstReceivedAt);
      const sent = await app.inject({
        method: 'GET',
        url: '/v1/direct-jobs/sent',
        headers: { authorization: `Bearer ${senderToken}` },
      });
      assert.equal(
        (sent.json() as { jobs: Array<{ receivedAt: string }> }).jobs[0].receivedAt,
        firstReceivedAt,
      );

      // Retried ack is idempotent and keeps the first timestamp.
      const retry = await app.inject({
        method: 'POST',
        url: `/v1/direct-jobs/${jobId}/received`,
        headers: { authorization: `Bearer ${receiverToken}` },
      });
      assert.equal(retry.statusCode, 200);
      assert.equal((retry.json() as { receivedAt: string }).receivedAt, firstReceivedAt);

      // Unknown id is a clean 404.
      const missing = await app.inject({
        method: 'POST',
        url: '/v1/direct-jobs/dj_missing/received',
        headers: { authorization: `Bearer ${receiverToken}` },
      });
      assert.equal(missing.statusCode, 404);
    } finally {
      await app.close();
    }
  });
});

describe('receiver service: automatic receipt + telemetry', () => {
  it('acks delivery on poll and reports direct-download progress to the sender', async () => {
    const { app, auth } = await buildAppWithStore();
    const files = await mkdtemp(path.join(tmpdir(), 'vr-recv-files-'));
    const userData = await mkdtemp(path.join(tmpdir(), 'vr-recv-data-'));
    const assetServer = createServer((_req, res) => {
      res.writeHead(200, { 'content-length': '1000' });
      res.write(Buffer.alloc(500));
      setTimeout(() => res.end(Buffer.alloc(500)), 20);
    });
    await listen(assetServer);
    const assetPort = portOf(assetServer);
    try {
      await app.listen({ port: 0, host: '127.0.0.1' });
      const port = (app.server.address() as { port: number }).port;
      const { relay, dd, receiverId } = await makeReceiver(app, auth, port, userData, {
        clientDownloadDir: files,
      });
      const senderToken = await pairClient(app, auth, 'sender');
      const created = await app.inject({
        method: 'POST',
        url: '/v1/direct-jobs',
        headers: { authorization: `Bearer ${senderToken}` },
        payload: {
          source: `http://127.0.0.1:${assetPort}/payload.bin`,
          targetClientId: receiverId,
        },
      });
      const jobId = (created.json() as { id: string }).id;

      // Receipt does not exist until the receiver actually polls and acks.
      const before = await senderGet(app, senderToken, jobId);
      assert.equal(before.receivedAt, null);
      await dd.pollOnce();
      const afterAck = await senderGet(app, senderToken, jobId);
      assert.equal(typeof afterAck.receivedAt, 'string');
      const local = await dd.listLocal();
      assert.equal(local[0].receivedAck, true);
      assert.equal(local[0].state, 'pending');

      // Manual accept fetches the file and reports completion telemetry.
      await dd.accept(jobId);
      const done = await senderGet(app, senderToken, jobId);
      assert.equal(done.progress?.progressPct, 100);
      assert.equal(done.progress?.status, 'completed');
      assert.equal(done.progress?.dlSpeedBps, 0);
      const after = await dd.listLocal();
      assert.equal(after[0].state, 'done');
      assert.equal(after[0].status, 'completed');
      assert.equal(existsSync(path.join(files, 'payload.bin')), true);
      void relay;
    } finally {
      assetServer.close();
      await app.close();
    }
  });

  it('reports qBittorrent status, seeds, peers and ETA for accepted torrents', async () => {
    const { app, auth } = await buildAppWithStore();
    const files = await mkdtemp(path.join(tmpdir(), 'vr-recv-torrent-'));
    const userData = await mkdtemp(path.join(tmpdir(), 'vr-recv-torrent-data-'));
    const hash = '0123456789abcdef0123456789abcdef01234567';
    const qbit = createServer((req, res) => {
      if (req.method === 'POST' && req.url === '/api/v2/torrents/add') {
        req.resume();
        req.on('end', () => {
          res.writeHead(200, { 'content-type': 'text/plain' });
          res.end('Ok.');
        });
        return;
      }
      if (req.method === 'GET' && req.url?.startsWith('/api/v2/torrents/info')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify([
            {
              hash,
              name: 'Movie',
              state: 'downloading',
              progress: 0.5,
              size: 1000,
              total_size: 1000,
              downloaded: 500,
              downloaded_session: 500,
              completed: 500,
              amount_left: 500,
              dlspeed: 2048,
              upspeed: 0,
              eta: 40,
              num_seeds: 9,
              num_complete: 11,
              num_leechs: 3,
              num_incomplete: 5,
              category: '',
              tags: '',
              save_path: '',
              content_path: '',
              completion_on: 0,
              added_on: 0,
              availability: 1,
            },
          ]),
        );
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });
    await listen(qbit);
    const qbitPort = portOf(qbit);
    try {
      await app.listen({ port: 0, host: '127.0.0.1' });
      const port = (app.server.address() as { port: number }).port;
      const { dd, receiverId } = await makeReceiver(app, auth, port, userData, {
        clientDownloadDir: files,
        clientQbitUrl: `http://127.0.0.1:${qbitPort}`,
      });
      const senderToken = await pairClient(app, auth, 'sender');
      const created = await app.inject({
        method: 'POST',
        url: '/v1/direct-jobs',
        headers: { authorization: `Bearer ${senderToken}` },
        payload: { source: MAGNET, targetClientId: receiverId },
      });
      const jobId = (created.json() as { id: string }).id;

      await dd.pollOnce();
      await dd.accept(jobId);
      const status = await senderGet(app, senderToken, jobId);
      assert.equal(typeof status.receivedAt, 'string');
      assert.equal(status.progress?.progressPct, 50);
      assert.equal(status.progress?.dlSpeedBps, 2048);
      assert.equal(status.progress?.status, 'downloading');
      assert.equal(status.progress?.seeds, 9);
      assert.equal(status.progress?.peers, 3);
      assert.equal(status.progress?.etaSeconds, 40);
      const local = await dd.listLocal();
      assert.equal(local[0].seeds, 9);
      assert.equal(local[0].status, 'downloading');
    } finally {
      qbit.close();
      await app.close();
    }
  });
});

describe('receiver service: torrent cleanup ownership', () => {
  it('deletes only the matched owned torrent with files and clears the local item', async () => {
    const { app, auth } = await buildAppWithStore();
    const files = await mkdtemp(path.join(tmpdir(), 'vr-recv-qbit-del-'));
    const userData = await mkdtemp(path.join(tmpdir(), 'vr-recv-qbit-del-data-'));
    const hash = '0123456789abcdef0123456789abcdef01234567';
    const deletes: string[] = [];
    const qbit = createServer((req, res) => {
      if (req.method === 'POST' && req.url === '/api/v2/torrents/add') {
        req.resume();
        req.on('end', () => {
          res.writeHead(200, { 'content-type': 'text/plain' });
          res.end('Ok.');
        });
        return;
      }
      if (req.method === 'GET' && req.url?.startsWith('/api/v2/torrents/info')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify([
            {
              hash,
              name: 'Owned',
              state: 'downloading',
              progress: 0.5,
              size: 1000,
              total_size: 1000,
              downloaded: 500,
              downloaded_session: 500,
              completed: 500,
              amount_left: 500,
              dlspeed: 0,
              upspeed: 0,
              eta: 0,
              num_seeds: 0,
              num_complete: 0,
              num_leechs: 0,
              num_incomplete: 0,
              category: '',
              tags: '',
              save_path: files,
              content_path: path.join(files, 'Owned'),
              completion_on: 0,
              added_on: 0,
              availability: 1,
            },
          ]),
        );
        return;
      }
      if (req.method === 'POST' && req.url === '/api/v2/torrents/delete') {
        let body = '';
        req.on('data', (chunk) => {
          body += String(chunk);
        });
        req.on('end', () => {
          deletes.push(body);
          res.writeHead(200, { 'content-type': 'text/plain' });
          res.end('Ok.');
        });
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });
    await listen(qbit);
    const qbitPort = portOf(qbit);
    try {
      await app.listen({ port: 0, host: '127.0.0.1' });
      const port = (app.server.address() as { port: number }).port;
      const { dd, receiverId } = await makeReceiver(app, auth, port, userData, {
        clientDownloadDir: files,
        clientQbitUrl: `http://127.0.0.1:${qbitPort}`,
      });
      const senderToken = await pairClient(app, auth, 'sender');
      const created = await app.inject({
        method: 'POST',
        url: '/v1/direct-jobs',
        headers: { authorization: `Bearer ${senderToken}` },
        payload: { source: MAGNET, targetClientId: receiverId },
      });
      const jobId = (created.json() as { id: string }).id;
      await dd.pollOnce();
      await dd.accept(jobId);
      assert.equal((await dd.listLocal()).length, 1);

      await app.inject({
        method: 'POST',
        url: `/v1/direct-jobs/${jobId}/delete`,
        headers: { authorization: `Bearer ${senderToken}` },
        payload: { cleanup: true },
      });
      await dd.pollOnce();

      assert.equal(deletes.length, 1);
      assert.match(deletes[0], new RegExp(`hashes=${hash}`));
      assert.match(deletes[0], /deleteFiles=true/);
      assert.equal((await dd.listLocal()).length, 0);

      // With no download folder configured, qBittorrent deletion is refused
      // (no path containment check can pass) and retried once configured.
      const second = await app.inject({
        method: 'POST',
        url: '/v1/direct-jobs',
        headers: { authorization: `Bearer ${senderToken}` },
        payload: { source: MAGNET, targetClientId: receiverId },
      });
      const secondId = (second.json() as { id: string }).id;
      await dd.pollOnce();
      await dd.accept(secondId);
      dd.setSettings({ downloadDir: null });
      await app.inject({
        method: 'POST',
        url: `/v1/direct-jobs/${secondId}/delete`,
        headers: { authorization: `Bearer ${senderToken}` },
        payload: { cleanup: true },
      });
      await dd.pollOnce();
      assert.equal(deletes.length, 1, 'must not delete qbit torrent without a download folder');
      assert.equal((await dd.listLocal()).length, 1, 'keeps the item until cleanup can be retried');

      dd.setSettings({ downloadDir: files });
      await dd.pollOnce();
      assert.equal(deletes.length, 2);
      assert.equal((await dd.listLocal()).length, 0);
    } finally {
      qbit.close();
      await app.close();
    }
  });
});

async function makeReceiver(
  app: Awaited<ReturnType<typeof buildAppWithStore>>['app'],
  auth: AuthController,
  port: number,
  userData: string,
  settingsSeed: Record<string, unknown>,
): Promise<{
  relay: ClientRelayService;
  dd: DirectDownloadsService;
  receiverId: string;
}> {
  const state: Record<string, unknown> = {
    directAutoAccept: false,
    clientQbitUrl: '',
    clientDownloadDir: null,
    friends: [],
    ...settingsSeed,
  };
  const settings = {
    get: () => ({ ...state }),
    update: (patch: Record<string, unknown>) => Object.assign(state, patch),
  };
  const secretsMap = new Map<string, string>();
  secretsMap.set('client.qbitApiKey', 'test-key');
  const secrets = {
    get: (key: string) => secretsMap.get(key) ?? null,
    set: (key: string, value: string) => {
      secretsMap.set(key, value);
      return true;
    },
    delete: (key: string) => secretsMap.delete(key),
  };
  const relay = new ClientRelayService(settings as never, secrets as never);
  const { code } = auth.beginPairing();
  const paired = await relay.pair('127.0.0.1', port, code);
  assert.equal(paired.ok, true);
  const status = await relay.connectionStatus();
  assert.equal(status.state, 'connected');
  assert.ok(status.clientId);
  const logger = { info: () => {}, warn: () => {}, debug: () => {} };
  const dd = new DirectDownloadsService(
    settings as never,
    secrets as never,
    relay,
    userData,
    logger as never,
  );
  return { relay, dd, receiverId: status.clientId };
}

async function senderGet(
  app: Awaited<ReturnType<typeof buildAppWithStore>>['app'],
  token: string,
  id: string,
): Promise<{
  receivedAt: string | null;
  progress: Record<string, unknown> | null;
}> {
  const res = await app.inject({
    method: 'GET',
    url: `/v1/direct-jobs/${id}`,
    headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(res.statusCode, 200);
  return res.json() as {
    receivedAt: string | null;
    progress: Record<string, unknown> | null;
  };
}

function listen(server: Server): Promise<void> {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
}

function portOf(server: Server): number {
  return (server.address() as { port: number }).port;
}

describe('client service: friend nicknames', () => {
  it('sets, trims, clears, and validates aliases without touching identity', () => {
    const settingsState: Record<string, unknown> = { friends: [] };
    const settingsFake = {
      get: (): { friends: Array<{ clientId: string; name: string; alias?: string }> } => ({
        friends: (settingsState['friends'] ?? []) as Array<{ clientId: string; name: string; alias?: string }>,
      }),
      update: (patch: Record<string, unknown>): void => {
        Object.assign(settingsState, patch);
      },
    };
    const secretsFake = {
      get: (): string | null => null,
      set: (): boolean => true,
      delete: (): boolean => true,
    };
    const svc = new ClientRelayService(settingsFake as never, secretsFake as never);

    svc.addFriend({ clientId: 'c1', name: 'paired-client' });

    const renamed = svc.renameFriend('c1', '  Best Buddy  ');
    assert.equal(renamed.ok, true);
    assert.deepEqual(svc.getFriends(), [{ clientId: 'c1', name: 'paired-client', alias: 'Best Buddy' }]);

    const cleared = svc.renameFriend('c1', '   ');
    assert.equal(cleared.ok, true);
    assert.deepEqual(svc.getFriends(), [{ clientId: 'c1', name: 'paired-client' }]);

    assert.equal(svc.renameFriend('c1', 'x'.repeat(33)).ok, false);
    assert.equal(svc.renameFriend('unknown', 'Nick').ok, false);
    // Identity untouched by the failed attempts.
    assert.deepEqual(svc.getFriends(), [{ clientId: 'c1', name: 'paired-client' }]);
  });
});

describe('relay: sender link deletion', () => {
  it('enforces sender ownership and keeps dismiss-only separate from cleanup requests', async () => {
    const { app, auth } = await buildAppWithStore();
    try {
      const senderToken = await pairClient(app, auth, 'sender');
      const receiverToken = await pairClient(app, auth, 'receiver');
      const strangerToken = await pairClient(app, auth, 'stranger');
      const receiverId = auth.listClients().find((c) => c.name === 'receiver')!.clientId;

      const create = async (): Promise<string> => {
        const res = await app.inject({
          method: 'POST',
          url: '/v1/direct-jobs',
          headers: { authorization: `Bearer ${senderToken}` },
          payload: { source: MAGNET, targetClientId: receiverId },
        });
        assert.equal(res.statusCode, 201);
        return (res.json() as { id: string }).id;
      };

      const offId = await create();
      // Only the original sender may delete; receiver and strangers get 404.
      for (const token of [receiverToken, strangerToken]) {
        const denied = await app.inject({
          method: 'POST',
          url: `/v1/direct-jobs/${offId}/delete`,
          headers: { authorization: `Bearer ${token}` },
          payload: { cleanup: true },
        });
        assert.equal(denied.statusCode, 404);
      }

      // cleanup=false: hide for sender only; receiver's queue and deletions stay empty.
      const dismissed = await app.inject({
        method: 'POST',
        url: `/v1/direct-jobs/${offId}/delete`,
        headers: { authorization: `Bearer ${senderToken}` },
        payload: { cleanup: false },
      });
      assert.equal(dismissed.statusCode, 200);
      const sentAfterOff = await app.inject({
        method: 'GET',
        url: '/v1/direct-jobs/sent',
        headers: { authorization: `Bearer ${senderToken}` },
      });
      assert.equal((sentAfterOff.json() as { jobs: unknown[] }).jobs.length, 0);
      const receiverAfterOff = await app.inject({
        method: 'GET',
        url: '/v1/direct-jobs',
        headers: { authorization: `Bearer ${receiverToken}` },
      });
      const offBody = receiverAfterOff.json() as {
        jobs: Array<{ id: string }>;
        deletions: string[];
      };
      assert.equal(offBody.jobs.some((j) => j.id === offId), true);
      assert.deepEqual(offBody.deletions, []);

      // cleanup=true: sender hides it and receiver gets a deletion request.
      const onId = await create();
      const requested = await app.inject({
        method: 'POST',
        url: `/v1/direct-jobs/${onId}/delete`,
        headers: { authorization: `Bearer ${senderToken}` },
        payload: { cleanup: true },
      });
      assert.equal(requested.statusCode, 200);
      const receiverAfterOn = await app.inject({
        method: 'GET',
        url: '/v1/direct-jobs',
        headers: { authorization: `Bearer ${receiverToken}` },
      });
      const onBody = receiverAfterOn.json() as {
        jobs: Array<{ id: string }>;
        deletions: string[];
      };
      assert.equal(onBody.jobs.some((j) => j.id === onId), false);
      assert.deepEqual(onBody.deletions, [onId]);

      // Only the target receiver may acknowledge local cleanup.
      for (const token of [senderToken, strangerToken]) {
        const denied = await app.inject({
          method: 'POST',
          url: `/v1/direct-jobs/${onId}/deletion-ack`,
          headers: { authorization: `Bearer ${token}` },
        });
        assert.equal(denied.statusCode, 404);
      }
      const ack = await app.inject({
        method: 'POST',
        url: `/v1/direct-jobs/${onId}/deletion-ack`,
        headers: { authorization: `Bearer ${receiverToken}` },
      });
      assert.equal(ack.statusCode, 200);
      const receiverAfterAck = await app.inject({
        method: 'GET',
        url: '/v1/direct-jobs',
        headers: { authorization: `Bearer ${receiverToken}` },
      });
      assert.deepEqual(
        (receiverAfterAck.json() as { deletions: string[] }).deletions,
        [],
      );
    } finally {
      await app.close();
    }
  });
});

describe('receiver service: sender-requested local cleanup', () => {
  it('deletes the downloaded direct file and acks only when cleanup was requested', async () => {
    const { app, auth } = await buildAppWithStore();
    const files = await mkdtemp(path.join(tmpdir(), 'vr-recv-delete-files-'));
    const userData = await mkdtemp(path.join(tmpdir(), 'vr-recv-delete-data-'));
    const assetServer = createServer((_req, res) => {
      res.writeHead(200, { 'content-length': '1000' });
      res.end(Buffer.alloc(1000));
    });
    await listen(assetServer);
    const assetPort = portOf(assetServer);
    try {
      await app.listen({ port: 0, host: '127.0.0.1' });
      const port = (app.server.address() as { port: number }).port;
      const { dd, receiverId } = await makeReceiver(app, auth, port, userData, {
        clientDownloadDir: files,
      });
      const senderToken = await pairClient(app, auth, 'sender');
      const created = await app.inject({
        method: 'POST',
        url: '/v1/direct-jobs',
        headers: { authorization: `Bearer ${senderToken}` },
        payload: {
          source: `http://127.0.0.1:${assetPort}/cleanup.bin`,
          targetClientId: receiverId,
        },
      });
      const jobId = (created.json() as { id: string }).id;

      await dd.pollOnce();
      await dd.accept(jobId);
      const downloaded = path.join(files, 'cleanup.bin');
      assert.equal(existsSync(downloaded), true);

      const deleted = await app.inject({
        method: 'POST',
        url: `/v1/direct-jobs/${jobId}/delete`,
        headers: { authorization: `Bearer ${senderToken}` },
        payload: { cleanup: true },
      });
      assert.equal(deleted.statusCode, 200);
      await dd.pollOnce();

      assert.equal(existsSync(downloaded), false);
      assert.equal((await dd.listLocal()).length, 0);
    } finally {
      assetServer.close();
      await app.close();
    }
  });
});
