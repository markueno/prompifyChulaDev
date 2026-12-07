/**
 * Remix data proxy for generated apps (ARCHITECTURE-v2.md Part 2).
 *
 *   GET    /api/data/:chatId/:resource?select=col1,col2&limit=100   -> rows
 *          filters: &col=value (exact) / &col.ieq=value (case-insensitive), see buildEqualityFilters
 *   POST   /api/data/:chatId/:resource          body=object         -> created row
 *   PATCH  /api/data/:chatId/:resource?id=...   body=partial        -> updated row
 *   DELETE /api/data/:chatId/:resource?id=...                       -> { deleted: true }
 *
 * Auth: a bearer data API token (cross-origin, deployed apps) OR the session
 * cookie (same-origin, in-IDE preview). The schema is derived SERVER-SIDE from
 * the chat owner — the client NEVER sends a schema selector.
 *
 * Isolation (strict schema-per-user, no sharing): only the chat OWNER (or a
 * moderator) may access. Chat members who are not the owner get 403 — v1 has
 * no cross-user sharing. The table must be registered to THIS chat via the
 * app_tables registry, otherwise 404 (app A cannot read app B's tables).
 */
import { json, type LoaderFunctionArgs, type ActionFunctionArgs } from '@remix-run/cloudflare';
import { type User } from '~/lib/auth';
import { getChatById, getCompanyMember } from '~/lib/database';
import { getPostgresPool } from '~/lib/database-postgresql';
import { getRegisteredTable, runAppQueryInSchema, type AppTableMeta } from '~/lib/data-provision.server';
import { resolveDataApiPrincipal, tokenScopeAllows } from '~/lib/.server/data-auth';
import { buildEqualityFilters, columnTypes, toColumnParam } from '~/lib/data-params';

const MAX_ROWS = 1000;
const VALID_COLUMN = /^[a-z][a-z0-9_]{0,62}$/;
/*
 * 8-4-4-4-12. One group was missing, so every PATCH / DELETE from a generated app was rejected
 * with "Valid ?id= required".
 */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/*
 * CORS for the WebContainer preview. The generated app runs cross-origin at
 * <id>.local-credentialless.webcontainer-api.io and calls this proxy with a Bearer
 * token (no cookies), so we reflect ONLY that origin and allow the Authorization
 * header + preflight. Token auth remains the real gate.
 */
const WEBCONTAINER_ORIGIN_RE = /^https:\/\/[a-z0-9-]+\.local-credentialless\.webcontainer-api\.io$/;

/*
 * Deployed apps call the proxy cross-origin too. Bearer token only, no cookies, so
 * reflecting these origins does not widen access: the token is still the gate.
 */
const DEPLOYED_ORIGIN_RES = [
  /^https:\/\/[a-z0-9-]+\.netlify\.app$/, // Netlify deploys (incl. deploy previews: <id>--<site>)
  /^https:\/\/[a-z0-9-]+\.prompify\.app$/, // future first-party hosting
];

function isAllowedOrigin(origin: string): boolean {
  return WEBCONTAINER_ORIGIN_RE.test(origin) || DEPLOYED_ORIGIN_RES.some(re => re.test(origin));
}

function corsHeadersFor(request: Request): Record<string, string> {
  const origin = request.headers.get('Origin') || '';

  if (!isAllowedOrigin(origin)) {
    return {};
  }

  const headers: Record<string, string> = {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    Vary: 'Origin',
  };

  /*
   * Private Network Access: the preview is a public origin; when Prompify is reached
   * over a public->localhost tunnel (staging test), Chrome sends a PNA preflight and
   * requires this header. Harmless in prod (only emitted when the browser asks for it).
   */
  if (request.headers.get('Access-Control-Request-Private-Network') === 'true') {
    headers['Access-Control-Allow-Private-Network'] = 'true';
  }

  return headers;
}

function withCors(request: Request, response: Response): Response {
  for (const [key, value] of Object.entries(corsHeadersFor(request))) {
    response.headers.set(key, value);
  }

  return response;
}

function preflightResponse(request: Request): Response | null {
  if (request.method !== 'OPTIONS') {
    return null;
  }

  return new Response(null, { status: 204, headers: corsHeadersFor(request) });
}

interface ResolvedContext {
  user: User;
  ownerId: string;
  table: AppTableMeta;
}

