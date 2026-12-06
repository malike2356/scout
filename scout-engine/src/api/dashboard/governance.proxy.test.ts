import { afterEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import express from 'express';
import type { DashboardRequest } from '../middleware/dashboard-auth.js';
import { dashboardGovernanceRouter } from './governance.js';

const GOVERNANCE_ORIGIN = 'http://governance.test';

interface UpstreamCall {
  url: string;
  method: string;
  body: unknown;
}

type Session = Pick<DashboardRequest, 'email' | 'userId'>;

const originalFetch = globalThis.fetch;
const originalGovernanceUrl = process.env.SCOUT_GOVERNANCE_API_URL;

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function installFetch(
  handler: (call: UpstreamCall) => Response | Promise<Response>,
): UpstreamCall[] {
  const calls: UpstreamCall[] = [];
  globalThis.fetch = mock.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (!url.startsWith(GOVERNANCE_ORIGIN)) {
      return originalFetch(input, init);
    }
    const rawBody = init?.body;
    const call: UpstreamCall = {
      url,
      method: init?.method ?? 'GET',
      body: rawBody === undefined ? undefined : JSON.parse(String(rawBody)),
    };
    calls.push(call);
    return handler(call);
  }) as typeof fetch;
  return calls;
}

async function listen(session: Session = {}): Promise<{ base: string; close: () => Promise<void> }> {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    const dashboardReq = req as DashboardRequest;
    dashboardReq.email = session.email;
    dashboardReq.userId = session.userId;
    next();
  });
  app.use(dashboardGovernanceRouter);

  const server: Server = await new Promise((resolve) => {
    const started = app.listen(0, '127.0.0.1', () => resolve(started));
  });
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('expected the governance test server to bind a TCP port');
  }
  return {
    base: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalGovernanceUrl === undefined) delete process.env.SCOUT_GOVERNANCE_API_URL;
  else process.env.SCOUT_GOVERNANCE_API_URL = originalGovernanceUrl;
});

