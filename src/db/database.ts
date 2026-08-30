import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { DB_PATH } from "../core/paths.js";
import { MIGRATIONS } from "./schema.js";

export type Db = Database.Database;

/** BUG #7: a singleton DB made the first call "sticky" — every
 * subsequent `openDatabase(B)` would silently return the connection
 * to the first DB, not B. Tests that exercised two DBs at once were
 * particularly vulnerable. We now key instances by canonical path so
 * `openDatabase(A)` and `openDatabase(B)` give independent connections,
 * and the second call to `openDatabase(A)` returns the same instance
 * (so repeated reads share a connection). */
const instances = new Map<string, Db>();

function canonical(dbPath: string): string {
  const abs = path.resolve(dbPath);
  // On Windows the path can differ only by case; normalize so
  // `C:\Foo\bar` and `C:\foo\bar` share a connection.
  return process.platform === "win32" ? abs.toLowerCase() : abs;
}

export function openDatabase(dbPath: string = DB_PATH): Db {
  const key = canonical(dbPath);
  const existing = instances.get(key);
  if (existing) return existing;

  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  migrate(db);
  instances.set(key, db);
  return db;
}

export function migrate(db: Db): void {
  db.exec(
    `CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL)`
  );
  const applied = new Set(
    (db.prepare("SELECT version FROM schema_migrations").all() as { version: number }[]).map(
      (r) => r.version
    )
  );

  const runMigrations = db.transaction(() => {
    MIGRATIONS.forEach((sql, index) => {
      const version = index + 1;
      if (applied.has(version)) return;
      db.exec(sql);
      db.prepare("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)").run(
        version,
        Date.now()
      );
    });
  });
  runMigrations();
}

/** Close a specific DB instance. Used by tests so two open DBs don't
 * fight for the same SQLite file handle when the test suite runs
 * against a single global home directory. */
export function closeDatabase(dbPath: string = DB_PATH): void {
  const key = canonical(dbPath);
  const inst = instances.get(key);
  if (!inst) return;
  inst.close();
  instances.delete(key);
}

/** Close every open DB. Mostly useful from a process-exit hook or
 * from integration tests that spin up many short-lived connections. */
export function closeAllDatabases(): void {
  for (const inst of instances.values()) inst.close();
  instances.clear();
}
