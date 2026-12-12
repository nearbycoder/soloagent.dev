import { DatabaseSync, type StatementSync } from "node:sqlite";
import { randomBytes } from "node:crypto";

/**
 * soloagent's own metadata: agents, connectors, threads, encrypted credentials, memories, activity.
 * Conversations, runs, and tasks live in Pi Durable's storage next to it.
 */
/**
 * Named migrations, applied once each in array order. Add new ones at the end with a unique,
 * descriptive id ("004_users", "005_approvals"…); ids never change once released.
 */
export const MIGRATIONS: { id: string; sql: string }[] = [
  {
    id: "001_init",
    sql: `CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
   CREATE TABLE agents (
     id TEXT PRIMARY KEY, handle TEXT NOT NULL UNIQUE, data TEXT NOT NULL,
     created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
   CREATE TABLE connectors (
     id TEXT PRIMARY KEY, kind TEXT NOT NULL, data TEXT NOT NULL, secrets TEXT,
     created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
   CREATE TABLE threads (
     id TEXT PRIMARY KEY, conversation_id INTEGER NOT NULL, agent_id TEXT NOT NULL,
     source TEXT NOT NULL, connector_id TEXT, external_key TEXT, location TEXT,
     title TEXT NOT NULL, preview TEXT NOT NULL DEFAULT '', message_count INTEGER NOT NULL DEFAULT 0,
     agent_version INTEGER NOT NULL DEFAULT 0, meta TEXT,
     created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
   CREATE UNIQUE INDEX threads_external ON threads(connector_id, external_key, agent_id) WHERE external_key IS NOT NULL;
   CREATE INDEX threads_updated ON threads(updated_at DESC);
   CREATE UNIQUE INDEX threads_conversation ON threads(conversation_id);
   CREATE TABLE credentials (provider_id TEXT PRIMARY KEY, type TEXT NOT NULL, data TEXT NOT NULL, updated_at INTEGER NOT NULL);
   CREATE TABLE memories (id INTEGER PRIMARY KEY AUTOINCREMENT, agent_id TEXT NOT NULL, text TEXT NOT NULL, created_at INTEGER NOT NULL);
   CREATE INDEX memories_agent ON memories(agent_id);
   CREATE TABLE activity (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, type TEXT NOT NULL, text TEXT NOT NULL,
     agent_id TEXT, thread_id TEXT, connector_id TEXT);
   CREATE INDEX activity_at ON activity(at DESC);
   CREATE TABLE conversation_agents (conversation_id INTEGER PRIMARY KEY, agent_id TEXT NOT NULL);
   CREATE TABLE schedules (task_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, agent_id TEXT NOT NULL, text TEXT NOT NULL,
     at INTEGER NOT NULL, status TEXT NOT NULL);`,
  },
  {
    // Teams: dashboard users, invite links, sign-in sessions, recorded provider spend, and admitted messages
    // (for daily run budgets and per-user rate limits).
    id: "010_teams",
    sql: `CREATE TABLE users (
     id TEXT PRIMARY KEY, name TEXT NOT NULL, name_key TEXT NOT NULL UNIQUE, role TEXT NOT NULL,
     password TEXT, created_at INTEGER NOT NULL, last_seen_at INTEGER);
   CREATE TABLE sessions (
     token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
     created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL);
   CREATE INDEX sessions_user ON sessions(user_id);
   CREATE TABLE invites (
     id TEXT PRIMARY KEY, code_hash TEXT NOT NULL UNIQUE, role TEXT NOT NULL, name TEXT, created_by TEXT NOT NULL,
     created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, used_at INTEGER, used_by TEXT);
   CREATE TABLE spend (
     id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, response_key TEXT NOT NULL UNIQUE,
     agent_id TEXT, connector_id TEXT, thread_id TEXT, conversation_id INTEGER NOT NULL,
     provider TEXT NOT NULL, model TEXT NOT NULL, input INTEGER NOT NULL, output INTEGER NOT NULL,
     cache_read INTEGER NOT NULL, cache_write INTEGER NOT NULL, cost REAL NOT NULL);
   CREATE INDEX spend_agent_at ON spend(agent_id, at);
   CREATE INDEX spend_at ON spend(at);
   CREATE TABLE admissions (
     id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, agent_id TEXT NOT NULL,
     connector_id TEXT, user_key TEXT, thread_id TEXT);
   CREATE INDEX admissions_agent_at ON admissions(agent_id, at);
   CREATE INDEX admissions_user_at ON admissions(connector_id, user_key, at);`,
  },
  {
    // Tool calls waiting for a human. One row per durable tool task, so a rerun after a restart finds its request.
    id: "020_approvals",
    sql: `CREATE TABLE approvals (
     id TEXT PRIMARY KEY, task_id TEXT NOT NULL UNIQUE, call_id TEXT NOT NULL, conversation_id INTEGER NOT NULL,
     thread_id TEXT, agent_id TEXT, tool TEXT NOT NULL, args TEXT NOT NULL, status TEXT NOT NULL,
     decided_by TEXT, decided_via TEXT, reason TEXT, chat TEXT,
     created_at INTEGER NOT NULL, decided_at INTEGER, expires_at INTEGER NOT NULL);
   CREATE INDEX approvals_status ON approvals(status, created_at DESC);
   CREATE INDEX approvals_thread ON approvals(thread_id, status);`,
  },
  {
    // Files & images: metadata of files stored under <dataDir>/files/<sha256>.
    id: "050_attachments",
    sql: `CREATE TABLE files (sha256 TEXT PRIMARY KEY, name TEXT NOT NULL, mime_type TEXT NOT NULL, size INTEGER NOT NULL, created_at INTEGER NOT NULL);`,
  },
  {
    id: "040_automations",
    sql: `CREATE TABLE automations (
     id TEXT PRIMARY KEY, name TEXT NOT NULL, agent_id TEXT NOT NULL, prompt TEXT NOT NULL,
     enabled INTEGER NOT NULL DEFAULT 1, cron TEXT NOT NULL, timezone TEXT NOT NULL, target TEXT NOT NULL,
     thread_id TEXT, task_id TEXT, last_run_at INTEGER, next_run_at INTEGER, last_status TEXT, last_error TEXT,
     created_by TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);`,
  },
  {
    // MCP servers whose tools agents can use. `secrets` holds the sealed env values and headers.
    id: "030_mcp",
    sql: `CREATE TABLE mcp_servers (
     id TEXT PRIMARY KEY, data TEXT NOT NULL, secrets TEXT,
     created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);`,
  },
  {
    // Secondary indexes for hot dashboard and budget queries (today's admissions, today's activity count, filtered threads, schedules).
    id: "060_indexes",
    sql: `CREATE INDEX IF NOT EXISTS admissions_at ON admissions(at);
   CREATE INDEX IF NOT EXISTS activity_type_at ON activity(type, at);
   CREATE INDEX IF NOT EXISTS threads_agent_updated ON threads(agent_id, updated_at DESC);
   CREATE INDEX IF NOT EXISTS threads_source_updated ON threads(source, updated_at DESC);
   CREATE INDEX IF NOT EXISTS schedules_at ON schedules(at DESC);`,
  },
  {
    // Composite indexes for session expiry sweeps, pending approval thread checks, active automations, and ordered memory queries.
    id: "070_perf_indexes",
    sql: `CREATE INDEX IF NOT EXISTS sessions_expires ON sessions(expires_at);
   CREATE INDEX IF NOT EXISTS approvals_status_thread ON approvals(status, thread_id);
   CREATE INDEX IF NOT EXISTS automations_enabled_next ON automations(enabled, next_run_at);
   CREATE INDEX IF NOT EXISTS memories_agent_id_desc ON memories(agent_id, id DESC);`,
  },
];

