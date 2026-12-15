import crypto from "node:crypto";
import { renderChatMessage, type ChatAnnouncementResultDto, type ChatStatusDto } from "@ps2-challenge/shared";
import type { FastifyBaseLogger } from "fastify";
import type { Kysely } from "kysely";
import type { AppConfig } from "../config.js";
import type { Database } from "../db/kysely.js";
import { TwitchApiError, twitchApiBaseUrl, type TwitchApiClient } from "./twitchApiClient.js";

export type ChatActor = { id: number; username: string };
export type ChatBot = { userId: string; login: string; siteUrl: string };
export type GrantAnnouncer = Pick<ChatAnnouncementService, "announceGrant">;

type ChatAnnouncementOptions = {
  logger?: Pick<FastifyBaseLogger, "error" | "warn">;
  onAnnouncementChanged?: () => void;
};

type SendChatMessageResponse = {
  data?: Array<{ message_id?: string; is_sent?: boolean; drop_reason?: { code?: string; message?: string } | null }>;
};

type ChatSetup = {
  enabled: boolean;
  template: string;
  broadcasterUserId: string | null;
  botUserId: string | null;
  channelBotAuthorized: boolean;
  siteUrl: string;
};

export class ChatAnnouncementError extends Error {
  constructor(message: string, readonly statusCode: number) {
    super(message);
    this.name = "ChatAnnouncementError";
  }
}

export class ChatAnnouncementService {
  constructor(
    private readonly db: Kysely<Database>,
    private readonly twitch: Pick<TwitchApiClient, "post">,
    private readonly config: Pick<AppConfig, "publicBaseUrl">,
    private readonly options: ChatAnnouncementOptions = {}
  ) {}

  async status(): Promise<ChatStatusDto> {
    const setup = await this.setup();
    const state = await this.db
      .selectFrom("eventsub_state as s")
      .leftJoin("users as u", "u.id", "s.bot_authorized_by_user_id")
      .select(["s.channel_bot_authorized_at", "s.bot_user_id", "s.bot_login", "s.bot_authorized_at", "u.twitch_username as bot_authorized_by"])
      .where("s.id", "=", 1)
      .executeTakeFirstOrThrow();
    return {
      enabled: setup.enabled,
      ready: notReadyReason(setup) === null,
      channelBotAuthorizedAt: state.channel_bot_authorized_at?.toISOString() ?? null,
      botUserId: state.bot_user_id,
      botLogin: state.bot_login,
      botAuthorizedAt: state.bot_authorized_at?.toISOString() ?? null,
      botAuthorizedBy: state.bot_authorized_by,
      siteUrl: setup.siteUrl
    };
  }

  async recordBotAuthorization(bot: ChatBot, actor: ChatActor): Promise<void> {
    await this.db.transaction().execute(async (transaction) => {
      await transaction
        .updateTable("eventsub_state")
        .set({ bot_user_id: bot.userId, bot_login: bot.login, bot_site_url: bot.siteUrl, bot_authorized_at: new Date(), bot_authorized_by_user_id: actor.id })
        .where("id", "=", 1)
        .execute();
      await transaction
        .insertInto("sub_pick_audit")
        .values({ actor_user_id: actor.id, actor_username: actor.username, action: "chat.bot.authorize", target_type: "chat", target_id: null, details: { botUserId: bot.userId, botLogin: bot.login } })
        .execute();
    });
  }

  async storeBotLoginLink(nonce: string, expiresAt: Date, actor: ChatActor): Promise<void> {
    await this.db.transaction().execute(async (transaction) => {
      await transaction.updateTable("eventsub_state").set({ bot_link_hash: hashNonce(nonce), bot_link_expires_at: expiresAt }).where("id", "=", 1).execute();
      await transaction
        .insertInto("sub_pick_audit")
        .values({ actor_user_id: actor.id, actor_username: actor.username, action: "chat.bot.link", target_type: "chat", target_id: null, details: { expiresAt: expiresAt.toISOString() } })
        .execute();
    });
  }

  async consumeBotLoginLink(nonce: string): Promise<boolean> {
    const used = await this.db
      .updateTable("eventsub_state")
      .set({ bot_link_hash: null, bot_link_expires_at: null })
      .where("id", "=", 1)
      .where("bot_link_hash", "=", hashNonce(nonce))
      .where("bot_link_expires_at", ">", new Date())
      .returning("id")
      .executeTakeFirst();
    return used !== undefined;
  }

  async announceGrant(grantId: number): Promise<ChatAnnouncementResultDto> {
    try {
      const setup = await this.setup();
      if (!setup.enabled) return { status: "skipped", message: "Chat announcements are turned off" };
      const grant = await this.db
        .selectFrom("sub_entry_grants")
        .select(["twitch_user_id", "twitch_display_name", "twitch_login", "entry_count"])
        .where("grant_id", "=", grantId)
        .executeTakeFirst();
      if (!grant?.twitch_user_id || grant.entry_count <= 0) return { status: "skipped", message: "This grant has no picks to announce" };
      if (!(await this.claim(grantId))) return { status: "skipped", message: "This grant has already been announced" };

      const reason = notReadyReason(setup);
      if (reason) return await this.fail(grantId, reason);
      const total = await this.unspentPicks(grant.twitch_user_id);
      const message = renderChatMessage(setup.template, {
        user: grant.twitch_display_name ?? grant.twitch_login ?? "A viewer",
        picks: grant.entry_count,
        total,
        url: picksUrl(setup)
      });
      const dropped = await this.send(setup, message);
      if (dropped) return await this.fail(grantId, dropped);
      this.options.onAnnouncementChanged?.();
      return { status: "sent", message };
    } catch (error) {
      this.options.logger?.error({ err: error, grantId }, "Failed to announce sub picks in Twitch chat");
      return this.fail(grantId, describeError(error)).catch((): ChatAnnouncementResultDto => ({ status: "failed", message: describeError(error) }));
    }
  }

