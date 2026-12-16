// A D1-compatible database over better-sqlite3, for the tests and `npm run demo`.
// Same calls the Worker uses: prepare().bind().first()/all()/run(), and batch() as one
// transaction. Production uses the real D1; `npm run dev` (wrangler) uses workerd's.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';

export const MIGRATIONS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'migrations');

class Statement {
  constructor(db, sql, params = []) {
    this.db = db;
    this.sql = sql;
    this.params = params;
  }

  bind(...params) {
    for (const p of params) {
      // D1 refuses undefined and objects; catch the same mistakes here.
      if (p === undefined || (p !== null && typeof p === 'object' && !ArrayBuffer.isView(p))) {
        throw new TypeError(`D1_TYPE_ERROR: unsupported bind value ${String(p)} in: ${this.sql.slice(0, 80)}`);
      }
    }
    if (params.length > 100) throw new Error('D1: too many SQL variables (max 100)');
    return new Statement(this.db, this.sql, params.map((p) => (typeof p === 'boolean' ? (p ? 1 : 0) : p)));
  }

  execute() {
    const s = this.db.prepare(this.sql);
    if (s.reader) {
      const results = s.all(...this.params);
      return { success: true, results, meta: { changes: 0, last_row_id: 0, rows_read: results.length } };
    }
    const info = s.run(...this.params);
    return {
      success: true,
      results: [],
      meta: { changes: info.changes, last_row_id: Number(info.lastInsertRowid) },
    };
  }

  async first(column) {
    const row = this.execute().results[0] ?? null;
    return column && row ? row[column] : row;
  }

  async all() {
    return this.execute();
  }

  async run() {
    return this.execute();
  }

  async raw() {
    const s = this.db.prepare(this.sql);
    return s.reader ? s.raw().all(...this.params) : (s.run(...this.params), []);
  }
}

/**
 * Opens (or creates) a database and applies migrations/*.sql in order, like
 * `wrangler d1 migrations apply`. Returns { DB, raw, close }: DB is the binding,
 * raw is the better-sqlite3 handle for test set-up and checks.
 */
export function createD1(file = ':memory:', { migrationsDir = MIGRATIONS_DIR } = {}) {
  const raw = new Database(file);
  raw.pragma('foreign_keys = ON'); // D1 enforces foreign keys by default
  raw.exec('CREATE TABLE IF NOT EXISTS d1_migrations (name TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)');
  const applied = new Set(raw.prepare('SELECT name FROM d1_migrations').all().map((r) => r.name));
  for (const name of fs.readdirSync(migrationsDir).filter((f) => f.endsWith('.sql')).sort()) {
    if (applied.has(name)) continue;
    raw.transaction(() => {
      raw.exec(fs.readFileSync(path.join(migrationsDir, name), 'utf8'));
      raw.prepare('INSERT INTO d1_migrations (name, applied_at) VALUES (?, ?)').run(name, Date.now());
    })();
  }

  const DB = {
    prepare: (sql) => new Statement(raw, sql),
    async batch(statements) {
      return raw.transaction(() => statements.map((s) => s.execute()))();
    },
    async exec(sql) {
      raw.exec(sql);
      return { count: 1, duration: 0 };
    },
  };

  return { DB, raw, close: () => raw.close() };
}
