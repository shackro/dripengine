import { query } from "../lib/database.js";
import type { StaffPrincipal } from "../middleware/staffAuth.js";

export async function restaurantBranchIds(restaurantId: string): Promise<string[]> {
  const { rows } = await query<{ id: string }>(
    "select id from branches where restaurant_id = $1",
    [restaurantId],
  );
  return rows.map((branch) => branch.id);
}

export async function auditOperation(
  actor: StaffPrincipal,
  action: string,
  entityType: string,
  entityId: string | null,
  details: Record<string, unknown> = {},
): Promise<void> {
  try {
    await query(
      `insert into audit_logs
        (restaurant_id, actor_staff_id, action, entity_type, entity_id, details)
       values ($1, $2, $3, $4, $5, $6)`,
      [actor.restaurantId, actor.id, action, entityType, entityId, details],
    );
  } catch (error) {
    console.error("Audit record write failed", error instanceof Error ? error.name : "DatabaseError");
  }
}
