import pg from 'pg';
import crypto from 'crypto';
import { buildProjectChatPath, DEFAULT_PROJECT_ID } from '~/utils/chatRoutes';
import {
  canManageProjectMembers,
  isAssignableProjectRole,
  normalizeProjectRole,
  type ProjectRole,
} from '~/lib/project-roles';
import { hashToken } from '~/lib/token-hash';
// Codebase-snapshot persistence deps (ported from feat/persistence-architecture-v2).
import { keyForHash } from '~/lib/snapshots/blobKey';
import { computeVersionMeta } from '~/lib/snapshots/versionMeta';
import { diffManifests } from '~/lib/snapshots/diffManifests';
import { getPlan } from '~/lib/billing/plans';
import type { CompanyRole } from '~/lib/workspace-roles';
import { consumesSeat } from '~/lib/workspace-roles';
// Database schema, inlined at build time. schema.sql is the single source of truth.
// eslint-disable-next-line no-restricted-imports
import schemaSql from '../../schema.sql?raw';

// eslint-disable-next-line @typescript-eslint/naming-convention
const { Pool } = pg;
type PoolClient = pg.PoolClient;

// PostgreSQL connection pool
let pool: InstanceType<typeof Pool>;
let migrateReady: Promise<void> | null = null;
let migrationRunning = false;

/** Run createPostgresTables() once; safe to call from every DB entry point. */
export function ensurePostgresReady(): Promise<void> {
  if (!migrateReady) {
    migrateReady = createPostgresTables().catch((err: unknown) => {
      migrateReady = null;
      throw err;
    });
  }

  return migrateReady;
}

export function getPostgresPool(): InstanceType<typeof Pool> {
  if (!pool) {
    const databaseUrl = process.env.DATABASE_URL;

    if (!databaseUrl) {
      throw new Error('DATABASE_URL environment variable is required for PostgreSQL');
    }

    pool = new Pool({
      connectionString: databaseUrl,
      max: 20, // Maximum number of clients in the pool
      idleTimeoutMillis: 30000, // Close idle clients after 30 seconds
      connectionTimeoutMillis: 2000, // Return an error after 2 seconds if connection could not be established
    });

    pool.on('error', (err: Error) => {
      console.error('Unexpected error on idle client', err);
    });

    const nativeConnect = pool.connect.bind(pool);
    pool.connect = ((...args: Parameters<typeof nativeConnect>) => {
      if (migrationRunning) {
        return nativeConnect(...args);
      }

      if (args.length > 0) {
        return ensurePostgresReady().then(() => nativeConnect(...args));
      }

      return ensurePostgresReady().then(() => nativeConnect());
    }) as typeof pool.connect;
  }

  return pool;
}

async function ensureAdminBypassUser(client: PoolClient): Promise<void> {
  if (process.env.AUTH_DISABLED !== 'true') {
    return;
  }

  await client.query(
    `INSERT INTO users (id, email, password_hash, is_verified, is_moderator, token_approved)
     VALUES ($1, $2, $3, true, true, true)
     ON CONFLICT (id) DO NOTHING`,
    ['admin-bypass', 'admin@bypass.local', 'PLACEHOLDER_HASH_AUTH_DISABLED']
  );
}

export async function createPostgresTables() {
  migrationRunning = true;

  const pool = getPostgresPool();
  let client: PoolClient | undefined;

  try {
    client = await pool.connect();
    /*
     * schema.sql is the single source of truth for the database schema,
     * inlined at build time via Vite ?raw import. Re-running on every startup
     * is safe because every statement is idempotent (CREATE TABLE/INDEX IF
     * NOT EXISTS, INSERT ... ON CONFLICT). Schema changes go in schema.sql only.
     */
    await client.query(schemaSql);
    await ensureAdminBypassUser(client);
    console.log('PostgreSQL schema applied successfully');
  } catch (error) {
    console.error('Error applying PostgreSQL schema:', error);
    throw error;
  } finally {
    client?.release();
    migrationRunning = false;
  }
}

// Database helper functions for PostgreSQL
export type ContactSubmissionInput = {
  id: string;
  enquiryType: string;
  name: string;
  email: string;
  phone: string;
  country: string;
  countryCode: string | null;
  message: string;
  ipAddress?: string | null;
  userAgent?: string | null;
};

export async function insertContactSubmissionPostgres(row: ContactSubmissionInput): Promise<boolean> {
  const pool = getPostgresPool();
  const client = await pool.connect();

  try {
    const result = await client.query(
      `INSERT INTO contact_submissions (
        id, enquiry_type, name, email, phone, country, country_code, message, ip_address, user_agent
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [
        row.id,
        row.enquiryType,
        row.name,
        row.email,
        row.phone,
        row.country,
        row.countryCode,
        row.message,
        row.ipAddress ?? null,
        row.userAgent ?? null,
      ]
    );
    return (result.rowCount ?? 0) > 0;
  } catch (error) {
    console.error('Error inserting contact submission:', error);
    return false;
  } finally {
    client.release();
  }
}

export async function getUserByEmailPostgres(email: string) {
  const pool = getPostgresPool();
  let client;

  try {
    client = await pool.connect();

    const result = await client.query('SELECT * FROM users WHERE email = $1', [email]);

    return result.rows[0] || null;
  } catch (error: any) {
    console.error('❌ Error getting user by email:', error);

    // Re-throw connection errors so they can be handled upstream
    if (
      error.message?.includes('timeout') ||
      error.message?.includes('Connection terminated') ||
      error.message?.includes('ECONNREFUSED') ||
      error.message?.includes('ENOTFOUND')
    ) {
      throw error; // Let the caller handle connection errors
    }

    return null;
  } finally {
    if (client) {
      client.release();
    }
  }
}

/** The deterministic id of a user's personal workspace (a 1-seat company). */
export function personalCompanyId(userId: string): string {
  return `cmp_personal_${userId}`;
}

/**
 * Archive a workspace. Owner-only, and never a personal one.
 *
 * Soft by design — see the note in schema.sql. Returns false rather than throwing when the caller
 * is not the owner or the workspace is personal, so the route can answer 403 without a second
 * round-trip.
 */
export async function archiveCompanyPostgres(companyId: string, requestingUserId: string): Promise<boolean> {
  const pool = getPostgresPool();
  const client = await pool.connect();

  try {
    const result = await client.query(
      `UPDATE companies
          SET deleted_at = NOW(), updated_at = NOW()
        WHERE id = $1
          AND owner_user_id = $2
          AND is_personal = FALSE
          AND deleted_at IS NULL`,
      [companyId, requestingUserId]
    );
    return (result.rowCount ?? 0) > 0;
  } catch (error) {
    console.error('Error archiving company:', error);
    return false;
  } finally {
    client.release();
  }
}

/**
 * Team workspaces this user owns. The personal workspace is excluded — it is provisioned
 * automatically and is not something the plan's allowance is spent on — and so are archived ones,
 * or deleting a workspace would not free the slot it occupied.
 */
export async function countOwnedWorkspacesPostgres(userId: string): Promise<number> {
  const pool = getPostgresPool();
  const client = await pool.connect();

  try {
    const result = await client.query(
      `SELECT COUNT(*)::int AS n FROM companies
        WHERE owner_user_id = $1 AND is_personal = FALSE AND deleted_at IS NULL`,
      [userId]
    );
    return result.rows[0]?.n ?? 0;
  } catch (error) {
    console.error('Error counting owned workspaces:', error);

    /*
     * Fail closed. A miscount that reads low would let someone exceed their plan; refusing to
     * create is recoverable, silently over-provisioning is not.
     */
    return Number.MAX_SAFE_INTEGER;
  } finally {
    client.release();
  }
}

/**
 * Every tier this user is paying for, across each workspace they own plus their personal one.
 *
 * Returned as a list rather than one tier because the subscription model is per-workspace today
 * (`subscriptions.company_id` is UNIQUE), so an account's entitlement is the best of what they
 * hold rather than a single row. Callers take the maximum of whatever they care about.
 */
export async function getTierIdsForOwnerPostgres(userId: string): Promise<string[]> {
  const pool = getPostgresPool();
  const client = await pool.connect();

  try {
    const result = await client.query(
      `SELECT DISTINCT s.tier_id
         FROM subscriptions s
         JOIN companies c ON c.id = s.company_id
        WHERE (c.owner_user_id = $1 OR c.id = $2)
          AND s.status <> 'canceled'`,
      [userId, personalCompanyId(userId)]
    );
    return result.rows.map((r: any) => r.tier_id).filter(Boolean);
  } catch (error) {
    console.error('Error reading tiers for owner:', error);
    return [];
  } finally {
    client.release();
  }
}

/** Ensure the user's personal workspace (companies row + owner membership) exists. Idempotent. */
async function ensurePersonalCompanyWithClient(client: PoolClient, userId: string): Promise<string> {
  const companyId = personalCompanyId(userId);
  await client.query(
    `INSERT INTO companies (id, name, slug, plan, is_personal, seats, owner_user_id)
     VALUES ($1, 'Personal', $2, 'free', TRUE, 1, $3)
     ON CONFLICT (id) DO NOTHING`,
    [companyId, `personal-${userId}`, userId]
  );
  await client.query(
    `INSERT INTO company_members (id, company_id, user_id, role)
     VALUES ($1, $2, $3, 'owner')
     ON CONFLICT (company_id, user_id) DO NOTHING`,
    [`cmpm_personal_${userId}`, companyId, userId]
  );

  return companyId;
}

/** Create the personal workspace + Trial subscription + token pool for a user. Idempotent. */
async function createSubscriptionForUserWithClient(client: PoolClient, userId: string): Promise<void> {
  const companyId = await ensurePersonalCompanyWithClient(client, userId);

  const now = new Date();
  const periodEnd = new Date(now);
  periodEnd.setMonth(periodEnd.getMonth() + 1);

  /*
   * Ensure a Trial subscription exists for the workspace. Check-then-insert (no
   * ON CONFLICT) so this can't throw if the uq_subscriptions_company_id index is
   * missing — a silent failure here is exactly what leaves new accounts tokenless.
   */
  const existingSub = await client.query(`SELECT id FROM subscriptions WHERE company_id = $1 LIMIT 1`, [companyId]);
  let subId = existingSub.rows[0]?.id as string | undefined;

  if (!subId) {
    subId = crypto.randomUUID();
    await client.query(
      `INSERT INTO subscriptions (id, user_id, company_id, tier_id, status, current_period_start, current_period_end)
       VALUES ($1, $2, $3, 'tier_trial', 'active', $4, $5)`,
      [subId, userId, companyId, now.toISOString(), periodEnd.toISOString()]
    );
  }

  /*
   * Grant the free token pool only if the workspace doesn't already have one. This is
   * gated on the *balance* existing — not on the subscription INSERT succeeding — so a
   * pre-existing subscription row (partial earlier run, Stripe customer setup, re-verify)
   * can never leave the account tokenless. Idempotent: safe to call at signup and verify.
   */
  const existingBalance = await client.query(
    `SELECT 1 FROM token_balances WHERE company_id = $1 AND source = 'tier' LIMIT 1`,
    [companyId]
  );

  if (existingBalance.rows.length > 0) {
    return;
  }

  const tierResult = await client.query(`SELECT limits FROM subscription_tiers WHERE id = 'tier_trial'`);
  const limits = tierResult.rows[0]?.limits;
  const tokens = limits?.tokens ?? 150000;

  const balanceId = crypto.randomUUID();
  await client.query(
    `INSERT INTO token_balances (id, user_id, company_id, source, source_reference_id, tokens_allocated, tokens_used, effective_start, effective_end)
     VALUES ($1, $2, $3, 'tier', $4, $5, 0, $6, $7)`,
    [balanceId, userId, companyId, subId, tokens, now.toISOString(), periodEnd.toISOString()]
  );
}

/**
 * Idempotently ensure a user has their personal workspace + Trial token pool, in its
 * own transaction. Safe to call on every login as a self-healing net — it only grants
 * if the workspace has never had a tier balance, so it never refills a used-up trial.
 */
export async function ensureUserTrialPostgres(userId: string): Promise<void> {
  const pool = getPostgresPool();
  const client = await pool.connect();

  try {
    await client.query('BEGIN');
    await createSubscriptionForUserWithClient(client, userId);
    await client.query('COMMIT');
  } catch (e) {
    try {
      await client.query('ROLLBACK');
    } catch {
      /* ignore */
    }
    console.error('ensureUserTrial failed:', e);
  } finally {
    client.release();
  }
}

/** Get subscription by user ID. For future subscription/upgrade logic. */
export async function getSubscriptionByUserIdPostgres(userId: string) {
  const pool = getPostgresPool();
  const client = await pool.connect();

  try {
    const result = await client.query(
      `
      SELECT s.*, st.name as tier_name, st.display_name as tier_display_name, st.price_cents, st.limits
      FROM subscriptions s
      JOIN subscription_tiers st ON s.tier_id = st.id
      WHERE s.user_id = $1
    `,
      [userId]
    );
    return result.rows[0] || null;
  } catch (error: any) {
    console.error('Error getting subscription by user:', error);
    return null;
  } finally {
    client.release();
  }
}

export async function createUserPostgres(user: any) {
  const pool = getPostgresPool();
  let client;

  try {
    client = await pool.connect();

    const result = await client.query(
      `
      INSERT INTO users (id, email, password_hash, is_verified, verification_token, verification_expires, created_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7)
    `,
      [
        user.id,
        user.email,
        user.passwordHash,
        user.isVerified,
        // Hashed at rest like every other single-use credential; see token-hash.ts.
        user.verificationToken ? hashToken(user.verificationToken) : null,
        user.verificationExpires,
        user.createdAt,
      ]
    );

    const created = result.rowCount !== null && result.rowCount > 0;

    /*
     * Grant the free token pool as soon as the account is usable. When email verification
     * is OFF the account is already verified at registration, so grant now; when it's ON
     * the account isn't usable yet and verifyUser grants on the same (idempotent) path.
     * A grant hiccup must not fail registration, so we only warn here.
     */
    if (created && user.isVerified) {
      try {
        await createSubscriptionForUserWithClient(client, user.id);
      } catch (subErr: any) {
        console.warn('Could not grant signup tokens (will retry on verify):', subErr?.message ?? subErr);
      }
    }

    return created;
  } catch (error: any) {
    console.error('❌ Error creating user:', error);

    // Re-throw connection errors so they can be handled upstream
    if (
      error.message?.includes('timeout') ||
      error.message?.includes('Connection terminated') ||
      error.message?.includes('ECONNREFUSED') ||
      error.message?.includes('ENOTFOUND')
    ) {
      throw error;
    }

    // Re-throw duplicate key errors
    if (
      error.code === '23505' ||
      error.message?.includes('duplicate key') ||
      error.message?.includes('unique constraint')
    ) {
      throw error;
    }

    return false;
  } finally {
    if (client) {
      client.release();
    }
  }
}

export async function getUserByVerificationTokenPostgres(token: string) {
  const pool = getPostgresPool();
  const client = await pool.connect();

  try {
    // Stored as a hash; see token-hash.ts. The column holds no recoverable secret.
    const result = await client.query('SELECT * FROM users WHERE verification_token = $1', [hashToken(token)]);
    return result.rows[0] || null;
  } catch (error) {
    console.error('Error getting user by verification token:', error);
    return null;
  } finally {
    client.release();
  }
}

export async function verifyUserPostgres(userId: string) {
  const pool = getPostgresPool();
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    const result = await client.query(
      `
      UPDATE users 
      SET is_verified = TRUE, verification_token = NULL, verification_expires = NULL 
      WHERE id = $1
    `,
      [userId]
    );

    if (result.rowCount === 0) {
      await client.query('ROLLBACK');
      return false;
    }

    try {
      await createSubscriptionForUserWithClient(client, userId);
    } catch (subErr: any) {
      console.warn('Could not create subscription (table may not exist):', subErr?.message ?? subErr);
    }
    await client.query('COMMIT');

    return true;
  } catch (error: any) {
    try {
      await client.query('ROLLBACK');
    } catch {}
    console.error('Error verifying user:', error);

    return false;
  } finally {
    client.release();
  }
}

const RESET_TOKEN_EXPIRY_HOURS = 1;

/** Create a password reset token for the user with the given email. Returns the token and user, or null. */
export async function createPasswordResetTokenPostgres(
  email: string
): Promise<{ token: string; user: { id: string; email: string } } | null> {
  const pool = getPostgresPool();
  const client = await pool.connect();

  try {
    const userResult = await client.query('SELECT id, email FROM users WHERE email = $1', [email]);
    const user = userResult.rows[0];

    if (!user) {
      return null;
    }

    const token = crypto.randomBytes(32).toString('hex');
    const expires = new Date(Date.now() + RESET_TOKEN_EXPIRY_HOURS * 60 * 60 * 1000);

    /*
     * The hash is stored; the plaintext is returned once, to be put in the email, and then exists
     * nowhere we control. A database read therefore yields no usable reset link.
     */
    await client.query('UPDATE users SET reset_token = $1, reset_expires = $2 WHERE id = $3', [
      hashToken(token),
      expires,
      user.id,
    ]);

    return { token, user: { id: user.id, email: user.email } };
  } catch (error) {
    console.error('Error creating password reset token:', error);
    return null;
  } finally {
    client.release();
  }
}

/** Get user by reset token (for validating link). */
export async function getUserByResetTokenPostgres(token: string) {
  const pool = getPostgresPool();
  const client = await pool.connect();

  try {
    const result = await client.query('SELECT * FROM users WHERE reset_token = $1', [hashToken(token)]);
    return result.rows[0] || null;
  } catch (error) {
    console.error('Error getting user by reset token:', error);
    return null;
  } finally {
    client.release();
  }
}

/** Set new password from valid reset token and clear token. Returns true if updated. */
export async function setPasswordFromResetTokenPostgres(token: string, passwordHash: string): Promise<boolean> {
  const pool = getPostgresPool();
  const client = await pool.connect();

  try {
    const result = await client.query(
      `
      UPDATE users
      SET password_hash = $1, reset_token = NULL, reset_expires = NULL, updated_at = CURRENT_TIMESTAMP
      WHERE reset_token = $2 AND reset_expires > CURRENT_TIMESTAMP
    `,
      [passwordHash, hashToken(token)]
    );
    return (result.rowCount ?? 0) > 0;
  } catch (error) {
    console.error('Error setting password from reset token:', error);
    return false;
  } finally {
    client.release();
  }
}

/**
 * Set a signed-in user's password directly.
 *
 * Separate from `setPasswordFromResetToken` because the authority is different: that one is
 * authorised by a token from an email, this one by an active session plus the current password.
 * It deliberately also clears any outstanding reset token — someone who just changed their
 * password should not leave a live reset link sitting in their inbox.
 */
/**
 * Current account status, read fresh from the database.
 *
 * Deliberately not carried in the JWT: a token minted before an admin suspended the account would
 * keep asserting 'active' until it expired, so the suspension would not take effect for up to a
 * day. Reading it per request is the only way status changes apply immediately.
 */
export async function getUserStatusPostgres(userId: string): Promise<string | null> {
  const pool = getPostgresPool();

  try {
    const result = await pool.query(`SELECT status FROM users WHERE id = $1 AND deleted_at IS NULL`, [userId]);
    return (result.rows[0]?.status as string) ?? null;
  } catch (error) {
    console.error('Error reading user status:', error);
    return null;
  }
}

export async function updateUserPasswordPostgres(userId: string, passwordHash: string): Promise<boolean> {
  const pool = getPostgresPool();
  const client = await pool.connect();

  try {
    const result = await client.query(
      `UPDATE users
          SET password_hash = $1, reset_token = NULL, reset_expires = NULL, updated_at = CURRENT_TIMESTAMP
        WHERE id = $2`,
      [passwordHash, userId]
    );
    return (result.rowCount ?? 0) > 0;
  } catch (error) {
    console.error('Error updating user password:', error);
    return false;
  } finally {
    client.release();
  }
}

export async function updateLoginAttemptsPostgres(email: string, attempts: number) {
  const pool = getPostgresPool();
  const client = await pool.connect();

  try {
    await client.query(
      `
      UPDATE users 
      SET login_attempts = $1, last_login = CURRENT_TIMESTAMP 
      WHERE email = $2
    `,
      [attempts, email]
    );
    return true;
  } catch (error) {
    console.error('Error updating login attempts:', error);
    return false;
  } finally {
    client.release();
  }
}

export async function resetLoginAttemptsPostgres(userId: string) {
  const pool = getPostgresPool();
  const client = await pool.connect();

  try {
    await client.query(
      `
      UPDATE users 
      SET login_attempts = 0, last_login = CURRENT_TIMESTAMP 
      WHERE id = $1
    `,
      [userId]
    );
    return true;
  } catch (error) {
    console.error('Error resetting login attempts:', error);
    return false;
  } finally {
    client.release();
  }
}

export async function logEmailPostgres(userId: string, emailType: string, delivered: boolean, errorMessage?: string) {
  const pool = getPostgresPool();
  const client = await pool.connect();

  try {
    await client.query(
      `
      INSERT INTO email_logs (id, user_id, email_type, delivered, error_message)
      VALUES ($1, $2, $3, $4, $5)
    `,
      [crypto.randomUUID(), userId, emailType, delivered, errorMessage]
    );
    return true;
  } catch (error) {
    console.error('Error logging email:', error);
    return false;
  } finally {
    client.release();
  }
}

/**
 * How many devices a user can stay signed in on at once. Beyond this the oldest session is
 * dropped, so the table stays bounded without logging people out of their other devices.
 */
const MAX_ACTIVE_SESSIONS_PER_USER = 10;

export async function createUserSessionPostgres(
  userId: string,
  tokenHash: string,
  expiresAt: string,
  ipAddress?: string,
  userAgent?: string
) {
  const pool = getPostgresPool();
  const client = await pool.connect();

  try {
    /*
     * Concurrent sessions are allowed: a user can be signed in on a laptop and a phone at the
     * same time. This previously deleted every other session on login ("single session
     * enforcement"), which meant signing in on one device silently logged you out everywhere
     * else — the other tab then failed every request with session_expired.
     *
     * Instead of capping, old rows are pruned: expired ones always, and the oldest beyond
     * MAX_ACTIVE_SESSIONS_PER_USER so the table can't grow without bound. Explicit logout still
     * deletes that one session, and invalidateUserSessionsPostgres remains available for
     * "sign out everywhere" / password changes.
     */
    await client.query(
      `DELETE FROM user_sessions
       WHERE user_id = $1
         AND (
           expires_at < CURRENT_TIMESTAMP
           OR id IN (
             SELECT id FROM user_sessions
             WHERE user_id = $1
             ORDER BY created_at DESC
             OFFSET $2
           )
         )`,
      [userId, MAX_ACTIVE_SESSIONS_PER_USER - 1]
    );

    // Create new session
    const result = await client.query(
      `
      INSERT INTO user_sessions (id, user_id, token_hash, expires_at, ip_address, user_agent)
      VALUES ($1, $2, $3, $4, $5, $6)
    `,
      [crypto.randomUUID(), userId, tokenHash, expiresAt, ipAddress || null, userAgent || null]
    );

    return (result.rowCount ?? 0) > 0;
  } catch (error) {
    console.error('Error creating user session:', error);
    return false;
  } finally {
    client.release();
  }
}

export async function invalidateUserSessionsPostgres(userId: string) {
  const pool = getPostgresPool();
  const client = await pool.connect();

  try {
    await client.query('DELETE FROM user_sessions WHERE user_id = $1', [userId]);
    return true;
  } catch (error) {
    console.error('Error invalidating user sessions:', error);
    return false;
  } finally {
    client.release();
  }
}

export async function validateSessionPostgres(tokenHash: string) {
  const pool = getPostgresPool();
  const client = await pool.connect();

  try {
    const result = await client.query(
      `
      SELECT us.*, u.email, u.is_verified 
      FROM user_sessions us
      JOIN users u ON us.user_id = u.id
      WHERE us.token_hash = $1 AND us.expires_at > NOW()
    `,
      [tokenHash]
    );

    return result.rows[0] || null;
  } catch (error) {
    console.error('Error validating session:', error);
    return null;
  } finally {
    client.release();
  }
}

export async function updateSessionActivityPostgres(tokenHash: string) {
  const pool = getPostgresPool();
  const client = await pool.connect();

  try {
    await client.query(
      `
      UPDATE user_sessions 
      SET last_used = NOW()
      WHERE token_hash = $1
    `,
      [tokenHash]
    );
    return true;
  } catch (error) {
    console.error('Error updating session activity:', error);
    return false;
  } finally {
    client.release();
  }
}

export async function logoutUserPostgres(tokenHash: string) {
  const pool = getPostgresPool();
  const client = await pool.connect();

  try {
    await client.query('DELETE FROM user_sessions WHERE token_hash = $1', [tokenHash]);
    return true;
  } catch (error) {
    console.error('Error logging out user:', error);
    return false;
  } finally {
    client.release();
  }
}

export async function getActiveSessionCountPostgres(userId: string) {
  const pool = getPostgresPool();
  const client = await pool.connect();

  try {
    const result = await client.query(
      `
      SELECT COUNT(*) as count 
      FROM user_sessions 
      WHERE user_id = $1 AND expires_at > NOW()
    `,
      [userId]
    );
    return parseInt(result.rows[0].count);
  } catch (error) {
    console.error('Error getting active session count:', error);
    return 0;
  } finally {
    client.release();
  }
}

// Token usage and balance functions

/**
 * Apply FIFO consumption from a workspace's pooled balance (+ optional overage on sink row).
 * Scopes to company_id, falling back to user_id rows not yet backfilled. If tokenUsageId is
 * set, writes Level B allocation rows.
 */
/**
 * Which pool a prompt is charged to.
 *
 * Tokens belong to a USER, not to a workspace. A workspace is where work happens; the person who
 * bought the plan is who pays for it. That gives one rule covering both cases:
 *
 *   personal workspace → the person prompting pays
 *   team workspace     → the workspace's owner pays
 *   shared project     → the person prompting pays, even in a team workspace
 *
 * That third line covers someone invited to one PROJECT without being in the workspace at all.
 * They are a guest, and a guest spending the host's plan is how a shared link becomes a way to
 * drain someone else's tokens. Membership of the workspace is what makes the owner pay for you.
 *
 * So two people collaborating on a shared personal project each spend their own tokens, while
 * everyone in a team workspace draws the owner's pool — and every workspace one person owns,
 * their personal one included, shares that single pool.
 *
 * It also means a newly created workspace works immediately. Creation writes no subscription and no
 * balance of its own, so charging the workspace made every prompt in it fail for lack of tokens
 * that were never going to be there.
 *
 * Returned as a company id because balances are keyed that way; the owner's personal workspace is
 * the durable home for their tokens, since every user has exactly one and it is never deleted.
 */
async function resolvePoolCompanyId(
  client: PoolClient,
  workspaceCompanyId: string | null,
  promptingUserId: string
): Promise<string> {
  if (!workspaceCompanyId) {
    return personalCompanyId(promptingUserId);
  }

  const row = await client.query(`SELECT is_personal, owner_user_id FROM companies WHERE id = $1`, [
    workspaceCompanyId,
  ]);

  const company = row.rows[0];

  /*
   * Unknown or ownerless workspaces fall back to the prompter. Charging someone who cannot be
   * identified is worse than charging the person who is actually here.
   */
  if (!company || company.is_personal || !company.owner_user_id) {
    return personalCompanyId(promptingUserId);
  }

  /*
   * A guest on a single shared project, rather than a member of the workspace, pays for their own
   * prompts. Checked against company_members because that is exactly the line between the two:
   * chat_members alone means they were let into one project, nothing more.
   */
  const membership = await client.query(`SELECT 1 FROM company_members WHERE company_id = $1 AND user_id = $2`, [
    workspaceCompanyId,
    promptingUserId,
  ]);

  if (membership.rows.length === 0) {
    return personalCompanyId(promptingUserId);
  }

  return personalCompanyId(company.owner_user_id);
}

async function applyTokenConsumptionInTransaction(
  client: PoolClient,
  companyId: string | null,
  userId: string,
  n: number,
  tokenUsageId: string | null
): Promise<void> {
  const now = new Date().toISOString();
  const balances = await client.query(
    `SELECT id, tokens_allocated, tokens_used
     FROM token_balances
     WHERE (company_id = $1 OR (company_id IS NULL AND user_id = $2))
       AND effective_start <= $3::timestamptz
       AND (effective_end IS NULL OR effective_end >= $3::timestamptz)
     ORDER BY effective_end ASC NULLS LAST`,
    [companyId, userId, now]
  );

  const insertAllocation = async (tokenBalanceId: string, tokens: number) => {
    if (!tokenUsageId || tokens <= 0) {
      return;
    }

    await client.query(
      `INSERT INTO token_consumption_allocations (id, token_usage_id, token_balance_id, tokens)
       VALUES ($1, $2, $3, $4)`,
      [crypto.randomUUID(), tokenUsageId, tokenBalanceId, tokens]
    );
  };

  let remaining = n;

  for (const row of balances.rows) {
    if (remaining <= 0) {
      break;
    }

    const allocated = Number(row.tokens_allocated);
    const used = Number(row.tokens_used);
    const available = allocated - used;

    if (available <= 0) {
      continue;
    }

    const deduct = Math.min(remaining, available);
    await client.query(
      `UPDATE token_balances SET tokens_used = tokens_used + $2, updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
      [row.id, deduct]
    );
    await insertAllocation(row.id as string, deduct);
    remaining -= deduct;
  }

  if (remaining > 0) {
    const rows = balances.rows as { id: string }[];

    if (rows.length > 0) {
      const sinkId = rows[rows.length - 1].id as string;
      await client.query(
        `UPDATE token_balances SET tokens_used = tokens_used + $2, updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
        [sinkId, remaining]
      );
      await insertAllocation(sinkId, remaining);
    } else {
      const newBalanceId = crypto.randomUUID();
      await client.query(
        `INSERT INTO token_balances (id, user_id, company_id, source, source_reference_id, tokens_allocated, tokens_used, effective_start, effective_end)
         VALUES ($1, $2, $3, 'grant', 'balance-overage', 0, $4, $5::timestamptz, NULL)`,
        [newBalanceId, userId, companyId, remaining, now]
      );
      await insertAllocation(newBalanceId, remaining);
    }
  }
}

/** Level B: insert token_usage + allocation rows + update token_balances in one transaction. */
export async function insertTokenUsageAndConsumePostgres(params: {
  chatId: string;
  messageId: string;
  userId: string;
  companyId?: string | null;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  model?: string;
  provider?: string;
}): Promise<boolean> {
  const n = Math.floor(Number(params.totalTokens));

  if (!Number.isFinite(n) || n <= 0) {
    return false;
  }

  const pool = getPostgresPool();
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    // Resolve the billing workspace from the chat's project when not supplied.
    let companyId = params.companyId ?? null;

    if (!companyId) {
      const r = await client.query(
        `SELECT p.company_id FROM chats c JOIN projects p ON p.id = c.project_id WHERE c.id = $1`,
        [params.chatId]
      );
      companyId = (r.rows[0]?.company_id as string) ?? null;
    }

    const tokenUsageId = crypto.randomUUID();
    await client.query(
      `INSERT INTO token_usage (id, chat_id, message_id, user_id, company_id, prompt_tokens, completion_tokens, total_tokens, model, provider)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [
        tokenUsageId,
        params.chatId,
        params.messageId,
        params.userId,
        companyId,
        params.promptTokens,
        params.completionTokens,
        params.totalTokens,
        params.model ?? null,
        params.provider ?? null,
      ]
    );

    /*
     * The usage row above records the WORKSPACE, which is what per-workspace reporting and caps
     * read. The draw below is against the POOL, which belongs to whoever pays. Keeping the two
     * separate is what lets several workspaces share one balance while still reporting their usage
     * apart.
     */
    const poolCompanyId = await resolvePoolCompanyId(client, companyId, params.userId);
    await applyTokenConsumptionInTransaction(client, poolCompanyId, params.userId, n, tokenUsageId);

    /*
     * Count the prompt against the free trial. Inside this transaction on purpose: token_usage is
     * UNIQUE(chat_id, message_id), so a retry of the same generation fails the insert above and
     * rolls the whole thing back — the counter can never double-count a single prompt.
     *
     * Only trial workspaces are touched. A paid workspace is metered in tokens and the WHERE
     * clause makes this a no-op rather than a second round trip to find out.
     */
    if (companyId) {
      await client.query(
        `UPDATE subscriptions
            SET trial_prompts_used = COALESCE(trial_prompts_used, 0) + 1, updated_at = CURRENT_TIMESTAMP
          WHERE company_id = $1 AND tier_id = 'tier_trial'`,
        [companyId]
      );
    }

    await client.query('COMMIT');

    return true;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      /* ignore rollback errors */
    }
    console.error('Error in insertTokenUsageAndConsumePostgres:', error);

    return false;
  } finally {
    client.release();
  }
}

