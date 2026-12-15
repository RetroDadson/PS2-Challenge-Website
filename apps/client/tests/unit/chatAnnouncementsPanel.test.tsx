import type { ChatStatusDto } from "@ps2-challenge/shared";
import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatAnnouncementsPanel, chatBotMessage } from "../../src/components/ChatAnnouncementsPanel.js";
import { ChatBotConnected } from "../../src/pages/ChatBotConnected.js";
import { mockFetch } from "./subPickFixtures.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(globalThis.navigator, "clipboard");
  globalThis.history.pushState({}, "", "/");
});

function stubClipboard(writeText: (text: string) => Promise<void>) {
  const clipboard = { writeText: vi.fn(writeText) };
  Object.defineProperty(globalThis.navigator, "clipboard", { value: clipboard, configurable: true });
  return clipboard;
}

const link = { url: "https://id.twitch.tv/oauth2/authorize?state=abc", expiresAt: "2026-12-15T12:10:00.000Z" };

function chatStatus(overrides: Partial<ChatStatusDto> = {}): ChatStatusDto {
  return {
    enabled: false,
    ready: false,
    channelBotAuthorizedAt: null,
    botUserId: null,
    botLogin: null,
    botAuthorizedAt: null,
    botAuthorizedBy: null,
    siteUrl: "https://ps2.example",
    ...overrides
  };
}

const connected = chatStatus({
  enabled: true,
  ready: true,
  channelBotAuthorizedAt: "2026-12-15T10:00:00.000Z",
  botUserId: "700",
  botLogin: "dadsonbot",
  botAuthorizedAt: "2026-12-15T10:05:00.000Z",
  botAuthorizedBy: "StreamAdmin"
});

describe("Chat announcements panel", () => {
  it("maps every chat bot result to a message", () => {
    expect(chatBotMessage("connected")).toEqual({ kind: "success", message: "Chat bot connected." });
    expect(chatBotMessage("connected", "dadsonbot")?.message).toBe("Chat bot connected as dadsonbot.");
    expect(chatBotMessage("expired")?.message).toMatch(/expired or was already used/);
    expect(chatBotMessage("missing-scope")?.kind).toBe("error");
    expect(chatBotMessage("forbidden")?.message).toMatch(/Only admins/);
    expect(chatBotMessage("failed")?.message).toMatch(/failed/);
    expect(chatBotMessage(null)).toBeNull();
    expect(chatBotMessage("something-else")).toBeNull();
  });

  it("explains what is missing before the bot is set up", async () => {
    mockFetch({ "GET /api/admin/chat/status": chatStatus({ enabled: true }) });
    render(<ChatAnnouncementsPanel chatBotResult="missing-scope" channelLogin="retrodadson" />);

    expect(await screen.findByText("Not connected")).toBeInTheDocument();
    expect(screen.getByText("Twitch didn't grant chat access. Try again and accept the permissions.")).toBeInTheDocument();
    expect(screen.getByText("Not yet. Click Authorise Subscriptions above while logged in to Twitch as retrodadson.")).toBeInTheDocument();
    expect(screen.getByText("On, but not set up yet, so nothing is posted")).toBeInTheDocument();
    expect(screen.getByText("https://ps2.example/sub-picks/mine")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Connect Chat Bot" })).toHaveAttribute("href", "/api/admin/chat/authorize-bot");
    expect(screen.getByRole("button", { name: "Send Test Message" })).toBeDisabled();
  });

  it("shows a connected bot and sends a test message", async () => {
    const calls = mockFetch({
      "GET /api/admin/chat/status": connected,
      "POST /api/admin/chat/test": { status: "sent", message: "[Test] Thanks StreamAdmin!" }
    });
    render(<ChatAnnouncementsPanel chatBotResult="connected" channelLogin="retrodadson" />);

    expect(await screen.findByText(/dadsonbot \(connected .* by StreamAdmin\)/)).toBeInTheDocument();
    expect(screen.getByText("Chat bot connected.")).toBeInTheDocument();
    expect(screen.getByText(/^Allowed on /)).toBeInTheDocument();
    expect(screen.getByText("On")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Reconnect Chat Bot" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Send Test Message" }));
    expect(await screen.findByText("Sent: [Test] Thanks StreamAdmin!")).toBeInTheDocument();
    expect(calls).toContainEqual({ key: "POST /api/admin/chat/test", body: {} });
  });

  it("reports test failures, turned-off announcements and status errors", async () => {
    mockFetch({
      "GET /api/admin/chat/status": { ...connected, enabled: false, botAuthorizedBy: null },
      "POST /api/admin/chat/test": [502, { message: "Twitch dropped the message: slow mode" }]
    });
    const { unmount } = render(<ChatAnnouncementsPanel chatBotResult={null} channelLogin="retrodadson" />);
    expect(await screen.findByText(/by an admin/)).toBeInTheDocument();
    expect(screen.getByText("Off")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Send Test Message" }));
    expect(await screen.findByText("Twitch dropped the message: slow mode")).toBeInTheDocument();
    unmount();

    mockFetch({ "GET /api/admin/chat/status": [500, { message: "Internal server error" }] });
    render(<ChatAnnouncementsPanel chatBotResult={null} channelLogin="retrodadson" />);
    expect(await screen.findByText("Internal server error")).toBeInTheDocument();
  });
});

