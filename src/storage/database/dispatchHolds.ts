import { sql } from 'drizzle-orm';

// A cancellation decision and a chat intervention are independent. Do not
// clear one when resolving the other or store another copy of the history.
export function pendingCancellationSql(table:'d'|'dispatch_orders') {
  return `(JSON_UNQUOTE(JSON_EXTRACT(${table}.cancellation_history,'$[last].action')) <=> 'request')`;
}

export const dispatchHeld = sql`(dispatch_orders.intervention_message_id IS NOT NULL OR ${sql.raw(pendingCancellationSql('dispatch_orders'))})`;
export const notificationHeld = `(d.intervention_message_id IS NOT NULL OR ${pendingCancellationSql('d')})`;
