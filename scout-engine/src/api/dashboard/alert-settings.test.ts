import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import {
  readDashboardAlertSettings,
  writeDashboardAlertSettings,
  type AlertSettingsStore,
} from './alert-settings.js';

interface SettingsRow extends Record<string, unknown> {
  workspace_id: string;
}

function memoryStore(options: {
  workspaces: Map<string, string | null>;
  rows: Map<string, SettingsRow>;
}): {
  store: AlertSettingsStore;
  calls: {
    findDefaultWorkspaceId: string[];
    findSettings: string[];
    updateSettings: Array<{ workspaceId: string; patch: Record<string, unknown> }>;
    insertSettings: Record<string, unknown>[];
  };
} {
  const calls = {
    findDefaultWorkspaceId: [] as string[],
    findSettings: [] as string[],
    updateSettings: [] as Array<{ workspaceId: string; patch: Record<string, unknown> }>,
    insertSettings: [] as Record<string, unknown>[],
  };
  let nextId = 1;

  const store: AlertSettingsStore = {
    async findDefaultWorkspaceId(organizationId: string) {
      calls.findDefaultWorkspaceId.push(organizationId);
      return options.workspaces.get(organizationId) ?? null;
    },
    async findSettings(workspaceId: string) {
      calls.findSettings.push(workspaceId);
      const row = options.rows.get(workspaceId);
      return row ? { ...row } : undefined;
    },
    async updateSettings(workspaceId: string, patch: Record<string, unknown>) {
      calls.updateSettings.push({ workspaceId, patch: { ...patch } });
      const row = options.rows.get(workspaceId);
      if (!row) {
        throw new Error(`updateSettings called for missing workspace ${workspaceId}`);
      }
      options.rows.set(workspaceId, { ...row, ...patch, workspace_id: workspaceId });
    },
    async insertSettings(row: Record<string, unknown>) {
      calls.insertSettings.push({ ...row });
      const workspaceId = String(row.workspace_id);
      options.rows.set(workspaceId, { ...row, id: `generated-${nextId++}`, workspace_id: workspaceId });
    },
  };

  return { store, calls };
}

const SESSION_ORG = 'org-session';
const SESSION_WORKSPACE = 'ws-session';
const OTHER_ORG = 'org-other';
const OTHER_WORKSPACE = 'ws-other';

function seeded() {
  return memoryStore({
    workspaces: new Map([
      [SESSION_ORG, SESSION_WORKSPACE],
      [OTHER_ORG, OTHER_WORKSPACE],
    ]),
    rows: new Map([
      [
        SESSION_WORKSPACE,
        {
          id: 'row-session',
          workspace_id: SESSION_WORKSPACE,
          alert_email: 'ops@example.com',
          telegram_chat_id: 'chat-1',
          slack_webhook_url: 'https://hooks.slack.example/session',
          dnd_enabled: true,
        },
      ],
      [
        OTHER_WORKSPACE,
        {
          id: 'row-other',
          workspace_id: OTHER_WORKSPACE,
          alert_email: 'other@example.com',
          telegram_chat_id: 'chat-other',
          slack_webhook_url: 'https://hooks.slack.example/other',
          dnd_enabled: false,
        },
      ],
    ]),
  });
}

describe('readDashboardAlertSettings', () => {
  it('returns empty channels when the organization has no workspace and does not read settings', async () => {
    const { store, calls } = memoryStore({
      workspaces: new Map([[SESSION_ORG, null]]),
      rows: new Map(),
    });

    const result = await readDashboardAlertSettings(SESSION_ORG, store);

    assert.deepEqual(result, {
      alert_email: '',
      telegram_chat_id: '',
      slack_webhook_url: '',
    });
    assert.deepEqual(calls.findDefaultWorkspaceId, [SESSION_ORG]);
    assert.deepEqual(calls.findSettings, []);
  });

  it('returns empty channels when the workspace has no settings row', async () => {
    const { store, calls } = memoryStore({
      workspaces: new Map([[SESSION_ORG, SESSION_WORKSPACE]]),
      rows: new Map(),
    });

    const result = await readDashboardAlertSettings(SESSION_ORG, store);

    assert.deepEqual(result, {
      alert_email: '',
      telegram_chat_id: '',
      slack_webhook_url: '',
    });
    assert.deepEqual(calls.findSettings, [SESSION_WORKSPACE]);
  });

  it('reads only the session organization workspace', async () => {
    const { store, calls } = seeded();

    const result = await readDashboardAlertSettings(SESSION_ORG, store);

    assert.deepEqual(result, {
      alert_email: 'ops@example.com',
      telegram_chat_id: 'chat-1',
      slack_webhook_url: 'https://hooks.slack.example/session',
    });
    assert.deepEqual(calls.findDefaultWorkspaceId, [SESSION_ORG]);
    assert.deepEqual(calls.findSettings, [SESSION_WORKSPACE]);
    assert.deepEqual(calls.updateSettings, []);
    assert.deepEqual(calls.insertSettings, []);
  });
});

