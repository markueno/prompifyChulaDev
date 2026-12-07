/**
 * Turn a value from an app's JSON request body into a query parameter for its column.
 *
 * node-postgres serialises a JS array as a Postgres ARRAY literal (`["Mia"]` → `{"Mia"}`), which a
 * json / jsonb column rejects with "invalid input syntax for type json". Seeding an issues table with
 * `user_ids: ["Mia Lopez"]` failed this way on every generation, and the auto-fix could not repair it
 * because the sample data was right — the server was binding it wrong. Lists and objects bound to a
 * json / jsonb column are therefore sent as JSON text. Strings are left alone (an app may already
 * send JSON text), and every other column type keeps the driver's own conversion.
 */
export function toColumnParam(columnType: string | undefined, value: unknown): unknown {
  const type = (columnType || '').toLowerCase();

  if ((type === 'jsonb' || type === 'json') && value !== null && typeof value === 'object') {
    return JSON.stringify(value);
  }

  return value;
}

/** Column name → declared type, for looking up `toColumnParam`'s first argument. */
export function columnTypes(columns: Array<{ name: string; type: string }> | undefined): Map<string, string> {
  return new Map((columns || []).map(c => [c.name, c.type]));
}

const RESERVED_PARAMS = new Set(['select', 'limit', 'offset']);

/**
 * Equality filters for a list request: `?requester_email.ieq=a@b.com&status=open`.
 *
 *   col=value      exact match (on the column's text form)
 *   col.ieq=value  case-insensitive match
 *
 * Only registered columns are accepted (identifiers are then double-quoted) and every value is a
 * bound parameter numbered from `firstParam`. Without filters, a page that looks up one record (a
 * customer checking their ticket) had to download the whole table into the browser.
 */
export function buildEqualityFilters(
  params: URLSearchParams,
  columns: Set<string>,
  firstParam: number
): { where: string; values: string[] } | { error: string } {
  const conditions: string[] = [];
  const values: string[] = [];

  for (const [key, value] of params) {
    if (RESERVED_PARAMS.has(key)) {
      continue;
    }

    const insensitive = key.endsWith('.ieq');
    const column = insensitive ? key.slice(0, -'.ieq'.length) : key;

    if (!columns.has(column)) {
      /*
       * Apps written before filters existed may send other parameters (?sort=, cache busters);
       * keep ignoring those. Only the new `.ieq` form is clearly meant as a filter.
       */
      if (insensitive) {
        return { error: `Unknown filter column "${column}"` };
      }

      continue;
    }

    values.push(value);

    const placeholder = `$${firstParam + values.length - 1}`;
    conditions.push(
      insensitive ? `lower("${column}"::text) = lower(${placeholder})` : `"${column}"::text = ${placeholder}`
    );
  }

  return { where: conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '', values };
}
