import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { handleAemWebhook } from '../../mesh/configs/aem-webhook-relay/relay.mjs';

const BASE_CONFIG = {
  webhookSecret: 'super-secret-value',
  githubToken: 'ghp_test_token',
  routeMap: {
    'arbory-digital-inc/arbory-da': 'arbory-digital-inc/arbory-da',
  },
};

function makeReq(body, { method = 'POST', auth = 'token super-secret-value' } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (auth !== null) headers.authorization = auth;
  return new Request('https://relay.example.com/webhook', {
    method,
    headers,
    body: method === 'POST' ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined,
  });
}

describe('handleAemWebhook', () => {
  it('rejects non-POST methods with 405', async () => {
    const res = await handleAemWebhook(makeReq(null, { method: 'GET' }), BASE_CONFIG);
    assert.equal(res.status, 405);
  });

  it('rejects missing or invalid authorization header with 401', async () => {
    const res1 = await handleAemWebhook(makeReq({ org: 'a', site: 'b', nextToken: 'x' }, { auth: null }), BASE_CONFIG);
    const res2 = await handleAemWebhook(makeReq({ org: 'a', site: 'b', nextToken: 'x' }, { auth: 'token wrong' }), BASE_CONFIG);
    assert.equal(res1.status, 401);
    assert.equal(res2.status, 401);
  });

  it('rejects sites outside the route allow-list with 403', async () => {
    const res = await handleAemWebhook(
      makeReq({ org: 'other-org', site: 'other-site', nextToken: 'abc' }),
      BASE_CONFIG,
    );
    assert.equal(res.status, 403);
  });

  it('forwards valid webhook to GitHub repository_dispatch and returns 204', async () => {
    let captured;
    const fakeFetch = async (url, init) => {
      captured = { url, init };
      return new Response(null, { status: 204 });
    };

    const res = await handleAemWebhook(
      makeReq({ org: 'arbory-digital-inc', site: 'arbory-da', nextToken: 'eyJ0IjoxfQ==' }),
      { ...BASE_CONFIG, fetchImpl: fakeFetch },
    );

    assert.equal(res.status, 204);
    assert.equal(captured.url, 'https://api.github.com/repos/arbory-digital-inc/arbory-da/dispatches');
    assert.equal(captured.init.headers.authorization, 'Bearer ghp_test_token');
    assert.deepEqual(JSON.parse(captured.init.body), {
      event_type: 'aem-log-webhook',
      client_payload: {
        org: 'arbory-digital-inc',
        site: 'arbory-da',
        nextToken: 'eyJ0IjoxfQ==',
      },
    });
  });

  it('returns 502 when GitHub dispatch fails so Adobe retains the nextToken cursor', async () => {
    const fakeFetch = async () => new Response('Bad credentials', { status: 401 });
    const res = await handleAemWebhook(
      makeReq({ org: 'arbory-digital-inc', site: 'arbory-da', nextToken: 'eyJ0IjoxfQ==' }),
      { ...BASE_CONFIG, fetchImpl: fakeFetch },
    );
    assert.equal(res.status, 502);
  });
});