  async retryGrant(actor: ChatActor, grantId: number): Promise<ChatAnnouncementResultDto> {
    const reset = await this.db
      .updateTable("sub_entry_grants")
      .set({ chat_announced_at: null, chat_error: null })
      .where("grant_id", "=", grantId)
      .where("chat_error", "is not", null)
      .returning("grant_id")
      .executeTakeFirst();
    if (!reset) {
      const exists = await this.db.selectFrom("sub_entry_grants").select("grant_id").where("grant_id", "=", grantId).executeTakeFirst();
      throw exists ? new ChatAnnouncementError("Only announcements that failed can be retried", 409) : new ChatAnnouncementError("Grant not found", 404);
    }
    const result = await this.announceGrant(grantId);
    await this.audit(actor, "chat.announce.retry", grantId, { ...result });
    return result;
  }

  async sendTest(actor: ChatActor): Promise<ChatAnnouncementResultDto> {
    const setup = await this.setup();
    const reason = notReadyReason(setup);
    if (reason) throw new ChatAnnouncementError(reason, 409);
    const message = `[Test] ${renderChatMessage(setup.template, { user: actor.username, picks: 1, total: 1, url: picksUrl(setup) })}`;
    const dropped = await this.send(setup, message);
    await this.audit(actor, "chat.test", null, { sent: dropped === null, error: dropped });
    if (dropped) throw new ChatAnnouncementError(dropped, 502);
    return { status: "sent", message };
  }

  private async setup(): Promise<ChatSetup> {
    const settings = await this.db.selectFrom("sub_pick_settings").select(["chat_announcements_enabled", "chat_message"]).where("id", "=", 1).executeTakeFirstOrThrow();
    const state = await this.db
      .selectFrom("eventsub_state")
      .select(["broadcaster_user_id", "bot_user_id", "bot_site_url", "channel_bot_authorized_at"])
      .where("id", "=", 1)
      .executeTakeFirstOrThrow();
    return {
      enabled: settings.chat_announcements_enabled,
      template: settings.chat_message,
      broadcasterUserId: state.broadcaster_user_id,
      botUserId: state.bot_user_id,
      channelBotAuthorized: state.channel_bot_authorized_at !== null,
      siteUrl: withoutTrailingSlash(state.bot_site_url ?? this.config.publicBaseUrl)
    };
  }

  private async claim(grantId: number): Promise<boolean> {
    const claimed = await this.db
      .updateTable("sub_entry_grants")
      .set({ chat_announced_at: new Date(), chat_error: null })
      .where("grant_id", "=", grantId)
      .where("chat_announced_at", "is", null)
      .where("chat_error", "is", null)
      .returning("grant_id")
      .executeTakeFirst();
    return claimed !== undefined;
  }

  private async fail(grantId: number, reason: string): Promise<ChatAnnouncementResultDto> {
    await this.db.updateTable("sub_entry_grants").set({ chat_announced_at: null, chat_error: reason }).where("grant_id", "=", grantId).execute();
    this.options.logger?.warn({ grantId, reason }, "Sub picks chat announcement was not sent");
    this.options.onAnnouncementChanged?.();
    return { status: "failed", message: reason };
  }

  private async unspentPicks(twitchUserId: string): Promise<number> {
    const row = await this.db
      .selectFrom("sub_entries")
      .select((eb) => eb.fn.countAll<string>().as("total"))
      .where("twitch_user_id", "=", twitchUserId)
      .where("status", "=", "undrawn")
      .where("game_id", "is", null)
      .executeTakeFirstOrThrow();
    return Number(row.total);
  }

  private async send(setup: ChatSetup, message: string): Promise<string | null> {
    try {
      const body = await this.twitch.post<SendChatMessageResponse>(new URL(`${twitchApiBaseUrl}/chat/messages`), {
        broadcaster_id: setup.broadcasterUserId,
        sender_id: setup.botUserId,
        message
      });
      const result = body.data?.[0];
      if (result?.is_sent) return null;
      return `Twitch dropped the message: ${result?.drop_reason?.message ?? result?.drop_reason?.code ?? "no reason given"}`;
    } catch (error) {
      if (error instanceof TwitchApiError && (error.status === 401 || error.status === 403)) {
        return `Twitch refused the message (${error.status}). Reconnect the chat bot and re-authorise the channel.`;
      }
      throw error;
    }
  }

  private async audit(actor: ChatActor, action: string, grantId: number | null, details: Record<string, unknown>): Promise<void> {
    await this.db
      .insertInto("sub_pick_audit")
      .values({ actor_user_id: actor.id, actor_username: actor.username, action, target_type: grantId === null ? "chat" : "grant", target_id: grantId, details })
      .execute();
  }
}

function notReadyReason(setup: ChatSetup): string | null {
  if (!setup.botUserId) return "The chat bot isn't connected";
  if (!setup.broadcasterUserId || !setup.channelBotAuthorized) return "The channel hasn't allowed the chat bot yet. Authorise Subscriptions again as the channel";
  return null;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : "Unexpected error";
}

function hashNonce(nonce: string): string {
  return crypto.createHash("sha256").update(nonce).digest("hex");
}

function picksUrl(setup: ChatSetup): string {
  return `${setup.siteUrl}/sub-picks/mine`;
}

function withoutTrailingSlash(value: string): string {
  return value.endsWith("/") ? value.slice(0, -1) : value;
}