async function resolveTable(
  chatId: string,
  resource: string,
  user: User,
  tokenChatId: string | null
): Promise<ResolvedContext | Response> {
  // Resource name must be a clean identifier before it even hits the registry.
  if (!VALID_COLUMN.test(resource)) {
    return json({ error: 'Invalid resource name' }, { status: 400 });
  }

  /*
   * Ownership / access — getChatById returns the chat row (incl. user_id) or
   * null when the user has no access. The schema is derived from chat.user_id
   * (the OWNER), not the requesting user, so the table is found in the owner's
   * schema regardless of who is calling.
   */
  const chat = await getChatById(chatId, user.id, user.isModerator);

  if (!chat) {
    return json({ error: 'Not found' }, { status: 404 });
  }

  /*
   * A bearer token is scoped to one chat and must not reach another. Checked here, after the chat
   * row exists, so the comparison can accept either `id` or `url_id` — the two token issuers
   * disagree about which they embed.
   *
   * Without this, the 7-day token embedded in a shared deploy's public env-config.js would work
   * against every project its owner could reach.
   */
  if (!tokenScopeAllows(tokenChatId, chat)) {
    return json({ error: 'This token is not valid for this project' }, { status: 403 });
  }

  /*
   * W2: workspace-aware access control.
   * - Company tables (workspace_type='company'): any company member can read+write
   *   (membership check via company_members). The table lives in cmp_<companyId>.
   * - Personal tables (workspace_type='personal' or null): owner-only (the W1 model).
   *   The table lives in usr_<userId>.
   */
  const table = await getRegisteredTable(chat.id, resource);

  if (!table) {
    return json({ error: 'Not found' }, { status: 404 });
  }

  if (table.workspace_type === 'company' && table.workspace_id) {
    // Company table: access = company membership (any member read+write).
    const isMember = await getCompanyMember(table.workspace_id, user.id);

    if (!isMember && !user.isModerator) {
      return json({ error: 'Forbidden' }, { status: 403 });
    }
  } else {
    // Personal table: owner-only (the W1 model).
    if (chat.user_id !== user.id && !user.isModerator) {
      return json({ error: 'Forbidden' }, { status: 403 });
    }

    // Defense-in-depth: the registry's schema_name must match the owner's schema.
    if (table.schema_name !== `usr_${chat.user_id.toLowerCase().replace(/[^a-z0-9_]/g, '_')}`) {
      return json({ error: 'Schema mismatch' }, { status: 500 });
    }
  }

  return { user, ownerId: chat.user_id, table };
}

function columnSet(table: AppTableMeta): Set<string> {
  return new Set((table.columns || []).map(c => c.name));
}

// GET — list rows
export async function loader(args: LoaderFunctionArgs) {
  const pre = preflightResponse(args.request);

  if (pre) {
    return pre;
  }

  return withCors(args.request, await loaderImpl(args));
}

async function loaderImpl({ request, params, context }: LoaderFunctionArgs) {
  const principal = await resolveDataApiPrincipal(request, context);

  if (!principal) {
    return json({ error: 'Unauthorized' }, { status: 401 });
  }

  const { user, tokenChatId } = principal;

  const { chatId, resource } = params;

  if (!chatId || !resource) {
    return json({ error: 'Bad route' }, { status: 400 });
  }

  const resolved = await resolveTable(chatId, resource, user, tokenChatId);

  if (resolved instanceof Response) {
    return resolved;
  }

  const { ownerId, table } = resolved;

  /*
   * The registry lists only the columns the app declared; id / created_at / updated_at are added
   * to every table automatically and are not in it. They were therefore missing from every row
   * this endpoint returned, and an app that links or edits records (an issue's sprint, assignees,
   * reporter; PATCH ?id=) could not work — the Projects template showed "Something went wrong".
   */
  const cols = new Set(['id', ...columnSet(table), 'created_at', 'updated_at']);
  const url = new URL(request.url);

  // select — whitelist against the registered columns; default to all.
  const selectRaw = url.searchParams.get('select') || '*';
  let selectCols: string[];

  if (selectRaw === '*') {
    selectCols = Array.from(cols);
  } else {
    selectCols = selectRaw
      .split(',')
      .map(s => s.trim())
      .filter(Boolean);

    for (const c of selectCols) {
      if (!cols.has(c)) {
        return json({ error: `Unknown column "${c}"` }, { status: 400 });
      }
    }
  }

  const limit = Math.min(parseInt(url.searchParams.get('limit') || '100', 10) || 100, MAX_ROWS);
  const offset = Math.max(parseInt(url.searchParams.get('offset') || '0', 10) || 0, 0);

  // Identifiers come from the registry (validated at import); double-quoted.
  const selectList = selectCols.map(c => `"${c}"`).join(', ');
  const filters = buildEqualityFilters(url.searchParams, cols, 3);

  if ('error' in filters) {
    return json({ error: filters.error }, { status: 400 });
  }

  const sql = `SELECT ${selectList} FROM "${table.table_name}" ${filters.where} ORDER BY created_at DESC LIMIT $1 OFFSET $2`;
  const result = await runAppQueryInSchema(ownerId, table.schema_name, sql, [limit, offset, ...filters.values]);

  if (!result.ok) {
    return json({ error: result.error || 'Query failed' }, { status: 500 });
  }

  return json({ data: result.rows });
}