describe("Bot login link", () => {
  it("copies a one-time link and shows it to open in a private window", async () => {
    const clipboard = stubClipboard(async () => undefined);
    const calls = mockFetch({ "GET /api/admin/chat/status": connected, "POST /api/admin/chat/bot-login-link": link });
    render(<ChatAnnouncementsPanel chatBotResult={null} channelLogin="retrodadson" />);

    fireEvent.click(await screen.findByRole("button", { name: "Copy Bot Login Link" }));
    expect(await screen.findByText(/^Link copied\. Open it in a private window/)).toBeInTheDocument();
    expect(screen.getByLabelText("Bot login link")).toHaveValue(link.url);
    expect(clipboard.writeText).toHaveBeenCalledWith(link.url);
    expect(calls).toContainEqual({ key: "POST /api/admin/chat/bot-login-link", body: {} });
  });

  it("still shows the link when the browser blocks copying or has no clipboard", async () => {
    stubClipboard(async () => {
      throw new Error("Denied");
    });
    mockFetch({ "GET /api/admin/chat/status": connected, "POST /api/admin/chat/bot-login-link": link });
    const { unmount } = render(<ChatAnnouncementsPanel chatBotResult={null} channelLogin="retrodadson" />);
    fireEvent.click(await screen.findByRole("button", { name: "Copy Bot Login Link" }));
    expect(await screen.findByText(/^Copy this link\./)).toBeInTheDocument();
    unmount();

    Reflect.deleteProperty(globalThis.navigator, "clipboard");
    render(<ChatAnnouncementsPanel chatBotResult={null} channelLogin="retrodadson" />);
    fireEvent.click(await screen.findByRole("button", { name: "Copy Bot Login Link" }));
    expect(await screen.findByLabelText("Bot login link")).toHaveValue(link.url);
  });

  it("reports when a link can't be made", async () => {
    mockFetch({ "GET /api/admin/chat/status": connected, "POST /api/admin/chat/bot-login-link": [403, { message: "Forbidden" }] });
    render(<ChatAnnouncementsPanel chatBotResult={null} channelLogin="retrodadson" />);
    fireEvent.click(await screen.findByRole("button", { name: "Copy Bot Login Link" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Forbidden");
    expect(screen.queryByLabelText("Bot login link")).not.toBeInTheDocument();
  });

  it("shows the result of a link in the private window", () => {
    globalThis.history.pushState({}, "", "/chat-bot-connected?result=connected&bot=dadsonbot");
    const { unmount } = render(<ChatBotConnected />);
    expect(screen.getByText("Chat bot connected as dadsonbot.")).toBeInTheDocument();
    unmount();

    globalThis.history.pushState({}, "", "/chat-bot-connected?result=expired");
    const expired = render(<ChatBotConnected />);
    expect(screen.getByText(/expired or was already used/)).toHaveClass("error");
    expired.unmount();

    globalThis.history.pushState({}, "", "/chat-bot-connected");
    render(<ChatBotConnected />);
    expect(screen.getByText("Nothing to show here. Use a bot login link from the admin page.")).toBeInTheDocument();
  });
});
