// Dashboard alert-channel settings. Same workspace_settings columns as the
// unmounted API-key route, but scoped to the session organization's default
// workspace. Callers pass that organization id from the authenticated
// session; a workspace or organization id in the body is never consulted.

export interface AlertChannelSettings {
  alert_email: unknown;
  telegram_chat_id: unknown;
  slack_webhook_url: unknown;
}

export interface AlertSettingsStore {
  findDefaultWorkspaceId(organizationId: string): Promise<string | null>;
  findSettings(workspaceId: string): Promise<Record<string, unknown> | undefined>;
  updateSettings(workspaceId: string, patch: Record<string, unknown>): Promise<void>;
  insertSettings(row: Record<string, unknown>): Promise<void>;
}

export type WriteAlertSettingsResult =
  | { ok: true; body: { settings: Record<string, unknown> | undefined } }
  | {
      ok: false;
      status: 404;
      error: 'not_found';
      message: string;
    };

const NO_WORKSPACE_MESSAGE = 'No workspace found for this organization.';

function channelValue(value: unknown): unknown {
  return value || '';
}

function mergedChannel(incoming: unknown, existing: unknown): unknown {
  return typeof incoming === 'string' ? incoming : (existing ?? '');
}

export async function readDashboardAlertSettings(
  organizationId: string,
  store: AlertSettingsStore,
): Promise<AlertChannelSettings> {
  const workspaceId = await store.findDefaultWorkspaceId(organizationId);
  const settings = workspaceId ? await store.findSettings(workspaceId) : undefined;
  return {
    alert_email: channelValue(settings?.alert_email),
    telegram_chat_id: channelValue(settings?.telegram_chat_id),
    slack_webhook_url: channelValue(settings?.slack_webhook_url),
  };
}

export async function writeDashboardAlertSettings(
  organizationId: string,
  body: unknown,
  store: AlertSettingsStore,
): Promise<WriteAlertSettingsResult> {
  const workspaceId = await store.findDefaultWorkspaceId(organizationId);
  if (!workspaceId) {
    return {
      ok: false,
      status: 404,
      error: 'not_found',
      message: NO_WORKSPACE_MESSAGE,
    };
  }

  const payload = (body ?? {}) as Record<string, unknown>;
  const existing = await store.findSettings(workspaceId);
  const fields: AlertChannelSettings = {
    alert_email: mergedChannel(payload.alert_email, existing?.alert_email),
    telegram_chat_id: mergedChannel(payload.telegram_chat_id, existing?.telegram_chat_id),
    slack_webhook_url: mergedChannel(payload.slack_webhook_url, existing?.slack_webhook_url),
  };

  if (existing) {
    await store.updateSettings(workspaceId, { ...fields, updated_at: new Date().toISOString() });
  } else {
    await store.insertSettings({ workspace_id: workspaceId, ...fields });
  }

  const updated = await store.findSettings(workspaceId);
  return { ok: true, body: { settings: updated } };
}