// POST/PATCH/DELETE
export async function action(args: ActionFunctionArgs) {
  const pre = preflightResponse(args.request);

  if (pre) {
    return pre;
  }

  return withCors(args.request, await actionImpl(args));
}

async function actionImpl({ request, params, context }: ActionFunctionArgs) {
  const principal = await resolveDataApiPrincipal(request, context);

  if (!principal) {
    return json({ error: 'Unauthorized' }, { status: 401 });
  }

  const { user, tokenChatId } = principal;

  const { chatId, resource } = params;

  if (!chatId || !resource) {
    return json({ error: 'Bad route' }, { status: 400 });
  }

  const resolved = await resolveTable(chatId, resource, user, tokenChatId);

  if (resolved instanceof Response) {
    return resolved;
  }

  const { ownerId, table } = resolved;
  const cols = columnSet(table);
  const method = request.method.toUpperCase();

  if (method === 'POST') {
    let body: Record<string, unknown>;

    try {
      body = (await request.json()) as Record<string, unknown>;
    } catch {
      return json({ error: 'Invalid JSON body' }, { status: 400 });
    }

    // Reject reserved / unknown columns. Values are parameterized (no injection).
    const entries = Object.entries(body).filter(([k]) => {
      if (['id', 'created_at', 'updated_at'].includes(k)) {
        return false;
      }

      return cols.has(k);
    });

    if (!entries.length) {
      return json({ error: 'No valid columns to insert' }, { status: 400 });
    }

    const colNames = entries.map(([k]) => `"${k}"`);
    const placeholders = entries.map((_, i) => `$${i + 1}`);
    const types = columnTypes(table.columns);
    const values = entries.map(([k, v]) => toColumnParam(types.get(k), v));
    const sql = `INSERT INTO "${table.table_name}" (${colNames.join(', ')}) VALUES (${placeholders.join(', ')}) RETURNING *`;

    const result = await runAppQueryInSchema(ownerId, table.schema_name, sql, values);

    if (!result.ok) {
      return json({ error: result.error || 'Insert failed' }, { status: 500 });
    }

    // Best-effort row-count bump in the registry.
    bumpRowCount(table, ownerId, entries.length).catch(() => {});

    return json({ data: result.rows?.[0] }, { status: 201 });
  }

  if (method === 'PATCH') {
    const id = new URL(request.url).searchParams.get('id');

    if (!id || !UUID_RE.test(id)) {
      return json({ error: 'Valid ?id= required' }, { status: 400 });
    }

    let body: Record<string, unknown>;

    try {
      body = (await request.json()) as Record<string, unknown>;
    } catch {
      return json({ error: 'Invalid JSON body' }, { status: 400 });
    }

    const entries = Object.entries(body).filter(([k]) => {
      if (['id', 'created_at', 'updated_at'].includes(k)) {
        return false;
      }

      return cols.has(k);
    });

    if (!entries.length) {
      return json({ error: 'No valid columns to update' }, { status: 400 });
    }

    const setClause = entries.map(([k], i) => `"${k}" = $${i + 1}`).join(', ');
    const types = columnTypes(table.columns);
    const values = entries.map(([k, v]) => toColumnParam(types.get(k), v));
    values.push(id);

    const sql = `UPDATE "${table.table_name}" SET ${setClause}, updated_at = now() WHERE id = $${values.length} RETURNING *`;

    const result = await runAppQueryInSchema(ownerId, table.schema_name, sql, values);

    if (!result.ok) {
      return json({ error: result.error || 'Update failed' }, { status: 500 });
    }

    return json({ data: result.rows?.[0] });
  }

  if (method === 'DELETE') {
    const id = new URL(request.url).searchParams.get('id');

    if (!id || !UUID_RE.test(id)) {
      return json({ error: 'Valid ?id= required' }, { status: 400 });
    }

    const sql = `DELETE FROM "${table.table_name}" WHERE id = $1 RETURNING id`;
    const result = await runAppQueryInSchema(ownerId, table.schema_name, sql, [id]);

    if (!result.ok) {
      return json({ error: result.error || 'Delete failed' }, { status: 500 });
    }

    return json({ data: { deleted: true, id: result.rows?.[0]?.id } });
  }

  return json({ error: 'Method not allowed' }, { status: 405 });
}

/** Best-effort registry row_count sync (not transactional with the mutation). */
async function bumpRowCount(table: AppTableMeta, _ownerId: string, _delta: number): Promise<void> {
  const pool = getPostgresPool();
  const client = await pool.connect();

  try {
    const { rows } = await client.query(`SELECT COUNT(*)::int AS c FROM "${table.schema_name}"."${table.table_name}"`);
    const count = rows[0]?.c ?? 0;

    await client.query(`UPDATE app_tables SET row_count = $1 WHERE schema_name = $2 AND table_name = $3`, [
      count,
      table.schema_name,
      table.table_name,
    ]);
  } finally {
    client.release();
  }
}
