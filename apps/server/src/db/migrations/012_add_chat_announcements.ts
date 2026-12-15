import { sql, type Kysely } from "kysely";

const defaultChatMessage = "Thanks {user}! You've earned {picks} sub pick{s} and have {total} to spend. Choose your games at {url}";

export async function up(db: Kysely<any>): Promise<void> {
  await db.schema
    .alterTable("eventsub_state")
    .addColumn("channel_bot_authorized_at", "timestamp")
    .addColumn("bot_user_id", "varchar(255)")
    .addColumn("bot_login", "varchar(255)")
    .addColumn("bot_site_url", "varchar(500)")
    .addColumn("bot_authorized_at", "timestamp")
    .addColumn("bot_authorized_by_user_id", "integer", (col) => col.references("users.id").onDelete("set null"))
    .addColumn("bot_link_hash", "varchar(64)")
    .addColumn("bot_link_expires_at", "timestamp")
    .execute();

  await db.schema
    .alterTable("sub_pick_settings")
    .addColumn("chat_announcements_enabled", "boolean", (col) => col.notNull().defaultTo(false))
    .addColumn("chat_message", "varchar(400)", (col) => col.notNull().defaultTo(defaultChatMessage))
    .execute();

  await db.schema.alterTable("sub_entry_grants").addColumn("chat_announced_at", "timestamp").addColumn("chat_error", "text").execute();
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`ALTER TABLE sub_entry_grants DROP COLUMN IF EXISTS chat_announced_at, DROP COLUMN IF EXISTS chat_error`.execute(db);
  await sql`ALTER TABLE sub_pick_settings DROP COLUMN IF EXISTS chat_announcements_enabled, DROP COLUMN IF EXISTS chat_message`.execute(db);
  await sql`
    ALTER TABLE eventsub_state
      DROP COLUMN IF EXISTS channel_bot_authorized_at,
      DROP COLUMN IF EXISTS bot_user_id,
      DROP COLUMN IF EXISTS bot_login,
      DROP COLUMN IF EXISTS bot_site_url,
      DROP COLUMN IF EXISTS bot_authorized_at,
      DROP COLUMN IF EXISTS bot_authorized_by_user_id,
      DROP COLUMN IF EXISTS bot_link_hash,
      DROP COLUMN IF EXISTS bot_link_expires_at
  `.execute(db);
}
