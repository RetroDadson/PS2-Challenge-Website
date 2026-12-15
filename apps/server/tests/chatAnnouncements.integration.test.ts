import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { closeDbClient, createDbClient, type DbClient } from "../src/db/client.js";
import { buildApp } from "../src/server.js";
import { ChatAnnouncementService } from "../src/services/chatAnnouncementService.js";
import { eventSubSecret, eventSubSignature } from "../src/services/eventSubSignature.js";
import { EventSubService } from "../src/services/eventSubService.js";
import { SubPickService } from "../src/services/subPickService.js";
import { TwitchApiError } from "../src/services/twitchApiClient.js";
import { seedUser, startIntegrationDatabase, type IntegrationDatabase } from "./helpers/postgres.js";

const admin = { "x-api-key": "admin-api-key" };
const actor = { id: 1, username: "StreamAdmin" };
const secret = eventSubSecret("test-secret")!;

type ChatPost = { url: string; body: { broadcaster_id: string; sender_id: string; message: string } };

class FakeTwitch {
  posts: ChatPost[] = [];
  reply: unknown = { data: [{ message_id: "m-1", is_sent: true, drop_reason: null }] };
  error: Error | null = null;

  async getUserByLogin(login: string) {
    return { twitchUserId: "500", login, displayName: "RetroDadson", profileImageUrl: null };
  }

  async get<T>(): Promise<T> {
    return { data: [] } as T;
  }

  async post<T>(url: URL, body: ChatPost["body"]): Promise<T> {
    this.posts.push({ url: url.toString(), body });
    if (this.error) throw this.error;
    return this.reply as T;
  }

  async delete(): Promise<void> {}

  messages() {
    return this.posts.map((post) => post.body.message);
  }
}

