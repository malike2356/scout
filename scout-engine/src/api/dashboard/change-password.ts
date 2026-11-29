import bcrypt from 'bcryptjs';

export interface DashboardPasswordUser {
  password_hash: string;
}

export interface ChangeAccountPasswordDeps {
  findUserById(userId: string): Promise<DashboardPasswordUser | undefined>;
  updatePasswordHash(userId: string, passwordHash: string): Promise<void>;
}

export type ChangeAccountPasswordResult =
  | { ok: true }
  | {
      ok: false;
      status: 400 | 401 | 404;
      error: 'internal' | 'unauthorized' | 'not_found';
      message: string;
    };

export async function changeAccountPassword(
  userId: string,
  body: unknown,
  deps: ChangeAccountPasswordDeps,
): Promise<ChangeAccountPasswordResult> {
  const { current_password, new_password } = (body ?? {}) as Record<string, unknown>;

  if (typeof current_password !== 'string' || typeof new_password !== 'string' || new_password.length < 8) {
    return {
      ok: false,
      status: 400,
      error: 'internal',
      message: 'current_password is required and new_password must be at least 8 characters.',
    };
  }

  const user = await deps.findUserById(userId);
  if (!user) {
    return { ok: false, status: 404, error: 'not_found', message: 'User not found.' };
  }

  const valid = await bcrypt.compare(current_password, user.password_hash);
  if (!valid) {
    return { ok: false, status: 401, error: 'unauthorized', message: 'Current password is incorrect.' };
  }

  const passwordHash = await bcrypt.hash(new_password, 10);
  await deps.updatePasswordHash(userId, passwordHash);
  return { ok: true };
}
