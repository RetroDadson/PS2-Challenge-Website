import type { ChatStatusDto } from "@ps2-challenge/shared";
import { Link2, MessageSquare, Send } from "lucide-react";
import { useState } from "react";
import { api } from "../api.js";
import { useAsync } from "../hooks.js";
import { ErrorMessage, Loading } from "./Status.js";

type StatusMessage = { kind: "success" | "error"; message: string };

type BotLink = { url: string; expiresAt: string; copied: boolean };

export function chatBotMessage(result: string | null, botLogin: string | null = null): StatusMessage | null {
  switch (result) {
    case "connected":
      return { kind: "success", message: botLogin ? `Chat bot connected as ${botLogin}.` : "Chat bot connected." };
    case "expired":
      return { kind: "error", message: "That bot login link has expired or was already used. Make a new one from the admin page." };
    case "missing-scope":
      return { kind: "error", message: "Twitch didn't grant chat access. Try again and accept the permissions." };
    case "forbidden":
      return { kind: "error", message: "Only admins can connect the chat bot." };
    case "failed":
      return { kind: "error", message: "Connecting the chat bot failed. Try again." };
    default:
      return null;
  }
}

export function ChatAnnouncementsPanel({ chatBotResult, channelLogin }: Readonly<{ chatBotResult: string | null; channelLogin: string }>) {
  const status = useAsync(() => api.chatStatus(), []);
  const [sending, setSending] = useState(false);
  const [testMessage, setTestMessage] = useState<StatusMessage | null>(null);
  const [botLink, setBotLink] = useState<BotLink | null>(null);
  const [linkError, setLinkError] = useState<string | null>(null);
  const connection = chatBotMessage(chatBotResult);

  const createBotLink = async () => {
    setLinkError(null);
    try {
      const link = await api.createChatBotLoginLink();
      const copied = await globalThis.navigator.clipboard?.writeText(link.url).then(
        () => true,
        () => false
      );
      setBotLink({ ...link, copied: copied ?? false });
    } catch (error) {
      setBotLink(null);
      setLinkError(error instanceof Error ? error.message : String(error));
    }
  };

  const sendTest = async () => {
    setSending(true);
    setTestMessage(null);
    try {
      const result = await api.sendTestChatAnnouncement();
      setTestMessage({ kind: "success", message: `Sent: ${result.message}` });
    } catch (error) {
      setTestMessage({ kind: "error", message: error instanceof Error ? error.message : String(error) });
    } finally {
      setSending(false);
    }
  };

  return (
    <section className="panel" aria-labelledby="chat-announcements-heading">
      <h2 id="chat-announcements-heading"><MessageSquare aria-hidden />Chat Announcements</h2>
      <p className="muted">When a viewer earns sub picks, the chat bot posts in {channelLogin}'s chat, even when the stream is offline.</p>
      {connection ? <output className={`status${connection.kind === "error" ? " error" : ""}`}>{connection.message}</output> : null}
      <ChatStatusBody status={status.data} loading={status.loading} error={status.error} channelLogin={channelLogin} />
      <ol className="sub-twitch-steps">
        <li>
          <a className="button-link" href="/api/admin/chat/authorize-bot">{status.data?.botLogin ? "Reconnect Chat Bot" : "Connect Chat Bot"}</a>
          <button type="button" className="secondary" onClick={() => void createBotLink()}>
            <Link2 aria-hidden />Copy Bot Login Link
          </button>
          <span className="muted">
            Use Connect if this browser is already logged in to Twitch as the bot. Otherwise copy the link and open it in a private window, where Twitch asks
            you to log in.
          </span>
        </li>
        <li>
          <button type="button" className="secondary" disabled={sending || !status.data?.ready} onClick={() => void sendTest()}>
            <Send aria-hidden />{sending ? "Sending..." : "Send Test Message"}
          </button>
          <span className="muted">Turn announcements on and edit the message on the Settings tab.</span>
        </li>
      </ol>
      {botLink ? <BotLinkDetails link={botLink} /> : null}
      {linkError ? <div className="status error" role="alert">{linkError}</div> : null}
      {testMessage ? <output className={`status${testMessage.kind === "error" ? " error" : ""}`}>{testMessage.message}</output> : null}
    </section>
  );
}

function BotLinkDetails({ link }: Readonly<{ link: BotLink }>) {
  const expires = new Date(link.expiresAt).toLocaleTimeString();
  return (
    <div className="sub-chat-bot-link">
      <output className="status">
        {link.copied ? "Link copied." : "Copy this link."} Open it in a private window and log in to Twitch as the bot. It works once, until {expires}.
      </output>
      <label>
        <span>Bot login link</span>
        <input readOnly value={link.url} onFocus={(event) => event.target.select()} />
      </label>
    </div>
  );
}

function ChatStatusBody({ status, loading, error, channelLogin }: Readonly<{ status: ChatStatusDto | null; loading: boolean; error: string | null; channelLogin: string }>) {
  if (loading) return <Loading />;
  if (error || !status) return <ErrorMessage message={error ?? "Unable to load the chat status"} />;
  const bot = status.botLogin ? `${status.botLogin} (connected ${formatDate(status.botAuthorizedAt)} by ${status.botAuthorizedBy ?? "an admin"})` : "Not connected";
  const channel = status.channelBotAuthorizedAt
    ? `Allowed on ${formatDate(status.channelBotAuthorizedAt)}`
    : `Not yet. Click Authorise Subscriptions above while logged in to Twitch as ${channelLogin}.`;
  return (
    <dl className="sub-twitch-details">
      <div><dt>Bot account</dt><dd>{bot}</dd></div>
      <div><dt>Channel</dt><dd>{channel}</dd></div>
      <div><dt>Announcements</dt><dd>{announcementState(status)}</dd></div>
      <div><dt>Links</dt><dd><code>{status.siteUrl}/sub-picks/mine</code></dd></div>
    </dl>
  );
}

function announcementState(status: ChatStatusDto): string {
  if (!status.enabled) return "Off";
  return status.ready ? "On" : "On, but not set up yet, so nothing is posted";
}

function formatDate(value: string | null): string {
  return value ? new Date(value).toLocaleString() : "";
}