describe("Sub pick chat announcements", () => {
  let db: IntegrationDatabase;
  let client: DbClient;
  let twitch: FakeTwitch;
  let chat: ChatAnnouncementService;
  let changes: number;
  const logger = { error: vi.fn(), warn: vi.fn() };

  beforeAll(async () => {
    db = await startIntegrationDatabase();
    client = createDbClient({ databaseConnectionString: db.connectionString });
  }, 120_000);

  afterAll(async () => {
    await closeDbClient(client);
    await db?.stop();
  });

  beforeEach(async () => {
    await db.reset();
    await seedUser(db.pool, "Admin", "admin-api-key", { twitchId: "9000", username: "StreamAdmin" });
    twitch = new FakeTwitch();
    changes = 0;
    chat = new ChatAnnouncementService(client.db, twitch, { publicBaseUrl: "http://localhost/" }, { logger, onAnnouncementChanged: () => changes++ });
  });

  async function setUp(options: { enabled?: boolean; bot?: boolean; channelBot?: boolean; template?: string } = {}) {
    await db.pool.query("UPDATE sub_pick_settings SET chat_announcements_enabled = $1, chat_message = COALESCE($2, chat_message)", [
      options.enabled ?? true,
      options.template ?? null
    ]);
    await db.pool.query("UPDATE eventsub_state SET broadcaster_user_id = '500', channel_bot_authorized_at = $1", [
      (options.channelBot ?? true) ? new Date() : null
    ]);
    if (options.bot ?? true) {
      await chat.recordBotAuthorization({ userId: "700", login: "dadsonbot", siteUrl: "https://ps2.example" }, actor);
    }
  }

  async function grant(twitchUserId: string, name: string, entryCount: number, spent = 0): Promise<number> {
    const subPicks = new SubPickService(client.db);
    const grantId = await client.db
      .transaction()
      .execute((transaction) =>
        subPicks.createEventSubGrant(transaction, { twitchUserId, twitchLogin: name.toLowerCase(), twitchDisplayName: name, tier: "1000", grantType: "new", entryCount })
      );
    await db.pool.query("UPDATE sub_entries SET status = 'lost' WHERE entry_id IN (SELECT entry_id FROM sub_entries WHERE grant_id = $1 ORDER BY entry_id LIMIT $2)", [grantId, spent]);
    return grantId;
  }

  async function grantRow(grantId: number) {
    return (await db.pool.query("SELECT chat_announced_at, chat_error FROM sub_entry_grants WHERE grant_id = $1", [grantId])).rows[0];
  }

  describe("ChatAnnouncementService", () => {
    it("posts the filled-in message as the bot, counting every unspent pick", async () => {
      await setUp();
      await grant("1001", "ViewerOne", 2, 1);
      const latest = await grant("1001", "ViewerOne", 3);

      const result = await chat.announceGrant(latest);

      const expected = "Thanks ViewerOne! You've earned 3 sub picks and have 4 to spend. Choose your games at https://ps2.example/sub-picks/mine";
      expect(result).toEqual({ status: "sent", message: expected });
      expect(twitch.posts).toEqual([{ url: "https://api.twitch.tv/helix/chat/messages", body: { broadcaster_id: "500", sender_id: "700", message: expected } }]);
      expect((await grantRow(latest)).chat_announced_at).not.toBeNull();
      expect(changes).toBe(1);
    });

    it("announces each grant only once", async () => {
      await setUp({ template: "{user} got {picks} pick{s}" });
      const grantId = await grant("1001", "ViewerOne", 1);

      const [first, second] = await Promise.all([chat.announceGrant(grantId), chat.announceGrant(grantId)]);

      expect([first.status, second.status].sort()).toEqual(["sent", "skipped"]);
      expect(twitch.messages()).toEqual(["ViewerOne got 1 pick"]);
      expect(await chat.announceGrant(grantId)).toEqual({ status: "skipped", message: "This grant has already been announced" });
    });

    it("stays quiet when announcements are off or there is nothing to announce", async () => {
      await setUp({ enabled: false });
      const grantId = await grant("1001", "ViewerOne", 1);
      expect(await chat.announceGrant(grantId)).toEqual({ status: "skipped", message: "Chat announcements are turned off" });

      await setUp();
      const empty = await grant("1001", "ViewerOne", 0);
      expect(await chat.announceGrant(empty)).toEqual({ status: "skipped", message: "This grant has no picks to announce" });
      expect(await chat.announceGrant(99_999)).toEqual({ status: "skipped", message: "This grant has no picks to announce" });
      expect(twitch.posts).toEqual([]);
      expect(await grantRow(grantId)).toEqual({ chat_announced_at: null, chat_error: null });
    });

    it.each([
      [{ bot: false }, "The chat bot isn't connected"],
      [{ channelBot: false }, "The channel hasn't allowed the chat bot yet. Authorise Subscriptions again as the channel"]
    ])("records why it couldn't post when setup is incomplete (%o)", async (setup, reason) => {
      await setUp(setup);
      const grantId = await grant("1001", "ViewerOne", 1);

      expect(await chat.announceGrant(grantId)).toEqual({ status: "failed", message: reason });
      expect(await grantRow(grantId)).toEqual({ chat_announced_at: null, chat_error: reason });
      expect(twitch.posts).toEqual([]);
      expect(changes).toBe(1);
    });

    it("records messages Twitch drops or refuses, and errors it can't explain", async () => {
      await setUp();
      const dropped = await grant("1001", "ViewerOne", 1);
      twitch.reply = { data: [{ message_id: "", is_sent: false, drop_reason: { code: "msg_duplicate", message: "Your message is identical to the previous one" } }] };
      expect(await chat.announceGrant(dropped)).toEqual({ status: "failed", message: "Twitch dropped the message: Your message is identical to the previous one" });

      const noReason = await grant("1002", "ViewerTwo", 1);
      twitch.reply = { data: [] };
      expect((await chat.announceGrant(noReason)).message).toBe("Twitch dropped the message: no reason given");

      const refused = await grant("1003", "ViewerThree", 1);
      twitch.error = new TwitchApiError(403, "missing scope");
      expect((await chat.announceGrant(refused)).message).toBe("Twitch refused the message (403). Reconnect the chat bot and re-authorise the channel.");

      const broken = await grant("1004", "ViewerFour", 1);
      twitch.error = new TwitchApiError(500, "Helix is down");
      expect(await chat.announceGrant(broken)).toEqual({ status: "failed", message: "Twitch API request failed: 500 (Helix is down)" });
      expect(logger.error).toHaveBeenCalled();
      expect((await grantRow(broken)).chat_error).toBe("Twitch API request failed: 500 (Helix is down)");
    });

    it("retries failed announcements only", async () => {
      await setUp({ bot: false });
      const grantId = await grant("1001", "ViewerOne", 1);
      await chat.announceGrant(grantId);
      await expect(chat.retryGrant(actor, 99_999)).rejects.toMatchObject({ statusCode: 404 });

      await chat.recordBotAuthorization({ userId: "700", login: "dadsonbot", siteUrl: "https://ps2.example" }, actor);
      expect((await chat.retryGrant(actor, grantId)).status).toBe("sent");
      await expect(chat.retryGrant(actor, grantId)).rejects.toMatchObject({ statusCode: 409, message: "Only announcements that failed can be retried" });
      const audit = await db.pool.query("SELECT action, target_id FROM sub_pick_audit WHERE action LIKE 'chat.%' ORDER BY audit_id");
      expect(audit.rows).toEqual([
        { action: "chat.bot.authorize", target_id: null },
        { action: "chat.announce.retry", target_id: grantId }
      ]);
    });

    it("sends test messages only once the bot is ready", async () => {
      await setUp({ bot: false });
      await expect(chat.sendTest(actor)).rejects.toMatchObject({ statusCode: 409, message: "The chat bot isn't connected" });

      await chat.recordBotAuthorization({ userId: "700", login: "dadsonbot", siteUrl: "https://ps2.example" }, actor);
      expect((await chat.sendTest(actor)).message).toBe(
        "[Test] Thanks StreamAdmin! You've earned 1 sub pick and have 1 to spend. Choose your games at https://ps2.example/sub-picks/mine"
      );

      twitch.reply = { data: [{ is_sent: false, drop_reason: { code: "slow_mode" } }] };
      await expect(chat.sendTest(actor)).rejects.toMatchObject({ statusCode: 502, message: "Twitch dropped the message: slow_mode" });
    });

    it("accepts a bot login link once, before it expires, and only the latest one", async () => {
      const inTenMinutes = new Date(Date.now() + 10 * 60 * 1000);
      await chat.storeBotLoginLink("first-link", inTenMinutes, actor);
      await chat.storeBotLoginLink("second-link", inTenMinutes, actor);
      expect(await chat.consumeBotLoginLink("first-link")).toBe(false);
      expect(await chat.consumeBotLoginLink("second-link")).toBe(true);
      expect(await chat.consumeBotLoginLink("second-link")).toBe(false);

      await chat.storeBotLoginLink("old-link", new Date(Date.now() - 1000), actor);
      expect(await chat.consumeBotLoginLink("old-link")).toBe(false);

      const stored = (await db.pool.query("SELECT bot_link_hash FROM eventsub_state")).rows[0];
      expect(stored.bot_link_hash).toMatch(/^[0-9a-f]{64}$/);
      expect(stored.bot_link_hash).not.toContain("old-link");
      const audit = await db.pool.query("SELECT count(*)::int AS count FROM sub_pick_audit WHERE action = 'chat.bot.link'");
      expect(audit.rows[0].count).toBe(3);
    });

    it("reports the connection status", async () => {
      expect(await chat.status()).toEqual({
        enabled: false,
        ready: false,
        channelBotAuthorizedAt: null,
        botUserId: null,
        botLogin: null,
        botAuthorizedAt: null,
        botAuthorizedBy: null,
        siteUrl: "http://localhost"
      });

      await setUp();
      expect(await chat.status()).toMatchObject({ enabled: true, ready: true, botUserId: "700", botLogin: "dadsonbot", botAuthorizedBy: "StreamAdmin", siteUrl: "https://ps2.example" });
    });
  });

  describe("EventSubService", () => {
    function service() {
      const announced: number[] = [];
      const eventSub = new EventSubService(client.db, new SubPickService(client.db), {
        announceGrant: async (grantId) => {
          announced.push(grantId);
          return { status: "sent", message: "" };
        }
      });
      return { eventSub, announced };
    }

    const viewer = { user_id: "1001", user_login: "viewerone", user_name: "ViewerOne", tier: "1000" };

    it("announces new grants once a notification is saved, but not renewals, ignored events or reviews", async () => {
      const { eventSub, announced } = service();
      await eventSub.handleNotification("m-1", "channel.subscribe", { ...viewer, is_gift: false });
      await eventSub.handleNotification("m-2", "channel.subscription.message", { ...viewer, cumulative_months: 4 });
      await eventSub.handleNotification("m-3", "channel.subscribe", { ...viewer, user_id: "1002", is_gift: true });
      await eventSub.handleNotification("m-4", "channel.subscription.gift", { tier: "1000", total: 2, is_anonymous: true });
      await eventSub.handleNotification("m-5", "channel.subscription.gift", { tier: "1000", is_anonymous: false });

      const granted = await db.pool.query("SELECT grant_id FROM eventsub_messages WHERE message_id = 'm-1'");
      expect(announced).toEqual([granted.rows[0].grant_id]);
    });

    it("announces anonymous gifts once given to a viewer, and failed events that are retried", async () => {
      const { eventSub, announced } = service();
      await eventSub.handleNotification("gift", "channel.subscription.gift", { tier: "1000", total: 2, is_anonymous: true });
      const assigned = await eventSub.assignReview(actor, "gift", { twitchUserId: "1003", twitchLogin: "gifter", twitchDisplayName: "Gifter" });

      await db.pool.query(
        "INSERT INTO eventsub_messages (message_id, message_type, subscription_type, status, payload) VALUES ('broken', 'notification', 'channel.subscribe', 'failed', $1)",
        [JSON.stringify({ ...viewer, is_gift: false })]
      );
      const retried = await eventSub.retryReview(actor, "broken");
      await db.pool.query(
        "INSERT INTO eventsub_messages (message_id, message_type, subscription_type, status, payload) VALUES ('still-broken', 'notification', 'channel.subscribe', 'failed', $1)",
        [JSON.stringify({ tier: "1000" })]
      );
      expect((await eventSub.retryReview(actor, "still-broken")).status).toBe("failed");

      expect(announced).toEqual([assigned.grantId, retried.grantId]);
    });
  });

  describe("through the app", () => {
    let app: FastifyInstance;
    let appTwitch: FakeTwitch;

    beforeAll(async () => {
      appTwitch = new FakeTwitch();
      app = await buildApp(
        {
          nodeEnv: "Testing",
          port: 0,
          databaseConnectionString: db.connectionString,
          twitchClientId: "test-client",
          twitchClientSecret: "test-secret",
          twitchChannelLogin: "retrodadson",
          publicBaseUrl: "http://localhost",
          cookieSecret: "test-cookie-secret",
          logLevel: "silent",
          trustProxy: true
        },
        { dbClient: createDbClient({ databaseConnectionString: db.connectionString }), twitchApi: appTwitch }
      );
    });

    afterAll(async () => {
      await app?.close();
    });

    beforeEach(() => {
      appTwitch.posts = [];
      appTwitch.reply = { data: [{ message_id: "m-1", is_sent: true }] };
      appTwitch.error = null;
    });

    function sendSub(messageId: string) {
      const raw = JSON.stringify({
        subscription: { id: "sub-1", type: "channel.subscribe", version: "1", status: "enabled" },
        event: { user_id: "1001", user_login: "viewerone", user_name: "ViewerOne", tier: "1000", is_gift: false }
      });
      const timestamp = new Date().toISOString();
      return app.inject({
        method: "POST",
        url: "/api/eventsub/webhook",
        payload: raw,
        headers: {
          "content-type": "application/json",
          "twitch-eventsub-message-id": messageId,
          "twitch-eventsub-message-timestamp": timestamp,
          "twitch-eventsub-message-type": "notification",
          "twitch-eventsub-message-signature": eventSubSignature(messageId, timestamp, Buffer.from(raw), secret)
        }
      });
    }

    it("posts in chat after a sub arrives and shows the result on the grant", async () => {
      await setUp();
      expect((await sendSub("live-sub")).statusCode).toBe(204);

      await vi.waitFor(() => expect(appTwitch.messages()).toEqual([expect.stringMatching(/^Thanks ViewerOne! You've earned 1 sub pick and have 1 to spend\./)]));
      await vi.waitFor(async () => {
        const grants = (await app.inject({ method: "GET", url: "/api/admin/sub-picks/grants", headers: admin })).json();
        expect(grants[0]).toMatchObject({ chatError: null, chatAnnouncedAt: expect.any(String) });
      });
    });

    it("serves the chat status, test messages and retries to admins only", async () => {
      expect((await app.inject({ method: "GET", url: "/api/admin/chat/status" })).statusCode).toBe(401);
      expect((await app.inject({ method: "POST", url: "/api/admin/chat/test", headers: admin, payload: {} })).json()).toEqual({ message: "The chat bot isn't connected" });

      await setUp();
      expect((await app.inject({ method: "GET", url: "/api/admin/chat/status", headers: admin })).json()).toMatchObject({ ready: true, botLogin: "dadsonbot" });
      const test = await app.inject({ method: "POST", url: "/api/admin/chat/test", headers: admin, payload: {} });
      expect(test.statusCode).toBe(200);
      expect(test.json().message).toMatch(/^\[Test\] Thanks StreamAdmin!/);

      appTwitch.reply = { data: [{ is_sent: false, drop_reason: { message: "Slow mode" } }] };
      expect((await sendSub("dropped-sub")).statusCode).toBe(204);
      const grantId = await vi.waitFor(async () => {
        const row = (await db.pool.query("SELECT grant_id, chat_error FROM sub_entry_grants WHERE chat_error IS NOT NULL")).rows[0];
        expect(row?.chat_error).toBe("Twitch dropped the message: Slow mode");
        return row.grant_id as number;
      });

      appTwitch.reply = { data: [{ is_sent: true }] };
      const retried = await app.inject({ method: "POST", url: `/api/admin/sub-picks/grants/${grantId}/announce`, headers: admin, payload: {} });
      expect(retried.json()).toMatchObject({ status: "sent" });
      expect((await app.inject({ method: "POST", url: `/api/admin/sub-picks/grants/${grantId}/announce`, headers: admin, payload: {} })).statusCode).toBe(409);
      expect((await app.inject({ method: "POST", url: "/api/admin/sub-picks/grants/99999/announce", headers: admin, payload: {} })).statusCode).toBe(404);

      appTwitch.error = new TwitchApiError(500, "Helix is down");
      expect((await app.inject({ method: "POST", url: "/api/admin/chat/test", headers: admin, payload: {} })).statusCode).toBe(502);
      appTwitch.error = null;
    });

    it("saves the chat settings", async () => {
      const saved = await app.inject({
        method: "PUT",
        url: "/api/admin/sub-picks/settings",
        headers: admin,
        payload: { chatAnnouncementsEnabled: true, chatMessage: "Hi {user}" }
      });
      expect(saved.json()).toMatchObject({ chatAnnouncementsEnabled: true, chatMessage: "Hi {user}" });
      expect((await app.inject({ method: "PUT", url: "/api/admin/sub-picks/settings", headers: admin, payload: { chatMessage: "" } })).statusCode).toBe(400);
    });
  });
});
