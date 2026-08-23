import { getConfig } from './config.js';

/**
 * Telegram transport for support alerts.
 *
 * Config is re-read on every call rather than captured at boot: the bot token
 * and the chat id live in `support_config` (5s TTL cache), so ops can point the
 * alerts at a different chat, or mute them entirely, without a restart.
 *
 * Nothing in here ever throws. Alerting is an observability side channel — a
 * Telegram outage must not be able to take down ticket processing.
 */

const API_BASE = 'https://api.telegram.org';
const TIMEOUT_MS = 10_000;

/** Why a send would be a no-op right now, or null when we are ready to send. */
export async function telegramBlockedReason(): Promise<string | null> {
  const cfg = await getConfig();
  if (!cfg.telegram.enabled) return 'Telegram-сповіщення вимкнено в support_config.telegram';
  if (!cfg.telegramToken) return 'support_config.telegram_bot_token порожній';
  if (cfg.telegram.chat_id == null || cfg.telegram.chat_id === '') {
    return 'chat_id не налаштовано — напишіть боту @love_reminder_channel_bot і запустіть npm run tg:chat';
  }
  return null;
}

export async function sendTelegram(text: string): Promise<boolean> {
  try {
    const blocked = await telegramBlockedReason();
    if (blocked) {
      console.warn(`[telegram] skipped: ${blocked}`);
      return false;
    }

    const cfg = await getConfig();
    const res = await fetch(`${API_BASE}/bot${cfg.telegramToken}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: cfg.telegram.chat_id,
        text,
        parse_mode: 'HTML',
        disable_web_page_preview: true,
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });

    if (!res.ok) {
      // Telegram puts the actual cause in the body ("chat not found",
      // "bot was blocked"), which the status code alone never tells you.
      const body = await res.text().catch(() => '');
      console.warn(`[telegram] sendMessage ${res.status}: ${body.slice(0, 300)}`);
      return false;
    }
    return true;
  } catch (err) {
    console.warn(
      '[telegram] send failed:',
      err instanceof Error ? err.message : String(err),
    );
    return false;
  }
}

/**
 * Escapes the five characters Telegram's HTML parser cares about. Ticket
 * subjects and user messages are attacker-controlled free text; an unescaped
 * `<` there makes Telegram reject the whole message with a 400.
 */
export function esc(value: unknown): string {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}
