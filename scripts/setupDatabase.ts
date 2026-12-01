import "dotenv/config";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { closeDatabasePool, getDatabasePool } from "../src/lib/database.js";

const scriptDirectory = path.dirname(fileURLToPath(import.meta.url));
const projectDirectory = path.resolve(scriptDirectory, "..");
const migrationsDirectory = path.join(projectDirectory, "supabase", "migrations");
const seedFile = path.join(projectDirectory, "supabase", "seed.sql");

function assertLocalDatabase(): void {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error("Set DATABASE_URL to a local PostgreSQL database first.");

  const hostname = new URL(connectionString).hostname;
  if (!["localhost", "127.0.0.1", "::1"].includes(hostname)) {
    throw new Error("Database setup only runs against localhost; refusing to modify a remote database.");
  }
}

async function setupDatabase(): Promise<void> {
  assertLocalDatabase();
  const pool = getDatabasePool();
  await pool.query(`
    create table if not exists public.schema_migrations (
      version text primary key,
      applied_at timestamptz not null default now()
    )
  `);

  const files = (await readdir(migrationsDirectory))
    .filter((name) => name.endsWith(".sql"))
    .sort();

  for (const filename of files) {
    const alreadyApplied = await pool.query(
      "select 1 from public.schema_migrations where version = $1",
      [filename],
    );
    if (alreadyApplied.rowCount) continue;

    const sql = await readFile(path.join(migrationsDirectory, filename), "utf8");
    const client = await pool.connect();
    try {
      await client.query("begin");
      await client.query(sql);
      await client.query("insert into public.schema_migrations (version) values ($1)", [filename]);
      await client.query("commit");
      console.log(`Applied ${filename}`);
    } catch (error) {
      await client.query("rollback");
      throw error;
    } finally {
      client.release();
    }
  }

  await pool.query(await readFile(seedFile, "utf8"));
  console.log("Development restaurant and branch are ready.");
}

setupDatabase()
  .catch((error: unknown) => {
    console.error("Local database setup failed", error);
    process.exitCode = 1;
  })
  .finally(closeDatabasePool);