const MAX_CACHED_STATEMENTS = 256;

export class Db {
  readonly sql: DatabaseSync;
  #stmts = new Map<string, StatementSync>();
  #inTx = false;

  constructor(path: string) {
    this.sql = new DatabaseSync(path);
    this.sql.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA temp_store = MEMORY; PRAGMA cache_size = -16000; PRAGMA mmap_size = 67108864; PRAGMA wal_autocheckpoint = 1000;");
    this.#migrate();
  }

  #stmt(sql: string): StatementSync {
    let stmt = this.#stmts.get(sql);
    if (stmt) {
      // Refresh recency for true LRU eviction.
      this.#stmts.delete(sql);
      this.#stmts.set(sql, stmt);
      return stmt;
    }
    stmt = this.sql.prepare(sql);
    if (this.#stmts.size >= MAX_CACHED_STATEMENTS) {
      this.#stmts.delete(this.#stmts.keys().next().value!);
    }
    this.#stmts.set(sql, stmt);
    return stmt;
  }

  #migrate() {
    this.sql.exec("CREATE TABLE IF NOT EXISTS _schema_migrations (id TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)");
    // Installs from 0.1.x tracked a single numbered migration; version 1 is "001_init".
    const legacy = this.sql.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = '_migrations'").get();
    if (legacy) {
      const hasV1 = this.sql.prepare("SELECT 1 FROM _migrations WHERE version = 1").get();
      if (hasV1) this.sql.prepare("INSERT OR IGNORE INTO _schema_migrations (id, applied_at) VALUES ('001_init', ?)").run(Date.now());
    }
    const applied = new Set((this.sql.prepare("SELECT id FROM _schema_migrations").all() as { id: string }[]).map((r) => r.id));
    for (const migration of MIGRATIONS) {
      if (applied.has(migration.id)) continue;
      this.sql.exec("BEGIN");
      try {
        this.sql.exec(migration.sql);
        this.sql.prepare("INSERT INTO _schema_migrations (id, applied_at) VALUES (?, ?)").run(migration.id, Date.now());
        this.sql.exec("COMMIT");
      } catch (error) {
        this.sql.exec("ROLLBACK");
        throw new Error(`Migration ${migration.id} failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  get<T>(sql: string, ...params: SqlValue[]): T | undefined {
    return this.#stmt(sql).get(...params) as T | undefined;
  }

  all<T>(sql: string, ...params: SqlValue[]): T[] {
    return this.#stmt(sql).all(...params) as T[];
  }

  run(sql: string, ...params: SqlValue[]) {
    return this.#stmt(sql).run(...params);
  }

  /** Run multiple statements atomically in one SQLite transaction (reentrant-safe). */
  transaction<T>(fn: () => T): T {
    if (this.#inTx) return fn();
    this.#inTx = true;
    this.sql.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.sql.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        this.sql.exec("ROLLBACK");
      } catch {
        // already rolled back
      }
      throw error;
    } finally {
      this.#inTx = false;
    }
  }

  setting(key: string): string | undefined {
    return this.get<{ value: string }>("SELECT value FROM settings WHERE key = ?", key)?.value;
  }

  setSetting(key: string, value: string) {
    this.run("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", key, value);
  }

  close() {
    this.#stmts.clear();
    this.sql.close();
  }
}

export type SqlValue = string | number | bigint | null | Uint8Array;

/** Short, URL-safe, sortable-enough id: time prefix plus randomness. */
export function newId(prefix: string): string {
  const time = Date.now().toString(36);
  const random = randomBytes(6).toString("base64url").replace(/[-_]/g, "x");
  return `${prefix}_${time}${random}`;
}
