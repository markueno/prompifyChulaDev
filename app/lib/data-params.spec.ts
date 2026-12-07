import { describe, expect, it } from 'vitest';
import { buildEqualityFilters, columnTypes, toColumnParam } from './data-params';

describe('toColumnParam', () => {
  it('sends lists and objects for jsonb / json columns as JSON text', () => {
    expect(toColumnParam('jsonb', ['Mia Lopez', 'Sam Lee'])).toBe('["Mia Lopez","Sam Lee"]');
    expect(toColumnParam('jsonb', [])).toBe('[]');
    expect(toColumnParam('JSON', { a: 1 })).toBe('{"a":1}');
  });

  it('leaves strings, null and scalars alone', () => {
    expect(toColumnParam('jsonb', '["already","json"]')).toBe('["already","json"]');
    expect(toColumnParam('jsonb', null)).toBeNull();
    expect(toColumnParam('jsonb', undefined)).toBeUndefined();
    expect(toColumnParam('jsonb', 5)).toBe(5);
  });

  it('does not touch other column types', () => {
    const list = ['a'];
    expect(toColumnParam('text', list)).toBe(list);
    expect(toColumnParam(undefined, list)).toBe(list);
  });
});

describe('buildEqualityFilters', () => {
  const cols = new Set(['id', 'ticket_id', 'requester_email', 'status']);

  it('builds bound equality filters after the limit / offset parameters', () => {
    const params = new URLSearchParams('limit=50&requester_email.ieq=A@B.com&status=open');

    expect(buildEqualityFilters(params, cols, 3)).toEqual({
      where: 'WHERE lower("requester_email"::text) = lower($3) AND "status"::text = $4',
      values: ['A@B.com', 'open'],
    });
  });

  it('is empty without filters and ignores unknown plain parameters', () => {
    expect(buildEqualityFilters(new URLSearchParams('limit=10&sort=x&_t=1'), cols, 3)).toEqual({
      where: '',
      values: [],
    });
  });

  it('rejects an .ieq filter on an unknown column (no identifier ever reaches the SQL)', () => {
    expect(buildEqualityFilters(new URLSearchParams('evil";drop.ieq=1'), cols, 3)).toEqual({
      error: 'Unknown filter column "evil";drop"',
    });
  });
});

describe('columnTypes', () => {
  it('maps column names to types', () => {
    expect(columnTypes([{ name: 'user_ids', type: 'jsonb' }]).get('user_ids')).toBe('jsonb');
    expect(columnTypes(undefined).size).toBe(0);
  });
});
