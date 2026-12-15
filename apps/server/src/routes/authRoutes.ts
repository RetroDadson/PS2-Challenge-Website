import crypto from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { AppConfig } from "../config.js";
import { requireAdmin } from "../auth/guards.js";
import { authRouteSchemas, chatAdminRouteSchemas, eventSubAdminRouteSchemas, registerOpenApiSchemas } from "../openapi/schemas.js";
import type { UserRepository } from "../repositories/userRepository.js";
import {
  clearAuthCookie,
  clearOAuthStateCookie,
  createOAuthState,
  getCookieUser,
  normalizeReturnUrl,
  oauthStateCookieName,
  readOAuthState,
  sanitizeReturnUrl,
  setAuthCookie,
  setOAuthStateCookie
} from "../auth/session.js";
import { requestOrigin } from "../utils/requestOrigin.js";

type TwitchTokenResponse = {
  access_token: string;
};

type TwitchTokenValidation = {
  user_id?: string;
  login?: string;
  scopes?: string[];
};

type AuthorizationActor = { id: number; username: string };

export type EventSubAuthorization = {
  broadcasterUserId(): Promise<string | null>;
  recordAuthorization(broadcasterUserId: string, actor: AuthorizationActor, channelBot: boolean): Promise<void>;
};

export type ChatBotAuthorization = {
  recordBotAuthorization(bot: { userId: string; login: string; siteUrl: string }, actor: AuthorizationActor): Promise<void>;
  storeBotLoginLink(nonce: string, expiresAt: Date, actor: AuthorizationActor): Promise<void>;
  consumeBotLoginLink(nonce: string): Promise<boolean>;
};

export type EventSubAuthorizationResult = "authorised" | "wrong-account" | "missing-scope" | "forbidden" | "failed";
export type ChatBotAuthorizationResult = "connected" | "missing-scope" | "forbidden" | "failed" | "expired";

type ChatBotCompletion = { result: ChatBotAuthorizationResult; botLogin?: string };

const eventSubScope = "channel:read:subscriptions";
const channelBotScope = "channel:bot";
const chatBotScopes = ["user:bot", "user:write:chat"];

type AdminOAuthPurpose = "eventsub-authorize" | "chat-bot-authorize";

export const botLoginLinkTtlMs = 10 * 60 * 1000;

type AdminOAuthCompletion = {
  request: FastifyRequest;
  code: string;
  redirectUri: string;
  adminTwitchId: string | undefined;
  userRepository: UserRepository;
  config: AppConfig;
};

type TwitchUserResponse = {
  data?: Array<{
    id: string;
    login?: string;
    display_name?: string;
    profile_image_url?: string;
  }>;
};

