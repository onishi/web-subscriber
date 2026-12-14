// テスト用：Node 組み込みの SQLite で D1 の API（prepare/bind/first/all/run/batch）を再現し、マイグレーションを適用する
import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const MIGRATIONS = join(__dirname, "..", "migrations");

type Val = string | number | bigint | null | Uint8Array;
const norm = (args: unknown[]): Val[] => args.map((v) => (v === undefined ? null : typeof v === "boolean" ? (v ? 1 : 0) : (v as Val)));

export function makeD1() {
  const db = new DatabaseSync(":memory:");
  for (const f of readdirSync(MIGRATIONS).filter((x) => x.endsWith(".sql")).sort()) db.exec(readFileSync(join(MIGRATIONS, f), "utf8"));
  class Stmt {
    constructor(
      readonly sql: string,
      readonly args: unknown[] = [],
    ) {}
    bind(...a: unknown[]) {
      return new Stmt(this.sql, a);
    }
    async first<T>(col?: string): Promise<T | null> {
      const r = db.prepare(this.sql).get(...norm(this.args)) as Record<string, unknown> | undefined;
      if (!r) return null;
      return (col ? r[col] : { ...r }) as T;
    }
    async all<T>(): Promise<{ results: T[] }> {
      return { results: db.prepare(this.sql).all(...norm(this.args)).map((r) => ({ ...r }) as T) };
    }
    async run() {
      const r = db.prepare(this.sql).run(...norm(this.args));
      return { meta: { changes: Number(r.changes) } };
    }
  }
  return {
    raw: db,
    prepare: (sql: string) => new Stmt(sql),
    async batch(stmts: Stmt[]) {
      db.exec("BEGIN");
      try {
        const out = [];
        for (const s of stmts) out.push(await s.run());
        db.exec("COMMIT");
        return out;
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },
  };
}
