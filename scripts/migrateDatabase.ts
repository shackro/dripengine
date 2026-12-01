import "dotenv/config";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { closeDatabasePool, getDatabasePool } from "../src/lib/database.js";

const scriptDirectory = path.dirname(fileURLToPath(import.meta.url));
const projectDirectory = path.resolve(scriptDirectory, "..");
const migrationsDirectory = path.join(projectDirectory, "supabase", "migrations");
const migrationLock = "restaurant-engine-schema-migrations";

async function migrateDatabase(): Promise<void> {
  const pool = getDatabasePool();
  const client = await pool.connect();
  let lockAcquired = false;

  try {
    await client.query("select pg_advisory_lock(hashtext($1)::bigint)", [migrationLock]);
    lockAcquired = true;
    await client.query(`
      create table if not exists public.schema_migrations (
        version text primary key,
        applied_at timestamptz not null default now()
      )
    `);

    const files = (await readdir(migrationsDirectory))
      .filter((name) => name.endsWith(".sql"))
      .sort();

    for (const filename of files) {
      const { rowCount } = await client.query(
        "select 1 from public.schema_migrations where version = $1",
        [filename],
      );
      if (rowCount) continue;

      const sql = await readFile(path.join(migrationsDirectory, filename), "utf8");
      await client.query("begin");
      try {
        await client.query(sql);
        await client.query(
          "insert into public.schema_migrations (version) values ($1)",
          [filename],
        );
        await client.query("commit");
        console.log(`Applied ${filename}`);
      } catch (error) {
        await client.query("rollback");
        throw error;
      }
    }

    console.log("Database migrations are up to date.");
  } finally {
    if (lockAcquired) {
      await client.query("select pg_advisory_unlock(hashtext($1)::bigint)", [migrationLock]);
    }
    client.release();
  }
}

migrateDatabase()
  .catch((error: unknown) => {
    console.error("Database migration failed", error);
    process.exitCode = 1;
  })
  .finally(closeDatabasePool);
