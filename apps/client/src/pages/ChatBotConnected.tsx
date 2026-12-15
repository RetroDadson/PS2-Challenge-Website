import { useState } from "react";
import { chatBotMessage } from "../components/ChatAnnouncementsPanel.js";

export function ChatBotConnected() {
  const [params] = useState(() => new URLSearchParams(globalThis.location.search));
  const message = chatBotMessage(params.get("result"), params.get("bot")) ?? { kind: "error", message: "Nothing to show here. Use a bot login link from the admin page." };
  return (
    <section className="panel narrow auth-message">
      <h1>Chat Bot</h1>
      <output className={`status${message.kind === "error" ? " error" : ""}`}>{message.message}</output>
      <p className="muted">You can close this window. The admin page shows the connected bot after a refresh.</p>
    </section>
  );
}
