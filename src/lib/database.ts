import "dotenv/config";
import {
  Pool,
  type PoolClient,
  type PoolConfig,
  type QueryResult,
  type QueryResultRow,
} from "pg";

let pool: Pool | undefined;

export function createDatabasePoolConfig(
  env: { DATABASE_URL?: string; NODE_ENV?: string } = process.env,
): PoolConfig {
  const connectionString = env.DATABASE_URL;
  if (!connectionString) {
    throw new Error("DATABASE_URL is required for the operations database.");
  }

  const databaseUrl = URL.canParse(connectionString)
    ? new URL(connectionString)
    : undefined;
  const hostname = databaseUrl?.hostname
    .replace(/^\[|\]$/g, "")
    .toLowerCase() ?? "";
  const isLoopback = ["localhost", "127.0.0.1", "::1"].includes(hostname);

  return {
    connectionString,
    max: 10,
    connectionTimeoutMillis: 5000,
    idleTimeoutMillis: 30000,
    ...(env.NODE_ENV === "production" || !isLoopback
      ? { ssl: { rejectUnauthorized: false } }
      : {}),
  };
}

export function getDatabasePool(): Pool {
  if (pool) return pool;

  pool = new Pool(createDatabasePoolConfig());
  pool.on("error", (error) => {
    console.error("Unexpected PostgreSQL pool error", error.name);
  });
  return pool;
}

export function query<Row extends QueryResultRow = QueryResultRow>(
  text: string,
  values: unknown[] = [],
): Promise<QueryResult<Row>> {
  return getDatabasePool().query<Row>(text, values);
}

export async function withTransaction<T>(
  operation: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await getDatabasePool().connect();
  try {
    await client.query("BEGIN");
    const result = await operation(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function closeDatabasePool(): Promise<void> {
  if (!pool) return;
  const activePool = pool;
  pool = undefined;
  await activePool.end();
}
