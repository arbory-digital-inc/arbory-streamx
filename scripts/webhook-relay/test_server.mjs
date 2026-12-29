import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRelayServer } from '../../mesh/configs/aem-webhook-relay/server.mjs';

describe('createRelayServer', () => {
  let server;
  let baseUrl;
  let lastDispatch;

  before(async () => {
    server = createRelayServer({
      webhookSecret: 'test-webhook-secret',
      githubToken: 'ghp_fake',
      routeMap: {
        'arbory-digital-inc/arbory-da': 'arbory-digital-inc/arbory-da',
        'arbory-digital-inc/arbory-www': 'arbory-digital-inc/arbory-www',
      },
      fetchImpl: async (url, init) => {
        lastDispatch = { url, body: JSON.parse(init.body) };
        return new Response(null, { status: 204 });
      },
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    baseUrl = `http://127.0.0.1:${port}`;
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  it('answers /health, /q/health, and /aem-webhook/health with 200 UP', async () => {
    for (const path of ['/health', '/q/health', '/aem-webhook/health']) {
      const res = await fetch(`${baseUrl}${path}`);
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { status: 'UP' });
    }
  });

  it('returns 404 for unknown paths', async () => {
    const res = await fetch(`${baseUrl}/unknown`, { method: 'POST' });
    assert.equal(res.status, 404);
  });

  it('accepts POST /aem-webhook and forwards to GitHub /dispatches', async () => {
    const res = await fetch(`${baseUrl}/aem-webhook`, {
      method: 'POST',
      headers: {
        authorization: 'token test-webhook-secret',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        org: 'arbory-digital-inc',
        site: 'arbory-www',
        nextToken: 'tok123',
      }),
    });
    assert.equal(res.status, 204);
    assert.equal(lastDispatch.url, 'https://api.github.com/repos/arbory-digital-inc/arbory-www/dispatches');
    assert.deepEqual(lastDispatch.body, {
      event_type: 'aem-log-webhook',
      client_payload: { org: 'arbory-digital-inc', site: 'arbory-www', nextToken: 'tok123' },
    });
  });

  it('rejects bad secret with 401 over HTTP', async () => {
    const res = await fetch(`${baseUrl}/webhook`, {
      method: 'POST',
      headers: {
        authorization: 'token wrong',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ org: 'arbory-digital-inc', site: 'arbory-da', nextToken: 'x' }),
    });
    assert.equal(res.status, 401);
  });
});
