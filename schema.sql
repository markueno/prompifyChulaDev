-- Prompify database schema — SINGLE SOURCE OF TRUTH.
--
-- This file defines every table, index, and seed row. It is applied two ways,
-- and is safe to run repeatedly (every statement is idempotent: CREATE ...
-- IF NOT EXISTS / INSERT ... ON CONFLICT):
--   1. The Postgres container runs it on a fresh volume
--      (mounted at /docker-entrypoint-initdb.d/schema.sql).
--   2. The app runs it on every startup (inlined via Vite `?raw` import in
--      app/lib/database-postgresql.ts -> createPostgresTables()).
--
-- To change the schema: edit THIS file only. Because changes are applied via
-- CREATE TABLE IF NOT EXISTS, adding a column to an existing table will NOT be
-- picked up automatically on a database that already has data — for that you
-- need an explicit ALTER (a migration). On a fresh volume this file is enough.
--
-- Role/database creation is handled by the Postgres image via POSTGRES_USER /
-- POSTGRES_DB / POSTGRES_PASSWORD env vars (see docker-compose), so no CREATE
-- ROLE / GRANT bootstrap lives here.

-- ============================================================
-- Core auth
-- ============================================================

CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    email TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    is_verified BOOLEAN DEFAULT FALSE,
    is_moderator BOOLEAN DEFAULT FALSE,
    /*
     * Platform superadmin. Deliberately separate from is_moderator: moderators already get a
     * broad data bypass in the chat/project queries, and the admin console can grant tokens,
     * change tiers and delete accounts. Grant it only by direct SQL — there is no UI to promote,
     * so a compromised console cannot mint more admins.
     */
    is_superadmin BOOLEAN NOT NULL DEFAULT FALSE,
    token_approved BOOLEAN NOT NULL DEFAULT TRUE,
    verification_token TEXT,
    verification_expires TIMESTAMP,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    last_login TIMESTAMP,
    login_attempts INTEGER DEFAULT 0,
    locked_until TIMESTAMP,
    reset_token TEXT,
    reset_expires TIMESTAMP
);

/*
 * The CREATE TABLE above only runs on a fresh database — on an existing one it is a no-op, so a
 * new column has to be added explicitly. Idempotent, like every statement in this file.
 */
ALTER TABLE users ADD COLUMN IF NOT EXISTS is_superadmin BOOLEAN NOT NULL DEFAULT FALSE;

