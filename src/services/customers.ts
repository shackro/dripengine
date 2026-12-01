import { query } from "../lib/database.js";

export async function findOrCreateCustomer(phone: string): Promise<string> {
  const { rows } = await query<{ id: string }>(
    `insert into customers (phone_number)
     values ($1)
     on conflict (phone_number) do update
       set phone_number = excluded.phone_number
     returning id`,
    [phone],
  );
  return rows[0].id;
}

export async function updateCustomerName(
  customerId: string,
  name: string,
): Promise<void> {
  await query("update customers set name = $1 where id = $2", [name, customerId]);
}
