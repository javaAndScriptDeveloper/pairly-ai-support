import { getConfig, invalidateConfigCache, type TelegramConfig } from '../config.js';
import { supabase, TABLES } from '../db.js';

/**
 * Resolves the Telegram chat id for support alerts.
 *
 * A bot cannot look up who it should talk to — Telegram only reveals a chat
 * once that chat has written to the bot. So this reads getUpdates, shows every
 * chat found, and writes the id back into `support_config.telegram` when the
 * answer is unambiguous. That is the whole reason `chat_id` ships as null.
 *
 * getUpdates only returns updates from the last 24h, and returns nothing at all
 * while a webhook is registered or a long poll is already consuming the queue.
 */

const BOT_USERNAME = '@love_reminder_channel_bot';

interface Chat {
  id: number | string;
  type?: string;
  title?: string;
  username?: string;
  first_name?: string;
  last_name?: string;
}

function chatsIn(update: Record<string, any>): Chat[] {
  // Any of these carries a chat, depending on how the human reached the bot:
  // a DM, a group post, or just adding the bot to a channel.
  const candidates = [
    update.message?.chat,
    update.edited_message?.chat,
    update.channel_post?.chat,
    update.edited_channel_post?.chat,
    update.my_chat_member?.chat,
    update.chat_member?.chat,
    update.callback_query?.message?.chat,
  ];
  return candidates.filter((c): c is Chat => !!c && c.id != null);
}

function label(chat: Chat): string {
  const name =
    chat.title ??
    [chat.first_name, chat.last_name].filter(Boolean).join(' ') ??
    '';
  const handle = chat.username ? `@${chat.username}` : '';
  return [name, handle].filter(Boolean).join(' ') || '(без назви)';
}

async function main() {
  const cfg = await getConfig();
  if (!cfg.telegramToken) {
    console.error(
      '[tg:chat] support_config.telegram_bot_token порожній — нічого запитувати.',
    );
    process.exit(1);
  }

  const res = await fetch(
    `https://api.telegram.org/bot${cfg.telegramToken}/getUpdates?limit=100`,
  );
  const payload = (await res.json()) as { ok: boolean; description?: string; result?: any[] };
  if (!payload.ok) {
    console.error(`[tg:chat] Telegram API: ${payload.description ?? res.status}`);
    process.exit(1);
  }

  const found = new Map<string, Chat>();
  for (const update of payload.result ?? []) {
    for (const chat of chatsIn(update)) found.set(String(chat.id), chat);
  }

  if (found.size === 0) {
    console.log('[tg:chat] Жодного чату не знайдено.');
    console.log('');
    console.log('  Що зробити:');
    console.log(`    1. Відкрийте Telegram і знайдіть ${BOT_USERNAME}`);
    console.log('    2. Надішліть боту /start (або будь-яке повідомлення).');
    console.log('       Для групи — додайте бота в групу й напишіть там повідомлення.');
    console.log('    3. Запустіть знову: npm run tg:chat');
    console.log('');
    console.log(
      '  Якщо це не допомогло — getUpdates мовчить, поки активний webhook або інший long poll.',
    );
    return;
  }

  console.log(`[tg:chat] Знайдено чат(ів): ${found.size}`);
  for (const chat of found.values()) {
    console.log(`  • ${chat.id}  [${chat.type ?? '?'}]  ${label(chat)}`);
  }

  if (found.size > 1) {
    console.log('');
    console.log(
      '[tg:chat] Кілька чатів — не вгадуємо. Впишіть потрібний id у support_config.telegram.chat_id вручну.',
    );
    return;
  }

  const [chat] = [...found.values()];
  const current = cfg.telegram.chat_id;
  if (String(current ?? '') === String(chat.id)) {
    console.log(`[tg:chat] chat_id вже налаштовано: ${chat.id}`);
    return;
  }

  // Read-modify-write of the whole JSONB value: the row holds the alert rules
  // too, and they must survive this update untouched.
  const next: TelegramConfig = { ...cfg.telegram, chat_id: chat.id };
  const { error } = await supabase
    .from(TABLES.config)
    .update({ value: next, updated_by: 'tg:chat' })
    .eq('key', 'telegram');
  if (error) throw error;

  invalidateConfigCache();
  console.log(`[tg:chat] ✓ support_config.telegram.chat_id = ${chat.id} (${label(chat)})`);
  console.log('[tg:chat] Перевірте: curl -X POST localhost:8787/api/alerts/test');
}

main().catch((err) => {
  console.error('[tg:chat]', err);
  process.exit(1);
});
