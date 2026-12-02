import { Kysely, PostgresDialect } from "kysely";
import { Pool, type PoolConfig } from "pg";
import type { Database } from "./schema.js";

export interface DbConnection {
  db: Kysely<Database>;
  pool: Pool;
  close(): Promise<void>;
}

/** Creates a Kysely + pg connection pool validated against a Postgres connection string. */
export function createDbConnection(connectionString: string, maxPoolSize = 10): DbConnection {
  const poolConfig: PoolConfig = {
    connectionString,
    max: maxPoolSize,
  };
  const pool = new Pool(poolConfig);
  const db = new Kysely<Database>({
    dialect: new PostgresDialect({ pool }),
  });

  return {
    db,
    pool,
    close: async () => {
      await db.destroy();
    },
  };
}