export async function insertTokenUsagePostgres(params: {
  chatId: string;
  messageId: string;
  userId: string;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  model?: string;
  provider?: string;
}): Promise<boolean> {
  const pool = getPostgresPool();
  const client = await pool.connect();

  try {
    const id = crypto.randomUUID();
    await client.query(
      `INSERT INTO token_usage (id, chat_id, message_id, user_id, prompt_tokens, completion_tokens, total_tokens, model, provider)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        id,
        params.chatId,
        params.messageId,
        params.userId,
        params.promptTokens,
        params.completionTokens,
        params.totalTokens,
        params.model ?? null,
        params.provider ?? null,
      ]
    );

    return true;
  } catch (error) {
    console.error('Error inserting token usage:', error);
    return false;
  } finally {
    client.release();
  }
}

export async function getTokenBalanceRemainingPostgres(userId: string): Promise<number> {
  const pool = getPostgresPool();
  const client = await pool.connect();

  try {
    const now = new Date().toISOString();
    const result = await client.query(
      `SELECT COALESCE(SUM(tokens_allocated - tokens_used), 0)::bigint as remaining
       FROM token_balances
       WHERE user_id = $1
         AND effective_start <= $2
         AND (effective_end IS NULL OR effective_end >= $2)`,
      [userId, now]
    );

    return parseInt(String(result.rows[0]?.remaining ?? 0), 10);
  } catch (error) {
    console.error('Error getting token balance:', error);
    return 0;
  } finally {
    client.release();
  }
}

/**
 * Remaining tokens in the pool a prompt in this workspace would draw.
 *
 * Resolved through resolvePoolCompanyId for the same reason consumption is: the gate and the draw
 * must agree. Reading the workspace's own balance while charging the owner's would refuse prompts
 * the owner has plenty of tokens for — which is precisely how a newly created workspace came to be
 * unusable.
 *
 * `userId` is the person prompting; it decides the pool for personal workspaces and is also the
 * fallback for balance rows written before company_id existed.
 */
export async function getTokenBalanceRemainingForCompanyPostgres(companyId: string, userId?: string): Promise<number> {
  const pool = getPostgresPool();
  const client = await pool.connect();

  try {
    const now = new Date().toISOString();
    const poolCompanyId = userId ? await resolvePoolCompanyId(client, companyId, userId) : companyId;
    const result = await client.query(
      `SELECT COALESCE(SUM(tokens_allocated - tokens_used), 0)::bigint as remaining
       FROM token_balances
       WHERE (company_id = $1 OR (company_id IS NULL AND user_id = $2))
         AND effective_start <= $3
         AND (effective_end IS NULL OR effective_end >= $3)`,
      [poolCompanyId, userId ?? null, now]
    );

    return parseInt(String(result.rows[0]?.remaining ?? 0), 10);
  } catch (error) {
    console.error('Error getting company token balance:', error);
    return 0;
  } finally {
    client.release();
  }
}

/** A workspace's subscription + tier info (the workspace-scoped equivalent of getSubscriptionByUserId). */
export async function getSubscriptionByCompanyIdPostgres(companyId: string) {
  const pool = getPostgresPool();
  const client = await pool.connect();

  try {
    const result = await client.query(
      `SELECT s.*, st.name as tier_name, st.display_name as tier_display_name, st.price_cents, st.limits
       FROM subscriptions s
       JOIN subscription_tiers st ON s.tier_id = st.id
       WHERE s.company_id = $1`,
      [companyId]
    );
    return result.rows[0] || null;
  } catch (error) {
    console.error('Error getting subscription by company:', error);
    return null;
  } finally {
    client.release();
  }
}

/** Resolve the workspace that owns a chat (via its project). Null if not found. */
export async function getCompanyIdForChatPostgres(chatId: string): Promise<string | null> {
  const pool = getPostgresPool();
  const client = await pool.connect();

  try {
    const result = await client.query(
      `SELECT p.company_id FROM chats c JOIN projects p ON p.id = c.project_id WHERE c.id = $1 LIMIT 1`,
      [chatId]
    );
    return (result.rows[0]?.company_id as string) ?? null;
  } catch (error) {
    console.error('Error resolving company for chat:', error);
    return null;
  } finally {
    client.release();
  }
}

/** A workspace's seat cap (from its plan). Defaults to 1. */
/**
 * Seats this workspace may fill.
 *
 * `companies.seats` is written only by the Stripe webhook, and defaults to 1 — so a webhook that
 * is missed, delayed, or replayed out of order would otherwise cap a paying 20-seat customer at
 * one member with no way to fix it themselves. The live subscription's tier is the entitlement
 * they actually bought, so the higher of the two wins: a stale column can no longer strand them,
 * while a manually raised seat count (a custom deal) still stands above the plan.
 *
 * A canceled subscription grants nothing — the stored value, which the webhook drops to 1 on
 * cancellation, is used as-is.
 */
export async function getCompanySeatsPostgres(companyId: string): Promise<number> {
  const pool = getPostgresPool();
  const client = await pool.connect();

  try {
    const companyRow = await client.query(`SELECT seats, owner_user_id FROM companies WHERE id = $1`, [companyId]);
    const company = companyRow.rows[0];

    if (!company) {
      return 1;
    }

    const storedSeats = company.seats ?? 1;

    if (!company.owner_user_id) {
      return storedSeats;
    }

    /*
     * Seats come from the OWNER's plan, not from a subscription on this workspace.
     *
     * createCompany writes no seats, so the column defaults to 1 — and a team workspace has no
     * subscription of its own, so resolving against this company found nothing and left it at 1.
     * The owner is immediately member number one, which made every invitation fail the
     * `memberCount >= seats` check before it could add anyone: an invitee accepted and silently
     * never joined.
     *
     * Reading through the owner matches how token pools resolve, and is self-healing — workspaces
     * already created with seats=1 pick up the right number without a migration. The stored value
     * still wins when higher, so a manually raised count survives.
     */
    const tiers = await client.query(
      `SELECT DISTINCT s.tier_id
         FROM subscriptions s
         JOIN companies c ON c.id = s.company_id
        WHERE (c.owner_user_id = $1 OR c.id = $2)
          AND s.status <> 'canceled'`,
      [company.owner_user_id, personalCompanyId(company.owner_user_id)]
    );

    const planSeats = tiers.rows.reduce((best: number, r: any) => Math.max(best, getPlan(r.tier_id)?.seats ?? 0), 0);

    return Math.max(storedSeats, planSeats);
  } catch (error) {
    console.error('Error getting company seats:', error);
    return 1;
  } finally {
    client.release();
  }
}

/**
 * What a workspace has spent this period, and the ceiling it is spending against.
 *
 * `cap` is null when the workspace is uncapped, which is the default; `used` is still reported so
 * the figure can be shown either way. See the `companies.token_cap` comment in schema.sql for why
 * a cap exists at all when balances are pooled per owner.
 */
export interface WorkspaceTokenCap {
  cap: number | null;
  used: number;
  /** Start of the period the cap is measured over, or null if the payer has no active balance. */
  periodStart: string | null;
}

/*
 * The cap resets with the billing period, and the period is whatever the PAYER's active balance
 * rows cover — there is no separate clock. Taking the earliest active effective_start means a
 * top-up bought mid-month does not silently restart everyone's cap window.
 *
 * Returns null when the payer has no active balance at all, in which case there is no period to
 * measure and the caller should not apply the cap: the pool check ahead of it already refuses.
 */
async function currentPeriodStart(client: PoolClient, poolCompanyId: string, userId: string): Promise<string | null> {
  const now = new Date().toISOString();
  const result = await client.query(
    `SELECT MIN(effective_start) AS period_start
     FROM token_balances
     WHERE (company_id = $1 OR (company_id IS NULL AND user_id = $2))
       AND effective_start <= $3
       AND (effective_end IS NULL OR effective_end >= $3)`,
    [poolCompanyId, userId, now]
  );

  const start = result.rows[0]?.period_start;

  return start ? new Date(start).toISOString() : null;
}

export async function getWorkspaceTokenCapPostgres(companyId: string, userId: string): Promise<WorkspaceTokenCap> {
  const pool = getPostgresPool();
  const client = await pool.connect();

  try {
    const capRow = await client.query('SELECT token_cap FROM companies WHERE id = $1', [companyId]);
    const cap = capRow.rows[0]?.token_cap ?? null;

    /*
     * Stop here when there is no cap, which is the default and so the case on nearly every prompt.
     * Everything below is only needed to measure spend AGAINST a cap, and this runs in the chat
     * endpoint's pre-flight path where three needless round trips per prompt would be felt.
     */
    if (cap === null) {
      return { cap: null, used: 0, periodStart: null };
    }

    const poolCompanyId = await resolvePoolCompanyId(client, companyId, userId);
    const periodStart = await currentPeriodStart(client, poolCompanyId, userId);

    if (!periodStart) {
      return { cap, used: 0, periodStart: null };
    }

    /*
     * Scoped by token_usage.company_id, so it is the workspace's own spend whoever made it — the
     * point of the cap is to bound one workspace, not one person.
     */
    const usedRow = await client.query(
      `SELECT COALESCE(SUM(total_tokens), 0)::bigint AS used
       FROM token_usage
       WHERE company_id = $1 AND created_at >= $2`,
      [companyId, periodStart]
    );

    return { cap, used: parseInt(String(usedRow.rows[0]?.used ?? 0), 10), periodStart };
  } catch (error) {
    console.error('Error reading workspace token cap:', error);

    /*
     * Fail OPEN: a cap is a budgeting preference, not a security boundary, and reporting a
     * database hiccup as "you have spent everything" would block paying customers. The pool
     * balance check is the real limit and has its own handling.
     */
    return { cap: null, used: 0, periodStart: null };
  } finally {
    client.release();
  }
}

/**
 * Set or clear a workspace's cap. `null` clears it. Personal workspaces are refused: they are the
 * pool's own home, so capping one would mean capping the balance against itself.
 */
export async function setWorkspaceTokenCapPostgres(companyId: string, cap: number | null): Promise<boolean> {
  const pool = getPostgresPool();
  const client = await pool.connect();

  try {
    const result = await client.query(
      `UPDATE companies
       SET token_cap = $2, updated_at = CURRENT_TIMESTAMP
       WHERE id = $1 AND is_personal = FALSE AND deleted_at IS NULL`,
      [companyId, cap]
    );

    return (result.rowCount ?? 0) > 0;
  } catch (error) {
    console.error('Error setting workspace token cap:', error);
    return false;
  } finally {
    client.release();
  }
}

/** Number of members in a workspace (for seat-limit enforcement). */
/**
 * Members counted against the plan's seat allowance.
 *
 * Viewers are free, so the count is of roles that can build. The role list is spelled out in SQL
 * rather than filtered in JS because both seat checks compare this against companies.seats inside
 * their own transactions — see consumesSeat() in workspace-roles.ts, which must agree with it.
 * 'developer' is here for rows predating the developer→editor migration.
 */
export async function getCompanyMemberCountPostgres(companyId: string): Promise<number> {
  const pool = getPostgresPool();
  const client = await pool.connect();

  try {
    const result = await client.query(
      `SELECT COUNT(*)::int AS n FROM company_members
        WHERE company_id = $1 AND role IN ('owner', 'admin', 'editor', 'developer')`,
      [companyId]
    );
    return result.rows[0]?.n ?? 0;
  } catch (error) {
    console.error('Error counting company members:', error);
    return 0;
  } finally {
    client.release();
  }
}

async function ensureDefaultProjectForUser(client: PoolClient, userId: string, companyId?: string): Promise<string> {
  const personal = personalCompanyId(userId);

  /*
   * If a real company (not the personal one) is passed, create a per-user project
   * WITHIN that company so the chat's project.company_id resolves to the company.
   * This is what makes W2 trigger: getCompanyIdForChatPostgres(chatId) resolves
   * to the company → handleCreate creates tables in cmp_<companyId>.
   */
  if (companyId && companyId !== personal) {
    const defaultProjectId = `proj_company_${companyId}_${userId}`;

    await client.query(
      `
        INSERT INTO projects (id, owner_user_id, company_id, slug, name, description)
        VALUES ($1, $2, $3, $4, 'Company', 'Project in company workspace')
        ON CONFLICT (id) DO UPDATE SET company_id = EXCLUDED.company_id, slug = EXCLUDED.slug
      `,
      [defaultProjectId, userId, companyId, `company_${companyId}`]
    );
    await client.query(
      `
        INSERT INTO project_members (id, project_id, user_id, role)
        VALUES ($1, $2, $3, 'owner')
        ON CONFLICT (project_id, user_id) DO NOTHING
      `,
      [crypto.randomUUID(), defaultProjectId, userId]
    );

    return defaultProjectId;
  }

  // Personal workspace — unchanged behavior.
  const defaultProjectId = `proj_personal_${userId}`;
  const resolvedCompanyId = await ensurePersonalCompanyWithClient(client, userId);
  await client.query(
    `
      INSERT INTO projects (id, owner_user_id, company_id, slug, name, description)
      VALUES ($1, $2, $3, $4, 'Personal', 'Default personal project')
      ON CONFLICT (id) DO NOTHING
    `,
    [defaultProjectId, userId, resolvedCompanyId, DEFAULT_PROJECT_ID]
  );
  await client.query(
    `
      INSERT INTO project_members (id, project_id, user_id, role)
      VALUES ($1, $2, $3, 'owner')
      ON CONFLICT (project_id, user_id) DO NOTHING
    `,
    [crypto.randomUUID(), defaultProjectId, userId]
  );

  return defaultProjectId;
}

async function resolveWritableProjectId(
  client: PoolClient,
  userId: string,
  projectId?: string,
  companyId?: string
): Promise<string> {
  if (!projectId) {
    return ensureDefaultProjectForUser(client, userId, companyId);
  }

  const access = await client.query(
    `
      SELECT p.id as project_id
      FROM projects p
      LEFT JOIN project_members pm ON p.id = pm.project_id AND pm.user_id = $2
      WHERE (p.id = $1 OR p.slug = $1) AND (p.owner_user_id = $2 OR pm.user_id = $2)
      LIMIT 1
    `,
    [projectId, userId]
  );

  if (access.rows.length > 0) {
    return access.rows[0].project_id;
  }

  return ensureDefaultProjectForUser(client, userId, companyId);
}

// Chat Management Functions
export async function saveChatPostgres(userId: string, chatData: any, companyId?: string): Promise<string | null> {
  const pool = getPostgresPool();
  const client = await pool.connect();

  try {
    const {
      id,
      urlId,
      url_id: legacyUrlId,
      description,
      messages,
      metadata,
      projectId,
      project_id: legacyProjectId,
    } = chatData;
    const resolvedUrlId = urlId ?? legacyUrlId;
    const resolvedProjectId = await resolveWritableProjectId(client, userId, projectId ?? legacyProjectId, companyId);
    const query = `
      INSERT INTO chats (id, user_id, project_id, url_id, description, messages, metadata, updated_at, last_activity)
      VALUES ($1, $2, $3, $4, $5, $6, $7, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
      ON CONFLICT (id) DO UPDATE SET
        project_id = EXCLUDED.project_id,
        description = EXCLUDED.description,
        messages = EXCLUDED.messages,
        metadata = EXCLUDED.metadata,
        updated_at = CURRENT_TIMESTAMP,
        last_activity = CURRENT_TIMESTAMP
      WHERE chats.user_id = EXCLUDED.user_id
      RETURNING id
    `;
    const result = await client.query(query, [
      id,
      userId,
      resolvedProjectId,
      resolvedUrlId,
      description,
      JSON.stringify(messages, (_key, value) => (typeof value === 'string' ? value.replace(/\u0000/g, '') : value)),
      JSON.stringify(metadata, (_key, value) => (typeof value === 'string' ? value.replace(/\u0000/g, '') : value)),
    ]);
    const savedId = result.rows[0]?.id || null;

    // Project creator is always the owner: add them to chat_members with role 'owner'
    if (savedId) {
      await client.query(
        `
        INSERT INTO chat_members (id, chat_id, user_id, role)
        VALUES ($1, $2, $3, 'owner')
        ON CONFLICT (chat_id, user_id) DO NOTHING
      `,
        [crypto.randomUUID(), id, userId]
      );
    }

    // Sync prompts table from user messages (record account + chat per prompt)
    if (savedId && Array.isArray(messages)) {
      await syncPromptsFromChatMessagesPostgres(client, id, messages, userId);
    }

    return savedId;
  } catch (error) {
    console.error('Error saving chat to PostgreSQL:', error);
    return null;
  } finally {
    client.release();
  }
}

/**
 * Stores the AI's reply to a prompt on the server, unless the browser already saved it.
 *
 * Saving used to happen only in the browser, so a reply was lost whenever the builder tab could not
 * save at the end: a tab the browser had put to sleep during a 20-minute generation, a tab closed
 * early, an expired session. The server holds the full text when the model finishes, so it keeps it.
 *
 * The browser's copy is better (it has the message ids and annotations the UI uses), so it always
 * wins: the reply is written only when the stored chat still ends with the prompt, or with a shorter,
 * partial copy of this reply that the browser saved mid-stream. The `server-recovered` annotation
 * tells the browser to run the reply's file actions when the chat is opened again, since its saved
 * file snapshot predates them.
 */
export async function saveReplyIfMissingPostgres(
  chatId: string,
  userId: string,
  promptMessageId: string,
  reply: string
): Promise<'saved' | 'kept'> {
  const pool = getPostgresPool();
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    const { rows } = await client.query(`SELECT messages FROM chats WHERE id = $1 AND user_id = $2 FOR UPDATE`, [
      chatId,
      userId,
    ]);
    const messages: any[] | undefined = rows[0]?.messages;

    if (!Array.isArray(messages) || messages.length === 0) {
      await client.query('ROLLBACK');
      return 'kept';
    }

    // The browser's copy also carries the model's reasoning, which the server's text does not; ignore it.
    const contentLength = (m: any) =>
      (typeof m?.content === 'string' ? m.content : JSON.stringify(m?.content ?? '')).replace(
        /<div class="__boltThought__">[\s\S]*?<\/div>/g,
        ''
      ).length;
    const last = messages[messages.length - 1];
    const beforeLast = messages[messages.length - 2];
    const recovered = {
      id: `server-${promptMessageId}`,
      role: 'assistant',
      content: reply,
      createdAt: new Date().toISOString(),
      annotations: ['server-recovered'],
    };
    let next: any[] | null = null;

    if (last?.id === promptMessageId) {
      next = [...messages, recovered];
    } else if (beforeLast?.id === promptMessageId && last?.role === 'assistant' && contentLength(last) < reply.length) {
      next = [...messages.slice(0, -1), { ...recovered, id: last.id || recovered.id }];
    }

    if (!next) {
      await client.query('ROLLBACK');
      return 'kept';
    }

    await client.query(
      `UPDATE chats SET messages = $3, updated_at = CURRENT_TIMESTAMP, last_activity = CURRENT_TIMESTAMP
       WHERE id = $1 AND user_id = $2`,
      [
        chatId,
        userId,
        JSON.stringify(next, (_key, value) => (typeof value === 'string' ? value.replace(/\u0000/g, '') : value)),
      ]
    );
    await client.query('COMMIT');

    return 'saved';
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

/*
 * The gallery-picture table is ensured on first use rather than trusted to schema.sql alone: on
 * prod createPostgresTables() is known to stop partway (see the Day 20 note further down), and the
 * project listing joins this table, so a missing table would empty everyone's project list.
 */
let thumbnailTableReady: Promise<void> | null = null;

function ensureThumbnailTable(): Promise<void> {
  if (!thumbnailTableReady) {
    thumbnailTableReady = getPostgresPool()
      .query(
        `CREATE TABLE IF NOT EXISTS chat_thumbnails (
           chat_id TEXT PRIMARY KEY,
           image BYTEA NOT NULL,
           updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
           FOREIGN KEY (chat_id) REFERENCES chats(id) ON DELETE CASCADE
         )`
      )
      .then(() => undefined)
      .catch((error: unknown) => {
        thumbnailTableReady = null;
        throw error;
      });
  }

  return thumbnailTableReady;
}

/** Stores (or replaces) the gallery picture of a chat's app. Access is checked by the caller. */
export async function saveChatThumbnailPostgres(chatId: string, image: Buffer): Promise<void> {
  await ensureThumbnailTable();
  await getPostgresPool().query(
    `INSERT INTO chat_thumbnails (chat_id, image, updated_at) VALUES ($1, $2, CURRENT_TIMESTAMP)
     ON CONFLICT (chat_id) DO UPDATE SET image = EXCLUDED.image, updated_at = CURRENT_TIMESTAMP`,
    [chatId, image]
  );
}

/** The gallery picture of a chat's app, or null when none was taken. Access is checked by the caller. */
export async function getChatThumbnailPostgres(chatId: string): Promise<Buffer | null> {
  await ensureThumbnailTable();

  const { rows } = await getPostgresPool().query(`SELECT image FROM chat_thumbnails WHERE chat_id = $1`, [chatId]);

  return rows[0]?.image ?? null;
}

/** Sync prompts table from chat messages - one row per user prompt with account + chat */
async function syncPromptsFromChatMessagesPostgres(
  client: PoolClient,
  chatId: string,
  messages: any[],
  defaultUserId: string
): Promise<void> {
  for (const msg of messages) {
    if (msg?.role !== 'user') {
      continue;
    }

    const messageId = msg.id;

    if (!messageId || typeof messageId !== 'string') {
      continue;
    }

    /*
     * Fall back to the chat owner when the message author isn't a real user id. The client's
     * getMessageAuthor() yields 'anonymous' when it has no user (common under AUTH_DISABLED), and
     * prompts.user_id has a strict FK to users(id) — inserting 'anonymous' 500s the whole save.
     */
    const authorId = msg?.author?.id;
    const userId = authorId && typeof authorId === 'string' && authorId !== 'anonymous' ? authorId : defaultUserId;
    await client.query(
      `INSERT INTO prompts (id, chat_id, user_id, message_id)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (chat_id, message_id) DO UPDATE SET user_id = EXCLUDED.user_id`,
      [crypto.randomUUID(), chatId, userId, messageId]
    );
  }
}

export async function insertPromptPostgres(params: {
  chatId: string;
  userId: string;
  messageId: string;
}): Promise<string | null> {
  const pool = getPostgresPool();
  const client = await pool.connect();

  try {
    const id = crypto.randomUUID();
    await client.query(
      `INSERT INTO prompts (id, chat_id, user_id, message_id)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (chat_id, message_id) DO UPDATE SET user_id = EXCLUDED.user_id`,
      [id, params.chatId, params.userId, params.messageId]
    );

    return id;
  } catch (error) {
    console.error('Error inserting prompt:', error);
    return null;
  } finally {
    client.release();
  }
}

export async function getPromptsByChatIdPostgres(
  chatId: string,
  requestingUserId: string,
  isModerator?: boolean
): Promise<{ id: string; message_id: string; user_id: string; email: string; created_at: string }[]> {
  const pool = getPostgresPool();
  const client = await pool.connect();

  try {
    // Ensure requester has access to the chat
    const accessCheck = await client.query(
      `SELECT 1 FROM chats c
       LEFT JOIN chat_members cm ON c.id = cm.chat_id AND cm.user_id = $2
       LEFT JOIN projects p ON p.id = c.project_id
       LEFT JOIN project_members pm ON pm.project_id = c.project_id AND pm.user_id = $2
       WHERE (c.id = $1 OR c.url_id = $1)
         AND (c.user_id = $2 OR cm.user_id = $2 OR p.owner_user_id = $2 OR pm.user_id = $2)`,
      [chatId, requestingUserId]
    );

    if (accessCheck.rows.length === 0 && !isModerator) {
      return [];
    }

    const result = await client.query(
      `SELECT p.id, p.message_id, p.user_id, p.created_at, u.email
       FROM prompts p
       JOIN users u ON p.user_id = u.id
       WHERE p.chat_id = (SELECT id FROM chats WHERE id = $1 OR url_id = $1 LIMIT 1)
       ORDER BY p.created_at ASC`,
      [chatId]
    );

    return result.rows.map((r: any) => ({
      id: r.id,
      message_id: r.message_id,
      user_id: r.user_id,
      email: r.email,
      created_at: r.created_at,
    }));
  } catch (error) {
    console.error('Error fetching prompts:', error);
    return [];
  } finally {
    client.release();
  }
}

export async function getChatsByUserPostgres(
  userId: string,
  isModerator?: boolean,
  companyId?: string
): Promise<any[]> {
  const pool = getPostgresPool();
  const client = await pool.connect();

  /*
   * Sidebar list query — deliberately omits c.messages (multi-KB JSONB) to keep
   * the query fast. The sidebar only renders id/url_id/description/updated_at.
   * Messages are fetched lazily when a chat is opened (via useChatHistory.loadChat).
   */
  /*
   * Plus when the gallery picture was taken (null = none), so tiles only request pictures that
   * exist. If the picture table cannot be ensured, the column is null rather than the listing failing.
   */
  const thumbnails = await ensureThumbnailTable().then(
    () => true,
    (error: unknown) => {
      console.error('chat_thumbnails unavailable:', error);
      return false;
    }
  );
  const SELECT_COLS =
    'c.id, c.user_id, c.project_id, c.url_id, c.description, c.metadata, c.created_at, c.updated_at, c.last_activity, c.is_archived, ' +
    (thumbnails
      ? '(SELECT t.updated_at FROM chat_thumbnails t WHERE t.chat_id = c.id) AS thumbnail_at'
      : 'NULL AS thumbnail_at');

  const rowMapper = (row: any) => ({
    ...row,
    messages: [],
    metadata: typeof row.metadata === 'string' ? JSON.parse(row.metadata) : row.metadata,
  });

  try {
    if (isModerator) {
      const result = await client.query(`SELECT ${SELECT_COLS} FROM chats c ORDER BY c.updated_at DESC`);
      return result.rows.map(rowMapper);
    }

    if (companyId && companyId !== personalCompanyId(userId)) {
      /*
       * Company workspace — every project in it, to every member.
       *
       * There is deliberately no per-user ownership filter here. A workspace is shared work: an
       * invited colleague used to land on an empty app, because membership granted no sight of
       * anyone else's projects and each member has their own project bucket. Role decides what
       * they may DO with a project (a viewer can open but not prompt, enforced in /api/chat);
       * membership decides what they can see.
       *
       * Safe because companyId is not caller-supplied: it comes from getActiveCompanyId, which
       * verifies membership against the cookie and falls back to the personal workspace when the
       * cookie names a workspace the user does not belong to.
       */
      const result = await client.query(
        `SELECT DISTINCT ${SELECT_COLS}
         FROM chats c
         JOIN projects p ON p.id = c.project_id
         WHERE p.company_id = $1
         ORDER BY c.updated_at DESC`,
        [companyId]
      );

      return result.rows.map(rowMapper);
    }

    /*
     * Personal workspace (or no companyId) — show ALL chats the user can access.
     * No company_id filter: old projects may not have been migrated to
     * cmp_personal_<userId>, so filtering by company_id would hide them.
     */
    const result = await client.query(
      `SELECT DISTINCT ${SELECT_COLS}
       FROM chats c
       LEFT JOIN chat_members cm ON c.id = cm.chat_id AND cm.user_id = $1
       LEFT JOIN projects p ON p.id = c.project_id
       LEFT JOIN project_members pm ON pm.project_id = c.project_id AND pm.user_id = $1
       WHERE c.user_id = $1 OR cm.user_id = $1 OR p.owner_user_id = $1 OR pm.user_id = $1
       ORDER BY c.updated_at DESC`,
      [userId]
    );

    return result.rows.map(rowMapper);
  } catch (error) {
    console.error('Error fetching chats from PostgreSQL:', error);
    return [];
  } finally {
    client.release();
  }
}

export async function getChatByIdPostgres(
  chatId: string,
  userId: string,
  isModerator?: boolean,
  projectId?: string
): Promise<any | null> {
  const pool = getPostgresPool();
  const client = await pool.connect();

  try {
    if (isModerator) {
      const result = await client.query(
        `
        SELECT c.id, c.project_id, c.url_id, c.description, c.messages, c.metadata, c.created_at, c.updated_at, c.last_activity, c.is_archived, c.user_id
        FROM chats c
        WHERE (c.id = $1 OR c.url_id = $1)
          AND ($2::text IS NULL OR c.project_id = $2
              OR c.project_id = (SELECT p2.id FROM projects p2 WHERE p2.slug = $2 LIMIT 1))
      `,
        [chatId, projectId ?? null]
      );

      if (result.rows.length === 0) {
        return null;
      }

      const row = result.rows[0];

      return {
        ...row,
        messages: typeof row.messages === 'string' ? JSON.parse(row.messages) : row.messages,
        metadata: typeof row.metadata === 'string' ? JSON.parse(row.metadata) : row.metadata,
      };
    }

    /*
     * Access via the chat itself, its project, or — the last arm — membership of the workspace the
     * project belongs to. That arm is what makes a team workspace shared: without it the sidebar
     * would list a colleague's project and then 404 on click, since listing is workspace-wide but
     * opening was not. Personal workspaces are unaffected: their only member is the owner.
     */
    const query = `
      SELECT c.id, c.project_id, c.url_id, c.description, c.messages, c.metadata, c.created_at, c.updated_at, c.last_activity, c.is_archived, c.user_id
      FROM chats c
      LEFT JOIN chat_members cm ON c.id = cm.chat_id AND cm.user_id = $2
      LEFT JOIN projects p ON p.id = c.project_id
      LEFT JOIN project_members pm ON pm.project_id = c.project_id AND pm.user_id = $2
      WHERE (c.id = $1 OR c.url_id = $1)
        AND ($3::text IS NULL OR c.project_id = $3)
        AND (
          c.user_id = $2
          OR cm.user_id = $2
          OR p.owner_user_id = $2
          OR pm.user_id = $2
          OR EXISTS (SELECT 1 FROM company_members m WHERE m.company_id = p.company_id AND m.user_id = $2)
        )
    `;
    const result = await client.query(query, [chatId, userId, projectId ?? null]);

    if (result.rows.length === 0) {
      return null;
    }

    const row = result.rows[0];

    return {
      ...row,
      messages: typeof row.messages === 'string' ? JSON.parse(row.messages) : row.messages,
      metadata: typeof row.metadata === 'string' ? JSON.parse(row.metadata) : row.metadata,
    };
  } catch (error) {
    console.error('Error fetching chat by ID from PostgreSQL:', error);
    return null;
  } finally {
    client.release();
  }
}

export async function deleteChatPostgres(chatId: string, userId: string): Promise<boolean> {
  const pool = getPostgresPool();
  const client = await pool.connect();

  try {
    // Creator or workspace owner — see CAN_ADMINISTER_CHAT_SQL.
    const query = `
      DELETE FROM chats c
      WHERE c.id = $1 AND ${CAN_ADMINISTER_CHAT_SQL}
    `;
    const result = await client.query(query, [chatId, userId]);

    return (result.rowCount ?? 0) > 0;
  } catch (error) {
    console.error('Error deleting chat from PostgreSQL:', error);
    return false;
  } finally {
    client.release();
  }
}

/*
 * Who may administer a project: rename it, delete it, copy it.
 *
 * Two people, and only two. Whoever created it, and the OWNER of the workspace it sits in — the
 * workspace owner outranks the project owner, which is the rule that makes ownership transfer
 * unnecessary. Nothing can be handed over, so without this a workspace owner would be unable to
 * touch a project left behind by someone who has gone, and would need the database opening up.
 *
 * Deliberately not extended to workspace admins. Admins manage people; disposing of other
 * people's work is the owner's call. Widening it later is one line here.
 *
 * A personal workspace collapses to the same thing: its owner is the creator anyway.
 */
const CAN_ADMINISTER_CHAT_SQL = `(
  c.user_id = $2
  OR EXISTS (
    SELECT 1 FROM projects p
    JOIN companies co ON co.id = p.company_id
    WHERE p.id = c.project_id AND co.owner_user_id = $2 AND co.deleted_at IS NULL
  )
)`;

/*
 * Rename a chat on the server.
 *
 * Until this existed, renaming was written to IndexedDB alone (`updateChatDescription`), so the new
 * name survived only on the device that typed it and was overwritten by the server's copy on the
 * next load. Ordinary workspace members can see and open each other's projects but not retitle
 * them; see CAN_ADMINISTER_CHAT_SQL for who can.
 */
export async function renameChatPostgres(chatId: string, userId: string, description: string): Promise<boolean> {
  const pool = getPostgresPool();
  const client = await pool.connect();

  try {
    const result = await client.query(
      `
      UPDATE chats c
      SET description = $3, updated_at = CURRENT_TIMESTAMP
      WHERE c.id = $1 AND ${CAN_ADMINISTER_CHAT_SQL}
    `,
      [chatId, userId, description]
    );

    return (result.rowCount ?? 0) > 0;
  } catch (error) {
    console.error('Error renaming chat in PostgreSQL:', error);
    return false;
  } finally {
    client.release();
  }
}

/**
 * A free `url_id` derived from a taken one. `chats.url_id` is globally UNIQUE, so a copy cannot
 * reuse the original's slug, and the suffix is what the address bar will show.
 */
async function nextFreeUrlId(client: PoolClient, base: string): Promise<string> {
  for (let n = 1; n < 100; n++) {
    const candidate = n === 1 ? `${base}-copy` : `${base}-copy-${n}`;
    const taken = await client.query('SELECT 1 FROM chats WHERE url_id = $1', [candidate]);

    if (taken.rows.length === 0) {
      return candidate;
    }
  }

  // Pathological case only: 99 copies of one chat. A random suffix is ugly but always available.
  return `${base}-copy-${crypto.randomUUID().slice(0, 8)}`;
}

/*
 * Copy a chat, messages and all, into the same project.
 *
 * Done in Postgres rather than by round-tripping every message through the browser: the message
 * array is the largest thing in the row, and the copy has to land in the same project as the
 * original, which the client cannot be trusted to assert.
 *
 * Returns the new chat's `url_id`, which is what the app navigates by.
 *
 * The result distinguishes "no such chat of yours" from "the copy failed", because collapsing the
 * two into null reported a genuine database error to the user as `Chat not found` — which is a
 * dead end to debug from, and is exactly what happened the first time this shipped.
 */
export type DuplicateChatResult = { ok: true; urlId: string } | { ok: false; reason: 'not_found' | 'error' };

export async function duplicateChatPostgres(chatId: string, userId: string): Promise<DuplicateChatResult> {
  const pool = getPostgresPool();
  const client = await pool.connect();

  try {
    const source = await client.query(
      `
      SELECT c.id, c.project_id, c.url_id, c.description, c.messages, c.metadata
      FROM chats c
      WHERE c.id = $1 AND ${CAN_ADMINISTER_CHAT_SQL}
    `,
      [chatId, userId]
    );

    if (source.rows.length === 0) {
      return { ok: false, reason: 'not_found' };
    }

    const row = source.rows[0];
    const newId = crypto.randomUUID();
    const newUrlId = await nextFreeUrlId(client, row.url_id || newId);
    const newDescription = `${row.description || 'Chat'} (copy)`;

    /*
     * Both JSONB columns MUST be stringified before going back in. pg reads jsonb into a real JS
     * value, and on the way out it serializes a plain object as JSON but an ARRAY as a Postgres
     * array literal — so handing back the messages array unchanged made every duplicate fail.
     * saveChatPostgres stringifies for the same reason.
     */
    await client.query(
      `
      INSERT INTO chats (id, user_id, project_id, url_id, description, messages, metadata, updated_at, last_activity)
      VALUES ($1, $2, $3, $4, $5, $6, $7, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
    `,
      [
        newId,
        userId,
        row.project_id,
        newUrlId,
        newDescription,
        JSON.stringify(row.messages ?? []),
        JSON.stringify(row.metadata ?? {}),
      ]
    );

    // Same as saving a new chat: whoever created it owns it.
    await client.query(
      `
      INSERT INTO chat_members (id, chat_id, user_id, role)
      VALUES ($1, $2, $3, 'owner')
      ON CONFLICT (chat_id, user_id) DO NOTHING
    `,
      [crypto.randomUUID(), newId, userId]
    );

    return { ok: true, urlId: newUrlId };
  } catch (error) {
    console.error('Error duplicating chat in PostgreSQL:', error);
    return { ok: false, reason: 'error' };
  } finally {
    client.release();
  }
}

// User Activity Functions
export async function logUserActivityPostgres(
  userId: string,
  actionType: string,
  actionDetails: any = {},
  ipAddress?: string,
  userAgent?: string
): Promise<boolean> {
  const pool = getPostgresPool();
  const client = await pool.connect();

  try {
    const query = `
      INSERT INTO user_activity (id, user_id, action_type, action_details, ip_address, user_agent, created_at)
      VALUES ($1, $2, $3, $4, $5, $6, CURRENT_TIMESTAMP)
    `;
    const activityId = crypto.randomUUID();
    const result = await client.query(query, [
      activityId,
      userId,
      actionType,
      JSON.stringify(actionDetails),
      ipAddress,
      userAgent,
    ]);

    return (result.rowCount ?? 0) > 0;
  } catch (error) {
    console.error('Error logging user activity to PostgreSQL:', error);
    return false;
  } finally {
    client.release();
  }
}

export async function getUserActivityPostgres(userId: string, limit: number = 100): Promise<any[]> {
  const pool = getPostgresPool();
  const client = await pool.connect();

  try {
    const query = `
      SELECT id, action_type, action_details, ip_address, user_agent, created_at
      FROM user_activity 
      WHERE user_id = $1 
      ORDER BY created_at DESC 
      LIMIT $2
    `;
    const result = await client.query(query, [userId, limit]);

    return result.rows.map(row => ({
      ...row,
      action_details: typeof row.action_details === 'string' ? JSON.parse(row.action_details) : row.action_details,
    }));
  } catch (error) {
    console.error('Error fetching user activity from PostgreSQL:', error);
    return [];
  } finally {
    client.release();
  }
}

export type ProjectOverviewRecentRun = {
  at: string;
  chatId: string;
  projectId: string;
  /** Prefer this for canonical chat links when present. */
  chatUrlId: string | null;
  projectTitle: string | null;
  totalTokens: number;
  model: string | null;
  provider: string | null;
};

export type ProjectOverview = {
  projectCount: number;
  activeProjectsLast7Days: number;
  tokensLast7Days: number;
  runsLast7Days: number;
  tokenBalanceRemaining: number;
  /** Share of failed-tagged activity vs LLM runs in the last 7 days; null if no denominator. */
  errorRatePercent: number | null;
  failuresLast7Days: number;
  recentRuns: ProjectOverviewRecentRun[];
  healthStatus: 'healthy' | 'attention';
  healthReasons: string[];
};

/** Lightweight dashboard stats for /app/overview (no full chat message payloads). */
export async function getProjectOverviewPostgres(
  userId: string,
  isModerator?: boolean,
  companyId?: string
): Promise<ProjectOverview> {
  const pool = getPostgresPool();
  const client = await pool.connect();
  const empty: ProjectOverview = {
    projectCount: 0,
    activeProjectsLast7Days: 0,
    tokensLast7Days: 0,
    runsLast7Days: 0,
    tokenBalanceRemaining: 0,
    errorRatePercent: null,
    failuresLast7Days: 0,
    recentRuns: [],
    healthStatus: 'healthy',
    healthReasons: [],
  };

  try {
    const now = new Date().toISOString();

    /*
     * Everything on this page describes the ACTIVE WORKSPACE, not the viewer. The token balance
     * was already workspace-wide while usage, runs, errors and the project count were per-user, so
     * an owner saw the company's shared pool beside their own personal consumption with nothing
     * saying the two weren't comparable.
     *
     * In a personal workspace the workspace is the user, and rows written before token_usage had a
     * company_id are personal by definition — hence the IS NULL arm. It must NOT apply to a company
     * workspace, or a member's old private usage would be counted against the company.
     */
    const workspaceId = companyId ?? personalCompanyId(userId);
    const isPersonalWorkspace = workspaceId === personalCompanyId(userId);
    const usageScope = isPersonalWorkspace
      ? '(company_id = $1 OR (company_id IS NULL AND user_id = $2))'
      : 'company_id = $1';

    /** Same predicate against the aliased token_usage in the recent-runs join. */
    const usageScopeAliased = isPersonalWorkspace
      ? '(tu.company_id = $1 OR (tu.company_id IS NULL AND tu.user_id = $2))'
      : 'tu.company_id = $1';

    // Must match the highest $n actually referenced, which differs between the two branches.
    const usageParams = isPersonalWorkspace ? [workspaceId, userId] : [workspaceId];

    /*
     * Counts CHATS, not `projects` rows. A project row is a per-user container holding all of that
     * member's chats, so counting them reported a number bearing no relation to the list of
     * projects the user can actually see — the two surfaces disagreed and neither was wrong on its
     * own terms.
     */
    const projectAgg = isModerator
      ? await client.query(
          `SELECT
             COUNT(*)::int AS project_count,
             COUNT(*) FILTER (WHERE updated_at >= NOW() - INTERVAL '7 days')::int AS active_7d
           FROM chats`
        )
      : await client.query(
          `SELECT
             COUNT(DISTINCT c.id)::int AS project_count,
             COUNT(DISTINCT c.id) FILTER (WHERE c.updated_at >= NOW() - INTERVAL '7 days')::int AS active_7d
           FROM chats c
           JOIN projects p ON p.id = c.project_id
           WHERE p.company_id = $1`,
          [workspaceId]
        );

    const projectCount = projectAgg.rows[0]?.project_count ?? 0;
    const activeProjectsLast7Days = projectAgg.rows[0]?.active_7d ?? 0;

    const usageAgg = await client.query(
      `SELECT
         COALESCE(SUM(total_tokens), 0)::bigint AS tokens_7d,
         COUNT(*)::int AS runs_7d
       FROM token_usage
       WHERE ${usageScope}
         AND created_at >= NOW() - INTERVAL '7 days'`,
      usageParams
    );
    const tokensLast7Days = parseInt(String(usageAgg.rows[0]?.tokens_7d ?? 0), 10);
    const runsLast7Days = usageAgg.rows[0]?.runs_7d ?? 0;

    /*
     * user_activity has no workspace column, so failures cannot be scoped the way usage is.
     * Workspace membership is the closest available proxy: it makes the error rate describe the
     * team rather than the viewer, which is what the rest of the page now does, and keeps the
     * numerator comparable to the run count beside it.
     *
     * Known imprecision: a member's failures in their own personal projects are counted here too,
     * because nothing on the row says which workspace it belongs to. The stat is a signal that
     * something is going wrong, not an accounting figure — the UI hint says so.
     */
    const failAgg = await client.query(
      isPersonalWorkspace
        ? `SELECT COUNT(*)::int AS n
           FROM user_activity
           WHERE user_id = $1
             AND created_at >= NOW() - INTERVAL '7 days'
             AND (
               action_type ILIKE '%error%'
               OR action_type ILIKE '%fail%'
               OR action_type IN ('llm_call_failed', 'chat_stream_error')
             )`
        : `SELECT COUNT(*)::int AS n
           FROM user_activity
           WHERE user_id IN (SELECT user_id FROM company_members WHERE company_id = $1)
             AND created_at >= NOW() - INTERVAL '7 days'
             AND (
               action_type ILIKE '%error%'
               OR action_type ILIKE '%fail%'
               OR action_type IN ('llm_call_failed', 'chat_stream_error')
             )`,
      [isPersonalWorkspace ? userId : workspaceId]
    );
    const failuresLast7Days = failAgg.rows[0]?.n ?? 0;

    const denom = failuresLast7Days + runsLast7Days;
    const errorRatePercent = denom > 0 ? Math.round((1000 * failuresLast7Days) / denom) / 10 : null;

    /*
     * The same pool the prompt gate checks and consumption draws from — not the workspace's own
     * balance, which for a team workspace is empty. Showing a different number here from the one
     * that decides whether a prompt is allowed would be worse than showing none.
     */
    const balancePoolId = await resolvePoolCompanyId(client, workspaceId, userId);
    const balanceResult = await client.query(
      `SELECT COALESCE(SUM(tokens_allocated - tokens_used), 0)::bigint AS remaining
       FROM token_balances
       WHERE (company_id = $1 OR (company_id IS NULL AND user_id = $2))
         AND effective_start <= $3
         AND (effective_end IS NULL OR effective_end >= $3)`,
      [balancePoolId, userId, now]
    );
    const tokenBalanceRemaining = parseInt(String(balanceResult.rows[0]?.remaining ?? 0), 10);

    const recent = await client.query(
      `SELECT tu.created_at, tu.chat_id, c.project_id, c.url_id AS chat_url_id, tu.total_tokens, tu.model, tu.provider, c.description
       FROM token_usage tu
       LEFT JOIN chats c ON c.id = tu.chat_id
       WHERE ${usageScopeAliased}
       ORDER BY tu.created_at DESC
       LIMIT 12`,
      usageParams
    );
    const recentRuns: ProjectOverviewRecentRun[] = recent.rows.map((r: any) => ({
      at: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at),
      chatId: r.chat_id,
      projectId: r.project_id ?? `proj_personal_${userId}`,
      chatUrlId: r.chat_url_id ?? null,
      projectTitle: r.description ?? null,
      totalTokens: parseInt(String(r.total_tokens ?? 0), 10),
      model: r.model ?? null,
      provider: r.provider ?? null,
    }));

    let healthStatus: 'healthy' | 'attention' = 'healthy';
    const healthReasons: string[] = [];

    if (tokenBalanceRemaining === 0 && runsLast7Days > 0) {
      healthStatus = 'attention';
      healthReasons.push('Token balance is empty; add credits or a subscription to continue.');
    }

    if (errorRatePercent !== null && errorRatePercent >= 20) {
      healthStatus = 'attention';
      healthReasons.push(
        `Roughly ${errorRatePercent}% of recent activity matched failure signals (vs recorded LLM runs this week).`
      );
    }

    return {
      projectCount,
      activeProjectsLast7Days,
      tokensLast7Days,
      runsLast7Days,
      tokenBalanceRemaining,
      errorRatePercent,
      failuresLast7Days,
      recentRuns,
      healthStatus,
      healthReasons,
    };
  } catch (error) {
    console.error('Error building project overview:', error);
    return empty;
  } finally {
    client.release();
  }
}

// Chat members and invitations (multi-user project sharing)

/**
 * What a given person may do in a given project, resolved from every source of authority at once.
 *
 * There are three, and they have to be combined rather than checked in isolation:
 *
 *   creator of the project        → owner
 *   owner of the enclosing workspace → owner, because a workspace owner outranks a project owner
 *   otherwise                     → the STRONGER of their project role and their workspace role
 *
 * That last line is the one worth stating. Someone can hold both a workspace role and a
 * project-level invitation, and taking whichever is weaker would mean inviting a workspace editor
 * to one project as a viewer silently demoted them there — an invitation should never take access
 * away. Taking the stronger also means a project share cannot be used to sneak someone past their
 * workspace role, because /api/chat checks the workspace separately.
 *
 * `exists` is reported separately from `role` because the two mean very different things to a
 * caller. A chat id that matches no row is usually a project about to be created by the request
 * being checked — treating that as "no access" would refuse the first message of every new
 * project — whereas a row that exists with no role is a real denial.
 */
const PROJECT_ROLE_RANK: Record<string, number> = { viewer: 0, editor: 1, admin: 2, owner: 3 };

function strongerRole(a: ProjectRole | null, b: ProjectRole | null): ProjectRole | null {
  if (!a) {
    return b;
  }

  if (!b) {
    return a;
  }

  return PROJECT_ROLE_RANK[a] >= PROJECT_ROLE_RANK[b] ? a : b;
}

export interface EffectiveProjectRole {
  exists: boolean;
  role: ProjectRole | null;
}

export async function getEffectiveProjectRolePostgres(chatId: string, userId: string): Promise<EffectiveProjectRole> {
  const pool = getPostgresPool();
  const client = await pool.connect();

  try {
    const result = await client.query(
      `
      SELECT c.user_id AS creator_id,
             co.owner_user_id AS workspace_owner_id,
             cm.role AS project_role,
             m.role AS workspace_role
      FROM chats c
      LEFT JOIN projects p ON p.id = c.project_id
      LEFT JOIN companies co ON co.id = p.company_id AND co.deleted_at IS NULL
      LEFT JOIN chat_members cm ON cm.chat_id = c.id AND cm.user_id = $2
      LEFT JOIN company_members m ON m.company_id = co.id AND m.user_id = $2
      WHERE c.id = $1 OR c.url_id = $1
      LIMIT 1
    `,
      [chatId, userId]
    );

    const row = result.rows[0];

    if (!row) {
      return { exists: false, role: null };
    }

    if (row.creator_id === userId || row.workspace_owner_id === userId) {
      return { exists: true, role: 'owner' };
    }

    /*
     * Workspace roles and project roles share their names on purpose, so a workspace role maps
     * across unchanged. 'developer' is the pre-migration spelling of editor and normalizes the
     * same way 'member' does on the project side.
     */
    const fromWorkspace = normalizeProjectRole(row.workspace_role === 'developer' ? 'editor' : row.workspace_role);
    const fromProject = normalizeProjectRole(row.project_role);

    return { exists: true, role: strongerRole(fromProject, fromWorkspace) };
  } catch (error) {
    console.error('Error resolving project role:', error);

    /*
     * Fail CLOSED, and claim the project exists so the caller denies rather than treating this as
     * a project still to be created. Unlike the token cap, this decides who reads a private
     * conversation, and a database hiccup must not be a way to see one.
     */
    return { exists: true, role: null };
  } finally {
    client.release();
  }
}

export async function getChatMembersPostgres(
  chatId: string,
  requestingUserId: string,
  isModerator?: boolean
): Promise<{ members: { id: string; email: string; role: string }[]; currentUserRole: string }> {
  const pool = getPostgresPool();
  const client = await pool.connect();

  try {
    let currentUserRole: string;

    if (isModerator) {
      currentUserRole = 'moderator';
    } else {
      const accessCheck = await client.query(
        `
        SELECT c.user_id as owner_id, cm.role as member_role FROM chats c
        LEFT JOIN chat_members cm ON c.id = cm.chat_id AND cm.user_id = $2
        WHERE (c.id = $1 OR c.url_id = $1) AND (c.user_id = $2 OR cm.user_id = $2)
      `,
        [chatId, requestingUserId]
      );

      if (accessCheck.rows.length === 0) {
        return { members: [], currentUserRole: '' };
      }

      currentUserRole =
        accessCheck.rows[0].owner_id === requestingUserId ? 'owner' : accessCheck.rows[0].member_role || 'member';
    }

    // Get owner from chats
    const chatRow = await client.query(`SELECT user_id FROM chats WHERE id = $1 OR url_id = $1`, [chatId]);
    const ownerId = chatRow.rows[0]?.user_id;

    if (!ownerId) {
      return { members: [], currentUserRole: '' };
    }

    const ownerUser = await client.query(`SELECT id, email FROM users WHERE id = $1`, [ownerId]);
    const members: { id: string; email: string; role: string }[] = [];

    if (ownerUser.rows[0]) {
      members.push({ id: ownerUser.rows[0].id, email: ownerUser.rows[0].email, role: 'owner' });
    }

    const memberRows = await client.query(
      `
      SELECT u.id, u.email, cm.role
      FROM chat_members cm
      JOIN users u ON cm.user_id = u.id
      JOIN chats c ON cm.chat_id = c.id
      WHERE (c.id = $1 OR c.url_id = $1) AND cm.user_id != $2
    `,
      [chatId, ownerId]
    );

    for (const row of memberRows.rows) {
      members.push({ id: row.id, email: row.email, role: row.role });
    }

    return { members, currentUserRole };
  } catch (error) {
    console.error('Error getting chat members:', error);
    return { members: [], currentUserRole: '' };
  } finally {
    client.release();
  }
}

export async function inviteToChatPostgres(
  chatId: string,
  invitingUserId: string,
  email: string,
  role: string = 'editor'
): Promise<{ success: boolean; error?: string; token?: string; alreadyMember?: boolean }> {
  const pool = getPostgresPool();
  const client = await pool.connect();

  try {
    const normalizedEmail = email.trim().toLowerCase();

    if (!normalizedEmail) {
      return { success: false, error: 'Email is required' };
    }

    // Check if chat exists first (so we can give a clear error when project hasn't been saved yet)
    const chatRow = await client.query(`SELECT id FROM chats WHERE id = $1 OR url_id = $1`, [chatId]);
    const resolvedChatId = chatRow.rows[0]?.id;

    if (!resolvedChatId) {
      return {
        success: false,
        error: 'Chat not found. Save your project first (send at least one message) before inviting others.',
      };
    }

    /*
     * Who may invite, via the one resolver rather than a second inline copy of the rule. That
     * matters here because the previous version looked only at the chat and its chat_members, so
     * the owner of the enclosing WORKSPACE — who outranks the project's owner — could not invite
     * anyone to a project inside their own workspace.
     */
    const { role: inviterRole } = await getEffectiveProjectRolePostgres(chatId, invitingUserId);

    if (!inviterRole) {
      return { success: false, error: 'Access denied to this project.' };
    }

    if (!canManageProjectMembers(inviterRole)) {
      return { success: false, error: 'Only owners and admins can invite' };
    }

    /*
     * Reject an unknown role rather than storing it. chat_members.role is plain TEXT with no CHECK
     * constraint, so anything written here is read back and trusted by the permission checks.
     * 'owner' is refused along with the rest: there is exactly one, and it is never granted.
     */
    if (!isAssignableProjectRole(role)) {
      return { success: false, error: 'Choose a role of admin, editor or viewer' };
    }

    const invitee = await client.query(`SELECT id FROM users WHERE email = $1`, [normalizedEmail]);

    if (invitee.rows[0]) {
      const existingMember = await client.query(`SELECT 1 FROM chat_members WHERE chat_id = $1 AND user_id = $2`, [
        resolvedChatId,
        invitee.rows[0].id,
      ]);

      if (existingMember.rows.length > 0) {
        return { success: true, alreadyMember: true };
      }
    }

    /*
     * A live pending invitation is REPLACED rather than refused, so there is nothing to check for
     * first. It used to error here, which was reasonable while the token could be read back out of
     * the database and re-shared — now that it is stored hashed, refusing would leave anyone who
     * lost the link with no way to get another. The INSERT below upserts, so the previous token
     * stops working, which is the intent.
     */

    const token = crypto.randomBytes(32).toString('hex');
    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();

    // The hash is stored; the plaintext is returned once for the email and then unrecoverable.
    await client.query(
      `
      INSERT INTO chat_invitations (id, chat_id, email, invited_by_user_id, role, status, token, expires_at)
      VALUES ($1, $2, $3, $4, $5, 'pending', $6, $7)
      ON CONFLICT (chat_id, email) DO UPDATE SET token = $6, expires_at = $7, status = 'pending', invited_by_user_id = $4
    `,
      [crypto.randomUUID(), resolvedChatId, normalizedEmail, invitingUserId, role, hashToken(token), expiresAt]
    );

    return { success: true, token };
  } catch (error) {
    console.error('Error inviting to chat:', error);
    return { success: false, error: 'Failed to send invitation' };
  } finally {
    client.release();
  }
}

/**
 * A signed-in person's own pending project invitations.
 *
 * Deliberately returns `id` and no token. The token is stored as a hash so it could not be
 * returned anyway, but the better reason is that it is not needed: the caller is already
 * authenticated as the invited address, so identity is proven by the session rather than by
 * holding a secret. Accepting goes through `acceptInvitationByIdPostgres`, which re-checks the
 * address server-side. Tokens now exist only for people who are not signed in yet.
 */
export async function getPendingInvitationsForUserPostgres(userEmail: string): Promise<
  {
    id: string;
    chat_id: string;
    role: string;
    created_at: string;
    project_name: string;
    inviter_email: string;
  }[]
> {
  const pool = getPostgresPool();
  const client = await pool.connect();

  try {
    const normalizedEmail = userEmail.trim().toLowerCase();
    const result = await client.query(
      `
      SELECT ci.id, ci.chat_id, ci.role, ci.created_at,
             COALESCE(c.description, 'Untitled project') as project_name,
             u.email as inviter_email
      FROM chat_invitations ci
      JOIN chats c ON ci.chat_id = c.id
      JOIN users u ON ci.invited_by_user_id = u.id
      WHERE LOWER(ci.email) = $1 AND ci.status = 'pending' AND ci.expires_at > NOW()
      ORDER BY ci.created_at DESC
    `,
      [normalizedEmail]
    );

    return result.rows;
  } catch (error) {
    console.error('Error getting pending invitations for user:', error);
    return [];
  } finally {
    client.release();
  }
}

export async function getChatInvitationsPostgres(
  chatId: string,
  requestingUserId: string
): Promise<{ id: string; email: string; role: string; status: string; created_at: string }[]> {
  const pool = getPostgresPool();
  const client = await pool.connect();

  try {
    const accessCheck = await client.query(
      `
      SELECT 1 FROM chats c
      LEFT JOIN chat_members cm ON c.id = cm.chat_id AND cm.user_id = $2
      WHERE (c.id = $1 OR c.url_id = $1) AND (c.user_id = $2 OR cm.user_id = $2)
    `,
      [chatId, requestingUserId]
    );

    if (accessCheck.rows.length === 0) {
      return [];
    }

    const chatRow = await client.query(`SELECT id FROM chats WHERE id = $1 OR url_id = $1`, [chatId]);
    const resolvedChatId = chatRow.rows[0]?.id;

    if (!resolvedChatId) {
      return [];
    }

    const result = await client.query(
      `
      SELECT id, email, role, status, created_at
      FROM chat_invitations
      WHERE chat_id = $1 AND status = 'pending' AND expires_at > NOW()
      ORDER BY created_at DESC
    `,
      [resolvedChatId]
    );

    return result.rows;
  } catch (error) {
    console.error('Error getting chat invitations:', error);
    return [];
  } finally {
    client.release();
  }
}

export async function addChatMemberPostgres(chatId: string, userId: string, role: string = 'member'): Promise<boolean> {
  const pool = getPostgresPool();
  const client = await pool.connect();

  try {
    const chatRow = await client.query(`SELECT id FROM chats WHERE id = $1 OR url_id = $1`, [chatId]);
    const resolvedChatId = chatRow.rows[0]?.id;

    if (!resolvedChatId) {
      return false;
    }

    await client.query(
      `
      INSERT INTO chat_members (id, chat_id, user_id, role)
      VALUES ($1, $2, $3, $4)
      ON CONFLICT (chat_id, user_id) DO UPDATE SET role = $4
    `,
      [crypto.randomUUID(), resolvedChatId, userId, role]
    );

    return true;
  } catch (error) {
    console.error('Error adding chat member:', error);
    return false;
  } finally {
    client.release();
  }
}

export async function updateChatMemberRolePostgres(
  chatId: string,
  requestingUserId: string,
  targetUserId: string,
  newRole: string,
  isModerator?: boolean
): Promise<{ success: boolean; error?: string }> {
  const pool = getPostgresPool();
  const client = await pool.connect();

  try {
    // admin / editor / viewer. Never 'owner': there is one, and it is not transferable.
    if (!isAssignableProjectRole(newRole)) {
      return { success: false, error: 'Choose a role of admin, editor or viewer' };
    }

    const chatRow = await client.query(`SELECT id, user_id as owner_id FROM chats WHERE id = $1 OR url_id = $1`, [
      chatId,
    ]);
    const ownerId = chatRow.rows[0]?.owner_id;

    if (!ownerId) {
      return { success: false, error: 'Chat not found' };
    }

    if (targetUserId === ownerId) {
      return { success: false, error: 'Cannot change owner role' };
    }

    // Same resolver the invite path uses, so the workspace owner is recognised here too.
    const requesterRole = isModerator
      ? 'owner'
      : (await getEffectiveProjectRolePostgres(chatId, requestingUserId)).role;

    if (!requesterRole) {
      return { success: false, error: 'Access denied' };
    }

    if (!canManageProjectMembers(requesterRole)) {
      return { success: false, error: 'Only owners and admins can edit roles' };
    }

    if (requesterRole === 'admin') {
      const targetMember = await client.query(
        `SELECT role FROM chat_members cm JOIN chats c ON cm.chat_id = c.id WHERE (c.id = $1 OR c.url_id = $1) AND cm.user_id = $2`,
        [chatId, targetUserId]
      );

      if (normalizeProjectRole(targetMember.rows[0]?.role) === 'admin') {
        return { success: false, error: "Only the owner can change an admin's role" };
      }
    }

    const resolvedChatId = chatRow.rows[0]?.id;

    if (!resolvedChatId) {
      return { success: false, error: 'Chat not found' };
    }

    await client.query(`UPDATE chat_members SET role = $3 WHERE chat_id = $1 AND user_id = $2`, [
      resolvedChatId,
      targetUserId,
      newRole,
    ]);

    return { success: true };
  } catch (error) {
    console.error('Error updating member role:', error);
    return { success: false, error: 'Failed to update role' };
  } finally {
    client.release();
  }
}

export async function removeChatMemberPostgres(
  chatId: string,
  requestingUserId: string,
  targetUserId: string,
  isModerator?: boolean
): Promise<{ success: boolean; error?: string }> {
  const pool = getPostgresPool();
  const client = await pool.connect();

  try {
    const chatRow = await client.query(`SELECT id, user_id as owner_id FROM chats WHERE id = $1 OR url_id = $1`, [
      chatId,
    ]);
    const ownerId = chatRow.rows[0]?.owner_id;
    const resolvedChatId = chatRow.rows[0]?.id;

    if (!ownerId || !resolvedChatId) {
      return { success: false, error: 'Chat not found' };
    }

    if (targetUserId === ownerId) {
      return { success: false, error: 'Cannot remove the project owner' };
    }

    let requesterRole: string;

    if (isModerator) {
      requesterRole = 'owner';
    } else {
      const accessCheck = await client.query(
        `
        SELECT c.user_id, cm.role FROM chats c
        LEFT JOIN chat_members cm ON c.id = cm.chat_id AND cm.user_id = $2
        WHERE (c.id = $1 OR c.url_id = $1) AND (c.user_id = $2 OR cm.user_id = $2)
      `,
        [chatId, requestingUserId]
      );

      if (accessCheck.rows.length === 0) {
        return { success: false, error: 'Access denied' };
      }

      requesterRole = accessCheck.rows[0].user_id === requestingUserId ? 'owner' : accessCheck.rows[0].role || 'member';
    }

    if (requesterRole === 'member') {
      return { success: false, error: 'Only owners and admins can remove members' };
    }

    if (requesterRole === 'admin') {
      const targetMember = await client.query(
        `SELECT role FROM chat_members cm JOIN chats c ON cm.chat_id = c.id WHERE (c.id = $1 OR c.url_id = $1) AND cm.user_id = $2`,
        [chatId, targetUserId]
      );

      if (targetMember.rows[0]?.role === 'admin') {
        return { success: false, error: 'Only the owner can remove an admin' };
      }
    }

    await client.query(`DELETE FROM chat_members WHERE chat_id = $1 AND user_id = $2`, [resolvedChatId, targetUserId]);

    return { success: true };
  } catch (error) {
    console.error('Error removing member:', error);
    return { success: false, error: 'Failed to remove member' };
  } finally {
    client.release();
  }
}

/**
 * Accept a project invitation, found either by its emailed token or by its id for someone already
 * signed in as the invited address.
 *
 * One transaction covering both writes. It previously marked the invitation accepted and *then*
 * called addChatMemberPostgres, which opens its own pool connection — so a failure in the second
 * step burned the invitation and left the person with no access and no way to retry.
 */
async function acceptChatInvitation(
  where: { by: 'token'; token: string } | { by: 'id'; id: string },
  userId: string,
  userEmail: string
): Promise<{ success: boolean; chatUrl?: string; error?: string }> {
  const pool = getPostgresPool();
  const client = await pool.connect();

  try {
    const normalizedEmail = userEmail.trim().toLowerCase();

    await client.query('BEGIN');

    /*
     * FOR UPDATE OF ci so two clicks on the same invitation cannot both proceed — the second waits
     * and then finds the status no longer 'pending'.
     */
    const predicate = where.by === 'token' ? 'ci.token = $1' : 'ci.id = $1';
    const key = where.by === 'token' ? hashToken(where.token) : where.id;

    const invResult = await client.query(
      `
      SELECT ci.id, ci.chat_id, ci.email, ci.role, c.url_id
      FROM chat_invitations ci
      JOIN chats c ON ci.chat_id = c.id
      WHERE ${predicate} AND ci.status = 'pending' AND ci.expires_at > NOW()
      FOR UPDATE OF ci
    `,
      [key]
    );

    if (invResult.rows.length === 0) {
      await client.query('ROLLBACK');
      return { success: false, error: 'Invitation not found or expired' };
    }

    const inv = invResult.rows[0];

    /*
     * Bound to the invited address in both paths. For the id path this is what replaces holding
     * the token: the session proves who they are, and this proves the invitation was for them.
     */
    if (inv.email.toLowerCase() !== normalizedEmail) {
      await client.query('ROLLBACK');
      return { success: false, error: 'This invitation was sent to a different email address' };
    }

    /*
     * Re-validate the stored role rather than trusting it. chat_members.role is plain TEXT with no
     * CHECK constraint and every permission check downstream believes it, so a row that predates
     * role validation — or one written by hand — must not be able to grant itself 'owner'.
     */
    const role = isAssignableProjectRole(inv.role) ? inv.role : 'viewer';

    await client.query(`UPDATE chat_invitations SET status = 'accepted' WHERE id = $1`, [inv.id]);
    await client.query(
      `
      INSERT INTO chat_members (id, chat_id, user_id, role)
      VALUES ($1, $2, $3, $4)
      ON CONFLICT (chat_id, user_id) DO UPDATE SET role = $4
    `,
      [crypto.randomUUID(), inv.chat_id, userId, role]
    );

    await client.query('COMMIT');

    return { success: true, chatUrl: buildProjectChatPath(DEFAULT_PROJECT_ID, inv.url_id || inv.chat_id) };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Error accepting invitation:', error);

    return { success: false, error: 'Failed to accept invitation' };
  } finally {
    client.release();
  }
}

export async function acceptInvitationByTokenPostgres(token: string, userId: string, userEmail: string) {
  return acceptChatInvitation({ by: 'token', token }, userId, userEmail);
}

/** For a signed-in invitee acting on their own notification list — no token involved. */
export async function acceptInvitationByIdPostgres(invitationId: string, userId: string, userEmail: string) {
  return acceptChatInvitation({ by: 'id', id: invitationId }, userId, userEmail);
}

/*
 * ============================================================
 * Phase 2: Company (Tenant) Functions
 * ============================================================
 */

/** Defined in workspace-roles.ts so client components can read it without importing this module. */
export type { CompanyRole };
export type AppStatus = 'draft' | 'building' | 'active' | 'sleeping' | 'failed';
export type RuntimeType = 'static' | 'worker' | 'container';

export type Company = {
  id: string;
  name: string;
  slug: string;
  plan: string;
  github_org: string | null;
  owner_user_id: string | null;
  created_at: string;
};

export type CompanyApp = {
  id: string;
  name: string;
  slug: string | null;
  description: string | null;
  status: AppStatus;
  runtime_type: RuntimeType;
  github_repo: string | null;
  deploy_url: string | null;
  last_active_at: string | null;
  created_at: string;
  updated_at: string;
};

export async function createCompanyPostgres(
  name: string,
  slug: string,
  ownerUserId: string,
  githubOrg?: string
): Promise<Company | null> {
  const pool = getPostgresPool();
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    const companyId = crypto.randomUUID();
    const result = await client.query(
      `INSERT INTO companies (id, name, slug, owner_user_id, github_org)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING *`,
      [companyId, name, slug, ownerUserId, githubOrg ?? null]
    );
    await client.query(
      `INSERT INTO company_members (id, company_id, user_id, role)
       VALUES ($1, $2, $3, 'owner')`,
      [crypto.randomUUID(), companyId, ownerUserId]
    );
    await client.query('COMMIT');

    return result.rows[0] ?? null;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      /* ignore */
    }
    console.error('Error creating company:', error);

    return null;
  } finally {
    client.release();
  }
}

export async function getCompanyBySlugPostgres(slug: string): Promise<Company | null> {
  const pool = getPostgresPool();
  const client = await pool.connect();

  try {
    const result = await client.query(`SELECT * FROM companies WHERE slug = $1 LIMIT 1`, [slug]);
    return result.rows[0] ?? null;
  } catch (error) {
    console.error('Error getting company by slug:', error);
    return null;
  } finally {
    client.release();
  }
}

export async function getUserCompaniesPostgres(userId: string): Promise<(Company & { role: CompanyRole })[]> {
  const pool = getPostgresPool();
  const client = await pool.connect();

  try {
    const result = await client.query(
      `SELECT c.*, cm.role
       FROM companies c
       JOIN company_members cm ON c.id = cm.company_id
       WHERE cm.user_id = $1 AND c.deleted_at IS NULL
       ORDER BY c.created_at DESC`,
      [userId]
    );
    return result.rows;
  } catch (error) {
    console.error('Error getting user companies:', error);
    return [];
  } finally {
    client.release();
  }
}

/**
 * A user's role in a workspace, or null if they have none.
 *
 * An archived workspace answers null for everyone. This is the single point every permission gate
 * runs through — prompting, inviting, managing members, resolving the active workspace — so
 * filtering here means an archived workspace stops working everywhere at once, instead of each
 * gate needing its own check and one of them being forgotten.
 */
export async function getCompanyMemberPostgres(
  companyId: string,
  userId: string
): Promise<{ role: CompanyRole } | null> {
  const pool = getPostgresPool();
  const client = await pool.connect();

  try {
    const result = await client.query(
      `SELECT cm.role
         FROM company_members cm
         JOIN companies c ON c.id = cm.company_id
        WHERE cm.company_id = $1 AND cm.user_id = $2 AND c.deleted_at IS NULL
        LIMIT 1`,
      [companyId, userId]
    );
    return result.rows[0] ?? null;
  } catch (error) {
    console.error('Error getting company member:', error);
    return null;
  } finally {
    client.release();
  }
}

/**
 * Invite an email address into a workspace.
 *
 * Deliberately does NOT check the seat cap. Seats are checked when the invitation is accepted
 * (see acceptCompanyInvitationByTokenPostgres), because the cap can be reached between sending
 * and accepting — checking only at send time would let a workspace over-fill.
 */
export async function inviteToCompanyPostgres(params: {
  companyId: string;
  email: string;
  invitedByUserId: string;
  role: CompanyRole;
}): Promise<{ success: boolean; token?: string; error?: string }> {
  const pool = getPostgresPool();
  const client = await pool.connect();
  const normalizedEmail = params.email.trim().toLowerCase();

  try {
    const alreadyMember = await client.query(
      `SELECT 1 FROM company_members cm JOIN users u ON u.id = cm.user_id
        WHERE cm.company_id = $1 AND LOWER(u.email) = $2`,
      [params.companyId, normalizedEmail]
    );

    if (alreadyMember.rows.length > 0) {
      return { success: false, error: 'That person is already in this workspace' };
    }

    const token = crypto.randomBytes(32).toString('hex');

    /*
     * Re-inviting the same address replaces the pending invitation rather than erroring, so a lost
     * email can simply be resent. The previous token stops working, which is the intent.
     */
    await client.query(
      `INSERT INTO company_invitations (id, company_id, email, invited_by_user_id, role, status, token, expires_at)
       VALUES ($1, $2, $3, $4, $5, 'pending', $6, NOW() + INTERVAL '7 days')
       ON CONFLICT (company_id, email) DO UPDATE SET
         role = EXCLUDED.role,
         status = 'pending',
         token = EXCLUDED.token,
         expires_at = EXCLUDED.expires_at,
         invited_by_user_id = EXCLUDED.invited_by_user_id`,
      [
        crypto.randomUUID(),
        params.companyId,
        normalizedEmail,
        params.invitedByUserId,
        params.role,
        // Hash stored; the plaintext goes in the email and is returned once, then unrecoverable.
        hashToken(token),
      ]
    );

    return { success: true, token };
  } catch (error) {
    console.error('Error inviting to company:', error);
    return { success: false, error: 'Could not create the invitation' };
  } finally {
    client.release();
  }
}

/** Pending invitations for a workspace, for the owner's panel. */
export async function listCompanyInvitationsPostgres(
  companyId: string
): Promise<{ id: string; email: string; role: string; expires_at: string }[]> {
  const pool = getPostgresPool();
  const client = await pool.connect();

  try {
    const result = await client.query(
      `SELECT id, email, role, expires_at FROM company_invitations
        WHERE company_id = $1 AND status = 'pending' AND expires_at > NOW()
        ORDER BY created_at DESC`,
      [companyId]
    );

    return result.rows.map((r: any) => ({
      id: r.id,
      email: r.email,
      role: r.role,
      expires_at: r.expires_at instanceof Date ? r.expires_at.toISOString() : String(r.expires_at),
    }));
  } catch (error) {
    console.error('Error listing company invitations:', error);
    return [];
  } finally {
    client.release();
  }
}

export async function revokeCompanyInvitationPostgres(companyId: string, invitationId: string): Promise<boolean> {
  const pool = getPostgresPool();
  const client = await pool.connect();

  try {
    const result = await client.query(`DELETE FROM company_invitations WHERE id = $1 AND company_id = $2`, [
      invitationId,
      companyId,
    ]);
    return (result.rowCount ?? 0) > 0;
  } catch (error) {
    console.error('Error revoking company invitation:', error);
    return false;
  } finally {
    client.release();
  }
}

/**
 * What an invitation is for, so the accept page can name it before anyone commits.
 *
 * Read-only and forgiving: an expired or already-used token returns null rather than an error, and
 * the page treats that as "this link is no longer valid". Returns the invited address so the page
 * can tell someone signed in as the wrong account why it will not work, which is otherwise a
 * confusing dead end.
 */
export async function getCompanyInvitationByTokenPostgres(token: string): Promise<{
  companyName: string;
  invitedEmail: string;
  inviterEmail: string | null;
  role: string;
} | null> {
  const pool = getPostgresPool();
  const client = await pool.connect();

  try {
    const result = await client.query(
      `SELECT c.name AS company_name, ci.email AS invited_email, ci.role, u.email AS inviter_email
         FROM company_invitations ci
         JOIN companies c ON c.id = ci.company_id
         LEFT JOIN users u ON u.id = ci.invited_by_user_id
        WHERE ci.token = $1 AND ci.status = 'pending' AND ci.expires_at > NOW()`,
      [hashToken(token)]
    );

    const row = result.rows[0];

    if (!row) {
      return null;
    }

    return {
      companyName: row.company_name,
      invitedEmail: row.invited_email,
      inviterEmail: row.inviter_email ?? null,
      role: row.role,
    };
  } catch (error) {
    console.error('Error reading company invitation:', error);
    return null;
  } finally {
    client.release();
  }
}

/**
 * Accept a workspace invitation.
 *
 * Seats are counted here, inside the same transaction as the insert and under FOR UPDATE on the
 * company row, mirroring joinCompanyByCodePostgres. Two people accepting the last seat at once
 * would otherwise both succeed.
 */
export async function acceptCompanyInvitationByTokenPostgres(
  token: string,
  userId: string,
  userEmail: string
): Promise<{ success: boolean; companySlug?: string; error?: string }> {
  const pool = getPostgresPool();
  const client = await pool.connect();
  const normalizedEmail = (userEmail || '').trim().toLowerCase();

  try {
    await client.query('BEGIN');

    const invResult = await client.query(
      `SELECT ci.id, ci.company_id, ci.email, ci.role, c.slug, c.seats
         FROM company_invitations ci
         JOIN companies c ON c.id = ci.company_id
        WHERE ci.token = $1 AND ci.status = 'pending' AND ci.expires_at > NOW()
        FOR UPDATE OF c`,
      [hashToken(token)]
    );

    if (invResult.rows.length === 0) {
      await client.query('ROLLBACK');
      return { success: false, error: 'This invitation has expired or already been used' };
    }

    const inv = invResult.rows[0];

    if (inv.email.toLowerCase() !== normalizedEmail) {
      await client.query('ROLLBACK');
      return { success: false, error: 'This invitation was sent to a different email address' };
    }

    const existing = await client.query(`SELECT 1 FROM company_members WHERE company_id = $1 AND user_id = $2`, [
      inv.company_id,
      userId,
    ]);

    if (existing.rows.length > 0) {
      await client.query(`UPDATE company_invitations SET status = 'accepted' WHERE id = $1`, [inv.id]);
      await client.query('COMMIT');

      return { success: true, companySlug: inv.slug };
    }

    /*
     * Seats are only spent by roles that can build, so a viewer never triggers this at all.
     *
     * Both numbers come from the shared helpers rather than being computed here. This previously
     * read `companies.seats` straight off the row — which is 1 until a Stripe webhook writes it,
     * and never does for a team workspace — and counted every member including the owner. A
     * workspace with one owner and a ten-seat plan therefore refused its very first invitation.
     */
    const seatNeeded = consumesSeat(inv.role);
    const seats = seatNeeded ? await getCompanySeatsPostgres(inv.company_id) : 0;
    const memberCount = seatNeeded ? await getCompanyMemberCountPostgres(inv.company_id) : 0;

    if (seatNeeded && memberCount >= seats) {
      await client.query('ROLLBACK');
      return { success: false, error: 'This workspace has no seats left. Ask the owner to upgrade the plan.' };
    }

    await client.query(`INSERT INTO company_members (id, company_id, user_id, role) VALUES ($1, $2, $3, $4)`, [
      crypto.randomUUID(),
      inv.company_id,
      userId,
      inv.role,
    ]);
    await client.query(`UPDATE company_invitations SET status = 'accepted' WHERE id = $1`, [inv.id]);
    await client.query('COMMIT');

    return { success: true, companySlug: inv.slug };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Error accepting company invitation:', error);

    return { success: false, error: 'Could not accept the invitation' };
  } finally {
    client.release();
  }
}

/** Tokens this workspace spent per calendar day, oldest first, for the usage chart. */
export async function getCompanyDailyUsagePostgres(
  companyId: string,
  windowDays = 30
): Promise<{ day: string; tokens: number }[]> {
  const pool = getPostgresPool();
  const client = await pool.connect();

  try {
    const result = await client.query(
      `SELECT to_char(date_trunc('day', created_at), 'YYYY-MM-DD') AS day,
              COALESCE(SUM(total_tokens), 0)::bigint AS tokens
         FROM token_usage
        WHERE company_id = $1 AND created_at >= NOW() - ($2 || ' days')::interval
        GROUP BY 1
        ORDER BY 1 ASC`,
      [companyId, String(windowDays)]
    );

    return result.rows.map((r: any) => ({ day: r.day, tokens: parseInt(String(r.tokens ?? 0), 10) }));
  } catch (error) {
    console.error('Error getting company daily usage:', error);
    return [];
  } finally {
    client.release();
  }
}

/**
 * Tokens spent per project in this workspace.
 *
 * Grouped by chat, not by `projects`: a project row is a per-user container holding all of that
 * member's chats, so grouping by it would collapse every app one person built into a single
 * meaningless line. A chat is what the product calls a project.
 */
export async function getCompanyProjectUsagePostgres(
  companyId: string,
  windowDays = 30
): Promise<{ chatId: string; name: string; urlId: string | null; projectId: string | null; tokens: number }[]> {
  const pool = getPostgresPool();
  const client = await pool.connect();

  try {
    const result = await client.query(
      `SELECT tu.chat_id, c.description, c.url_id, c.project_id,
              COALESCE(SUM(tu.total_tokens), 0)::bigint AS tokens
         FROM token_usage tu
         LEFT JOIN chats c ON c.id = tu.chat_id
        WHERE tu.company_id = $1 AND tu.created_at >= NOW() - ($2 || ' days')::interval
        GROUP BY tu.chat_id, c.description, c.url_id, c.project_id
        ORDER BY tokens DESC
        LIMIT 50`,
      [companyId, String(windowDays)]
    );

    return result.rows.map((r: any) => ({
      chatId: r.chat_id,
      name: r.description?.trim() || 'Untitled project',
      urlId: r.url_id ?? null,
      projectId: r.project_id ?? null,
      tokens: parseInt(String(r.tokens ?? 0), 10),
    }));
  } catch (error) {
    console.error('Error getting company project usage:', error);
    return [];
  } finally {
    client.release();
  }
}

export interface CompanyMemberUsage {
  user_id: string;
  email: string;
  role: CompanyRole;
  joined_at: string;
  /** Tokens this member spent IN THIS WORKSPACE over the window. Never their global usage. */
  tokens_spent: number;
}

/**
 * Workspace members with what each has spent here.
 *
 * A LEFT JOIN rather than a grouped scan of token_usage, so members who have not run anything
 * still appear with zero instead of dropping out of the roster.
 *
 * Note this is spend, not allocation: token_balances is pooled per workspace, so there is no
 * per-member allowance to report — only what each person drew from the shared pool.
 */
export async function getCompanyMemberUsagePostgres(companyId: string, windowDays = 30): Promise<CompanyMemberUsage[]> {
  const pool = getPostgresPool();
  const client = await pool.connect();

  try {
    const result = await client.query(
      `SELECT cm.user_id, u.email, cm.role, cm.joined_at,
              COALESCE(SUM(tu.total_tokens), 0)::bigint AS tokens_spent
         FROM company_members cm
         JOIN users u ON u.id = cm.user_id
         LEFT JOIN token_usage tu
           ON tu.user_id = cm.user_id
          AND tu.company_id = cm.company_id
          AND tu.created_at >= NOW() - ($2 || ' days')::interval
        WHERE cm.company_id = $1
        GROUP BY cm.user_id, u.email, cm.role, cm.joined_at
        ORDER BY tokens_spent DESC, u.email ASC`,
      [companyId, String(windowDays)]
    );

    return result.rows.map((r: any) => ({
      user_id: r.user_id,
      email: r.email,
      role: r.role,
      joined_at: r.joined_at instanceof Date ? r.joined_at.toISOString() : String(r.joined_at),
      tokens_spent: parseInt(String(r.tokens_spent ?? 0), 10),
    }));
  } catch (error) {
    console.error('Error getting company member usage:', error);
    return [];
  } finally {
    client.release();
  }
}

export async function getCompanyMembersPostgres(
  companyId: string
): Promise<{ user_id: string; email: string; role: CompanyRole; joined_at: string }[]> {
  const pool = getPostgresPool();
  const client = await pool.connect();

  try {
    const result = await client.query(
      `SELECT cm.user_id, u.email, cm.role, cm.joined_at
       FROM company_members cm
       JOIN users u ON cm.user_id = u.id
       WHERE cm.company_id = $1
       ORDER BY cm.joined_at ASC`,
      [companyId]
    );
    return result.rows;
  } catch (error) {
    console.error('Error getting company members:', error);
    return [];
  } finally {
    client.release();
  }
}

export async function addCompanyMemberPostgres(companyId: string, userId: string, role: CompanyRole): Promise<boolean> {
  const pool = getPostgresPool();
  const client = await pool.connect();

  try {
    await client.query(
      `INSERT INTO company_members (id, company_id, user_id, role)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (company_id, user_id) DO UPDATE SET role = EXCLUDED.role`,
      [crypto.randomUUID(), companyId, userId, role]
    );
    return true;
  } catch (error) {
    console.error('Error adding company member:', error);
    return false;
  } finally {
    client.release();
  }
}

export async function removeCompanyMemberPostgres(companyId: string, userId: string): Promise<boolean> {
  const pool = getPostgresPool();
  const client = await pool.connect();

  try {
    await client.query(`DELETE FROM company_members WHERE company_id = $1 AND user_id = $2`, [companyId, userId]);
    return true;
  } catch (error) {
    console.error('Error removing company member:', error);
    return false;
  } finally {
    client.release();
  }
}

export async function updateCompanyPostgres(
  companyId: string,
  fields: { name?: string; github_org?: string; plan?: string }
): Promise<boolean> {
  const pool = getPostgresPool();
  const client = await pool.connect();

  try {
    const setClauses: string[] = ['updated_at = CURRENT_TIMESTAMP'];
    const values: unknown[] = [];
    let idx = 1;

    if (fields.name !== undefined) {
      setClauses.push(`name = $${idx++}`);
      values.push(fields.name);
    }

    if (fields.github_org !== undefined) {
      setClauses.push(`github_org = $${idx++}`);
      values.push(fields.github_org);
    }

    if (fields.plan !== undefined) {
      setClauses.push(`plan = $${idx++}`);
      values.push(fields.plan);
    }

    if (values.length === 0) {
      return true;
    }

    values.push(companyId);
    await client.query(`UPDATE companies SET ${setClauses.join(', ')} WHERE id = $${idx}`, values);

    return true;
  } catch (error) {
    console.error('Error updating company:', error);
    return false;
  } finally {
    client.release();
  }
}

/*
 * ============================================================
 * Phase 2: Company App Functions
 * ============================================================
 */

export async function getCompanyAppsPostgres(companyId: string): Promise<CompanyApp[]> {
  const pool = getPostgresPool();
  const client = await pool.connect();

  try {
    const result = await client.query(
      `SELECT id, name, slug, description, status, runtime_type, github_repo,
              deploy_url, last_active_at, created_at, updated_at
       FROM projects
       WHERE company_id = $1 AND is_archived = FALSE
       ORDER BY
         CASE status
           WHEN 'active'   THEN 1
           WHEN 'building' THEN 2
           WHEN 'sleeping' THEN 3
           WHEN 'draft'    THEN 4
           WHEN 'failed'   THEN 5
         END,
         updated_at DESC`,
      [companyId]
    );
    return result.rows;
  } catch (error) {
    console.error('Error getting company apps:', error);
    return [];
  } finally {
    client.release();
  }
}

export async function updateAppStatusPostgres(
  projectId: string,
  status: AppStatus,
  extra?: { deploy_url?: string; github_repo?: string; build_logs?: string }
): Promise<boolean> {
  const pool = getPostgresPool();
  const client = await pool.connect();

  try {
    const setClauses = ['status = $1', 'updated_at = CURRENT_TIMESTAMP'];
    const values: unknown[] = [status];
    let idx = 2;

    if (status === 'active') {
      setClauses.push(`last_active_at = CURRENT_TIMESTAMP`);
    }

    if (extra?.deploy_url) {
      setClauses.push(`deploy_url = $${idx++}`);
      values.push(extra.deploy_url);
    }

    if (extra?.github_repo) {
      setClauses.push(`github_repo = $${idx++}`);
      values.push(extra.github_repo);
    }

    if (extra?.build_logs !== undefined) {
      setClauses.push(`build_logs = $${idx++}`);
      values.push(extra.build_logs);
    }

    values.push(projectId);
    await client.query(`UPDATE projects SET ${setClauses.join(', ')} WHERE id = $${idx}`, values);

    return true;
  } catch (error) {
    console.error('Error updating app status:', error);
    return false;
  } finally {
    client.release();
  }
}

export async function getInactiveAppsPostgres(thresholdMinutes = 15): Promise<{ id: string; company_id: string }[]> {
  const pool = getPostgresPool();
  const client = await pool.connect();

  try {
    const result = await client.query(
      `SELECT id, company_id FROM projects
       WHERE status = 'active'
         AND runtime_type = 'container'
         AND last_active_at < NOW() - ($1 || ' minutes')::INTERVAL`,
      [thresholdMinutes]
    );
    return result.rows;
  } catch (error) {
    console.error('Error getting inactive apps:', error);
    return [];
  } finally {
    client.release();
  }
}

/*
 * ============================================================
 * Phase 2: Audit Log Functions
 * ============================================================
 */

export type AuditAction =
  | 'CREATE_COMPANY'
  | 'UPDATE_COMPANY'
  | 'MEMBER_ADD'
  | 'MEMBER_INVITE'
  | 'MEMBER_REMOVE'
  | 'MEMBER_ROLE_CHANGE'
  | 'CREATE_APP'
  | 'DELETE_APP'
  | 'BUILD'
  | 'DEPLOY'
  | 'PUSH_CODE'
  | 'WAKE'
  | 'SLEEP'
  | 'ARCHIVE_WORKSPACE'
  | 'LEAVE_WORKSPACE';

export async function addAuditLogPostgres(params: {
  companyId: string;
  actorId: string;
  projectId?: string | null;
  action: AuditAction;
  payload?: Record<string, unknown>;
  ipAddress?: string | null;
}): Promise<boolean> {
  const pool = getPostgresPool();
  const client = await pool.connect();

  try {
    await client.query(
      `INSERT INTO audit_logs (id, company_id, actor_id, project_id, action, payload, ip_address)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        crypto.randomUUID(),
        params.companyId,
        params.actorId,
        params.projectId ?? null,
        params.action,
        params.payload ? JSON.stringify(params.payload) : null,
        params.ipAddress ?? null,
      ]
    );
    return true;
  } catch (error) {
    console.error('Error adding audit log:', error);
    return false;
  } finally {
    client.release();
  }
}

export async function getAuditLogsPostgres(
  companyId: string,
  limit = 50
): Promise<
  {
    id: string;
    actor_email: string;
    project_name: string | null;
    action: string;
    payload: unknown;
    created_at: string;
  }[]
> {
  const pool = getPostgresPool();
  const client = await pool.connect();

  try {
    const result = await client.query(
      `SELECT al.id, u.email as actor_email, p.name as project_name,
              al.action, al.payload, al.created_at
       FROM audit_logs al
       LEFT JOIN users u ON al.actor_id = u.id
       LEFT JOIN projects p ON al.project_id = p.id
       WHERE al.company_id = $1
       ORDER BY al.created_at DESC
       LIMIT $2`,
      [companyId, limit]
    );
    return result.rows;
  } catch (error) {
    console.error('Error getting audit logs:', error);
    return [];
  } finally {
    client.release();
  }
}

/*
 * ============================================================================
 * Codebase snapshot persistence — ported from feat/persistence-architecture-v2.
 * Model-agnostic (operates on codebase_versions/codebase_blobs/app_tables +
 * chats.user_id/chat_id, all present in the EulerOS schema). Tables live in schema.sql.
 * ============================================================================
 */

/*
 * Day 20 — lazy, self-contained schema ensure for the codebase-version path.
 * saveCodebaseVersionPostgres uses getPostgresPool(), which (unlike getPostgresDatabase() in
 * database.ts) does NOT run createPostgresTables(). On prod, createPostgresTables() is also
 * fire-and-forget AND throws before reaching the change_summary ALTER (the project_id FK
 * migration at ~line 369-383 aborts on orphan chats), so the change_summary column never got
 * added → every version save 500'd with "column change_summary does not exist".
 *
 * This makes version saves self-sufficient: it idempotently creates the two tables, the
 * change_summary column, and the indexes once per process, on the SAME pool the version save
 * uses. Gated by a module flag so it runs effectively once. All statements are IF NOT EXISTS.
 */
let codebaseSchemaEnsured = false;

async function ensureCodebaseVersionSchema(): Promise<void> {
  if (codebaseSchemaEnsured) {
    return;
  }

  codebaseSchemaEnsured = true; // set first so a concurrent call doesn't re-run DDL

  try {
    const p = getPostgresPool();

    await p.query(`
      CREATE TABLE IF NOT EXISTS codebase_versions (
        id SERIAL PRIMARY KEY,
        chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        version_number INTEGER NOT NULL,
        is_latest BOOLEAN NOT NULL DEFAULT false,
        manifest JSONB NOT NULL,
        description TEXT,
        file_count INTEGER NOT NULL DEFAULT 0,
        total_bytes INTEGER NOT NULL DEFAULT 0,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
        UNIQUE(chat_id, version_number)
      )
    `);
    await p.query(
      'CREATE UNIQUE INDEX IF NOT EXISTS idx_versions_latest_per_chat ON codebase_versions(chat_id) WHERE is_latest = true'
    );
    await p.query(
      'CREATE INDEX IF NOT EXISTS idx_versions_chat_latest ON codebase_versions(chat_id, version_number DESC)'
    );
    await p.query(
      'CREATE INDEX IF NOT EXISTS idx_versions_chat_created ON codebase_versions(chat_id, created_at DESC)'
    );
    // Day 19 column — idempotent on existing DBs; this is the line createPostgresTables was missing.
    await p.query('ALTER TABLE codebase_versions ADD COLUMN IF NOT EXISTS change_summary TEXT');
    await p.query('ALTER TABLE codebase_versions ADD COLUMN IF NOT EXISTS message_id TEXT');

    await p.query(`
      CREATE TABLE IF NOT EXISTS codebase_blobs (
        sha256 TEXT PRIMARY KEY,
        size_bytes INTEGER NOT NULL,
        compressed_size_bytes INTEGER,
        r2_key TEXT NOT NULL,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
        ref_count INTEGER NOT NULL DEFAULT 1
      )
    `);
    await p.query('CREATE INDEX IF NOT EXISTS idx_blobs_ref_count ON codebase_blobs(ref_count) WHERE ref_count > 0');
  } catch (error) {
    /*
     * Reset so a future save retries; never block the version save on a migration failure
     * (the optimistic client cache keeps edits safe regardless).
     */
    codebaseSchemaEnsured = false;
    console.error('ensureCodebaseVersionSchema failed (will retry next save):', error);
  }
}

/*
 * Day 20 — same hazard class as ensureCodebaseVersionSchema, for the self-hosted runtime
 * app-data layer. The data-provision routes (api.data.*, api.import-data) query/insert
 * `app_tables` via getPostgresPool(), which never runs createPostgresTables(); and
 * createPostgresTables() throws before reaching the app_tables CREATE (~line 662) on prod
 * (the project_id FK migration aborts on orphan chats). So `app_tables` may not exist on a
 * cold/partially-migrated DB → every data route 500s with "relation app_tables does not exist".
 * This idempotently ensures the registry table + indexes once per process, on the same pool.
 */
let appTablesSchemaEnsured = false;

export async function ensureAppTablesSchema(): Promise<void> {
  if (appTablesSchemaEnsured) {
    return;
  }

  appTablesSchemaEnsured = true;

  try {
    const p = getPostgresPool();

    await p.query(`
      CREATE TABLE IF NOT EXISTS app_tables (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
        schema_name TEXT NOT NULL,
        table_name TEXT NOT NULL,
        logical_name TEXT NOT NULL,
        columns JSONB NOT NULL DEFAULT '[]'::jsonb,
        row_count INTEGER NOT NULL DEFAULT 0,
        source TEXT,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
        UNIQUE(schema_name, table_name),
        UNIQUE(chat_id, logical_name)
      )
    `);
    /*
     * The CREATE above is the original shape and cannot add columns to a table that already
     * exists, so the later additions are applied separately — mirroring schema.sql. Without them a
     * database provisioned only by this function lacks category/workspace_id, which the data routes
     * both read and write, and every one of them fails on a column that isn't there.
     */
    await p.query('ALTER TABLE app_tables ADD COLUMN IF NOT EXISTS category TEXT');
    await p.query(`ALTER TABLE app_tables ADD COLUMN IF NOT EXISTS workspace_type TEXT NOT NULL DEFAULT 'personal'`);
    await p.query('ALTER TABLE app_tables ADD COLUMN IF NOT EXISTS workspace_id TEXT');

    await p.query('CREATE INDEX IF NOT EXISTS idx_app_tables_user ON app_tables(user_id)');
    await p.query('CREATE INDEX IF NOT EXISTS idx_app_tables_chat ON app_tables(chat_id)');

    // Covers the master-table reuse lookup; see schema.sql.
    await p.query(
      'CREATE INDEX IF NOT EXISTS idx_app_tables_workspace_logical ON app_tables(workspace_id, logical_name)'
    );
  } catch (error) {
    appTablesSchemaEnsured = false;
    console.error('ensureAppTablesSchema failed (will retry next call):', error);
  }
}

export async function saveCodebaseVersionPostgres(params: {
  chatId: string;
  userId: string;
  manifest: Record<string, string>; // path -> sha256
  blobSizes: Record<string, number>; // sha256 -> size_bytes
  description?: string;
  /** Day 17 — chat message this version was saved after (null for manual IDE-edit saves). */
  messageId?: string;
  /**
   * Day 19 — optional client-supplied label (the triggering user prompt, truncated) that
   * overrides the chat-title description for AI turns. When absent the caller-supplied
   * description (or a server-computed diff summary) is used.
   */
  label?: string;
  /** Day 19 — compact added/modified/removed summary to show on the history metadata line. */
  changeSummary?: string;
}): Promise<number> {
  const { chatId, userId, manifest, blobSizes, messageId, label, changeSummary: clientChangeSummary } = params;
  const { fileCount, totalBytes, hashes } = computeVersionMeta(manifest, blobSizes);

  /*
   * Day 20 — ensure the codebase-version schema exists on THIS pool before touching it. The
   * version-save path uses getPostgresPool(), which doesn't run createPostgresTables(); this
   * idempotently guarantees the tables + the change_summary column exist (the missing column
   * was causing every save to 500 with "column change_summary does not exist").
   */
  await ensureCodebaseVersionSchema();

  const pool = getPostgresPool();
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    // 1. Serialize concurrent saves for this chat (the lock the whole design hinges on).
    await client.query('SELECT 1 FROM chats WHERE id = $1 FOR UPDATE', [chatId]);

    /*
     * Day 19 — Fix A: no-op guard. Load the current is_latest manifest and deep-compare it to
     * the incoming manifest. If IDENTICAL, this turn changed no files (e.g. a question-only
     * assistant response). Skip the insert + ref_count bump entirely, but update the latest
     * version's message_id so rewind-to-latest stays exact (OPEN DECISION #2 = skip-but-update).
     * Race-safe: the FOR UPDATE lock above already serializes concurrent saves.
     *
     * Day 20 — the SELECT reads only version_number + manifest (NOT change_summary): the guard
     * recomputes the summary from the manifest via diffSummaryFor, so it must not depend on the
     * change_summary column existing.
     */
    const latestRes = await client.query(
      'SELECT version_number, manifest FROM codebase_versions WHERE chat_id = $1 AND is_latest = true LIMIT 1',
      [chatId]
    );

    if (latestRes.rows.length > 0) {
      const latestRow = latestRes.rows[0];
      const latestManifest =
        typeof latestRow.manifest === 'string' ? JSON.parse(latestRow.manifest) : latestRow.manifest;
      const diff = diffManifests(latestManifest, manifest);

      if (!diff.changed) {
        // No file change — update message_id (if provided) so rewind mapping stays current.
        if (messageId) {
          await client.query('UPDATE codebase_versions SET message_id = $1 WHERE chat_id = $2 AND is_latest = true', [
            messageId,
            chatId,
          ]);
        }

        await client.query('COMMIT');

        return Number(latestRow.version_number);
      }
    }

    /*
     * Resolve the stored per-version description (Fix B): prefer the client label, else the
     * caller-supplied description, else a server-computed diff summary as a last resort. This
     * decouples version names from the chat title.
     */
    const serverChangeSummary = clientChangeSummary ?? diffSummaryFor(latestRes.rows[0]?.manifest, manifest);
    const storedDescription = label ?? params.description ?? serverChangeSummary;

    // 2. Next version number for this chat.
    const versionRes = await client.query(
      'SELECT COALESCE(MAX(version_number), 0) + 1 AS next FROM codebase_versions WHERE chat_id = $1',
      [chatId]
    );
    const versionNumber = Number(versionRes.rows[0].next);

    // 3. Demote the current latest, then 4. insert the new version as latest.
    await client.query('UPDATE codebase_versions SET is_latest = false WHERE chat_id = $1 AND is_latest = true', [
      chatId,
    ]);
    await client.query(
      `INSERT INTO codebase_versions
         (chat_id, user_id, version_number, is_latest, manifest, description, file_count, total_bytes, message_id, change_summary)
       VALUES ($1, $2, $3, true, $4::jsonb, $5, $6, $7, $8, $9)`,
      [
        chatId,
        userId,
        versionNumber,
        JSON.stringify(manifest),
        storedDescription ?? null,
        fileCount,
        totalBytes,
        messageId ?? null,
        serverChangeSummary ?? null,
      ]
    );

    if (hashes.length > 0) {
      // 5. Bump ref_count for blobs that already exist.
      await client.query('UPDATE codebase_blobs SET ref_count = ref_count + 1 WHERE sha256 = ANY($1)', [hashes]);

      // 6. Insert any new blobs (ref_count defaults to 1); existing rows are no-ops.
      const valuesSql: string[] = [];
      const args: unknown[] = [];
      let i = 1;

      for (const sha of hashes) {
        valuesSql.push(`($${i++}, $${i++}, $${i++})`);
        args.push(sha, blobSizes[sha] ?? 0, keyForHash(sha));
      }

      await client.query(
        `INSERT INTO codebase_blobs (sha256, size_bytes, r2_key)
         VALUES ${valuesSql.join(', ')}
         ON CONFLICT (sha256) DO NOTHING`,
        args
      );
    }

    await client.query('COMMIT');

    return versionNumber;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Day 19 — compute a compact change-summary from the previous latest manifest (raw jsonb row
 * value, may be string or already-parsed object) and the incoming manifest. When there is no
 * prior version (the very first save of a chat), diff against an empty manifest so the first
 * version is named "Added <files> (+N)" rather than getting no summary.
 */
function diffSummaryFor(previousManifestRaw: unknown, newManifest: Record<string, string>): string {
  if (previousManifestRaw === undefined || previousManifestRaw === null) {
    return diffManifests({}, newManifest).summary;
  }

  const previous = typeof previousManifestRaw === 'string' ? JSON.parse(previousManifestRaw) : previousManifestRaw;

  return diffManifests(previous, newManifest).summary;
}

/**
 * Fetch the latest codebase version's manifest for a chat (read-only).
 * Returns null when the chat has no saved version yet. Source: ARCHITECTURE-v2.md:411-413 (Day 7).
 */
export async function getLatestCodebaseVersionPostgres(
  chatId: string
): Promise<{ versionNumber: number; manifest: Record<string, string> } | null> {
  const pool = getPostgresPool();
  const result = await pool.query(
    'SELECT version_number, manifest FROM codebase_versions WHERE chat_id = $1 AND is_latest = true LIMIT 1',
    [chatId]
  );

  if (result.rows.length === 0) {
    return null;
  }

  const row = result.rows[0];
  const manifest = typeof row.manifest === 'string' ? JSON.parse(row.manifest) : row.manifest;

  return { versionNumber: Number(row.version_number), manifest };
}

/**
 * Day 18 — garbage collection (ARCHITECTURE-v2.md:504-526), one transaction:
 *   1. delete non-latest versions beyond the retention window (keep `retainPerChat` per chat),
 *   2. decrement ref_count once per deleted version per referenced blob,
 *   3. delete blob rows whose ref_count dropped to <= 0.
 * Returns the deleted versions count and the ORPHANED blob hashes — the caller deletes those
 * keys from object storage AFTER commit (a stray object in OBS is harmless; a dangling DB row
 * pointing at a deleted object is not, hence DB-first ordering).
 * `dryRun` executes everything and ROLLS BACK, returning what WOULD happen — the plan's
 * mandatory first-run mode (Step 18.5: never enable real deletion until a dry run is sane).
 */
export async function gcCodebaseVersionsPostgres(options: {
  retainPerChat?: number;
  dryRun: boolean;
}): Promise<{ versionsDeleted: number; blobsDeleted: number; orphanHashes: string[] }> {
  const retain = options.retainPerChat ?? 30;
  const pool = getPostgresPool();
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    /*
     * 1. Delete versions beyond retention (never the latest), returning manifests so we know
     *    which blob refs to release.
     */
    const deleted = await client.query(
      `DELETE FROM codebase_versions
       WHERE id IN (
         SELECT id FROM (
           SELECT id, ROW_NUMBER() OVER (PARTITION BY chat_id ORDER BY version_number DESC) AS rn
           FROM codebase_versions
           WHERE is_latest = false
         ) ranked
         WHERE rn > $1
       )
       RETURNING manifest`,
      [retain]
    );

    /*
     * 2. Decrement ref_count once per deleted version per referenced blob (mirrors the +1 per
     *    version applied on save/rollback).
     */
    const decrements = new Map<string, number>();

    for (const row of deleted.rows) {
      const manifest: Record<string, string> =
        typeof row.manifest === 'string' ? JSON.parse(row.manifest) : row.manifest;

      for (const sha of new Set(Object.values(manifest))) {
        decrements.set(sha, (decrements.get(sha) ?? 0) + 1);
      }
    }

    for (const [sha, count] of decrements) {
      await client.query('UPDATE codebase_blobs SET ref_count = ref_count - $2 WHERE sha256 = $1', [sha, count]);
    }

    // 3. Remove unreferenced blob rows; their hashes go back to the caller for OBS deletion.
    const orphans = await client.query('DELETE FROM codebase_blobs WHERE ref_count <= 0 RETURNING sha256');

    if (options.dryRun) {
      await client.query('ROLLBACK');
    } else {
      await client.query('COMMIT');
    }

    return {
      versionsDeleted: deleted.rowCount ?? 0,
      blobsDeleted: orphans.rowCount ?? 0,
      orphanHashes: orphans.rows.map(r => r.sha256 as string),
    };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Day 16 — transactional rollback: restore version N by APPENDING a copy of its manifest as
 * the new latest version (never mutating history — you can roll back from a rollback, and
 * nothing is ever deleted; ARCHITECTURE-v2.md:497). Blobs are shared, so only ref_counts are
 * bumped. Same FOR UPDATE lock as saveCodebaseVersionPostgres so a concurrent save and
 * rollback serialize instead of corrupting is_latest.
 * Source: ARCHITECTURE-v2.md:461-494 (spec SQL reuses $2 for userId AND version; split here).
 * Returns the new version number, or null when the target version does not exist.
 */
export async function rollbackCodebaseVersionPostgres(
  chatId: string,
  userId: string,
  targetVersion: number
): Promise<number | null> {
  const pool = getPostgresPool();
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    // Lock for race safety (serializes with saves and other rollbacks on this chat).
    await client.query('SELECT 1 FROM chats WHERE id = $1 FOR UPDATE', [chatId]);

    // Target must exist (also snapshots its manifest for the ref_count bump below).
    const target = await client.query(
      'SELECT manifest, file_count, total_bytes FROM codebase_versions WHERE chat_id = $1 AND version_number = $2',
      [chatId, targetVersion]
    );

    if (target.rows.length === 0) {
      await client.query('ROLLBACK');
      return null;
    }

    // Unmark current latest.
    await client.query('UPDATE codebase_versions SET is_latest = false WHERE chat_id = $1 AND is_latest = true', [
      chatId,
    ]);

    // Append a copy of the old manifest as the new max version (blobs shared, not copied).
    const inserted = await client.query(
      `INSERT INTO codebase_versions
         (chat_id, user_id, version_number, is_latest, manifest, description, file_count, total_bytes)
       SELECT chat_id, $3,
         (SELECT COALESCE(MAX(version_number), 0) + 1 FROM codebase_versions WHERE chat_id = $1),
         true, manifest,
         'Rollback to v' || version_number,
         file_count, total_bytes
       FROM codebase_versions
       WHERE chat_id = $1 AND version_number = $2
       RETURNING version_number`,
      [chatId, targetVersion, userId]
    );

    /*
     * Bump ref_count on every blob the restored version references (once per blob — the
     * IN(subquery) form updates each matching row a single time, matching the save path's
     * one-bump-per-version semantics).
     */
    await client.query(
      `UPDATE codebase_blobs SET ref_count = ref_count + 1
       WHERE sha256 IN (
         SELECT value FROM jsonb_each_text(
           (SELECT manifest FROM codebase_versions WHERE chat_id = $1 AND version_number = $2)
         )
       )`,
      [chatId, targetVersion]
    );

    await client.query('COMMIT');

    return Number(inserted.rows[0].version_number);
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Day 15 — list a chat's version history (metadata only, no manifests; newest 50 rows).
 * Powers GET /api/chats/:id/versions for the history panel (Days 16-17). Ownership is checked
 * by the calling route via getChatByIdPostgres, same as the latest-version endpoint.
 * Source: ARCHITECTURE-v2.md:450-458; IMPLEMENTATION-PLAN Day 15.
 */
export async function listCodebaseVersionsPostgres(chatId: string): Promise<
  {
    versionNumber: number;
    description: string | null;
    fileCount: number;
    totalBytes: number;
    isLatest: boolean;
    messageId: string | null;
    changeSummary: string | null;
    createdAt: string;
  }[]
> {
  const pool = getPostgresPool();
  const result = await pool.query(
    `SELECT version_number, description, file_count, total_bytes, is_latest, message_id, change_summary, created_at
     FROM codebase_versions
     WHERE chat_id = $1
     ORDER BY version_number DESC
     LIMIT 50`,
    [chatId]
  );

  return result.rows.map(row => ({
    versionNumber: Number(row.version_number),
    description: row.description ?? null,
    fileCount: Number(row.file_count),
    totalBytes: Number(row.total_bytes),
    isLatest: Boolean(row.is_latest),
    messageId: row.message_id ?? null,
    changeSummary: row.change_summary ?? null,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
  }));
}

/**
 * Day 17 — fetch one specific version's manifest (for restoring the codebase state mapped to
 * a chat message, or previewing an old version). Read-only sibling of
 * getLatestCodebaseVersionPostgres. Returns null when the version does not exist.
 */
export async function getCodebaseVersionPostgres(
  chatId: string,
  versionNumber: number
): Promise<{ versionNumber: number; manifest: Record<string, string> } | null> {
  const pool = getPostgresPool();
  const result = await pool.query(
    'SELECT version_number, manifest FROM codebase_versions WHERE chat_id = $1 AND version_number = $2 LIMIT 1',
    [chatId, versionNumber]
  );

  if (result.rows.length === 0) {
    return null;
  }

  const row = result.rows[0];
  const manifest = typeof row.manifest === 'string' ? JSON.parse(row.manifest) : row.manifest;

  return { versionNumber: Number(row.version_number), manifest };
}

export async function checkRateLimitPostgres(
  key: string,
  endpoint: string,
  maxAttempts: number,
  windowSeconds: number
): Promise<{ allowed: boolean; retryAfterSeconds?: number }> {
  const pool = getPostgresPool();
  const client = await pool.connect();

  try {
    const now = new Date();

    await client.query('BEGIN');

    const existing = await client.query(
      `SELECT attempts, first_attempt FROM rate_limits WHERE ip_address = $1 AND endpoint = $2 FOR UPDATE`,
      [key, endpoint]
    );

    if (existing.rows.length === 0) {
      await client.query(
        `INSERT INTO rate_limits (id, ip_address, endpoint, attempts, first_attempt, last_attempt)
         VALUES (gen_random_uuid()::text, $1, $2, 1, $3, $3)`,
        [key, endpoint, now]
      );
      await client.query('COMMIT');

      return { allowed: true };
    }

    const row = existing.rows[0];
    const firstAttempt = new Date(row.first_attempt);
    const elapsed = (now.getTime() - firstAttempt.getTime()) / 1000;

    if (elapsed > windowSeconds) {
      await client.query(
        `UPDATE rate_limits SET attempts = 1, first_attempt = $1, last_attempt = $1 WHERE ip_address = $2 AND endpoint = $3`,
        [now, key, endpoint]
      );
      await client.query('COMMIT');

      return { allowed: true };
    }

    if (row.attempts >= maxAttempts) {
      await client.query('COMMIT');

      const retryAfterSeconds = Math.ceil(windowSeconds - elapsed);

      return { allowed: false, retryAfterSeconds };
    }

    await client.query(
      `UPDATE rate_limits SET attempts = attempts + 1, last_attempt = $1 WHERE ip_address = $2 AND endpoint = $3`,
      [now, key, endpoint]
    );
    await client.query('COMMIT');

    return { allowed: true };
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

/**
 * Forget a rate-limit counter, called when the attempt it was guarding succeeded.
 *
 * checkRateLimit counts every call, not only failures, so without this a legitimate person
 * logging in and out a few times would exhaust their own allowance. Clearing on success means
 * the counter only ever accumulates consecutive failures, which is what it is for.
 */
export async function clearRateLimitPostgres(key: string, endpoint: string): Promise<void> {
  const pool = getPostgresPool();
  const client = await pool.connect();

  try {
    await client.query('DELETE FROM rate_limits WHERE ip_address = $1 AND endpoint = $2', [key, endpoint]);
  } catch (error) {
    // Never let this fail the request it follows — the attempt already succeeded.
    console.error('Error clearing rate limit:', error);
  } finally {
    client.release();
  }
}

/*
 * ============================================================
 * Company Invite Codes (B2B Phase 2)
 * ============================================================
 */

const INVITE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function generateInviteCode(length = 8): string {
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  return Array.from(bytes, b => INVITE_ALPHABET[b % INVITE_ALPHABET.length]).join('');
}

export interface InviteCodeRow {
  id: string;
  company_id: string;
  code: string;
  created_by: string;
  created_at: string;
  expires_at: string | null;
  max_uses: number | null;
  used_count: number;
  is_active: boolean;
}

export async function createCompanyInviteCodePostgres(
  companyId: string,
  createdBy: string,
  maxUses?: number,
  expiresInDays?: number
): Promise<InviteCodeRow | null> {
  const pool = getPostgresPool();
  const client = await pool.connect();

  try {
    const id = crypto.randomUUID();
    const code = generateInviteCode();
    const expiresAt = expiresInDays ? new Date(Date.now() + expiresInDays * 86400000).toISOString() : null;

    const result = await client.query(
      `INSERT INTO company_invite_codes (id, company_id, code, created_by, expires_at, max_uses)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id, company_id, code, created_by, created_at, expires_at, max_uses, used_count, is_active`,
      [id, companyId, code, createdBy, expiresAt, maxUses ?? null]
    );

    return result.rows[0] ?? null;
  } catch (error) {
    console.error('Error creating invite code:', error);
    return null;
  } finally {
    client.release();
  }
}

export async function listCompanyInviteCodesPostgres(companyId: string): Promise<InviteCodeRow[]> {
  const pool = getPostgresPool();
  const client = await pool.connect();

  try {
    const result = await client.query(
      `SELECT id, company_id, code, created_by, created_at, expires_at, max_uses, used_count, is_active
       FROM company_invite_codes
       WHERE company_id = $1
       ORDER BY created_at DESC`,
      [companyId]
    );

    return result.rows;
  } catch (error) {
    console.error('Error listing invite codes:', error);
    return [];
  } finally {
    client.release();
  }
}

export async function deactivateCompanyInviteCodePostgres(codeId: string, companyId: string): Promise<boolean> {
  const pool = getPostgresPool();
  const client = await pool.connect();

  try {
    const result = await client.query(
      `UPDATE company_invite_codes SET is_active = FALSE WHERE id = $1 AND company_id = $2`,
      [codeId, companyId]
    );

    return (result.rowCount ?? 0) > 0;
  } catch (error) {
    console.error('Error deactivating invite code:', error);
    return false;
  } finally {
    client.release();
  }
}

export async function joinCompanyByCodePostgres(
  code: string,
  userId: string
): Promise<{ company: { id: string; name: string; slug: string }; alreadyMember: boolean } | null> {
  const pool = getPostgresPool();
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    const codeResult = await client.query(
      `SELECT ic.id, ic.company_id, ic.expires_at, ic.max_uses, ic.used_count, ic.is_active,
              c.name, c.slug
       FROM company_invite_codes ic
       JOIN companies c ON c.id = ic.company_id
       WHERE ic.code = $1
       FOR UPDATE`,
      [code.toUpperCase()]
    );

    const row = codeResult.rows[0];

    if (!row || !row.is_active) {
      await client.query('ROLLBACK');
      return null;
    }

    if (row.expires_at && new Date(row.expires_at) < new Date()) {
      await client.query('ROLLBACK');
      return null;
    }

    if (row.max_uses !== null && row.used_count >= row.max_uses) {
      await client.query('ROLLBACK');
      return null;
    }

    const existing = await client.query(`SELECT 1 FROM company_members WHERE company_id = $1 AND user_id = $2`, [
      row.company_id,
      userId,
    ]);

    if (existing.rowCount && existing.rowCount > 0) {
      await client.query('COMMIT');
      return { company: { id: row.company_id, name: row.name, slug: row.slug }, alreadyMember: true };
    }

    const seats = await getCompanySeatsPostgres(row.company_id);
    const memberCount = await getCompanyMemberCountPostgres(row.company_id);

    if (memberCount >= seats) {
      await client.query('ROLLBACK');
      return null;
    }

    /*
     * Editor: a shared code says nothing about who is redeeming it, so it grants the ability to
     * build and nothing over other people. An owner can promote afterwards.
     */
    await client.query(`INSERT INTO company_members (id, company_id, user_id, role) VALUES ($1, $2, $3, 'editor')`, [
      crypto.randomUUID(),
      row.company_id,
      userId,
    ]);

    await client.query(`UPDATE company_invite_codes SET used_count = used_count + 1 WHERE id = $1`, [row.id]);

    await client.query('COMMIT');

    return { company: { id: row.company_id, name: row.name, slug: row.slug }, alreadyMember: false };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Error joining company by code:', error);

    return null;
  } finally {
    client.release();
  }
}

export async function getInviteCodeInfoPostgres(
  code: string
): Promise<{ companyName: string; companySlug: string; isValid: boolean; reason?: string } | null> {
  const pool = getPostgresPool();
  const client = await pool.connect();

  try {
    const result = await client.query(
      `SELECT ic.is_active, ic.expires_at, ic.max_uses, ic.used_count,
              c.name, c.slug
       FROM company_invite_codes ic
       JOIN companies c ON c.id = ic.company_id
       WHERE ic.code = $1`,
      [code.toUpperCase()]
    );

    const row = result.rows[0];

    if (!row) {
      return null;
    }

    let isValid = true;
    let reason: string | undefined;

    if (!row.is_active) {
      isValid = false;
      reason = 'This invite code has been deactivated.';
    } else if (row.expires_at && new Date(row.expires_at) < new Date()) {
      isValid = false;
      reason = 'This invite code has expired.';
    } else if (row.max_uses !== null && row.used_count >= row.max_uses) {
      isValid = false;
      reason = 'This invite code has reached its usage limit.';
    }

    return {
      companyName: row.name,
      companySlug: row.slug,
      isValid,
      reason,
    };
  } catch (error) {
    console.error('Error getting invite code info:', error);
    return null;
  } finally {
    client.release();
  }
}

export interface UserTableEntry {
  id: string;
  table_name: string;
  logical_name: string;
  schema_name: string;
  row_count: number;
  category: string | null;
  workspace_type: string;
  created_at: string;
  project_name: string | null;
  chat_url_id: string | null;
  project_id: string | null;
  creator_email: string | null;
}

export async function getAllUserTablesPostgres(userId: string, companyId?: string): Promise<UserTableEntry[]> {
  const pool = getPostgresPool();
  const client = await pool.connect();

  try {
    const isPersonal = !companyId || companyId === personalCompanyId(userId);

    const result = await client.query(
      `SELECT t.id, t.table_name, t.logical_name, t.schema_name, t.row_count,
              t.category, t.workspace_type, t.created_at,
              c.description AS project_name, c.url_id AS chat_url_id, c.project_id,
              u.email AS creator_email
       FROM app_tables t
       JOIN chats c ON c.id = t.chat_id
       LEFT JOIN users u ON u.id = t.user_id
       WHERE ${
         isPersonal ? '(t.workspace_id = $1 OR (t.workspace_id IS NULL AND t.user_id = $1))' : 't.workspace_id = $2'
       }
       ORDER BY c.updated_at DESC, t.logical_name ASC`,
      isPersonal ? [userId] : [userId, companyId]
    );

    return result.rows;
  } catch (error) {
    console.error('Error fetching all user tables:', error);
    return [];
  } finally {
    client.release();
  }
}

/*
 * App deployments (deployment plan step 1.3). `chatIdOrUrlId` accepts either form, because the
 * client's chat id can be the url_id. Both helpers swallow errors: a failed lookup or save must
 * never fail a deploy, it only falls back to creating a new site as before.
 */
export async function getAppDeploymentSiteIdPostgres(
  chatIdOrUrlId: string,
  userId: string,
  provider: string
): Promise<string | null> {
  const pool = getPostgresPool();
  const client = await pool.connect();

  try {
    const result = await client.query(
      `SELECT d.site_id
       FROM app_deployments d
       JOIN chats c ON c.id = d.chat_id
       WHERE (c.id = $1 OR c.url_id = $1) AND d.user_id = $2 AND d.provider = $3
       LIMIT 1`,
      [chatIdOrUrlId, userId, provider]
    );

    return result.rows[0]?.site_id ?? null;
  } catch (error) {
    console.error('Error reading app deployment:', error);
    return null;
  } finally {
    client.release();
  }
}

export async function saveAppDeploymentPostgres(params: {
  chatIdOrUrlId: string;
  userId: string;
  provider: string;
  siteId: string;
  url?: string | null;
}): Promise<boolean> {
  const pool = getPostgresPool();
  const client = await pool.connect();

  try {
    const result = await client.query(
      `INSERT INTO app_deployments (id, chat_id, user_id, provider, site_id, url)
       SELECT $1, c.id, $3, $4, $5, $6
       FROM chats c
       WHERE c.id = $2 OR c.url_id = $2
       LIMIT 1
       ON CONFLICT (chat_id, user_id, provider)
       DO UPDATE SET site_id = EXCLUDED.site_id, url = EXCLUDED.url, updated_at = CURRENT_TIMESTAMP`,
      [crypto.randomUUID(), params.chatIdOrUrlId, params.userId, params.provider, params.siteId, params.url ?? null]
    );

    return (result.rowCount ?? 0) > 0;
  } catch (error) {
    console.error('Error saving app deployment:', error);
    return false;
  } finally {
    client.release();
  }
}
