// Minimal Telegram Bot API client. The bot token only ever lives in the URL path,
// and the logger redacts `bot<token>` patterns.

export class TelegramRejected extends Error {
  code: number;
  retryAfter: number;
  constructor(code: number, description: string, retryAfter = 0) {
    super(`Telegram ${code}: ${description}`);
    this.code = code;
    this.retryAfter = retryAfter;
  }
}

/** 5xx / network after the request left: the message may or may not have been delivered. */
export class TelegramAmbiguous extends Error {}

export interface TelegramCheck {
  ok: boolean;
  bot?: string;
  chat?: string;
  status?: string;
  can_post?: boolean;
  can_pin?: boolean;
  problems: string[];
}

export class Telegram {
  private token: string;
  constructor(token: string) {
    this.token = token;
  }

  async call<T = any>(method: string, body: Record<string, unknown>, timeoutMs = 30_000): Promise<T> {
    let res: Response;
    try {
      res = await fetch(`https://api.telegram.org/bot${this.token}/${method}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      const cause = (e as { cause?: { code?: string } }).cause?.code ?? "";
      // Failed before connecting → safe to retry; anything later is ambiguous.
      if (/ENOTFOUND|ECONNREFUSED|EAI_AGAIN|UND_ERR_CONNECT_TIMEOUT/.test(cause)) throw new Error(`connect failed: ${cause}`);
      throw new TelegramAmbiguous(`network error after send: ${cause || (e as Error).name}`);
    }
    if (res.status >= 500) throw new TelegramAmbiguous(`server ${res.status}`);
    const data = (await res.json()) as { ok: boolean; result?: T; error_code?: number; description?: string; parameters?: { retry_after?: number } };
    if (!data.ok) throw new TelegramRejected(data.error_code ?? res.status, data.description ?? "", data.parameters?.retry_after ?? 0);
    return data.result as T;
  }

  /**
   * Read-only health check (getMe, getChat, getChatMember — nothing is posted): does the bot see the channel,
   * and may it post and pin? Run every cycle, also in DRY_RUN, so a wrong token or channel id shows up in the
   * log long before posting is switched on.
   */
  async check(channel: string): Promise<TelegramCheck> {
    const problems: string[] = [];
    if (!channel) return { ok: false, problems: ["TELEGRAM_CHANNEL_ID is empty"] };
    let bot: string | undefined;
    try {
      const me = await this.call<{ id: number; username?: string }>("getMe", {}, 15_000);
      bot = me.username;
      const chat = await this.call<{ title?: string; type: string }>("getChat", { chat_id: channel }, 15_000);
      if (chat.type !== "channel") problems.push(`chat type is ${chat.type}, expected channel`);
      const m = await this.call<{ status: string; can_post_messages?: boolean; can_pin_messages?: boolean; can_edit_messages?: boolean }>(
        "getChatMember", { chat_id: channel, user_id: me.id }, 15_000,
      );
      const admin = m.status === "administrator" || m.status === "creator";
      if (!admin) problems.push(`bot is "${m.status}" in the channel, not an administrator`);
      else if (m.status === "administrator" && m.can_post_messages === false) problems.push("bot may not post (admin right «Публикация сообщений» is off)");
      // In channels pinning goes with the edit right; the digest pin is optional (a failed pin never fails delivery).
      const canPin = m.status === "creator" || m.can_pin_messages === true || m.can_edit_messages === true;
      return { ok: problems.length === 0, bot, chat: chat.title, status: m.status, can_post: admin && m.can_post_messages !== false, can_pin: canPin, problems };
    } catch (e) {
      return { ok: false, bot, problems: [...problems, e instanceof Error ? e.message : String(e)] };
    }
  }

  async send(chatId: string, html: string, extra: Record<string, unknown> = {}): Promise<number> {
    const r = await this.call<{ message_id: number }>("sendMessage", {
      chat_id: chatId,
      text: html,
      parse_mode: "HTML",
      link_preview_options: { is_disabled: true },
      ...extra,
    });
    return r.message_id;
  }
}