CREATE TABLE IF NOT EXISTS user_sessions (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    token_hash TEXT UNIQUE NOT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    last_used TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    expires_at TIMESTAMP NOT NULL,
    ip_address TEXT,
    user_agent TEXT,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS rate_limits (
    id TEXT PRIMARY KEY,
    ip_address TEXT NOT NULL,
    endpoint TEXT NOT NULL,
    attempts INTEGER DEFAULT 1,
    first_attempt TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    last_attempt TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(ip_address, endpoint)
);

CREATE TABLE IF NOT EXISTS email_logs (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    email_type TEXT NOT NULL,
    sent_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    delivered BOOLEAN DEFAULT FALSE,
    error_message TEXT,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

-- ============================================================
-- Workspaces (companies) — billing + token pool scope
-- ============================================================

CREATE TABLE IF NOT EXISTS companies (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    slug TEXT UNIQUE NOT NULL,
    plan TEXT NOT NULL DEFAULT 'starter',
    is_personal BOOLEAN NOT NULL DEFAULT FALSE,
    seats INTEGER NOT NULL DEFAULT 1,
    github_org TEXT,
    schema_name TEXT UNIQUE,
    owner_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS company_members (
    id TEXT PRIMARY KEY,
    company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role TEXT NOT NULL DEFAULT 'developer',
    joined_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(company_id, user_id)
);
/*
 * Archiving a workspace, mirroring users.deleted_at.
 *
 * Deliberately soft. Every foreign key to companies.id is ON DELETE CASCADE, so a real DELETE
 * silently takes members, projects, chats, token balances and consumption records with it — and
 * three things would survive it badly: the Stripe subscription row disappears along with the id
 * needed to cancel it, audit_logs cascades so the deletion cannot be recorded, and the physical
 * cmp_<id> schema holding the generated apps' real data is never dropped by anything, losing its
 * only pointer (companies.schema_name) in the process.
 *
 * An archived workspace keeps all of that intact and simply stops being reachable. Restoring is
 * clearing the column.
 */
ALTER TABLE companies ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMP;
CREATE INDEX IF NOT EXISTS idx_companies_deleted_at ON companies(deleted_at);

/*
 * A spending ceiling for one workspace, in tokens per billing period. NULL means uncapped, which
 * is the default and what every existing workspace keeps.
 *
 * Tokens are pooled per OWNER, not per workspace (see resolvePoolCompanyId): everything one
 * person owns draws from the single balance attached to their personal workspace. That is the
 * right default — a team should not be blocked while the plan still has tokens — but it leaves no
 * way to stop one workspace consuming the whole month's allowance before the others start. The cap
 * divides the shared pool without splitting it: unspent room stays available to everyone else.
 *
 * Measured against token_usage.company_id for the period, so it is the workspace's own spend that
 * counts regardless of which member did it, and it resets with the billing period rather than on a
 * separate clock of its own.
 */
ALTER TABLE companies ADD COLUMN IF NOT EXISTS token_cap INTEGER;
-- ADD CONSTRAINT has no IF NOT EXISTS and this file re-runs on every boot, so it needs the guard.
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_companies_token_cap_positive') THEN
        ALTER TABLE companies ADD CONSTRAINT chk_companies_token_cap_positive
            CHECK (token_cap IS NULL OR token_cap > 0);
    END IF;
END $$;

-- Roles are owner / admin / editor / viewer.
--
-- 'admin' USED to mean what 'owner' means now, and a one-off UPDATE migrated those rows during the
-- rename. That statement is deliberately NOT repeated here: 'admin' is now a real, lesser role, and
-- re-running it on every boot would silently promote every admin to owner. It has already run on
-- every environment — verify with:
--   SELECT role, COUNT(*) FROM company_members GROUP BY role;
-- and expect no rows predating the rename.
--
-- 'developer' was renamed to 'editor'. This one is safe to leave in place: nothing writes
-- 'developer' any more, so after the first run it matches nothing.
UPDATE company_members SET role = 'editor' WHERE role = 'developer';

/*
 * Single-use credentials became hashed at rest (app/lib/.server/token-hash.ts). Tokens written
 * before that are plaintext, and the plaintext IS the only copy — there is nothing to migrate
 * them from, since a hash cannot be derived from a value we no longer have any reason to keep.
 * So they are invalidated.
 *
 * The cost is close to nil: reset tokens live one hour, and a pending invitation only needs
 * resending. The alternative — matching plaintext as a fallback during a grace period — would
 * keep the vulnerable lookup alive in exchange for saving a few people one click.
 *
 * Old tokens are in fact already INERT: a lookup now hashes what the caller submits and compares,
 * and sha256(token) never equals token, so a stored plaintext value can no longer be matched by
 * anything. This runs for hygiene and for honesty in the UI — an invitation left 'pending' would
 * be offered to its invitee and then fail when clicked.
 *
 * It must run EXACTLY ONCE, which is why it is guarded. Nothing distinguishes an old plaintext
 * token from a new hash by inspection — randomBytes(32).toString('hex') and a SHA-256 hex digest
 * are both 64 lowercase hex characters — so an unguarded `status = 'pending'` predicate would
 * expire every legitimate invitation on the next restart. The admin->owner UPDATE that had to be
 * removed from this file is the precedent for exactly that mistake.
 *
 * schema_migrations exists so this and any future one-off has somewhere to record itself, instead
 * of each needing a bespoke guard that has to be reasoned about individually.
 */
CREATE TABLE IF NOT EXISTS schema_migrations (
    name TEXT PRIMARY KEY,
    applied_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- Email invitations to a workspace. Separate from company_invite_codes, which is a shareable
-- link anyone can redeem; this names a specific address and is accepted only by someone signed in
-- as it. Mirrors chat_invitations, which cannot be reused here because its chat_id is NOT NULL.
CREATE TABLE IF NOT EXISTS company_invitations (
    id TEXT PRIMARY KEY,
    company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    email TEXT NOT NULL,
    invited_by_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role TEXT NOT NULL DEFAULT 'developer',
    status TEXT NOT NULL DEFAULT 'pending',
    token TEXT UNIQUE NOT NULL,
    expires_at TIMESTAMP NOT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(company_id, email)
);
CREATE INDEX IF NOT EXISTS idx_company_invitations_token ON company_invitations(token);
CREATE INDEX IF NOT EXISTS idx_company_invitations_company ON company_invitations(company_id);

-- ============================================================
-- Projects + chats
-- ============================================================

CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY,
    owner_user_id TEXT NOT NULL,
    company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    slug TEXT,
    name TEXT NOT NULL,
    description TEXT,
    is_archived BOOLEAN DEFAULT FALSE,
    status TEXT NOT NULL DEFAULT 'draft',
    runtime_type TEXT NOT NULL DEFAULT 'static',
    github_repo TEXT,
    deploy_url TEXT,
    last_active_at TIMESTAMP,
    build_logs TEXT,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (owner_user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS project_members (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'member',
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(project_id, user_id),
    FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS chats (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    url_id TEXT UNIQUE,
    description TEXT,
    messages JSONB NOT NULL DEFAULT '[]',
    metadata JSONB DEFAULT '{}',
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    last_activity TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    is_archived BOOLEAN DEFAULT FALSE,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
    FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
);

/*
 * Brand/design context generated from a workspace's public website, injected into every prompt
 * that workspace generates.
 *
 * Deliberately its own table rather than columns on `companies`: getUserCompanies does
 * `SELECT c.*` and the workspace switcher calls /api/companies on every page mount, so a
 * multi-KB document living on that row would be shipped on every page load, for every
 * workspace the user belongs to.
 */
CREATE TABLE IF NOT EXISTS workspace_brand_context (
    company_id TEXT PRIMARY KEY REFERENCES companies(id) ON DELETE CASCADE,
    source_url TEXT,
    content TEXT NOT NULL,
    -- Who last saved it; NULL if the account was since deleted.
    updated_by TEXT REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS user_activity (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    action_type TEXT NOT NULL,
    action_details JSONB DEFAULT '{}',
    ip_address TEXT,
    user_agent TEXT,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS koogallery_instances (
    id TEXT PRIMARY KEY,
    instance_id TEXT UNIQUE NOT NULL,
    order_id TEXT NOT NULL,
    order_line_id TEXT NOT NULL,
    business_id TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'creating',
    test_flag BOOLEAN DEFAULT FALSE,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    expires_at TIMESTAMP,
    metadata TEXT
);

CREATE TABLE IF NOT EXISTS koogallery_logs (
    id TEXT PRIMARY KEY,
    endpoint TEXT NOT NULL,
    method TEXT NOT NULL,
    order_id TEXT,
    instance_id TEXT,
    status TEXT NOT NULL,
    message TEXT,
    request_data TEXT,
    response_data TEXT,
    timestamp TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    ip_address TEXT,
    user_agent TEXT
);

CREATE TABLE IF NOT EXISTS chat_members (
    id TEXT PRIMARY KEY,
    chat_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'member',
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(chat_id, user_id),
    FOREIGN KEY (chat_id) REFERENCES chats(id) ON DELETE CASCADE,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS chat_invitations (
    id TEXT PRIMARY KEY,
    chat_id TEXT NOT NULL,
    email TEXT NOT NULL,
    invited_by_user_id TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'member',
    status TEXT NOT NULL DEFAULT 'pending',
    token TEXT UNIQUE,
    expires_at TIMESTAMP NOT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(chat_id, email),
    FOREIGN KEY (chat_id) REFERENCES chats(id) ON DELETE CASCADE,
    FOREIGN KEY (invited_by_user_id) REFERENCES users(id) ON DELETE CASCADE
);

-- A small picture of each project's app, shown on its tile in the project gallery. Taken in the
-- builder by a helper inside the app (src/prompify-preview.ts in the templates), because the
-- preview runs on another origin and cannot be photographed from Prompify's page. One per chat;
-- a newer picture replaces the old one. JPEG, a few tens of KB.
CREATE TABLE IF NOT EXISTS chat_thumbnails (
    chat_id TEXT PRIMARY KEY,
    image BYTEA NOT NULL,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (chat_id) REFERENCES chats(id) ON DELETE CASCADE
);

-- ============================================================
-- Billing: tiers, subscriptions, token pool
-- ============================================================

CREATE TABLE IF NOT EXISTS subscription_tiers (
    id TEXT PRIMARY KEY,
    name TEXT UNIQUE NOT NULL,
    display_name TEXT NOT NULL,
    price_cents INTEGER NOT NULL DEFAULT 0,
    limits JSONB DEFAULT '{}',
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- One active subscription per workspace (company_id), not per user row
CREATE TABLE IF NOT EXISTS subscriptions (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    company_id TEXT NOT NULL UNIQUE REFERENCES companies(id) ON DELETE CASCADE,
    tier_id TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active',
    current_period_start TIMESTAMP,
    current_period_end TIMESTAMP,
    stripe_subscription_id TEXT,
    stripe_customer_id TEXT,
    carryover_warnings_sent INTEGER NOT NULL DEFAULT 0,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
    FOREIGN KEY (tier_id) REFERENCES subscription_tiers(id)
);

/*
 * Consecutive carry-over expiry warnings already emailed for this workspace.
 *
 * DEAD as of the free-trial change — the monthly free-tier renewal that wrote it has been removed.
 * The column is left in place because dropping it is destructive and it costs nothing; nothing
 * reads or writes it any more.
 */
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS carryover_warnings_sent INTEGER NOT NULL DEFAULT 0;

/*
 * Prompts spent against the free trial by this workspace, for its lifetime (see
 * TRIAL_PROMPT_LIMIT in app/lib/billing/plans.ts). Only meaningful while tier_id = 'tier_trial';
 * a paid workspace is metered in tokens and never reads this.
 *
 * Adding it with DEFAULT 0 is also the migration: every workspace that already exists starts the
 * trial from zero, so the switch from a monthly token allowance to a prompt trial hands everyone
 * a fresh set of prompts rather than locking out anyone who had already spent their tokens.
 */
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS trial_prompts_used INTEGER NOT NULL DEFAULT 0;

/*
 * Billing interval (monthly vs annual). The Stripe webhook resolves the tier from the price
 * id; without this column the interval is lost the moment the webhook writes the row, so the
 * pricing page can't tell whether the customer is on monthly or annual — both cards show
 * "Current plan." NULL for trial/legacy rows; the pricing page treats NULL as "match either."
 */
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS billing_interval TEXT;

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_subscriptions_billing_interval') THEN
        ALTER TABLE subscriptions ADD CONSTRAINT chk_subscriptions_billing_interval
            CHECK (billing_interval IS NULL OR billing_interval IN ('month', 'year'));
    END IF;
END $$;

/*
 * Soft delete. Deleting an account sets this instead of removing the row, because every
 * user-referencing table is ON DELETE CASCADE — a hard DELETE took the person's chats, projects,
 * token history and billing records with it, irreversibly.
 *
 * The email address stays on the row, so UNIQUE(email) keeps it locked: a deleted account cannot
 * be re-registered, and its history stays attributable to the address that created it.
 */
ALTER TABLE users ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMP;

CREATE INDEX IF NOT EXISTS idx_users_deleted_at ON users(deleted_at);

/*
 * Account status. Governs what a signed-in account may actually do:
 *
 *   active     — full access.
 *   inactive   — may sign in and see their work, may not prompt. Password reset still works.
 *   suspended  — may sign in and see their work, may not prompt, may not reset their password.
 *
 * Deletion is deliberately NOT a status: it lives on deleted_at, so "is this account gone" stays
 * a separate question from "what is this account allowed to do".
 *
 * Suspension never touches billing. A suspended customer keeps their subscription because
 * suspension is reversible and they still want the product afterwards — cancelling their Stripe
 * plan to punish them would destroy the thing they are coming back for.
 */
ALTER TABLE users ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'active';

/*
 * token_approved was the previous, unenforced suspension flag — written by the admin console and
 * read by nothing. Carry its intent across so accounts an admin already suspended stay suspended
 * now that the status is actually enforced. Runs once: afterwards no row matches.
 */
UPDATE users SET status = 'suspended' WHERE token_approved = FALSE AND status = 'active';

/*
 * ADD CONSTRAINT has no IF NOT EXISTS, and this file re-runs on every boot — hence the guard.
 */
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_users_status') THEN
        ALTER TABLE users ADD CONSTRAINT chk_users_status
            CHECK (status IN ('active', 'inactive', 'suspended'));
    END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_users_status ON users(status);

-- Must stay in sync with app/lib/billing/plans.ts
INSERT INTO subscription_tiers (id, name, display_name, price_cents, limits, sort_order)
VALUES
    -- Prompt-metered, one-time. `tokens` stays as the signup grant + safety ceiling; the gate
    -- that actually ends the trial is trial_prompts (see TRIAL_PROMPT_LIMIT in plans.ts).
    -- No tokens_per_month: the trial does not renew.
    ('tier_trial', 'trial', 'Free trial', 0, '{"tokens": 150000, "trial_prompts": 3, "seats": 1}', 1),
    ('tier_builder', 'builder', 'Builder', 800, '{"tokens": 1000000, "tokens_per_month": true, "seats": 1}', 2),
    ('tier_innovator', 'innovator', 'Innovator', 1900, '{"tokens": 2500000, "tokens_per_month": true, "seats": 1}', 3),
    ('tier_team', 'team', 'Team', 12900, '{"tokens": 18000000, "tokens_per_month": true, "seats": 5}', 4),
    ('tier_business', 'business', 'Business', 34900, '{"tokens": 50000000, "tokens_per_month": true, "seats": 10}', 5),
    ('tier_scale', 'scale', 'Scale', 74900, '{"tokens": 120000000, "tokens_per_month": true, "seats": 20}', 6)
ON CONFLICT (id) DO UPDATE SET
    name = EXCLUDED.name,
    display_name = EXCLUDED.display_name,
    price_cents = EXCLUDED.price_cents,
    limits = EXCLUDED.limits,
    sort_order = EXCLUDED.sort_order;

CREATE TABLE IF NOT EXISTS prompts (
    id TEXT PRIMARY KEY,
    chat_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(chat_id, message_id),
    FOREIGN KEY (chat_id) REFERENCES chats(id) ON DELETE CASCADE,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS token_usage (
    id TEXT PRIMARY KEY,
    chat_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    company_id TEXT,
    prompt_tokens INTEGER NOT NULL DEFAULT 0,
    completion_tokens INTEGER NOT NULL DEFAULT 0,
    total_tokens INTEGER NOT NULL DEFAULT 0,
    model TEXT,
    provider TEXT,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(chat_id, message_id),
    FOREIGN KEY (chat_id) REFERENCES chats(id) ON DELETE CASCADE,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

-- The workspace token-cap query (see companies.token_cap) sums a workspace's usage for the current
-- period; without this it is a full scan of token_usage on every prompt. It must come after the
-- CREATE TABLE above: on a fresh database the table does not exist yet earlier in this file.
CREATE INDEX IF NOT EXISTS idx_token_usage_company_created ON token_usage(company_id, created_at);

CREATE TABLE IF NOT EXISTS token_balances (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    source TEXT NOT NULL,
    source_reference_id TEXT,
    tokens_allocated INTEGER NOT NULL DEFAULT 0,
    tokens_used INTEGER NOT NULL DEFAULT 0,
    effective_start TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    effective_end TIMESTAMP,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
    CONSTRAINT chk_token_balances_source CHECK (source IN ('tier', 'top_up', 'promo', 'grant'))
);

CREATE TABLE IF NOT EXISTS token_consumption_allocations (
    id TEXT PRIMARY KEY,
    token_usage_id TEXT NOT NULL,
    token_balance_id TEXT NOT NULL,
    tokens INTEGER NOT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT chk_consumption_alloc_tokens_pos CHECK (tokens > 0),
    FOREIGN KEY (token_usage_id) REFERENCES token_usage(id) ON DELETE CASCADE,
    FOREIGN KEY (token_balance_id) REFERENCES token_balances(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS payments (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    type TEXT NOT NULL,
    amount_cents INTEGER NOT NULL,
    currency TEXT NOT NULL DEFAULT 'usd',
    tokens INTEGER,
    stripe_payment_intent_id TEXT,
    stripe_invoice_id TEXT,
    stripe_subscription_id TEXT,
    subscription_id TEXT,
    status TEXT NOT NULL DEFAULT 'succeeded',
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
    FOREIGN KEY (subscription_id) REFERENCES subscriptions(id) ON DELETE SET NULL,
    CONSTRAINT chk_payments_type CHECK (type IN ('subscription', 'top_up')),
    CONSTRAINT chk_payments_status CHECK (status IN ('succeeded', 'failed', 'refunded'))
);

CREATE TABLE IF NOT EXISTS contact_submissions (
    id TEXT PRIMARY KEY,
    enquiry_type TEXT NOT NULL,
    name TEXT NOT NULL,
    email TEXT NOT NULL,
    phone TEXT NOT NULL,
    country TEXT NOT NULL,
    country_code TEXT,
    message TEXT NOT NULL,
    ip_address TEXT,
    user_agent TEXT,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS audit_logs (
    id TEXT PRIMARY KEY,
    company_id TEXT REFERENCES companies(id) ON DELETE CASCADE,
    actor_id TEXT REFERENCES users(id) ON DELETE SET NULL,
    project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
    action TEXT NOT NULL,
    payload JSONB,
    ip_address TEXT,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- ============================================================
-- Indexes
-- ============================================================

CREATE INDEX IF NOT EXISTS idx_users_email ON users(email);
CREATE INDEX IF NOT EXISTS idx_users_verification_token ON users(verification_token);
CREATE INDEX IF NOT EXISTS idx_users_reset_token ON users(reset_token);
CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON user_sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_token_hash ON user_sessions(token_hash);
CREATE INDEX IF NOT EXISTS idx_rate_limits_ip_endpoint ON rate_limits(ip_address, endpoint);
CREATE INDEX IF NOT EXISTS idx_email_logs_user_id ON email_logs(user_id);

CREATE INDEX IF NOT EXISTS idx_companies_slug ON companies(slug);
CREATE INDEX IF NOT EXISTS idx_companies_owner ON companies(owner_user_id);
CREATE INDEX IF NOT EXISTS idx_company_members_company ON company_members(company_id);
CREATE INDEX IF NOT EXISTS idx_company_members_user ON company_members(user_id);

CREATE INDEX IF NOT EXISTS idx_projects_owner_user_id ON projects(owner_user_id);
CREATE INDEX IF NOT EXISTS idx_projects_owner_slug ON projects(owner_user_id, slug);
CREATE INDEX IF NOT EXISTS idx_projects_company ON projects(company_id, status);
CREATE INDEX IF NOT EXISTS idx_project_members_project_id ON project_members(project_id);
CREATE INDEX IF NOT EXISTS idx_project_members_user_id ON project_members(user_id);

CREATE INDEX IF NOT EXISTS idx_chats_user_id ON chats(user_id);
CREATE INDEX IF NOT EXISTS idx_chats_project_id ON chats(project_id);
CREATE INDEX IF NOT EXISTS idx_chats_url_id ON chats(url_id);
CREATE INDEX IF NOT EXISTS idx_user_activity_user_id ON user_activity(user_id);
CREATE INDEX IF NOT EXISTS idx_user_activity_action_type ON user_activity(action_type);
CREATE INDEX IF NOT EXISTS idx_koogallery_order_id ON koogallery_instances(order_id);
CREATE INDEX IF NOT EXISTS idx_koogallery_instance_id ON koogallery_instances(instance_id);
CREATE INDEX IF NOT EXISTS idx_koogallery_logs_endpoint ON koogallery_logs(endpoint);
CREATE INDEX IF NOT EXISTS idx_koogallery_logs_order_id ON koogallery_logs(order_id);
CREATE INDEX IF NOT EXISTS idx_koogallery_logs_instance_id ON koogallery_logs(instance_id);
CREATE INDEX IF NOT EXISTS idx_koogallery_logs_timestamp ON koogallery_logs(timestamp);
CREATE INDEX IF NOT EXISTS idx_chat_members_chat_id ON chat_members(chat_id);
CREATE INDEX IF NOT EXISTS idx_chat_members_user_id ON chat_members(user_id);
CREATE INDEX IF NOT EXISTS idx_chat_invitations_chat_id ON chat_invitations(chat_id);
CREATE INDEX IF NOT EXISTS idx_chat_invitations_email ON chat_invitations(email);
CREATE INDEX IF NOT EXISTS idx_chat_invitations_token ON chat_invitations(token);

CREATE INDEX IF NOT EXISTS idx_subscriptions_user_id ON subscriptions(user_id);
CREATE INDEX IF NOT EXISTS idx_subscriptions_tier_id ON subscriptions(tier_id);
CREATE INDEX IF NOT EXISTS idx_subscriptions_company_id ON subscriptions(company_id);
CREATE INDEX IF NOT EXISTS idx_subscriptions_stripe_customer_id ON subscriptions(stripe_customer_id);

CREATE INDEX IF NOT EXISTS idx_prompts_chat_id ON prompts(chat_id);
CREATE INDEX IF NOT EXISTS idx_prompts_user_id ON prompts(user_id);
CREATE INDEX IF NOT EXISTS idx_prompts_created_at ON prompts(created_at);
CREATE INDEX IF NOT EXISTS idx_token_usage_chat_id ON token_usage(chat_id);
CREATE INDEX IF NOT EXISTS idx_token_usage_message_id ON token_usage(message_id);
CREATE INDEX IF NOT EXISTS idx_token_usage_user_id ON token_usage(user_id);
CREATE INDEX IF NOT EXISTS idx_token_usage_user_created ON token_usage(user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_token_usage_company_id ON token_usage(company_id);
CREATE INDEX IF NOT EXISTS idx_token_balances_user_id ON token_balances(user_id);
CREATE INDEX IF NOT EXISTS idx_token_balances_user_effective ON token_balances(user_id, effective_start, effective_end);
CREATE INDEX IF NOT EXISTS idx_token_balances_company_eff ON token_balances(company_id, effective_start, effective_end);
CREATE INDEX IF NOT EXISTS idx_token_consumption_alloc_usage ON token_consumption_allocations(token_usage_id);
CREATE INDEX IF NOT EXISTS idx_token_consumption_alloc_balance ON token_consumption_allocations(token_balance_id);
CREATE INDEX IF NOT EXISTS idx_payments_user_id ON payments(user_id);
CREATE INDEX IF NOT EXISTS idx_payments_type ON payments(type);
CREATE INDEX IF NOT EXISTS idx_payments_created_at ON payments(created_at);
CREATE INDEX IF NOT EXISTS idx_contact_submissions_created_at ON contact_submissions(created_at);
CREATE INDEX IF NOT EXISTS idx_contact_submissions_enquiry_type ON contact_submissions(enquiry_type);
CREATE INDEX IF NOT EXISTS idx_audit_logs_company ON audit_logs(company_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_logs_project ON audit_logs(project_id);

-- ============================================================================
-- Codebase snapshots (ARCHITECTURE-v2 Phase 1) — content-addressed version history.
-- Ported from feat/persistence-architecture-v2. Backs offline/refresh persistence,
-- manual-edit snapshots, and the version-history button (named by change_summary).
-- ============================================================================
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
    message_id TEXT,
    change_summary TEXT,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
    UNIQUE(chat_id, version_number)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_versions_latest_per_chat ON codebase_versions(chat_id) WHERE is_latest = true;
CREATE INDEX IF NOT EXISTS idx_versions_chat_latest ON codebase_versions(chat_id, version_number DESC);
CREATE INDEX IF NOT EXISTS idx_versions_chat_created ON codebase_versions(chat_id, created_at DESC);

CREATE TABLE IF NOT EXISTS codebase_blobs (
    sha256 TEXT PRIMARY KEY,
    size_bytes INTEGER NOT NULL,
    compressed_size_bytes INTEGER,
    r2_key TEXT NOT NULL,
    ref_count INTEGER NOT NULL DEFAULT 1,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_blobs_ref_count ON codebase_blobs(ref_count) WHERE ref_count > 0;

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
    category TEXT,
    workspace_type TEXT NOT NULL DEFAULT 'personal',
    workspace_id TEXT,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
    UNIQUE(chat_id, logical_name)
);
/*
 * A physical table (usr_<userId>.<table_name>) may be registered to multiple chats
 * so that rebuilding an app in a new chat can re-link an existing table (with its
 * data) instead of 409-ing "already exists". Per-chat uniqueness is still enforced
 * by UNIQUE(chat_id, logical_name). The legacy one-table-per-name unique is dropped
 * idempotently for already-provisioned databases (CREATE TABLE IF NOT EXISTS does
 * not alter existing tables).
 */
ALTER TABLE app_tables DROP CONSTRAINT IF EXISTS app_tables_schema_name_table_name_key;
CREATE INDEX IF NOT EXISTS idx_app_tables_schema_table ON app_tables(schema_name, table_name);
CREATE INDEX IF NOT EXISTS idx_app_tables_user ON app_tables(user_id);
CREATE INDEX IF NOT EXISTS idx_app_tables_chat ON app_tables(chat_id);
-- Master vs transactional classification (master = reference/lookup like users/products;
-- transactional = events/records like orders/messages). Additive — no-op if the column exists.
ALTER TABLE app_tables ADD COLUMN IF NOT EXISTS category TEXT;
-- Workspace scope: 'personal' (the user's own usr_<userId> schema) or 'company' (a shared
-- cmp_<companyId> schema). workspace_id = userId (personal) or companyId (company). Existing
-- rows default to 'personal' (null workspace_id is treated as the row's user_id). Additive.
ALTER TABLE app_tables ADD COLUMN IF NOT EXISTS workspace_type TEXT NOT NULL DEFAULT 'personal';
ALTER TABLE app_tables ADD COLUMN IF NOT EXISTS workspace_id TEXT;
-- Master-table reuse looks up (workspace_id, logical_name) on every master table a generated app
-- declares, to decide whether to share an existing table instead of creating another. Without this
-- the lookup is a sequential scan of every registration in the install. Declared after the columns
-- it covers, since they are added above by ALTER.
CREATE INDEX IF NOT EXISTS idx_app_tables_workspace_logical ON app_tables(workspace_id, logical_name);

-- ============================================================================
-- Company invite codes (B2B Phase 2) — short alphanumeric codes that let a user
-- join a company workspace without an admin manually adding them.
-- ============================================================================
CREATE TABLE IF NOT EXISTS company_invite_codes (
    id TEXT PRIMARY KEY,
    company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    code TEXT NOT NULL,
    created_by TEXT NOT NULL REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    expires_at TIMESTAMP,
    max_uses INTEGER,
    used_count INTEGER NOT NULL DEFAULT 0,
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    UNIQUE(company_id, code)
);
CREATE INDEX IF NOT EXISTS idx_invite_codes_code ON company_invite_codes(code);
CREATE INDEX IF NOT EXISTS idx_invite_codes_company ON company_invite_codes(company_id);

-- ============================================================================
-- App deployments (deployment plan step 1.3) — which hosted site belongs to
-- which project, stored server-side instead of in the browser's localStorage.
-- One row per (chat, user, provider): users deploy into their own Netlify
-- account, so the same project can have a different site per user.
-- provider: 'netlify' (Deploy button), 'netlify-preview' (Share preview);
-- later 'prompify' for first-party hosting. Additive only — safe to roll back.
-- ============================================================================
CREATE TABLE IF NOT EXISTS app_deployments (
    id TEXT PRIMARY KEY,
    chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    provider TEXT NOT NULL,
    site_id TEXT NOT NULL,
    url TEXT,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(chat_id, user_id, provider)
);

-- One-off migration for the token hashing described at schema_migrations above. It lives at the
-- end of the file because it touches company_invitations and chat_invitations, which do not exist
-- yet where schema_migrations is created when this runs on a fresh database.
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM schema_migrations WHERE name = 'hash_single_use_tokens_v1') THEN
        UPDATE users SET reset_token = NULL, reset_expires = NULL WHERE reset_token IS NOT NULL;
        UPDATE company_invitations SET status = 'expired' WHERE status = 'pending';
        UPDATE chat_invitations SET status = 'expired' WHERE status = 'pending';

        INSERT INTO schema_migrations (name) VALUES ('hash_single_use_tokens_v1');
    END IF;
END $$;
