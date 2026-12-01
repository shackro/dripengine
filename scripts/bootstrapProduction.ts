import "dotenv/config";
import { closeDatabasePool, withTransaction } from "../src/lib/database.js";

function requiredUuid(name: string): string {
  const value = process.env[name]?.trim();
  if (!value || !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(value)) {
    throw new Error(`${name} must be set to a UUID before bootstrapping the production restaurant.`);
  }
  return value;
}

async function bootstrapProduction(): Promise<void> {
  const restaurantId = requiredUuid("STAFF_RESTAURANT_ID");
  const branchId = requiredUuid("DEFAULT_BRANCH_ID");
  const restaurantName = process.env.RESTAURANT_NAME?.trim();
  const branchName = process.env.DEFAULT_BRANCH_NAME?.trim();
  if (!restaurantName || !branchName) {
    throw new Error("Set RESTAURANT_NAME and DEFAULT_BRANCH_NAME before bootstrapping production.");
  }

  await withTransaction(async (client) => {
    await client.query(
      `insert into public.restaurants (id, name)
       values ($1, $2)
       on conflict (id) do nothing`,
      [restaurantId, restaurantName],
    );
    await client.query(
      `insert into public.branches (id, restaurant_id, name)
       values ($1, $2, $3)
       on conflict (id) do nothing`,
      [branchId, restaurantId, branchName],
    );

    const { rows } = await client.query<{ restaurant_id: string }>(
      "select restaurant_id from public.branches where id = $1",
      [branchId],
    );
    if (rows[0]?.restaurant_id !== restaurantId) {
      throw new Error("DEFAULT_BRANCH_ID already belongs to a different restaurant.");
    }
  });

  console.log("Production restaurant and default branch are ready.");
}

bootstrapProduction()
  .catch((error: unknown) => {
    console.error("Production bootstrap failed", error);
    process.exitCode = 1;
  })
  .finally(closeDatabasePool);
