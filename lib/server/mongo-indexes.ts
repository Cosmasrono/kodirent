import type { Client } from "./db";

/** Mongo partial indexes enforce active-tenancy and optional-receipt uniqueness. */
export async function ensureMongoIndexes(client: Client) {
  await Promise.all([
    // People sign in with their email, so one address belongs to one person.
    { createIndexes: "users", indexes: [
      { key: { email: 1 }, name: "unique_email", unique: true, partialFilterExpression: { email: { $type: "string" } } },
    ] },
    { createIndexes: "leases", indexes: [
      { key: { unit_id: 1 }, name: "occupied_unit", unique: true, partialFilterExpression: { end_date: null } },
      { key: { user_id: 1 }, name: "active_tenant", unique: true, partialFilterExpression: { end_date: null } },
    ] },
    { createIndexes: "payments", indexes: [
      { key: { receipt: 1 }, name: "unique_receipt", unique: true, partialFilterExpression: { receipt: { $type: "string" } } },
      { key: { gateway_ref: 1 }, name: "unique_gateway_ref", unique: true, partialFilterExpression: { gateway_ref: { $type: "string" } } },
    ] },
    { createIndexes: "notices", indexes: [
      { key: { lease_id: 1 }, name: "one_active_notice", unique: true, partialFilterExpression: { status: "Active" } },
    ] },
  ].map((command) => client.$runCommandRaw(command)));
}
