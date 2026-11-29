import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'http';
import { readFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import express from 'express';

function killswitchPostPaths(source: string): string[] {
  const paths: string[] = [];
  const re = /dashboardRouter\.post\(\s*'([^']+)'/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(source))) {
    if (match[1].startsWith('/killswitch')) paths.push(match[1]);
  }
  return paths;
}

async function post(paths: string[], urlPath: string): Promise<{ status: number; path: string; agentId?: string }> {
  const app = express();
  for (const path of paths) {
    app.post(path, (req, res) => {
      res.json({ path, agentId: req.params.agentId });
    });
  }

  const server = createServer(app);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === 'string') {
    server.close();
    throw new Error('test server did not bind a port');
  }

  try {
    const response = await fetch(`http://127.0.0.1:${address.port}${urlPath}`, { method: 'POST' });
    const body = (await response.json()) as { path: string; agentId?: string };
    return { status: response.status, path: body.path, agentId: body.agentId };
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  }
}

describe('dashboard kill-switch route order', () => {
  const source = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'index.ts'), 'utf8');
  const paths = killswitchPostPaths(source);

  it('registers the org-wide routes before the per-agent route', () => {
    assert.deepEqual(paths, ['/killswitch/global', '/killswitch/global/resume', '/killswitch/:agentId']);
  });

  it('dispatches POST /killswitch/global to the org-wide handler', async () => {
    const result = await post(paths, '/killswitch/global');
    assert.equal(result.status, 200);
    assert.equal(result.path, '/killswitch/global');
    assert.equal(result.agentId, undefined);
  });

  it('dispatches POST /killswitch/global/resume to the org-wide resume handler', async () => {
    const result = await post(paths, '/killswitch/global/resume');
    assert.equal(result.status, 200);
    assert.equal(result.path, '/killswitch/global/resume');
  });

  it('still dispatches a real agent id to the per-agent handler', async () => {
    const result = await post(paths, '/killswitch/agent-123');
    assert.equal(result.status, 200);
    assert.equal(result.path, '/killswitch/:agentId');
    assert.equal(result.agentId, 'agent-123');
  });
});
