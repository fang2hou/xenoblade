import { readFileSync } from "node:fs";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";

/**
 * Minimal D1-compatible facade over node:sqlite for unit tests.
 *
 * Implements the surface the worker actually uses — `prepare().bind()
 * .first() / .all() / .run()` and `batch()` — with real SQL semantics, so
 * aggregation and claim queries are evaluated by SQLite itself rather than a
 * hand-rolled mock.
 */
export function createTestD1(): D1Database {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(readMigrations());
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test facade bridging D1Database to node:sqlite
  return new D1Facade(sqlite) as unknown as D1Database;
}

/** What a statement on an outage-struck D1 answers with, whichever method runs. */
const unavailable = async (): Promise<never> => {
  throw new Error("D1 unavailable");
};

/** A D1 whose every statement fails when it runs, as an outage would. */
export function createFailingD1(): D1Database {
  const statement = {
    bind: (): unknown => statement,
    first: unavailable,
    all: unavailable,
    run: unavailable,
  };
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test double standing in for D1Database
  return { prepare: () => statement } as unknown as D1Database;
}

function readMigrations(): string {
  // Fixed order: every numbered migration, exactly as wrangler applies them.
  const dir = new URL("../../migrations/", import.meta.url);
  const names = [
    "0001_initial.sql",
    "0002_user_settings.sql",
    "0003_user_language.sql",
    "0004_context_truncate.sql",
    "0005_interaction_sources.sql",
    "0006_regenerate_leases.sql",
    "0007_bot_soul.sql",
    "0008_guild_memory.sql",
    "0009_guild_messages_fts.sql",
    "0010_thread_sessions.sql",
    "0011_admin_action_plans.sql",
    "0012_bot_turns.sql",
    "0013_conversation_summaries.sql",
    "0014_drop_guild_and_bot_config.sql",
    "0015_audio_transcripts.sql",
    "0016_memory_source_channel.sql",
  ];
  return names.map((name) => readFileSync(new URL(name, dir), "utf8")).join("\n");
}

type BindParams = readonly SQLInputValue[];

class D1Facade {
  constructor(private readonly sqlite: DatabaseSync) {}

  prepare(query: string): D1Statement {
    return new D1Statement(this.sqlite, query, []);
  }

  /** Run the statements as one transaction, as a D1 batch does. */
  async batch(statements: D1PreparedStatement[]): Promise<D1Result[]> {
    this.sqlite.exec("BEGIN");
    try {
      const results: D1Result[] = [];
      for (const statement of statements) {
        results.push(await statement.run());
      }
      this.sqlite.exec("COMMIT");
      return results;
    } catch (error) {
      this.sqlite.exec("ROLLBACK");
      throw error;
    }
  }
}

class D1Statement {
  constructor(
    private readonly sqlite: DatabaseSync,
    private readonly query: string,
    private readonly params: BindParams,
  ) {}

  bind(...params: SQLInputValue[]): D1Statement {
    return new D1Statement(this.sqlite, this.query, params);
  }

  async first(): Promise<unknown> {
    return this.select()[0] ?? null;
  }

  async all(): Promise<{ results: unknown[] }> {
    return { results: this.select() };
  }

  async run(): Promise<{ meta: { changes: number; last_row_id: number } }> {
    const info = this.sqlite.prepare(this.query).run(...this.params);
    return {
      meta: { changes: Number(info.changes), last_row_id: Number(info.lastInsertRowid) },
    };
  }

  private select(): unknown[] {
    return this.sqlite.prepare(this.query).all(...this.params);
  }
}
