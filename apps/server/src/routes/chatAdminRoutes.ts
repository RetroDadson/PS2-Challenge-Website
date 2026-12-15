import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { AppConfig } from "../config.js";
import { createRequireAdmin } from "../auth/guards.js";
import { chatAdminRouteSchemas, registerOpenApiSchemas } from "../openapi/schemas.js";
import type { UserRepository } from "../repositories/userRepository.js";
import { ChatAnnouncementError, type ChatAnnouncementService } from "../services/chatAnnouncementService.js";
import { TwitchApiError } from "../services/twitchApiClient.js";
import { auditInfo } from "../utils/audit.js";
import type { SubPicksNotifier } from "./subPickRoutes.js";

type ChatAdmin = Pick<ChatAnnouncementService, "status" | "sendTest" | "retryGrant">;

export function registerChatAdminRoutes(app: FastifyInstance, chat: ChatAdmin, userRepository: UserRepository, config: AppConfig, realtimeHub: SubPicksNotifier) {
  registerOpenApiSchemas(app);
  const requireAdminOrStop = createRequireAdmin(userRepository, config);

  app.get("/api/admin/chat/status", { schema: chatAdminRouteSchemas.status }, async (request, reply) => {
    if (!(await requireAdminOrStop(request, reply))) return;
    return handle(request, reply, "Failed to load the chat status", () => chat.status());
  });

  app.post("/api/admin/chat/test", { schema: chatAdminRouteSchemas.test }, async (request, reply) => {
    const admin = await requireAdminOrStop(request, reply);
    if (!admin) return;
    return handle(request, reply, "Failed to send a test chat message", async () => {
      const result = await chat.sendTest(admin);
      auditInfo(request.log, admin, `AUDIT: Admin ${admin.username} sent a test chat announcement`, {});
      return result;
    });
  });

  app.post("/api/admin/sub-picks/grants/:grantId/announce", { schema: chatAdminRouteSchemas.announceGrant }, async (request, reply) => {
    const admin = await requireAdminOrStop(request, reply);
    if (!admin) return;
    const grantId = (request.params as { grantId: number }).grantId;
    return handle(request, reply, "Failed to retry the chat announcement", async () => {
      const result = await chat.retryGrant(admin, grantId);
      realtimeHub.broadcastSubPicksUpdated();
      auditInfo(request.log, admin, `AUDIT: Admin ${admin.username} retried the chat announcement for grant ${grantId}`, { grantId, ...result });
      return result;
    });
  });
}

async function handle<T>(request: FastifyRequest, reply: FastifyReply, failureMessage: string, action: () => Promise<T>) {
  try {
    return await action();
  } catch (error) {
    if (error instanceof ChatAnnouncementError) {
      return reply.status(error.statusCode).send({ message: error.message });
    }
    request.log.error({ err: error }, failureMessage);
    if (error instanceof TwitchApiError) {
      return reply.status(502).send({ message: error.message });
    }
    return reply.status(500).send({ message: "Internal server error" });
  }
}