describe('dashboard governance proxy', () => {
  it('rejects a revoke that has no usable note and does not call upstream', async () => {
    process.env.SCOUT_GOVERNANCE_API_URL = `${GOVERNANCE_ORIGIN}/`;
    const calls = installFetch(() => jsonResponse(200, { revoked: true }));
    const server = await listen({ email: 'operator@example.com', userId: 'user-1' });

    try {
      const cases: unknown[] = [undefined, {}, { note: '' }, { note: '   ' }, { note: 12 }, { note: null }];
      for (const body of cases) {
        const response = await fetch(`${server.base}/governance/grants/grant-1/revoke`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
        assert.equal(response.status, 400, `body ${JSON.stringify(body)}`);
        assert.deepEqual(await response.json(), {
          error: 'invalid',
          message: 'A revoke note is required.',
        });
      }
      assert.equal(calls.length, 0);
    } finally {
      await server.close();
    }
  });

  it('records the session email as the revoke author and ignores a client-supplied author', async () => {
    process.env.SCOUT_GOVERNANCE_API_URL = GOVERNANCE_ORIGIN;
    const calls = installFetch(() => jsonResponse(200, { revoked: true }));
    const server = await listen({ email: 'operator@example.com', userId: 'user-1' });

    try {
      const response = await fetch(`${server.base}/governance/grants/${encodeURIComponent('grant/1')}/revoke`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          note: '  operator confirmed ',
          author: 'spoofed@example.com',
          userId: 'spoofed-user',
        }),
      });

      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { revoked: true });
      assert.equal(calls.length, 1);
      assert.equal(calls[0]?.method, 'POST');
      assert.equal(
        calls[0]?.url,
        `${GOVERNANCE_ORIGIN}/linkage/grants/grant%2F1/revoke`,
      );
      assert.deepEqual(calls[0]?.body, {
        author: 'operator@example.com',
        note: '  operator confirmed ',
      });
    } finally {
      await server.close();
    }
  });

  it('falls back from a blank email to the session user id, then to dashboard-user', async () => {
    process.env.SCOUT_GOVERNANCE_API_URL = GOVERNANCE_ORIGIN;
    const calls = installFetch(() => jsonResponse(200, { revoked: true }));
    const withUser = await listen({ email: '', userId: 'user-1' });
    const anonymous = await listen({});

    try {
      const userResponse = await fetch(`${withUser.base}/governance/grants/g1/revoke`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ note: 'stopped by user id' }),
      });
      const anonymousResponse = await fetch(`${anonymous.base}/governance/grants/g1/revoke`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ note: 'stopped without a session identity' }),
      });

      assert.equal(userResponse.status, 200);
      assert.equal(anonymousResponse.status, 200);
      assert.equal(calls.length, 2);
      assert.equal((calls[0]?.body as { author?: string }).author, 'user-1');
      assert.equal((calls[1]?.body as { author?: string }).author, 'dashboard-user');
    } finally {
      await withUser.close();
      await anonymous.close();
    }
  });

  it('forwards decision filters and strips a trailing slash from the governance base URL', async () => {
    process.env.SCOUT_GOVERNANCE_API_URL = `${GOVERNANCE_ORIGIN}/`;
    const calls = installFetch(() => jsonResponse(200, { decisions: [] }));
    const server = await listen();

    try {
      const response = await fetch(
        `${server.base}/governance/decisions?verdict=deny&limit=2`,
      );
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { decisions: [] });
      assert.equal(calls.length, 1);
      assert.equal(calls[0]?.method, 'GET');
      assert.equal(calls[0]?.body, undefined);
      const upstream = new URL(calls[0]?.url ?? '');
      assert.equal(upstream.origin, GOVERNANCE_ORIGIN);
      assert.equal(upstream.pathname, '/evidence/decisions');
      assert.equal(upstream.searchParams.get('verdict'), 'deny');
      assert.equal(upstream.searchParams.get('limit'), '2');
    } finally {
      await server.close();
    }
  });

  it('encodes decision ids so slashes and query markers stay inside one path segment', async () => {
    process.env.SCOUT_GOVERNANCE_API_URL = GOVERNANCE_ORIGIN;
    const calls = installFetch(() => jsonResponse(200, { uid: 'kept' }));
    const server = await listen();

    try {
      const uid = '../secret?x=1#frag';
      const response = await fetch(
        `${server.base}/governance/decisions/${encodeURIComponent(uid)}`,
      );
      assert.equal(response.status, 200);
      assert.equal(calls.length, 1);
      assert.equal(
        calls[0]?.url,
        `${GOVERNANCE_ORIGIN}/evidence/decisions/${encodeURIComponent(uid)}`,
      );
      assert.equal(calls[0]?.url.includes('/evidence/decisions/../'), false);
      assert.equal(calls[0]?.url.includes('?'), false);
    } finally {
      await server.close();
    }
  });

  it('returns 502 without the transport error when the governance service is unreachable', async () => {
    process.env.SCOUT_GOVERNANCE_API_URL = GOVERNANCE_ORIGIN;
    installFetch(() => {
      throw new Error('connect ECONNREFUSED 10.0.0.8:18080');
    });
    const server = await listen();

    try {
      const response = await fetch(`${server.base}/governance/policies`);
      assert.equal(response.status, 502);
      assert.deepEqual(await response.json(), {
        error: 'unreachable',
        message: 'Could not reach the governance service.',
      });
    } finally {
      await server.close();
    }
  });

  it('keeps the upstream status and truncates a non-JSON body', async () => {
    process.env.SCOUT_GOVERNANCE_API_URL = GOVERNANCE_ORIGIN;
    const raw = `${'x'.repeat(500)}TAIL`;
    installFetch(
      () =>
        new Response(raw, {
          status: 418,
          headers: { 'content-type': 'text/plain' },
        }),
    );
    const server = await listen();

    try {
      const response = await fetch(`${server.base}/governance/gaps`);
      assert.equal(response.status, 418);
      const body = await response.json();
      assert.equal(body.error, 'bad_upstream_response');
      assert.equal(body.raw, 'x'.repeat(500));
      assert.equal(String(body.raw).includes('TAIL'), false);
    } finally {
      await server.close();
    }
  });

  it('forwards an empty upstream body as null instead of a parse error', async () => {
    process.env.SCOUT_GOVERNANCE_API_URL = GOVERNANCE_ORIGIN;
    installFetch(() => new Response('', { status: 200 }));
    const server = await listen();

    try {
      const response = await fetch(`${server.base}/governance/policy-status`);
      assert.equal(response.status, 200);
      assert.equal(await response.json(), null);
    } finally {
      await server.close();
    }
  });

  it('posts the inverse query body through unchanged', async () => {
    process.env.SCOUT_GOVERNANCE_API_URL = GOVERNANCE_ORIGIN;
    const calls = installFetch(() => jsonResponse(200, { matches: 1 }));
    const server = await listen({ email: 'operator@example.com' });

    try {
      const payload = { decision_uid: 'dec-9', include_revoked: false };
      const response = await fetch(`${server.base}/governance/inverse`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      assert.equal(response.status, 200);
      assert.equal(calls.length, 1);
      assert.equal(calls[0]?.url, `${GOVERNANCE_ORIGIN}/linkage/inverse`);
      assert.deepEqual(calls[0]?.body, payload);
    } finally {
      await server.close();
    }
  });

  it('combines health when evidence and linkage are up, including a failed policy status', async () => {
    process.env.SCOUT_GOVERNANCE_API_URL = GOVERNANCE_ORIGIN;
    installFetch((call) => {
      if (call.url.endsWith('/evidence/health')) return jsonResponse(200, { ok: true, source: 'evidence' });
      if (call.url.endsWith('/linkage/health')) return jsonResponse(200, { ok: true, source: 'linkage' });
      if (call.url.endsWith('/policy/status')) return jsonResponse(500, { ok: false, source: 'policy' });
      return jsonResponse(404, { error: 'unexpected', url: call.url });
    });
    const server = await listen();

    try {
      const response = await fetch(`${server.base}/governance/health`);
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), {
        evidence: { ok: true, source: 'evidence' },
        linkage: { ok: true, source: 'linkage' },
        policy: { ok: false, source: 'policy' },
      });
    } finally {
      await server.close();
    }
  });

  it('returns a generic 502 when evidence or linkage health is a server error', async () => {
    process.env.SCOUT_GOVERNANCE_API_URL = GOVERNANCE_ORIGIN;
    const cases = [
      { evidence: 500, linkage: 200 },
      { evidence: 200, linkage: 503 },
    ];

    for (const upstream of cases) {
      installFetch((call) => {
        if (call.url.endsWith('/evidence/health')) {
          return jsonResponse(upstream.evidence, { secret: 'evidence-internal' });
        }
        if (call.url.endsWith('/linkage/health')) {
          return jsonResponse(upstream.linkage, { secret: 'linkage-internal' });
        }
        return jsonResponse(200, { ok: true });
      });
      const server = await listen();
      try {
        const response = await fetch(`${server.base}/governance/health`);
        const text = await response.text();
        assert.equal(response.status, 502, JSON.stringify(upstream));
        assert.equal(text.includes('evidence-internal'), false);
        assert.equal(text.includes('linkage-internal'), false);
        assert.deepEqual(JSON.parse(text), {
          error: 'unreachable',
          message: 'Could not reach the governance service.',
        });
      } finally {
        await server.close();
      }
    }
  });
});