describe('writeDashboardAlertSettings', () => {
  it('returns not-found and writes nothing when the organization has no workspace', async () => {
    const { store, calls } = memoryStore({
      workspaces: new Map([[SESSION_ORG, null]]),
      rows: new Map(),
    });

    const result = await writeDashboardAlertSettings(
      SESSION_ORG,
      { alert_email: 'ops@example.com', workspace_id: OTHER_WORKSPACE },
      store,
    );

    assert.deepEqual(result, {
      ok: false,
      status: 404,
      error: 'not_found',
      message: 'No workspace found for this organization.',
    });
    assert.deepEqual(calls.findSettings, []);
    assert.deepEqual(calls.updateSettings, []);
    assert.deepEqual(calls.insertSettings, []);
  });

  it('ignores workspace and organization ids in the body and preserves the other organization', async () => {
    const { store, calls } = seeded();

    const result = await writeDashboardAlertSettings(
      SESSION_ORG,
      {
        alert_email: 'new-ops@example.com',
        workspace_id: OTHER_WORKSPACE,
        organization_id: OTHER_ORG,
        organizationId: OTHER_ORG,
      },
      store,
    );

    assert.equal(result.ok, true);
    assert.deepEqual(calls.findDefaultWorkspaceId, [SESSION_ORG]);
    assert.deepEqual(
      calls.updateSettings.map((call) => call.workspaceId),
      [SESSION_WORKSPACE],
    );
    assert.deepEqual(calls.insertSettings, []);
    if (!result.ok) return;
    assert.equal(result.body.settings?.alert_email, 'new-ops@example.com');
    assert.equal(result.body.settings?.workspace_id, SESSION_WORKSPACE);
    assert.equal(result.body.settings?.id, 'row-session');
    assert.equal(result.body.settings?.dnd_enabled, true);

    const other = await store.findSettings(OTHER_WORKSPACE);
    assert.equal(other?.alert_email, 'other@example.com');
    assert.equal(other?.slack_webhook_url, 'https://hooks.slack.example/other');
  });

  it('keeps stored channels when a field is omitted or not a string, and clears only an explicit empty string', async () => {
    const { store, calls } = seeded();

    const partial = await writeDashboardAlertSettings(
      SESSION_ORG,
      {
        alert_email: 'rotated@example.com',
        telegram_chat_id: null,
        slack_webhook_url: { url: 'https://hooks.slack.example/injected' },
      },
      store,
    );

    assert.equal(partial.ok, true);
    if (!partial.ok) return;
    assert.equal(partial.body.settings?.alert_email, 'rotated@example.com');
    assert.equal(partial.body.settings?.telegram_chat_id, 'chat-1');
    assert.equal(partial.body.settings?.slack_webhook_url, 'https://hooks.slack.example/session');
    assert.equal(calls.insertSettings.length, 0);
    assert.equal(typeof calls.updateSettings[0]?.patch.updated_at, 'string');
    assert.match(String(calls.updateSettings[0]?.patch.updated_at), /^\d{4}-\d{2}-\d{2}T/);

    const cleared = await writeDashboardAlertSettings(
      SESSION_ORG,
      { slack_webhook_url: '' },
      store,
    );
    assert.equal(cleared.ok, true);
    if (!cleared.ok) return;
    assert.equal(cleared.body.settings?.slack_webhook_url, '');
    assert.equal(cleared.body.settings?.alert_email, 'rotated@example.com');
    assert.equal(cleared.body.settings?.telegram_chat_id, 'chat-1');
    assert.equal(cleared.body.settings?.dnd_enabled, true);
  });

  it('inserts a settings row without updated_at when none exists, and returns the stored row', async () => {
    const { store, calls } = memoryStore({
      workspaces: new Map([[SESSION_ORG, SESSION_WORKSPACE]]),
      rows: new Map(),
    });

    const result = await writeDashboardAlertSettings(
      SESSION_ORG,
      { alert_email: 'first@example.com', telegram_chat_id: 42 },
      store,
    );

    assert.equal(result.ok, true);
    assert.equal(calls.updateSettings.length, 0);
    assert.equal(calls.insertSettings.length, 1);
    assert.deepEqual(calls.insertSettings[0], {
      workspace_id: SESSION_WORKSPACE,
      alert_email: 'first@example.com',
      telegram_chat_id: '',
      slack_webhook_url: '',
    });
    assert.equal('updated_at' in calls.insertSettings[0], false);
    if (!result.ok) return;
    assert.equal(result.body.settings?.id, 'generated-1');
    assert.equal(result.body.settings?.alert_email, 'first@example.com');
    assert.equal(result.body.settings?.telegram_chat_id, '');
    assert.equal(result.body.settings?.workspace_id, SESSION_WORKSPACE);
  });

  it('treats a missing body as an empty update and does not wipe an existing row', async () => {
    const { store } = seeded();

    const result = await writeDashboardAlertSettings(SESSION_ORG, undefined, store);

    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.body.settings?.alert_email, 'ops@example.com');
    assert.equal(result.body.settings?.telegram_chat_id, 'chat-1');
    assert.equal(result.body.settings?.slack_webhook_url, 'https://hooks.slack.example/session');
  });
});

describe('dashboard alert-settings route auth wiring', () => {
  it('is registered after dashboard auth and uses the session organization', () => {
    const source = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'index.ts'), 'utf8');
    const authIdx = source.indexOf('dashboardRouter.use(dashboardAuthMiddleware)');
    const getIdx = source.indexOf("dashboardRouter.get('/settings/alerts'");
    const putIdx = source.indexOf("dashboardRouter.put('/settings/alerts'");
    assert.ok(authIdx >= 0);
    assert.ok(getIdx > authIdx, 'GET /settings/alerts must be registered after auth is required');
    assert.ok(putIdx > authIdx, 'PUT /settings/alerts must be registered after auth is required');

    const sectionStart = source.indexOf('Alert settings (trusted operator channels)');
    const sectionEnd = source.indexOf('// Overview', sectionStart);
    const section = source.slice(sectionStart, sectionEnd);
    assert.ok(section.includes('readDashboardAlertSettings(organizationId'));
    assert.ok(section.includes('writeDashboardAlertSettings(organizationId, req.body'));
    assert.ok(section.includes("db('workspaces').where({ organization_id: organizationId }).first('id')"));
    assert.equal(section.includes('req.body.workspace_id'), false);
    assert.equal(section.includes('req.body.organization_id'), false);
    assert.equal(section.includes('req.body?.workspace_id'), false);
  });
});
