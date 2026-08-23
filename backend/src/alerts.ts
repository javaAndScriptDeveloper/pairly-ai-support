import { getConfig } from './config.js';
import { supabase, TABLES } from './db.js';
import { esc, sendTelegram } from './telegram.js';
import type { Customer, Ticket } from './types.js';

/**
 * Alert rules on top of the Telegram transport.
 *
 * Every rule is cooldown-gated by a key: without it, a queue of ten angry
 * refund requests would fire ten messages in the same second and the channel
 * would be ignored within a day. The cooldown map is deliberately in-memory —
 * it is a rate limiter, not state worth persisting, and a restart erring on the
 * side of one extra alert is the harmless direction to fail in.
 *
 * Nothing here throws: `safeAlert` swallows everything, because ticket
 * processing must never depend on Telegram being reachable.
 */

const lastSentAt = new Map<string, number>();

/** Claims the cooldown slot for `key`, returning false when still cooling. */
function claimCooldown(key: string, cooldownMinutes: number): boolean {
  const now = Date.now();
  const previous = lastSentAt.get(key);
  if (previous != null && now - previous < cooldownMinutes * 60_000) return false;
  // Claimed before the send, not after: two concurrent ticket workers hitting
  // the same rule must not both slip through while the first request is in
  // flight.
  lastSentAt.set(key, now);
  return true;
}

async function safeAlert(key: string, cooldownMinutes: number, body: () => string) {
  try {
    if (!claimCooldown(key, cooldownMinutes)) return;
    const ok = await sendTelegram(body());
    // A blocked/failed send should not burn the cooldown — the next occurrence
    // deserves another attempt once the chat is configured.
    if (!ok) lastSentAt.delete(key);
  } catch (err) {
    lastSentAt.delete(key);
    console.warn('[alerts]', err instanceof Error ? err.message : String(err));
  }
}

// ---------------------------------------------------------------------------
// Per-ticket rule: an angry customer just got escalated
// ---------------------------------------------------------------------------

export interface AngryCustomerInput {
  ticket: Ticket;
  customer: Customer | null;
  sentiment: string | null;
  intents: string[];
  escalationReason: string | null;
  userMessage: string;
}

const SNIPPET_CHARS = 200;

export async function alertAngryCustomer(input: AngryCustomerInput): Promise<void> {
  const cfg = await getConfig();
  const sentiment = input.sentiment ?? '';

  // Anger is the hard trigger from the escalation flow and always alerts;
  // `angry_sentiment.enabled` widens the net to include mere frustration.
  const fires =
    sentiment === 'angry' ||
    (sentiment === 'frustrated' && cfg.telegram.alerts.angry_sentiment.enabled);
  if (!fires) return;

  const who = input.customer
    ? `${esc(input.customer.external_id)}${input.customer.first_name ? ` · ${esc(input.customer.first_name)}` : ''}`
    : '—';
  const snippet = input.userMessage.slice(0, SNIPPET_CHARS);
  const truncated = input.userMessage.length > SNIPPET_CHARS ? '…' : '';

  await safeAlert(
    `angry:${input.ticket.id}`,
    cfg.telegram.cooldown_minutes,
    () =>
      [
        `🔴 <b>Негативний настрій — ескалація</b>`,
        `Клієнт: <b>${who}</b>`,
        `Тікет: <b>${esc(input.ticket.reference)}</b> · Tier ${esc(input.ticket.tier ?? '—')}`,
        `Настрій: <b>${esc(sentiment)}</b>`,
        `Інтенти: ${esc(input.intents.join(', ') || '—')}`,
        `Причина: ${esc(input.escalationReason ?? '—')}`,
        ``,
        `<i>«${esc(snippet)}${truncated}»</i>`,
      ].join('\n'),
  );
}

// ---------------------------------------------------------------------------
// Periodic rules: burst, backlog, AI errors
// ---------------------------------------------------------------------------

/**
 * Evaluates the threshold rules against the database. Called from the worker on
 * a low-frequency tick, so it is written to be cheap: three head-only COUNTs.
 */
export async function checkThresholdAlerts(): Promise<void> {
  try {
    const cfg = await getConfig();
    const { alerts, cooldown_minutes } = cfg.telegram;

    if (alerts.escalation_burst.enabled) {
      const { threshold, window_minutes } = alerts.escalation_burst;
      const n = await countEvents('escalated', window_minutes);
      if (n > threshold) {
        await safeAlert(
          'escalation_burst',
          cooldown_minutes,
          () =>
            `⚠️ <b>Сплеск ескалацій</b>\n${n} ескалацій за останні ${window_minutes} хв (поріг ${threshold}).`,
        );
      }
    }

    if (alerts.backlog.enabled) {
      const n = await countEscalatedBacklog();
      if (n > alerts.backlog.threshold) {
        await safeAlert(
          'backlog',
          cooldown_minutes,
          () =>
            `📥 <b>Черга росте</b>\n${n} тікетів у статусі escalated чекають на агента (поріг ${alerts.backlog.threshold}).`,
        );
      }
    }

    if (alerts.ai_error.enabled) {
      const { threshold, window_minutes } = alerts.ai_error;
      const n = await countEvents('ai_error', window_minutes);
      if (n > threshold) {
        await safeAlert(
          'ai_error',
          cooldown_minutes,
          () =>
            `🛠 <b>Помилки AI-воркера</b>\n${n} збоїв за останні ${window_minutes} хв (поріг ${threshold}). Перевірте Gemini-ключ і логи.`,
        );
      }
    }
  } catch (err) {
    console.warn(
      '[alerts] threshold check failed:',
      err instanceof Error ? err.message : String(err),
    );
  }
}

/** ticket_events is the audit log, so it counts occurrences, not current state. */
async function countEvents(type: string, windowMinutes: number): Promise<number> {
  const since = new Date(Date.now() - windowMinutes * 60_000).toISOString();
  const { count, error } = await supabase
    .from(TABLES.events)
    .select('id', { count: 'exact', head: true })
    .eq('type', type)
    .gte('created_at', since);
  if (error) throw error;
  return count ?? 0;
}

/** Backlog is a state question: tickets handed to humans and not yet picked up. */
async function countEscalatedBacklog(): Promise<number> {
  const { count, error } = await supabase
    .from(TABLES.tickets)
    .select('id', { count: 'exact', head: true })
    .eq('status', 'escalated');
  if (error) throw error;
  return count ?? 0;
}
