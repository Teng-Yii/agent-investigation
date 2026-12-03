import type { Pool } from "pg";
export type Database = Pick<Pool, "query">;
export { transaction } from "../db/transaction.js";