export function registerAuthRoutes(
  app: FastifyInstance,
  userRepository: UserRepository,
  config: AppConfig,
  eventSubAuthorization?: EventSubAuthorization,
  chatBotAuthorization?: ChatBotAuthorization
) {
  registerOpenApiSchemas(app);

  const startAdminAuthorization = async (request: FastifyRequest, reply: FastifyReply, purpose: AdminOAuthPurpose, scope: string) => {
    const admin = await requireAdmin(request, reply, userRepository, config);
    if (!admin) return;
    const redirectUri = callbackUriForRequest(request, config);
    const nonce = crypto.randomBytes(16).toString("hex");
    const state = createOAuthState({ redirectUri, nonce, purpose, adminTwitchId: admin.twitchId }, config.cookieSecret);
    setOAuthStateCookie(reply, nonce);
    return reply.redirect(twitchAuthorizeUrl(config, redirectUri, scope, state));
  };

  app.get("/api/admin/eventsub/authorize", { schema: eventSubAdminRouteSchemas.authorize }, async (request, reply) => {
    if (!eventSubAuthorization) {
      return reply.status(404).send({ message: "Twitch EventSub is not available" });
    }
    return startAdminAuthorization(request, reply, "eventsub-authorize", `${eventSubScope} ${channelBotScope}`);
  });

  app.get("/api/admin/chat/authorize-bot", { schema: chatAdminRouteSchemas.authorizeBot }, async (request, reply) => {
    if (!chatBotAuthorization) {
      return reply.status(404).send({ message: "Twitch chat is not available" });
    }
    return startAdminAuthorization(request, reply, "chat-bot-authorize", chatBotScopes.join(" "));
  });

  app.post("/api/admin/chat/bot-login-link", { schema: chatAdminRouteSchemas.botLoginLink }, async (request, reply) => {
    if (!chatBotAuthorization) {
      return reply.status(404).send({ message: "Twitch chat is not available" });
    }
    const admin = await requireAdmin(request, reply, userRepository, config);
    if (!admin) return;
    const redirectUri = callbackUriForRequest(request, config);
    const nonce = crypto.randomBytes(32).toString("hex");
    const expiresAt = new Date(Date.now() + botLoginLinkTtlMs);
    await chatBotAuthorization.storeBotLoginLink(nonce, expiresAt, { id: admin.id, username: admin.username });
    const state = createOAuthState({ redirectUri, nonce, purpose: "chat-bot-link", adminTwitchId: admin.twitchId }, config.cookieSecret);
    return { url: twitchAuthorizeUrl(config, redirectUri, chatBotScopes.join(" "), state), expiresAt: expiresAt.toISOString() };
  });

  app.get("/api/auth/login", { schema: authRouteSchemas.login }, async (request, reply) => {
    const returnUrl = typeof request.query === "object" && request.query && "returnUrl" in request.query ? String(request.query.returnUrl) : "/";
    const redirectUri = callbackUriForRequest(request, config);
    const nonce = crypto.randomBytes(16).toString("hex");
    const state = createOAuthState({ returnUrl, redirectUri, nonce }, config.cookieSecret);
    setOAuthStateCookie(reply, nonce);
    const params = new URLSearchParams({
      client_id: config.twitchClientId,
      redirect_uri: redirectUri,
      response_type: "code",
      scope: "user:read:email",
      state
    });
    return reply.redirect(`https://id.twitch.tv/oauth2/authorize?${params.toString()}`);
  });

  app.get("/api/auth/callback", { schema: authRouteSchemas.callback }, async (request, reply) => {
    const query = request.query as { code?: string; state?: string };
    if (!query.code) {
      return reply.redirect("/");
    }

    const state = readOAuthState(query.state, config.cookieSecret);
    const expectedNonce = request.cookies[oauthStateCookieName];
    clearOAuthStateCookie(reply);
    if (state?.purpose === "chat-bot-link" && state.redirectUri) {
      const linkCompletion = { request, code: query.code, redirectUri: state.redirectUri, adminTwitchId: state.adminTwitchId, userRepository, config };
      const completed = await completeChatBotAuthorization(linkCompletion, chatBotAuthorization, state.nonce);
      return reply.redirect(`/chat-bot-connected?${new URLSearchParams({ result: completed.result, ...(completed.botLogin ? { bot: completed.botLogin } : {}) }).toString()}`);
    }
    if (!state || !expectedNonce || state.nonce !== expectedNonce) {
      request.log.warn("Rejected OAuth callback with a missing or mismatched state");
      return reply.redirect("/");
    }

    const returnUrl = state.returnUrl;
    const redirectUri = state.redirectUri ?? callbackUriForRequest(request, config);
    const completion: AdminOAuthCompletion = { request, code: query.code, redirectUri, adminTwitchId: state.adminTwitchId, userRepository, config };
    if (state.purpose === "eventsub-authorize") {
      const result = await completeEventSubAuthorization(completion, eventSubAuthorization);
      return reply.redirect(`/admin/sub-picks?tab=twitch&eventsub=${result}`);
    }
    if (state.purpose === "chat-bot-authorize") {
      const { result } = await completeChatBotAuthorization(completion, chatBotAuthorization);
      return reply.redirect(`/admin/sub-picks?tab=twitch&chatbot=${result}`);
    }
    const token = await exchangeCodeForToken(query.code, config, redirectUri);
    const twitchUser = await fetchTwitchUser(token.access_token, config);
    if (!twitchUser?.id) {
      return reply.redirect("/");
    }

    let user = await userRepository.getByTwitchId(twitchUser.id);
    user ??= await userRepository.createUser(twitchUser.id, twitchUser.display_name ?? twitchUser.login ?? "TwitchUser", twitchUser.profile_image_url ?? null);
    await userRepository.updateLastLogin(user.id);
    if (twitchUser.profile_image_url && twitchUser.profile_image_url !== user.profileImageUrl) {
      await userRepository.updateProfileImage(user.id, twitchUser.profile_image_url);
    }

    setAuthCookie(
      reply,
      {
        id: user.id,
        twitchId: user.twitchId,
        username: user.twitchUsername,
        role: user.roleName ?? "User",
        profileImageUrl: twitchUser.profile_image_url ?? user.profileImageUrl
      },
      config
    );
    return reply.redirect(sanitizeReturnUrl(returnUrl));
  });

  app.route({
    method: ["GET", "POST"],
    url: "/api/auth/logout",
    schema: authRouteSchemas.logout,
    handler: async (request: FastifyRequest, reply: FastifyReply) => {
      clearAuthCookie(reply);
      const query = request.query as { returnUrl?: string };
      return reply.redirect(normalizeReturnUrl(query.returnUrl));
    }
  });

  app.get("/api/auth/user", { schema: authRouteSchemas.user }, async (request, reply) => {
    const session = getCookieUser(request, config);
    if (!session) {
      return { isAuthenticated: false };
    }
    try {
      const user = await userRepository.getByTwitchId(session.twitchId);
      if (!user) {
        return { isAuthenticated: false };
      }
      return {
        isAuthenticated: true,
        twitchId: user.twitchId,
        username: user.twitchUsername,
        role: user.roleName,
        profileImageUrl: user.profileImageUrl
      };
    } catch (error) {
      request.log.error({ err: error, twitchId: session.twitchId }, "Failed to load authenticated user");
      return reply.status(500).send({ message: "Internal server error" });
    }
  });
}

