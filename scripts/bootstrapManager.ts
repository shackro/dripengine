import "dotenv/config";
import { closeDatabasePool, query } from "../src/lib/database.js";
import { hashStaffPassword } from "../src/lib/staffCredentials.js";

async function main(): Promise<void> {
  const username = process.env.STAFF_ADMIN_USERNAME?.trim().toLowerCase();
  const email = (username || process.env.STAFF_ADMIN_EMAIL)?.trim().toLowerCase();
  const password = process.env.STAFF_ADMIN_PASSWORD;
  const restaurantId = process.env.STAFF_RESTAURANT_ID;
  if (!email || !password || !restaurantId) {
    throw new Error("Set STAFF_ADMIN_USERNAME (or STAFF_ADMIN_EMAIL), STAFF_ADMIN_PASSWORD, and STAFF_RESTAURANT_ID before running bootstrap.");
  }
  if (username && !/^[a-z\d][a-z\d._-]{2,63}$/i.test(username)) {
    throw new Error("STAFF_ADMIN_USERNAME must be 3-64 characters and contain only letters, numbers, dots, underscores, or hyphens.");
  }
  if (password.length < 12) {
    throw new Error("STAFF_ADMIN_PASSWORD must contain at least 12 characters.");
  }

  const { rows: existingProfiles } = await query<{
    restaurant_id: string;
    role: string;
    active: boolean;
    password_hash: string | null;
  }>(
    "select restaurant_id, role, active, password_hash from staff_profiles where lower(email) = $1",
    [email],
  );
  const existingProfile = existingProfiles[0];
  if (existingProfile) {
    if (existingProfile.restaurant_id !== restaurantId || !["owner", "manager"].includes(existingProfile.role)) {
      throw new Error("An account with this email already exists outside the requested owner scope.");
    }
    if (!existingProfile.password_hash) {
      throw new Error("This owner account has no local password hash; use a new email or set a password through the staff workflow.");
    }
    if (existingProfile.role === "manager" && process.argv.includes("--promote-existing-manager")) {
      if (!existingProfile.active) {
        throw new Error("The existing manager account is inactive; activate it before promoting it to owner.");
      }
      const { rows: promotedProfiles } = await query(
        `update staff_profiles
         set role = 'owner', updated_at = now()
         where lower(email) = $1 and restaurant_id = $2 and role = 'manager' and active = true
         returning id`,
        [email, restaurantId],
      );
      if (!promotedProfiles[0]) {
        throw new Error("The existing manager account changed before it could be promoted.");
      }
      console.log("Existing manager promoted to owner. Its password was not changed.");
      return;
    }
    console.log("Bootstrap already completed for this owner or manager.");
    return;
  }

  const { rows: restaurants } = await query<{ id: string }>(
    "select id from restaurants where id = $1",
    [restaurantId],
  );
  if (!restaurants[0]) {
    throw new Error("STAFF_RESTAURANT_ID does not identify a configured restaurant.");
  }

  const passwordHash = await hashStaffPassword(password);
  await query(
    `insert into staff_profiles
      (restaurant_id, email, password_hash, display_name, role, active, work_screens)
     values ($1, $2, $3, $4, 'owner', true, array['admin', 'staff', 'kitchen']::text[])`,
    [restaurantId, email, passwordHash, username ? "Admin" : email],
  );
  console.log("Owner bootstrap complete.");
}

main()
  .catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : "Manager bootstrap failed.");
    process.exitCode = 1;
  })
  .finally(closeDatabasePool);
