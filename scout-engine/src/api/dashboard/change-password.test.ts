import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import bcrypt from 'bcryptjs';
import {
  changeAccountPassword,
  type ChangeAccountPasswordDeps,
  type DashboardPasswordUser,
} from './change-password.js';

const VALIDATION_MESSAGE = 'current_password is required and new_password must be at least 8 characters.';

function memoryDeps(users: Map<string, DashboardPasswordUser>): {
  deps: ChangeAccountPasswordDeps;
  calls: { findUserById: string[]; updatePasswordHash: string[] };
} {
  const calls = { findUserById: [] as string[], updatePasswordHash: [] as string[] };
  const deps: ChangeAccountPasswordDeps = {
    async findUserById(userId: string) {
      calls.findUserById.push(userId);
      return users.get(userId);
    },
    async updatePasswordHash(userId: string, passwordHash: string) {
      calls.updatePasswordHash.push(userId);
      const user = users.get(userId);
      if (!user) {
        throw new Error(`updatePasswordHash called for unknown user ${userId}`);
      }
      user.password_hash = passwordHash;
    },
  };
  return { deps, calls };
}

describe('changeAccountPassword', () => {
  it('rejects missing, non-string, and shorter-than-8 passwords before any lookup or write', async () => {
    const users = new Map<string, DashboardPasswordUser>([
      ['session-user', { password_hash: 'unused-because-lookup-must-not-run' }],
    ]);
    const invalidBodies: unknown[] = [
      undefined,
      null,
      { current_password: 42, new_password: 'longenough' },
      { current_password: 'longenough', new_password: 12345678 },
      { current_password: 'longenough', new_password: '1234567' },
    ];

    for (const body of invalidBodies) {
      const { deps, calls } = memoryDeps(users);
      const result = await changeAccountPassword('session-user', body, deps);
      assert.deepEqual(result, {
        ok: false,
        status: 400,
        error: 'internal',
        message: VALIDATION_MESSAGE,
      });
      assert.deepEqual(calls.findUserById, []);
      assert.deepEqual(calls.updatePasswordHash, []);
    }

    assert.equal(users.get('session-user')?.password_hash, 'unused-because-lookup-must-not-run');
  });

  it('accepts a new password of exactly 8 characters when the current password matches', async () => {
    const currentPassword = 'current-secret';
    const newPassword = '12345678';
    const users = new Map<string, DashboardPasswordUser>([
      ['session-user', { password_hash: await bcrypt.hash(currentPassword, 10) }],
    ]);
    const { deps } = memoryDeps(users);

    const result = await changeAccountPassword(
      'session-user',
      { current_password: currentPassword, new_password: newPassword },
      deps,
    );

    assert.deepEqual(result, { ok: true });
    assert.equal(await bcrypt.compare(newPassword, users.get('session-user')!.password_hash), true);
  });

  it('rejects a wrong current password and leaves the stored hash unchanged', async () => {
    const currentPassword = 'current-secret';
    const originalHash = await bcrypt.hash(currentPassword, 10);
    const users = new Map<string, DashboardPasswordUser>([
      ['session-user', { password_hash: originalHash }],
    ]);
    const { deps, calls } = memoryDeps(users);

    const result = await changeAccountPassword(
      'session-user',
      { current_password: 'wrong-password', new_password: 'replacement' },
      deps,
    );

    assert.deepEqual(result, {
      ok: false,
      status: 401,
      error: 'unauthorized',
      message: 'Current password is incorrect.',
    });
    assert.deepEqual(calls.updatePasswordHash, []);
    assert.equal(users.get('session-user')?.password_hash, originalHash);
    assert.equal(await bcrypt.compare(currentPassword, users.get('session-user')!.password_hash), true);
  });

  it('returns not-found for an unknown session user and does not write', async () => {
    const users = new Map<string, DashboardPasswordUser>();
    const { deps, calls } = memoryDeps(users);

    const result = await changeAccountPassword(
      'missing-user',
      { current_password: 'current-secret', new_password: 'replacement' },
      deps,
    );

    assert.deepEqual(result, {
      ok: false,
      status: 404,
      error: 'not_found',
      message: 'User not found.',
    });
    assert.deepEqual(calls.findUserById, ['missing-user']);
    assert.deepEqual(calls.updatePasswordHash, []);
  });

  it('replaces only the session user hash and ignores a user id in the body', async () => {
    const sessionPassword = 'session-secret';
    const otherPassword = 'other-secret';
    const newPassword = 'replacement-secret';
    const otherHash = await bcrypt.hash(otherPassword, 10);
    const users = new Map<string, DashboardPasswordUser>([
      ['session-user', { password_hash: await bcrypt.hash(sessionPassword, 10) }],
      ['other-user', { password_hash: otherHash }],
    ]);
    const { deps, calls } = memoryDeps(users);

    const result = await changeAccountPassword(
      'session-user',
      {
        current_password: sessionPassword,
        new_password: newPassword,
        user_id: 'other-user',
        id: 'other-user',
      },
      deps,
    );

    assert.deepEqual(result, { ok: true });
    assert.deepEqual(calls.findUserById, ['session-user']);
    assert.deepEqual(calls.updatePasswordHash, ['session-user']);
    const sessionHash = users.get('session-user')!.password_hash;
    assert.equal(await bcrypt.compare(newPassword, sessionHash), true);
    assert.equal(await bcrypt.compare(sessionPassword, sessionHash), false);
    assert.equal(users.get('other-user')?.password_hash, otherHash);
    assert.equal(await bcrypt.compare(otherPassword, users.get('other-user')!.password_hash), true);
  });
});

describe('dashboard password route auth wiring', () => {
  it('is registered after dashboardAuthMiddleware and uses the session user', () => {
    const root = join(dirname(fileURLToPath(import.meta.url)), 'index.ts');
    const source = readFileSync(root, 'utf8');
    const authIdx = source.indexOf('dashboardRouter.use(dashboardAuthMiddleware)');
    const routeIdx = source.indexOf("dashboardRouter.put('/account/password'");
    assert.ok(authIdx >= 0);
    assert.ok(routeIdx > authIdx, 'the password route must be registered after auth is required');
    const routeSource = source.slice(routeIdx);
    assert.ok(routeSource.includes('changeAccountPassword('));
    assert.ok(routeSource.includes('dashboardReq.userId'));
  });
});