async function completeEventSubAuthorization(
  { request, code, redirectUri, adminTwitchId, userRepository, config }: AdminOAuthCompletion,
  eventSubAuthorization: EventSubAuthorization | undefined
): Promise<EventSubAuthorizationResult> {
  try {
    const admin = await currentAdmin(adminTwitchId, userRepository);
    if (!eventSubAuthorization || !admin) {
      return "forbidden";
    }
    const token = await exchangeCodeForToken(code, config, redirectUri);
    const validation = await validateToken(token.access_token);
    const broadcasterUserId = await eventSubAuthorization.broadcasterUserId();
    if (!broadcasterUserId || validation.user_id !== broadcasterUserId) {
      return "wrong-account";
    }
    if (!validation.scopes?.includes(eventSubScope)) {
      return "missing-scope";
    }
    const channelBot = validation.scopes.includes(channelBotScope);
    await eventSubAuthorization.recordAuthorization(broadcasterUserId, { id: admin.id, username: admin.twitchUsername }, channelBot);
    request.log.info({ adminId: admin.id, broadcasterUserId, channelBot }, "Twitch EventSub subscription access authorised");
    return "authorised";
  } catch (error) {
    request.log.error({ err: error }, "Twitch EventSub authorisation failed");
    return "failed";
  }
}

async function completeChatBotAuthorization(
  { request, code, redirectUri, adminTwitchId, userRepository, config }: AdminOAuthCompletion,
  chatBotAuthorization: ChatBotAuthorization | undefined,
  linkNonce?: string
): Promise<ChatBotCompletion> {
  try {
    if (!chatBotAuthorization) {
      return { result: "forbidden" };
    }
    if (linkNonce !== undefined && !(await chatBotAuthorization.consumeBotLoginLink(linkNonce))) {
      return { result: "expired" };
    }
    const admin = await currentAdmin(adminTwitchId, userRepository);
    if (!admin) {
      return { result: "forbidden" };
    }
    const token = await exchangeCodeForToken(code, config, redirectUri);
    const validation = await validateToken(token.access_token);
    if (!validation.user_id || !validation.login || !chatBotScopes.every((scope) => validation.scopes?.includes(scope))) {
      return { result: "missing-scope" };
    }
    const siteUrl = requestOrigin(request, config.publicBaseUrl);
    await chatBotAuthorization.recordBotAuthorization({ userId: validation.user_id, login: validation.login, siteUrl }, { id: admin.id, username: admin.twitchUsername });
    request.log.info({ adminId: admin.id, botUserId: validation.user_id }, "Twitch chat bot connected");
    return { result: "connected", botLogin: validation.login };
  } catch (error) {
    request.log.error({ err: error }, "Twitch chat bot authorisation failed");
    return { result: "failed" };
  }
}

async function currentAdmin(adminTwitchId: string | undefined, userRepository: UserRepository) {
  const admin = adminTwitchId ? await userRepository.getByTwitchId(adminTwitchId) : null;
  return admin?.roleName === "Admin" ? admin : null;
}

async function validateToken(accessToken: string): Promise<TwitchTokenValidation> {
  const response = await fetch("https://id.twitch.tv/oauth2/validate", { headers: { Authorization: `OAuth ${accessToken}` } });
  if (!response.ok) {
    throw new Error(`Twitch token validation failed: ${response.status}`);
  }
  return (await response.json()) as TwitchTokenValidation;
}

function twitchAuthorizeUrl(config: AppConfig, redirectUri: string, scope: string, state: string): string {
  const params = new URLSearchParams({
    client_id: config.twitchClientId,
    redirect_uri: redirectUri,
    response_type: "code",
    scope,
    force_verify: "true",
    state
  });
  return `https://id.twitch.tv/oauth2/authorize?${params.toString()}`;
}

function callbackUriForRequest(request: FastifyRequest, config: AppConfig): string {
  return `${requestOrigin(request, config.publicBaseUrl)}/api/auth/callback`;
}

async function exchangeCodeForToken(code: string, config: AppConfig, redirectUri: string): Promise<TwitchTokenResponse> {
  const response = await fetch("https://id.twitch.tv/oauth2/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: config.twitchClientId,
      client_secret: config.twitchClientSecret,
      code,
      grant_type: "authorization_code",
      redirect_uri: redirectUri
    })
  });
  if (!response.ok) {
    throw new Error(`Twitch token exchange failed: ${response.status}`);
  }
  return (await response.json()) as TwitchTokenResponse;
}

async function fetchTwitchUser(accessToken: string, config: AppConfig) {
  const response = await fetch("https://api.twitch.tv/helix/users", {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Client-Id": config.twitchClientId
    }
  });
  if (!response.ok) {
    throw new Error(`Twitch user lookup failed: ${response.status}`);
  }
  const body = (await response.json()) as TwitchUserResponse;
  return body.data?.[0] ?? null;
}
