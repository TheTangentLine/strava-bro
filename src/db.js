// A thin helper over the D1 binding. Every call counts toward the per-invocation
// subrequest budget (see docs/11-cloudflare-workers.md, "The 50-subrequest budget").
// The schema lives in migrations/.

/** D1 only takes strings, numbers, null and blobs. Catch mistakes early. */
function bindable(value, sql) {
  if (value === undefined) throw new TypeError(`undefined bound in: ${sql.slice(0, 80)}`);
  if (typeof value === 'boolean') return value ? 1 : 0;
  return value;
}

/**
 * @param {D1Database} d1  the DB binding
 * @param {{used: number}} budget  shared counter of subrequests in this invocation
 */
export function createDb(d1, budget = { used: 0 }) {
  if (!d1) throw new Error('The DB binding is missing. Check d1_databases in wrangler.jsonc.');
  const prepare = (sql, params) => {
    const s = d1.prepare(sql);
    return params.length ? s.bind(...params.map((p) => bindable(p, sql))) : s;
  };

  return {
    budget,

    /** First row, or null. */
    async one(sql, ...params) {
      budget.used++;
      return (await prepare(sql, params).first()) ?? null;
    },

    /** All rows. */
    async all(sql, ...params) {
      budget.used++;
      return (await prepare(sql, params).all()).results ?? [];
    },

    /** A write. Returns { changes, lastRowId }. */
    async run(sql, ...params) {
      budget.used++;
      const { meta } = await prepare(sql, params).run();
      return { changes: meta?.changes ?? 0, lastRowId: meta?.last_row_id ?? null };
    },

    /** A prepared statement for batch(). */
    stmt(sql, ...params) {
      return prepare(sql, params);
    },

    /**
     * Runs statements in one round trip, as one transaction: all or nothing.
     * Counted as one subrequest per statement, to stay on the safe side.
     */
    async batch(statements) {
      if (!statements.length) return [];
      budget.used += statements.length;
      const results = await d1.batch(statements);
      return results.map((r) => ({ changes: r.meta?.changes ?? 0, results: r.results ?? [] }));
    },
  };
}
